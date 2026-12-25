"""FastAPI server for StemLab RX — Music Rebalance Studio."""

from __future__ import annotations

import re
import shutil
import threading
import time
import uuid
import zipfile
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Dict, List, Optional

import soundfile as sf
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.audio_utils import (
    DEFAULT_SAMPLE_RATE,
    compute_waveform_peaks,
    decode_to_stereo_float32,
    encode_mp3,
    generate_demo_track,
    render_rebalanced_mix,
    save_wav,
)
from backend.separator import AVAILABLE_MODELS, get_compute_device, separate_audio_file

ROOT_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = ROOT_DIR / "static"
JOBS_DIR = ROOT_DIR / "workspace_jobs"
JOBS_DIR.mkdir(parents=True, exist_ok=True)

MAX_UPLOAD_BYTES = 150 * 1024 * 1024  # 150 MB
_JOB_ID_RE = re.compile(r"^[a-f0-9]{12}$")
_STEM_NAME_RE = re.compile(r"^[a-z0-9_]{1,32}$")
_EXPORT_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,180}$")


def _sanitize_filename(raw_name: str) -> str:
    """Strip path segments and unsafe characters from user-supplied filenames."""
    base = Path(raw_name or "audio.wav").name
    cleaned = re.sub(r"[^A-Za-z0-9._ -]+", "_", base).strip(" .")
    return (cleaned[:120] or "audio.wav")


def _safe_stem_slug(filename: str) -> str:
    """Create a strictly safe ASCII filename prefix for exported files."""
    stem = Path(filename).stem
    slug = re.sub(r"[^A-Za-z0-9_-]+", "_", stem).strip("_")
    return (slug[:80] or "track")


def _resolve_within(base_dir: Path, target_path: Path) -> Path:
    """Verify target_path resolves strictly inside base_dir (prevents path traversal)."""
    base_resolved = base_dir.resolve()
    target_resolved = target_path.resolve()
    if not target_resolved.is_relative_to(base_resolved):
        raise HTTPException(status_code=400, detail="Akses path tidak valid.")
    return target_resolved


@dataclass
class JobState:
    job_id: str
    filename: str
    original_path: str
    normalized_wav_path: str
    duration: float = 0.0
    sample_rate: int = DEFAULT_SAMPLE_RATE
    channels: int = 2
    waveform_peaks: List[float] = field(default_factory=list)
    status: str = "uploaded"  # uploaded | queued | processing | completed | error
    stage: str = "ready"
    progress: float = 0.0
    message: str = "Audio siap dipisahkan."
    model_id: str = "htdemucs"
    elapsed_sec: float = 0.0
    stems: List[Dict[str, object]] = field(default_factory=list)
    error: Optional[str] = None
    created_at: float = field(default_factory=time.time)

    def to_public_dict(self) -> Dict[str, object]:
        d = asdict(self)
        d.pop("original_path", None)
        d.pop("normalized_wav_path", None)
        d["original_audio_url"] = f"/api/jobs/{self.job_id}/original.wav"
        for s in d["stems"]:
            s["url"] = f"/api/jobs/{self.job_id}/stems/{s['id']}.wav"
        return d


JOBS: Dict[str, JobState] = {}
JOBS_LOCK = threading.Lock()


class SeparateRequest(BaseModel):
    model_id: str = Field(default="htdemucs", description="Demucs model identifier")
    shifts: int = Field(default=0, ge=0, le=2, description="Random time-shift augmentation passes")


class RenderRequest(BaseModel):
    gains_db: Dict[str, float] = Field(default_factory=dict)
    mutes: Dict[str, bool] = Field(default_factory=dict)
    solos: Dict[str, bool] = Field(default_factory=dict)
    master_db: float = Field(default=0.0, ge=-24.0, le=12.0)
    limiter: bool = Field(default=True)
    normalize: bool = Field(default=False)
    format: str = Field(default="wav16", pattern="^(wav16|wav24|mp3|zip)$")


