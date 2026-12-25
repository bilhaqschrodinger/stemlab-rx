"""Demucs HTDemucs stem separation engine with model caching and live progress reporting."""

from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Dict, List, Optional

import numpy as np
import torch

from backend.audio_utils import DEFAULT_SAMPLE_RATE, compute_waveform_peaks, decode_to_stereo_float32, save_wav

# Optimize PyTorch CPU threading for smooth multi-core separation
_CPU_COUNT = os.cpu_count() or 4
torch.set_num_threads(max(1, min(8, _CPU_COUNT)))


@dataclass(frozen=True)
class ModelSpec:
    id: str
    name: str
    subtitle: str
    stems: List[str]
    rx_labels: Dict[str, str]
    speed_hint: str


AVAILABLE_MODELS: Dict[str, ModelSpec] = {
    "htdemucs": ModelSpec(
        id="htdemucs",
        name="HTDemucs (4-Stem RX Mode)",
        subtitle="Vocals, Bass, Percussion, Other — seimbang cepat & bersih seperti iZotope RX",
        stems=["vocals", "bass", "drums", "other"],
        rx_labels={
            "vocals": "Vocals",
            "bass": "Bass",
            "drums": "Percussion",
            "other": "Other (Guitar/Keys)",
        },
        speed_hint="Fast",
    ),
    "htdemucs_6s": ModelSpec(
        id="htdemucs_6s",
        name="HTDemucs 6s (6-Stem Pro)",
        subtitle="Memisahkan Guitar & Piano secara khusus selain Vocals, Bass, Drums, Other",
        stems=["vocals", "bass", "drums", "guitar", "piano", "other"],
        rx_labels={
            "vocals": "Vocals",
            "bass": "Bass",
            "drums": "Percussion",
            "guitar": "Guitar",
            "piano": "Piano",
            "other": "Other",
        },
        speed_hint="Medium",
    ),
    "htdemucs_ft": ModelSpec(
        id="htdemucs_ft",
        name="HTDemucs Fine-Tuned (4-Stem Studio HQ)",
        subtitle="Ensemble 4 model fine-tuned — pemisahan paling bersih (lebih lambat di CPU)",
        stems=["vocals", "bass", "drums", "other"],
        rx_labels={
            "vocals": "Vocals",
            "bass": "Bass",
            "drums": "Percussion",
            "other": "Other (Guitar/Keys)",
        },
        speed_hint="HQ / Slower",
    ),
}

_MODEL_CACHE: Dict[str, object] = {}
_MODEL_LOCK = threading.Lock()
_INFERENCE_LOCK = threading.Lock()


def get_compute_device() -> str:
    if torch.cuda.is_available():
        return "cuda"
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def get_cached_model(model_id: str, progress_cb: Optional[Callable[[str, float, str], None]] = None):
    if model_id not in AVAILABLE_MODELS:
        raise ValueError(f"Unsupported model: {model_id}")

    with _MODEL_LOCK:
        if model_id in _MODEL_CACHE:
            return _MODEL_CACHE[model_id]

        if progress_cb:
            progress_cb("loading_model", 10.0, f"Memuat / mengunduh model AI {model_id} (pertama kali ~85 MB)...")

        from demucs.pretrained import get_model

        model = get_model(model_id)
        device = get_compute_device()
        model.to(device)
        model.eval()
        _MODEL_CACHE[model_id] = model
        return model


class _ProgressTqdm:
    """Drop-in minimal tqdm replacement to capture Demucs segment progress."""

    def __init__(self, iterable=None, total=None, callback=None, **kwargs):
        self._iterable = iterable
        self.total = total if total is not None else (len(iterable) if iterable is not None else 100)
        self.n = 0
        self._callback = callback

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        return False

    def __iter__(self):
        if self._iterable is None:
            return
        for item in self._iterable:
            yield item
            self.update(1)

    def update(self, n=1):
        self.n += n
        if self._callback and self.total:
            frac = min(1.0, max(0.0, float(self.n) / float(self.total)))
            self._callback(frac)

    def set_description(self, *args, **kwargs):
        pass

    def close(self):
        pass


