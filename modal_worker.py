"""Hardened Modal Serverless GPU worker for StemLab RX (Fase 1).

Security & cost-protection controls built in:
- Fail-closed Bearer token authentication using hmac.compare_digest
  (via Modal Secret `stemlab-worker-secret`, env var `STEMLAB_WORKER_SECRET`).
- Strict model_id / shifts validation, streaming upload size cap (100 MB),
  and audio duration cap (15 min) to prevent GPU abuse / wallet-draining.
- Hard container cap (`max_containers=2`), `scaledown_window=60` (scale to zero),
  and per-request `timeout=600`.
- Per-request isolated TemporaryDirectory always wiped in `finally`.
- Persistent Modal Volume for model checkpoints (download once, fast cold start).

Deploy:
    modal deploy modal_worker.py
"""

from __future__ import annotations

import hmac
import io
import logging
import os
import re
import tempfile
import time
import zipfile
from pathlib import Path

import modal

APP_NAME = "stemlab-rx-gpu-worker"
MODEL_CACHE_MOUNT = "/models"
MAX_UPLOAD_BYTES = 100 * 1024 * 1024  # 100 MB
MAX_DURATION_SEC = 15 * 60  # 15 minutes

app = modal.App(APP_NAME)
model_volume = modal.Volume.from_name("stemlab-rx-model-cache", create_if_missing=True)

worker_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1")
    .pip_install(
        "torch==2.5.1",
        "torchaudio==2.5.1",
        "torchvision==0.20.1",
        extra_index_url="https://download.pytorch.org/whl/cu124",
    )
    .pip_install(
        "demucs",
        "audio-separator",
        "onnxruntime",
        "fastapi",
        "python-multipart",
        "soundfile",
        "numpy",
        "scipy",
    )
    .env(
        {
            "TORCH_HOME": f"{MODEL_CACHE_MOUNT}/torch",
            "HF_HOME": f"{MODEL_CACHE_MOUNT}/hf",
            "HOME": MODEL_CACHE_MOUNT,
        }
    )
    .add_local_dir("backend", remote_path="/root/backend")
)


def _safe_slug(filename: str) -> str:
    stem = Path(filename or "track").stem
    slug = re.sub(r"[^A-Za-z0-9_-]+", "_", stem).strip("_")
    return (slug[:64] or "track")


def _verify_bearer(auth_header: str) -> tuple[bool, int, str]:
    """Fail-closed constant-time Bearer token check."""
    expected = os.environ.get("STEMLAB_WORKER_SECRET", "").strip()
    if len(expected) < 24:
        return False, 503, "Worker secret belum dikonfigurasi dengan aman."
    if not auth_header.startswith("Bearer "):
        return False, 401, "Unauthorized."
    provided = auth_header[7:].strip()
    if not provided or not hmac.compare_digest(provided, expected):
        return False, 401, "Unauthorized."
    return True, 200, "ok"