app = FastAPI(title="StemLab RX — Music Rebalance Studio", version="1.0.0")

# Restrict CORS to local loopback origins only (prevents cross-site access from external websites)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)


@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "SAMEORIGIN"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Cross-Origin-Resource-Policy"] = "same-origin"
    return response


def _get_job_or_404(job_id: str) -> JobState:
    if not _JOB_ID_RE.match(job_id):
        raise HTTPException(status_code=400, detail="Format session ID tidak valid.")
    with JOBS_LOCK:
        job = JOBS.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Session/job tidak ditemukan.")
    return job


@app.get("/api/health")
def api_health():
    return {
        "status": "ok",
        "device": get_compute_device(),
        "ffmpeg": shutil.which("ffmpeg") is not None,
        "models": [
            {
                "id": m.id,
                "name": m.name,
                "subtitle": m.subtitle,
                "stems": m.stems,
                "rx_labels": m.rx_labels,
                "speed_hint": m.speed_hint,
            }
            for m in AVAILABLE_MODELS.values()
        ],
    }


@app.post("/api/upload")
async def api_upload(file: UploadFile = File(...)):
    orig_name = _sanitize_filename(file.filename or "audio.wav")
    raw_ext = re.sub(r"[^a-z0-9]", "", Path(orig_name).suffix.lower())
    ext = f".{raw_ext[:10]}" if raw_ext else ".audio"

    job_id = uuid.uuid4().hex[:12]
    job_dir = JOBS_DIR / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    raw_path = _resolve_within(job_dir, job_dir / f"input{ext}")

    total_written = 0
    with raw_path.open("wb") as out:
        while True:
            chunk = await file.read(1024 * 1024)
            if not chunk:
                break
            total_written += len(chunk)
            if total_written > MAX_UPLOAD_BYTES:
                shutil.rmtree(job_dir, ignore_errors=True)
                raise HTTPException(status_code=413, detail="Ukuran file melebihi batas 150 MB.")
            out.write(chunk)

    try:
        stereo, sr = decode_to_stereo_float32(raw_path, target_sr=DEFAULT_SAMPLE_RATE)
    except Exception:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise HTTPException(status_code=400, detail="Gagal membaca file audio. Pastikan format audio/video valid.")

    norm_wav = job_dir / "original.wav"
    save_wav(norm_wav, stereo, sr=sr, bit_depth=16)
    duration = round(float(stereo.shape[1]) / float(sr), 2)
    peaks = compute_waveform_peaks(stereo, num_bins=512)

    job = JobState(
        job_id=job_id,
        filename=orig_name,
        original_path=str(raw_path),
        normalized_wav_path=str(norm_wav),
        duration=duration,
        sample_rate=sr,
        channels=2,
        waveform_peaks=peaks,
        status="uploaded",
        stage="ready",
        progress=0.0,
        message="Audio dimuat. Klik 'Separate Stems' untuk memisahkan instrumen.",
    )
    with JOBS_LOCK:
        JOBS[job_id] = job
    return job.to_public_dict()


@app.post("/api/demo")
def api_load_demo():
    """Generate a built-in 16-second studio rock/pop demo track for instant testing."""
    job_id = uuid.uuid4().hex[:12]
    job_dir = JOBS_DIR / job_id
    job_dir.mkdir(parents=True, exist_ok=True)
    norm_wav = job_dir / "original.wav"

    meta = generate_demo_track(norm_wav, sr=DEFAULT_SAMPLE_RATE)
    stereo, sr = decode_to_stereo_float32(norm_wav, target_sr=DEFAULT_SAMPLE_RATE)
    peaks = compute_waveform_peaks(stereo, num_bins=512)

    job = JobState(
        job_id=job_id,
        filename="Studio_Demo_Am_120BPM.wav",
        original_path=str(norm_wav),
        normalized_wav_path=str(norm_wav),
        duration=meta["duration"],
        sample_rate=sr,
        channels=2,
        waveform_peaks=peaks,
        status="uploaded",
        stage="ready",
        progress=0.0,
        message="Lagu demo siap. Klik 'Separate Stems' untuk mencoba pemisahan instrumen AI.",
    )
    with JOBS_LOCK:
        JOBS[job_id] = job
    return job.to_public_dict()


