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
    "mel_roformer_ensemble": ModelSpec(
        id="mel_roformer_ensemble",
        name="Ensemble Studio (Inst V1E + Inst V2)",
        subtitle="Gabungan 2 model Instrumental-first — piano paling solid, stabil & minim efek fals",
        stems=["vocals", "instrumental"],
        rx_labels={
            "vocals": "Vocals",
            "instrumental": "Instrumental (Piano/Music)",
        },
        speed_hint="Best Piano",
    ),
    "mel_roformer_inst_v2": ModelSpec(
        id="mel_roformer_inst_v2",
        name="Mel-Band RoFormer Inst V2 (Unwa)",
        subtitle="Generasi terbaru Instrumental-first — halus di mid-range & piano akustik",
        stems=["vocals", "instrumental"],
        rx_labels={
            "vocals": "Vocals",
            "instrumental": "Instrumental (Piano/Music)",
        },
        speed_hint="Piano Clean V2",
    ),
    "mel_roformer_duality_v2": ModelSpec(
        id="mel_roformer_duality_v2",
        name="Mel-Band RoFormer InstVoc Duality V2",
        subtitle="Memprediksi Vokal & Instrumental bersamaan agar fase lebih natural",
        stems=["vocals", "instrumental"],
        rx_labels={
            "vocals": "Vocals",
            "instrumental": "Instrumental (Piano/Music)",
        },
        speed_hint="Balanced Phase",
    ),
    "mel_roformer_inst": ModelSpec(
        id="mel_roformer_inst",
        name="Mel-Band RoFormer Inst V1E (Piano/Instrumental Pro)",
        subtitle="Instrumental-first skala Mel — menjaga piano & instrumen tetap stabil, minim efek fals/phasing",
        stems=["vocals", "instrumental"],
        rx_labels={
            "vocals": "Vocals",
            "instrumental": "Instrumental (Piano/Music)",
        },
        speed_hint="Piano Clean",
    ),
    "bs_roformer": ModelSpec(
        id="bs_roformer",
        name="BS-RoFormer 1297 (2-Stem Vocal/Piano Pro)",
        subtitle="Pemisahan Vokal vs Instrumental/Piano paling bersih kelas studio (SDR 12.97 dB)",
        stems=["vocals", "instrumental"],
        rx_labels={
            "vocals": "Vocals",
            "instrumental": "Instrumental (Piano/Music)",
        },
        speed_hint="Ultra Clean",
    ),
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
_ROFORMER_CACHE: Dict[str, object] = {}
_MODEL_LOCK = threading.Lock()
_INFERENCE_LOCK = threading.Lock()

ROFORMER_MODEL_FILES: Dict[str, str] = {
    "mel_roformer_inst": "melband_roformer_inst_v1e.ckpt",
    "mel_roformer_inst_v2": "melband_roformer_inst_v2.ckpt",
    "mel_roformer_duality_v2": "melband_roformer_instvox_duality_v2.ckpt",
    "bs_roformer": "model_bs_roformer_ep_317_sdr_12.9755.ckpt",
}

ENSEMBLE_ROFORMER_MODELS: Dict[str, List[str]] = {
    "mel_roformer_ensemble": [
        "melband_roformer_inst_v1e.ckpt",
        "melband_roformer_inst_v2.ckpt",
    ],
}


def get_compute_device() -> str:
    if torch.cuda.is_available():
        return "cuda"
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def get_compute_device_name() -> str:
    if torch.cuda.is_available():
        try:
            return torch.cuda.get_device_name(0)
        except Exception:
            return "NVIDIA CUDA"
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        return "Apple MPS"
    return "CPU"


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