@app.cls(
    image=worker_image,
    gpu="L4",
    timeout=600,
    scaledown_window=60,
    max_containers=2,
    volumes={MODEL_CACHE_MOUNT: model_volume},
    secrets=[modal.Secret.from_name("stemlab-worker-secret")],
)
class StemLabGPUWorker:
    @modal.asgi_app()
    def web_app(self):
        from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
        from fastapi.responses import Response

        from backend.audio_utils import DEFAULT_SAMPLE_RATE, decode_to_stereo_float32, save_wav
        from backend.separator import (
            AVAILABLE_MODELS,
            get_compute_device,
            get_compute_device_name,
            separate_audio_file,
        )

        api = FastAPI(title="StemLab RX Serverless GPU Worker", docs_url=None, redoc_url=None, openapi_url=None)

        @api.middleware("http")
        async def security_headers(request, call_next):
            resp = await call_next(request)
            resp.headers["X-Content-Type-Options"] = "nosniff"
            resp.headers["X-Frame-Options"] = "DENY"
            resp.headers["Referrer-Policy"] = "no-referrer"
            resp.headers["Cache-Control"] = "no-store"
            return resp

        @api.get("/health")
        def health():
            return {
                "status": "ok",
                "device": get_compute_device(),
                "gpu": get_compute_device_name(),
                "models": list(AVAILABLE_MODELS.keys()),
            }

        @api.post("/separate")
        async def separate(
            file: UploadFile = File(...),
            model_id: str = Form(default="mel_roformer_inst_v2"),
            shifts: int = Form(default=1),
            authorization: str = Header(default=""),
        ):
            ok, status_code, detail = _verify_bearer(authorization)
            if not ok:
                raise HTTPException(status_code=status_code, detail=detail)

            if model_id not in AVAILABLE_MODELS:
                raise HTTPException(status_code=400, detail="Model tidak tersedia.")
            if shifts < 0 or shifts > 2:
                raise HTTPException(status_code=400, detail="Nilai quality (shifts) harus 0, 1, atau 2.")

            orig_name = Path(file.filename or "audio.wav").name
            raw_ext = re.sub(r"[^a-z0-9]", "", Path(orig_name).suffix.lower())
            ext = f".{raw_ext[:10]}" if raw_ext else ".audio"
            slug = _safe_slug(orig_name)

            t0 = time.time()
            with tempfile.TemporaryDirectory(prefix="stemlab_job_") as tmp_str:
                job_dir = Path(tmp_str)
                raw_path = job_dir / f"input{ext}"

                total = 0
                with raw_path.open("wb") as out:
                    while True:
                        chunk = await file.read(1024 * 1024)
                        if not chunk:
                            break
                        total += len(chunk)
                        if total > MAX_UPLOAD_BYTES:
                            raise HTTPException(status_code=413, detail="Ukuran file melebihi batas 100 MB.")
                        out.write(chunk)

                if total == 0:
                    raise HTTPException(status_code=400, detail="File audio kosong.")

                try:
                    stereo, sr = decode_to_stereo_float32(raw_path, target_sr=DEFAULT_SAMPLE_RATE)
                except Exception:
                    raise HTTPException(status_code=400, detail="Format audio tidak valid atau rusak.")

                duration_sec = float(stereo.shape[1]) / float(sr)
                if duration_sec > MAX_DURATION_SEC:
                    raise HTTPException(
                        status_code=413,
                        detail=f"Durasi audio ({int(duration_sec)}s) melebihi batas maksimal 15 menit.",
                    )

                norm_wav = job_dir / "original.wav"
                save_wav(norm_wav, stereo, sr=sr, bit_depth=16)

                try:
                    result = separate_audio_file(
                        input_path=norm_wav,
                        output_dir=job_dir,
                        model_id=model_id,
                        shifts=shifts,
                    )
                    # Persist any newly downloaded model weights to Modal Volume
                    model_volume.commit()
                except Exception:
                    logging.exception("Modal GPU separation failed for model=%s", model_id)
                    raise HTTPException(status_code=500, detail="Pemisahan audio gagal di GPU worker.")

                stems_dir = job_dir / "stems"
                zip_buf = io.BytesIO()
                with zipfile.ZipFile(zip_buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                    for s in result["stems"]:
                        s_id = str(s["id"])
                        s_path = stems_dir / f"{s_id}.wav"
                        if s_path.exists():
                            zf.write(s_path, arcname=f"{slug}_{s_id}.wav")

                elapsed = round(time.time() - t0, 2)
                return Response(
                    content=zip_buf.getvalue(),
                    media_type="application/zip",
                    headers={
                        "Content-Disposition": f'attachment; filename="{slug}_{model_id}_stems.zip"',
                        "X-StemLab-Model": model_id,
                        "X-StemLab-Elapsed-Sec": str(elapsed),
                        "X-StemLab-Duration-Sec": str(round(duration_sec, 2)),
                    },
                )

        return api