@app.post("/api/jobs/{job_id}/separate")
def api_separate(job_id: str, req: SeparateRequest):
    job = _get_job_or_404(job_id)
    if req.model_id not in AVAILABLE_MODELS:
        raise HTTPException(status_code=400, detail=f"Model '{req.model_id}' tidak tersedia.")

    with JOBS_LOCK:
        if job.status in ("queued", "processing"):
            return job.to_public_dict()
        job.status = "processing"
        job.stage = "queued"
        job.progress = 2.0
        job.model_id = req.model_id
        job.error = None
        job.stems = []
        job.message = f"Menyiapkan pemisahan dengan {AVAILABLE_MODELS[req.model_id].name}..."

    def _worker():
        def _progress(stage: str, pct: float, msg: str):
            with JOBS_LOCK:
                job.stage = stage
                job.progress = pct
                job.message = msg

        try:
            job_dir = JOBS_DIR / job.job_id
            result = separate_audio_file(
                input_path=Path(job.normalized_wav_path),
                output_dir=job_dir,
                model_id=req.model_id,
                shifts=req.shifts,
                progress_cb=_progress,
            )
            with JOBS_LOCK:
                job.status = "completed"
                job.stage = "completed"
                job.progress = 100.0
                job.stems = result["stems"]
                job.elapsed_sec = result["elapsed_sec"]
                job.message = f"Selesai ({result['elapsed_sec']}s) — atur slider fader di bawah secara real-time."
        except Exception:
            with JOBS_LOCK:
                job.status = "error"
                job.stage = "error"
                job.error = "separation_failed"
                job.message = "Terjadi kesalahan saat memisahkan audio. Periksa log server untuk detail."

    threading.Thread(target=_worker, daemon=True).start()
    return job.to_public_dict()


@app.get("/api/jobs/{job_id}")
def api_get_job(job_id: str):
    job = _get_job_or_404(job_id)
    return job.to_public_dict()


@app.get("/api/jobs/{job_id}/original.wav")
def api_get_original(job_id: str):
    job = _get_job_or_404(job_id)
    path = _resolve_within(JOBS_DIR / job_id, Path(job.normalized_wav_path))
    if not path.exists():
        raise HTTPException(status_code=404, detail="File audio asli tidak ditemukan.")
    return FileResponse(path, media_type="audio/wav", filename=f"{_safe_stem_slug(job.filename)}_original.wav")


@app.get("/api/jobs/{job_id}/stems/{stem_name}.wav")
def api_get_stem(job_id: str, stem_name: str):
    _get_job_or_404(job_id)
    if not _STEM_NAME_RE.match(stem_name):
        raise HTTPException(status_code=400, detail="Nama stem tidak valid.")
    stems_dir = JOBS_DIR / job_id / "stems"
    stem_path = _resolve_within(stems_dir, stems_dir / f"{stem_name}.wav")
    if not stem_path.exists():
        raise HTTPException(status_code=404, detail="Stem tidak ditemukan.")
    return FileResponse(stem_path, media_type="audio/wav", filename=f"{stem_name}.wav")