def _run_single_roformer_pass(
    input_path: Path,
    tmp_dir: Path,
    ckpt_name: str,
    overlap: int,
    batch_size: int,
    is_cuda: bool,
    target_samples: int,
    progress_cb: Optional[Callable[[str, float, str], None]],
    pct_start: float,
    pct_end: float,
    label: str,
) -> Dict[str, np.ndarray]:
    """Run one RoFormer checkpoint pass with VRAM-safe single-model caching."""
    import gc
    import shutil
    from audio_separator.separator import Separator
    import audio_separator.separator.architectures.mdxc_separator as mdxc_mod

    models_cache_dir = Path.home() / ".cache" / "stemlab-rx-models"
    models_cache_dir.mkdir(parents=True, exist_ok=True)
    if tmp_dir.exists():
        shutil.rmtree(tmp_dir, ignore_errors=True)
    tmp_dir.mkdir(parents=True, exist_ok=True)

    cache_key = f"{ckpt_name}:ov{overlap}:bs{batch_size}"
    sep = _ROFORMER_CACHE.get(cache_key)
    if sep is None:
        # Evict previous RoFormer model from VRAM before loading a new one (safe for 8 GB GPUs)
        if _ROFORMER_CACHE:
            _ROFORMER_CACHE.clear()
            gc.collect()
            if is_cuda:
                torch.cuda.empty_cache()
        if progress_cb:
            progress_cb(
                "loading_model",
                round(pct_start, 1),
                f"Memuat / mengunduh {label}...",
            )
        sep = Separator(
            model_file_dir=str(models_cache_dir),
            output_dir=str(tmp_dir),
            output_format="WAV",
            use_autocast=is_cuda,
            mdxc_params={
                "segment_size": 256,
                "override_model_segment_size": False,
                "batch_size": batch_size,
                "overlap": overlap,
                "pitch_shift": 0,
            },
        )
        sep.load_model(model_filename=ckpt_name)
        _ROFORMER_CACHE[cache_key] = sep
    else:
        sep.output_dir = str(tmp_dir)

    if progress_cb:
        progress_cb(
            "separating",
            round(pct_start + 2.0, 1),
            f"Memproses {label} ({'CUDA FP16' if is_cuda else 'CPU'}, overlap={overlap})...",
        )

    def _on_frac(frac: float) -> None:
        if progress_cb:
            pct = (pct_start + 2.0) + frac * max(1.0, (pct_end - pct_start - 2.0))
            progress_cb("separating", round(pct, 1), f"{label}... ({int(frac * 100)}%)")

    orig_mdxc_tqdm = getattr(mdxc_mod, "tqdm", None)
    if orig_mdxc_tqdm is not None:
        mdxc_mod.tqdm = lambda *a, **kw: _ProgressTqdm(*a, callback=_on_frac, **kw)
    try:
        out_files = sep.separate(str(input_path))
    finally:
        if orig_mdxc_tqdm is not None:
            mdxc_mod.tqdm = orig_mdxc_tqdm

    mapped: Dict[str, Path] = {}
    unmatched: List[Path] = []
    for f in out_files:
        p = Path(f)
        if not p.is_absolute():
            p = tmp_dir / p
        low = p.name.lower()
        if (
            "(instrumental)" in low
            and "no_instrumental" not in low
            and "no instrumental" not in low
        ) or "(no_vocals)" in low or "(no vocals)" in low:
            mapped["instrumental"] = p
        elif (
            "(vocals)" in low
            or "(vocal)" in low
            or "(no_instrumental)" in low
            or "(no instrumental)" in low
        ):
            mapped["vocals"] = p
        elif "vocal" in low and "no_vocal" not in low and "no vocal" not in low and "instrumental" not in low:
            mapped["vocals"] = p
        else:
            # e.g. "(other)" -> assigned automatically to whichever slot is still missing
            unmatched.append(p)

    for p in unmatched:
        if "instrumental" not in mapped:
            mapped["instrumental"] = p
        elif "vocals" not in mapped:
            mapped["vocals"] = p

    arrays: Dict[str, np.ndarray] = {}
    for stem_name in ("vocals", "instrumental"):
        src_path = mapped.get(stem_name)
        if src_path is None or not src_path.exists():
            raise RuntimeError(f"Output stem '{stem_name}' tidak ditemukan dari {ckpt_name}.")
        stem_audio, _ = decode_to_stereo_float32(src_path, target_sr=DEFAULT_SAMPLE_RATE)
        if stem_audio.shape[1] > target_samples:
            stem_audio = stem_audio[:, :target_samples]
        elif stem_audio.shape[1] < target_samples:
            pad = np.zeros((2, target_samples - stem_audio.shape[1]), dtype=np.float32)
            stem_audio = np.concatenate([stem_audio, pad], axis=1)
        arrays[stem_name] = stem_audio

    shutil.rmtree(tmp_dir, ignore_errors=True)
    return arrays