def separate_audio_file(
    input_path: Path,
    output_dir: Path,
    model_id: str = "htdemucs",
    shifts: int = 1,
    progress_cb: Optional[Callable[[str, float, str], None]] = None,
) -> Dict[str, object]:
    """Run Demucs separation on input_path and save each stem WAV inside output_dir."""
    t0 = time.time()
    spec = AVAILABLE_MODELS.get(model_id)
    if spec is None:
        raise ValueError(f"Model tidak dikenali: {model_id}")

    if progress_cb:
        progress_cb("decoding", 5.0, "Mendekode audio stereo 44.1 kHz...")

    audio_np, sr = decode_to_stereo_float32(input_path, target_sr=DEFAULT_SAMPLE_RATE)
    duration = float(audio_np.shape[1]) / float(sr)

    model = get_cached_model(model_id, progress_cb=progress_cb)
    device = get_compute_device()

    if progress_cb:
        progress_cb("separating", 22.0, f"Memisahkan {len(spec.stems)} stem dengan {spec.name} ({device.upper()})...")

    # Normalize input before inference (standard Demucs pipeline)
    wav = torch.from_numpy(audio_np).to(torch.float32)  # (2, N)
    ref = wav.mean(0)
    ref_mean = ref.mean()
    ref_std = ref.std() + 1e-8
    wav_norm = (wav - ref_mean) / ref_std
    mix_tensor = wav_norm.unsqueeze(0).to(device)  # (1, 2, N)

    import demucs.apply as demucs_apply

    def _on_chunk_frac(frac: float) -> None:
        if progress_cb:
            pct = 22.0 + frac * 68.0
            progress_cb(
                "separating",
                round(pct, 1),
                f"Memproses jaringan neural {model_id}... ({int(frac * 100)}%)",
            )

    with _INFERENCE_LOCK:
        orig_tqdm = getattr(demucs_apply, "tqdm", None)
        if orig_tqdm is not None:
            # Patch demucs.apply.tqdm module/callable safely for live chunk progress
            class _TqdmProxy:
                @staticmethod
                def tqdm(*args, **kwargs):
                    return _ProgressTqdm(*args, callback=_on_chunk_frac, **kwargs)

                def __call__(self, *args, **kwargs):
                    return _ProgressTqdm(*args, callback=_on_chunk_frac, **kwargs)

            demucs_apply.tqdm = _TqdmProxy()
        try:
            with torch.no_grad():
                sources = demucs_apply.apply_model(
                    model,
                    mix_tensor,
                    shifts=max(0, int(shifts)),
                    split=True,
                    overlap=0.25,
                    progress=True,
                    device=device,
                )[0]  # (num_stems, 2, N)
        finally:
            if orig_tqdm is not None:
                demucs_apply.tqdm = orig_tqdm

    # Denormalize back to original scale
    sources = sources.cpu() * ref_std + ref_mean
    sources_np = sources.numpy()  # (S, 2, N)
    model_sources: List[str] = list(model.sources)

    if progress_cb:
        progress_cb("saving", 92.0, "Menyimpan file stem WAV & menghitung peak waveform...")

    stems_dir = output_dir / "stems"
    stems_dir.mkdir(parents=True, exist_ok=True)

    stem_meta = []
    # Order stems in studio RX order: vocals, bass, drums, guitar, piano, other
    preferred_order = [s for s in spec.stems if s in model_sources] + [
        s for s in model_sources if s not in spec.stems
    ]

    for stem_name in preferred_order:
        idx = model_sources.index(stem_name)
        stem_audio = sources_np[idx]  # (2, N)
        stem_path = stems_dir / f"{stem_name}.wav"
        save_wav(stem_path, stem_audio, sr=sr, bit_depth=16)

        rms = float(np.sqrt(np.mean(stem_audio ** 2)))
        rms_db = round(20.0 * float(np.log10(rms + 1e-7)), 1)
        peaks = compute_waveform_peaks(stem_audio, num_bins=240)
        stem_meta.append(
            {
                "id": stem_name,
                "label": spec.rx_labels.get(stem_name, stem_name.title()),
                "rms_db": rms_db,
                "peaks": peaks,
            }
        )

    elapsed = round(time.time() - t0, 2)
    if progress_cb:
        progress_cb("completed", 100.0, f"Selesai memisahkan {len(stem_meta)} stem dalam {elapsed} detik.")

    return {
        "model_id": model_id,
        "duration": round(duration, 2),
        "sample_rate": sr,
        "elapsed_sec": elapsed,
        "stems": stem_meta,
    }