@app.post("/api/jobs/{job_id}/render")
def api_render(job_id: str, req: RenderRequest):
    job = _get_job_or_404(job_id)
    if job.status != "completed" or not job.stems:
        raise HTTPException(status_code=400, detail="Pisahkan stem terlebih dahulu sebelum render.")

    job_dir = JOBS_DIR / job_id
    stems_dir = job_dir / "stems"
    exports_dir = job_dir / "exports"
    exports_dir.mkdir(parents=True, exist_ok=True)

    base_stem = _safe_stem_slug(job.filename)

    if req.format == "zip":
        zip_name = f"{base_stem}_{job.model_id}_stems.zip"
        zip_path = _resolve_within(exports_dir, exports_dir / zip_name)
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for s in job.stems:
                s_id = str(s["id"])
                if not _STEM_NAME_RE.match(s_id):
                    continue
                s_path = _resolve_within(stems_dir, stems_dir / f"{s_id}.wav")
                if s_path.exists():
                    zf.write(s_path, arcname=f"{base_stem}_{s_id}.wav")
        return {
            "filename": zip_name,
            "download_url": f"/api/jobs/{job_id}/exports/{zip_name}",
            "size_bytes": zip_path.stat().st_size,
            "peak_dbfs": None,
        }

    # Load all stems into memory for exact studio summing
    stem_arrays = {}
    sr = DEFAULT_SAMPLE_RATE
    for s in job.stems:
        s_id = str(s["id"])
        if not _STEM_NAME_RE.match(s_id):
            continue
        s_path = _resolve_within(stems_dir, stems_dir / f"{s_id}.wav")
        data, file_sr = sf.read(str(s_path), dtype="float32", always_2d=True)
        sr = file_sr
        stem_arrays[s_id] = data.T  # (2, N)

    mixed, peak_dbfs = render_rebalanced_mix(
        stems=stem_arrays,
        gains_db=req.gains_db,
        mutes=req.mutes,
        solos=req.solos,
        master_db=req.master_db,
        limiter=req.limiter,
        normalize=req.normalize,
    )

    stamp = uuid.uuid4().hex[:6]
    if req.format == "wav24":
        out_name = f"{base_stem}_rebalanced_24bit_{stamp}.wav"
        out_path = _resolve_within(exports_dir, exports_dir / out_name)
        save_wav(out_path, mixed, sr=sr, bit_depth=24)
    elif req.format == "mp3":
        tmp_wav = _resolve_within(exports_dir, exports_dir / f"_tmp_{stamp}.wav")
        out_name = f"{base_stem}_rebalanced_320k_{stamp}.mp3"
        out_path = _resolve_within(exports_dir, exports_dir / out_name)
        save_wav(tmp_wav, mixed, sr=sr, bit_depth=16)
        encode_mp3(tmp_wav, out_path, bitrate="320k")
        tmp_wav.unlink(missing_ok=True)
    else:
        out_name = f"{base_stem}_rebalanced_16bit_{stamp}.wav"
        out_path = _resolve_within(exports_dir, exports_dir / out_name)
        save_wav(out_path, mixed, sr=sr, bit_depth=16)

    return {
        "filename": out_name,
        "download_url": f"/api/jobs/{job_id}/exports/{out_name}",
        "size_bytes": out_path.stat().st_size,
        "peak_dbfs": peak_dbfs,
    }


@app.get("/api/jobs/{job_id}/exports/{filename}")
def api_download_export(job_id: str, filename: str):
    _get_job_or_404(job_id)
    if not _EXPORT_NAME_RE.match(filename):
        raise HTTPException(status_code=400, detail="Nama file export tidak valid.")
    exports_dir = JOBS_DIR / job_id / "exports"
    path = _resolve_within(exports_dir, exports_dir / filename)
    if not path.exists():
        raise HTTPException(status_code=404, detail="File hasil render tidak ditemukan.")
    media = "audio/mpeg" if path.suffix == ".mp3" else ("application/zip" if path.suffix == ".zip" else "audio/wav")
    return FileResponse(path, media_type=media, filename=filename)


# Serve frontend static files
if STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
def serve_index():
    index_path = STATIC_DIR / "index.html"
    if not index_path.exists():
        return JSONResponse({"error": "Frontend belum tersedia."}, status_code=404)
    return FileResponse(index_path)