def _separate_with_roformer(
    input_path: Path,
    output_dir: Path,
    model_id: str,
    shifts: int,
    progress_cb: Optional[Callable[[str, float, str], None]] = None,
) -> Dict[str, object]:
    """Run single or ensemble RoFormer separation on CUDA/CPU."""
    t0 = time.time()
    spec = AVAILABLE_MODELS[model_id]
    device = get_compute_device()

    if progress_cb:
        progress_cb("decoding", 5.0, "Memeriksa durasi & format audio...")

    orig_np, sr = decode_to_stereo_float32(input_path, target_sr=DEFAULT_SAMPLE_RATE)
    duration = float(orig_np.shape[1]) / float(sr)
    target_samples = orig_np.shape[1]

    overlap = 8 if shifts >= 2 else (4 if shifts == 1 else 2)
    is_cuda = device == "cuda"
    batch_size = 4 if is_cuda else 1

    if _INFERENCE_LOCK.locked() and progress_cb:
        progress_cb("queued", 8.0, "Menunggu proses pemisahan sebelumnya selesai...")

    ckpts = ENSEMBLE_ROFORMER_MODELS.get(model_id) or [ROFORMER_MODEL_FILES[model_id]]
    pass_results: List[Dict[str, np.ndarray]] = []

    with _INFERENCE_LOCK:
        total_passes = len(ckpts)
        for idx, ckpt_name in enumerate(ckpts):
            p_start = 10.0 + (idx / total_passes) * 80.0
            p_end = 10.0 + ((idx + 1) / total_passes) * 80.0
            pass_label = (
                f"Ensemble Pass {idx + 1}/{total_passes} ({ckpt_name.replace('.ckpt', '')})"
                if total_passes > 1
                else spec.name
            )
            res = _run_single_roformer_pass(
                input_path=input_path,
                tmp_dir=output_dir / f"_roformer_tmp_{idx}",
                ckpt_name=ckpt_name,
                overlap=overlap,
                batch_size=batch_size,
                is_cuda=is_cuda,
                target_samples=target_samples,
                progress_cb=progress_cb,
                pct_start=p_start,
                pct_end=p_end,
                label=pass_label,
            )
            pass_results.append(res)

    if progress_cb:
        msg = (
            "Menggabungkan Ensemble (V1E + V2) & menyimpan stem WAV..."
            if len(pass_results) > 1
            else "Menyimpan stem WAV & menghitung peak waveform..."
        )
        progress_cb("saving", 92.0, msg)

    stems_dir = output_dir / "stems"
    stems_dir.mkdir(parents=True, exist_ok=True)

    stem_meta = []
    for stem_name in spec.stems:
        if len(pass_results) == 1:
            stem_audio = pass_results[0][stem_name]
        else:
            stem_audio = np.mean([r[stem_name] for r in pass_results], axis=0).astype(np.float32)

        stem_path = stems_dir / f"{stem_name}.wav"
        save_wav(stem_path, stem_audio, sr=DEFAULT_SAMPLE_RATE, bit_depth=16)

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
        "sample_rate": DEFAULT_SAMPLE_RATE,
        "elapsed_sec": elapsed,
        "stems": stem_meta,
    }


def separate_audio_file(
    input_path: Path,
    output_dir: Path,
    model_id: str = "htdemucs",
    shifts: int = 1,
    progress_cb: Optional[Callable[[str, float, str], None]] = None,
) -> Dict[str, object]:
    """Run stem separation (RoFormer Ensemble/Single or Demucs) and save each stem WAV inside output_dir."""
    if model_id in ROFORMER_MODEL_FILES or model_id in ENSEMBLE_ROFORMER_MODELS:
        return _separate_with_roformer(
            input_path=input_path,
            output_dir=output_dir,
            model_id=model_id,
            shifts=shifts,
            progress_cb=progress_cb,
        )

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
