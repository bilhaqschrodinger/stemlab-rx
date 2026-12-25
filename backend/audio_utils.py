"""Audio I/O, ffmpeg conversion, mixing, soft-limiting, and studio demo track synthesis."""

from __future__ import annotations

import math
import subprocess
from pathlib import Path
from typing import Dict, List, Tuple

import numpy as np
import soundfile as sf
from scipy import signal

DEFAULT_SAMPLE_RATE = 44100
MAX_DURATION_SEC = 1800  # 30-minute safety cap against decompression bombs


def decode_to_stereo_float32(input_path: Path, target_sr: int = DEFAULT_SAMPLE_RATE) -> Tuple[np.ndarray, int]:
    """Decode any audio/video file supported by ffmpeg into float32 array of shape (2, N)."""
    resolved = str(input_path.resolve())
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-v", "error",
        "-t", str(MAX_DURATION_SEC),
        "-i", resolved,
        "-f", "f32le",
        "-acodec", "pcm_f32le",
        "-ac", "2",
        "-ar", str(target_sr),
        "pipe:1",
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False, timeout=180)
    if proc.returncode != 0 or not proc.stdout:
        raise RuntimeError("Failed to decode audio via ffmpeg (unsupported or corrupted file).")

    raw = np.frombuffer(proc.stdout, dtype=np.float32)
    frames = raw.size // 2
    if frames == 0:
        raise RuntimeError("Decoded audio contains zero samples.")
    stereo = raw[: frames * 2].reshape(frames, 2).T.copy()  # shape: (2, N)
    return stereo, target_sr


def save_wav(output_path: Path, audio_stereo: np.ndarray, sr: int = DEFAULT_SAMPLE_RATE, bit_depth: int = 16) -> None:
    """Save (2, N) float32 audio array as stereo WAV (16-bit or 24-bit PCM)."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    if audio_stereo.ndim == 1:
        audio_stereo = np.stack([audio_stereo, audio_stereo], axis=0)
    data = np.clip(audio_stereo.T, -1.0, 1.0)  # (N, 2)
    subtype = "PCM_24" if bit_depth == 24 else "PCM_16"
    sf.write(str(output_path), data, sr, subtype=subtype)


def encode_mp3(wav_path: Path, mp3_path: Path, bitrate: str = "320k") -> None:
    """Encode a WAV file to high-bitrate MP3 using ffmpeg."""
    mp3_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-y",
        "-v", "error",
        "-i", str(wav_path.resolve()),
        "-codec:a", "libmp3lame",
        "-b:a", bitrate,
        str(mp3_path.resolve()),
    ]
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False, timeout=180)
    if proc.returncode != 0:
        raise RuntimeError("MP3 encoding failed.")


def compute_waveform_peaks(audio_stereo: np.ndarray, num_bins: int = 512) -> List[float]:
    """Compute normalized peak envelope for quick waveform preview."""
    mono = np.mean(np.abs(audio_stereo), axis=0)
    n = mono.shape[0]
    if n == 0:
        return [0.0] * num_bins
    step = max(1, n // num_bins)
    trimmed = mono[: step * min(num_bins, n // step)]
    if trimmed.size == 0:
        return [float(np.max(mono))]
    blocks = trimmed.reshape(-1, step)
    peaks = np.max(blocks, axis=1)
    max_val = float(np.max(peaks)) or 1.0
    return [round(float(p / max_val), 4) for p in peaks]


def db_to_linear(db: float) -> float:
    """Convert decibels to linear gain, treating <= -59.5 dB as complete silence (-inf)."""
    if db <= -59.5:
        return 0.0
    return float(10.0 ** (db / 20.0))


def soft_limit(audio: np.ndarray, threshold: float = 0.92, ceiling: float = 0.985) -> np.ndarray:
    """Apply transparent soft-knee limiting above threshold to prevent harsh digital clipping."""
    abs_a = np.abs(audio)
    over = abs_a > threshold
    if not np.any(over):
        return audio
    out = audio.copy()
    headroom = ceiling - threshold
    excess = (abs_a[over] - threshold) / headroom
    compressed = threshold + headroom * np.tanh(excess)
    out[over] = np.sign(audio[over]) * compressed
    return np.clip(out, -ceiling, ceiling)


def render_rebalanced_mix(
    stems: Dict[str, np.ndarray],
    gains_db: Dict[str, float],
    mutes: Dict[str, bool],
    solos: Dict[str, bool],
    master_db: float = 0.0,
    limiter: bool = True,
    normalize: bool = False,
) -> Tuple[np.ndarray, float]:
    """Mix stems using studio dB faders, Mute/Solo logic, master gain, and optional limiter.

    Returns (mixed_stereo, peak_dbfs).
    """
    if not stems:
        raise ValueError("No stems provided for rendering.")

    first = next(iter(stems.values()))
    mix = np.zeros_like(first, dtype=np.float32)

    any_solo = any(bool(solos.get(name, False)) for name in stems)

    for name, audio in stems.items():
        if any_solo:
            if not solos.get(name, False):
                continue
        else:
            if mutes.get(name, False):
                continue

        gain = db_to_linear(float(gains_db.get(name, 0.0)))
        if gain > 0.0:
            mix += audio.astype(np.float32) * gain

    master_gain = db_to_linear(master_db)
    mix *= master_gain

    if normalize:
        peak = float(np.max(np.abs(mix)))
        if peak > 1e-6:
            mix = mix * (0.95 / peak)

    if limiter:
        mix = soft_limit(mix)
    else:
        mix = np.clip(mix, -1.0, 1.0)

    peak_lin = float(np.max(np.abs(mix)))
    peak_dbfs = 20.0 * math.log10(peak_lin) if peak_lin > 1e-7 else -120.0
    return mix, round(peak_dbfs, 2)


def _butter_bandpass(data: np.ndarray, lowcut: float, highcut: float, sr: int, order: int = 2) -> np.ndarray:
    nyq = 0.5 * sr
    low = max(0.001, min(0.99, lowcut / nyq))
    high = max(low + 0.001, min(0.999, highcut / nyq))
    b, a = signal.butter(order, [low, high], btype="band")
    return signal.lfilter(b, a, data).astype(np.float32)


def _karplus_strong_note(freq: float, duration: float, sr: int, brightness: float = 0.994) -> np.ndarray:
    """Synthesize a plucked acoustic/electric guitar string note via Karplus-Strong."""
    n_samples = int(duration * sr)
    period = max(2, int(round(sr / freq)))
    rng = np.random.default_rng(int(freq * 100))
    buf = rng.uniform(-1.0, 1.0, period).astype(np.float32)
    # Warm the initial pluck excitation
    buf = np.convolve(buf, [0.25, 0.5, 0.25], mode="same").astype(np.float32)

    out = np.zeros(n_samples, dtype=np.float32)
    out[:period] = buf
    for i in range(period, n_samples):
        out[i] = brightness * 0.5 * (out[i - period] + out[i - period + 1])

    # Quick fade-out at end of note
    fade = min(int(0.04 * sr), n_samples // 4)
    if fade > 0:
        out[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)
    return out


def generate_demo_track(output_wav_path: Path, sr: int = DEFAULT_SAMPLE_RATE) -> Dict[str, float]:
    """Generate a 16-second stereo pop-rock studio demo (120 BPM, Am-F-C-G) with drums, bass, guitar, and vocal-formant lead."""
    bpm = 120.0
    beat_sec = 60.0 / bpm  # 0.5s
    total_beats = 32       # 8 bars = 16.0s
    total_sec = total_beats * beat_sec
    n_total = int(total_sec * sr)
    t_all = np.arange(n_total, dtype=np.float32) / sr

    rng = np.random.default_rng(42)

    drums_l = np.zeros(n_total, dtype=np.float32)
    drums_r = np.zeros(n_total, dtype=np.float32)
    bass_mono = np.zeros(n_total, dtype=np.float32)
    guitar_l = np.zeros(n_total, dtype=np.float32)
    guitar_r = np.zeros(n_total, dtype=np.float32)
    vocal_mono = np.zeros(n_total, dtype=np.float32)

    # --- 1. DRUMS (Kick on 1, 3, +2.5; Snare on 2, 4; Hi-hat on 8ths) ---
    kick_len = int(0.28 * sr)
    tk = np.arange(kick_len, dtype=np.float32) / sr
    kick_freq = 48.0 + 130.0 * np.exp(-tk * 32.0)
    kick_phase = 2.0 * np.pi * np.cumsum(kick_freq) / sr
    kick = (np.sin(kick_phase) * np.exp(-tk * 11.0) + 0.35 * np.sin(2 * np.pi * 1600 * tk) * np.exp(-tk * 90.0)) * 0.85

    snare_len = int(0.22 * sr)
    ts = np.arange(snare_len, dtype=np.float32) / sr
    snare_noise = _butter_bandpass(rng.uniform(-1, 1, snare_len).astype(np.float32), 900, 7500, sr)
    snare_body = np.sin(2 * np.pi * 195.0 * ts) * np.exp(-ts * 22.0)
    snare = (snare_noise * np.exp(-ts * 18.0) * 0.7 + snare_body * 0.55) * 0.75

    hh_len = int(0.065 * sr)
    th = np.arange(hh_len, dtype=np.float32) / sr
    hh = _butter_bandpass(rng.uniform(-1, 1, hh_len).astype(np.float32), 6500, 14500, sr) * np.exp(-th * 55.0) * 0.32

    for bar in range(8):
        bar_start = bar * 4.0 * beat_sec
        for b in [0.0, 2.0, 2.5]:
            idx = int((bar_start + b * beat_sec) * sr)
            end = min(n_total, idx + kick_len)
            drums_l[idx:end] += kick[: end - idx]
            drums_r[idx:end] += kick[: end - idx]
        for b in [1.0, 3.0]:
            idx = int((bar_start + b * beat_sec) * sr)
            end = min(n_total, idx + snare_len)
            drums_l[idx:end] += snare[: end - idx] * 0.96
            drums_r[idx:end] += snare[: end - idx] * 1.04
        for eighth in range(8):
            idx = int((bar_start + eighth * 0.5 * beat_sec) * sr)
            accent = 1.0 if eighth % 2 == 0 else 0.58
            end = min(n_total, idx + hh_len)
            drums_l[idx:end] += hh[: end - idx] * accent * 0.85
            drums_r[idx:end] += hh[: end - idx] * accent * 1.15

    # --- 2. BASS (Am - F - C - G repeated twice) ---
    bass_roots = [55.0, 87.31, 65.41, 98.0] * 2  # A1, F2, C2, G2
    for bar, root in enumerate(bass_roots):
        bar_start = bar * 4.0 * beat_sec
        pattern = [(0.0, 0.9, root), (1.0, 0.9, root), (2.0, 0.9, root * 1.5), (3.0, 0.45, root * 2.0), (3.5, 0.45, root)]
        for offset, dur_beats, freq in pattern:
            idx = int((bar_start + offset * beat_sec) * sr)
            n_len = int(dur_beats * beat_sec * sr)
            end = min(n_total, idx + n_len)
            tn = np.arange(end - idx, dtype=np.float32) / sr
            env = (1.0 - np.exp(-tn * 80.0)) * np.exp(-tn * 2.8)
            wave = (
                0.70 * np.sin(2 * np.pi * freq * tn)
                + 0.25 * np.sin(2 * np.pi * 2 * freq * tn)
                + 0.08 * np.sin(2 * np.pi * 3 * freq * tn)
            ) * env * 0.52
            bass_mono[idx:end] += wave

    # --- 3. ELECTRIC / ACOUSTIC GUITAR CHORDS + ARPEGGIO ---
    chords = [
        [220.00, 261.63, 329.63, 440.00],  # Am
        [174.61, 220.00, 261.63, 349.23],  # F
        [261.63, 329.63, 392.00, 523.25],  # C
        [196.00, 246.94, 293.66, 392.00],  # G
    ] * 2
    for bar, chord in enumerate(chords):
        bar_start = bar * 4.0 * beat_sec
        # Strummed chords on beat 0 and beat 2.5
        for strum_beat in [0.0, 1.5, 2.5]:
            for s_idx, freq in enumerate(chord):
                start_sec = bar_start + strum_beat * beat_sec + s_idx * 0.018
                idx = int(start_sec * sr)
                note = _karplus_strong_note(freq, 1.15, sr, brightness=0.995) * 0.22
                end = min(n_total, idx + note.size)
                # Subtle stereo spread across strings
                pan = 0.3 + 0.4 * (s_idx / max(1, len(chord) - 1))
                guitar_l[idx:end] += note[: end - idx] * (1.0 - pan * 0.5)
                guitar_r[idx:end] += note[: end - idx] * (0.5 + pan * 0.5)

        # Bright lead guitar arpeggio on upper register
        arp_notes = [chord[2] * 2, chord[3], chord[1] * 2, chord[3]]
        for a_i, freq in enumerate(arp_notes):
            idx = int((bar_start + (a_i + 0.5) * beat_sec) * sr)
            note = _karplus_strong_note(freq, 0.48, sr, brightness=0.996) * 0.16
            end = min(n_total, idx + note.size)
            guitar_l[idx:end] += note[: end - idx] * 0.55
            guitar_r[idx:end] += note[: end - idx] * 0.95

    # Gentle warm overdrive on guitar
    guitar_l = np.tanh(guitar_l * 1.45) * 0.65
    guitar_r = np.tanh(guitar_r * 1.45) * 0.65

    # --- 4. VOCAL-FORMANT MELODY LEAD (sung vibrato + vowel formants) ---
    melody = [
        # Bar 1-2 (Am -> F)
        (0.5, 1.0, 440.00, (700, 1200, 2600)),
        (1.5, 1.0, 523.25, (500, 1800, 2500)),
        (2.5, 1.4, 493.88, (700, 1200, 2600)),
        (4.5, 1.0, 440.00, (450, 900, 2400)),
        (5.5, 1.0, 392.00, (550, 1750, 2500)),
        (6.5, 1.4, 349.23, (700, 1200, 2600)),
        # Bar 3-4 (C -> G)
        (8.5, 1.0, 392.00, (700, 1200, 2600)),
        (9.5, 1.0, 523.25, (450, 1900, 2600)),
        (10.5, 1.4, 587.33, (700, 1200, 2600)),
        (12.5, 1.0, 523.25, (550, 1750, 2500)),
        (13.5, 1.0, 493.88, (450, 900, 2400)),
        (14.5, 1.4, 392.00, (700, 1200, 2600)),
        # Bar 5-8 (Chorus lift)
        (16.5, 1.2, 523.25, (700, 1200, 2600)),
        (18.0, 0.8, 587.33, (500, 1850, 2600)),
        (19.0, 1.0, 659.25, (700, 1200, 2600)),
        (20.5, 1.5, 587.33, (450, 1000, 2500)),
        (22.5, 1.4, 523.25, (700, 1200, 2600)),
        (24.5, 1.2, 587.33, (550, 1750, 2500)),
        (26.0, 1.5, 523.25, (700, 1200, 2600)),
        (28.5, 1.2, 493.88, (450, 900, 2400)),
        (30.0, 1.8, 440.00, (700, 1200, 2600)),
    ]
    for start_b, dur_b, freq, formants in melody:
        idx = int(start_b * beat_sec * sr)
        n_len = int(dur_b * beat_sec * sr)
        end = min(n_total, idx + n_len)
        tn = np.arange(end - idx, dtype=np.float32) / sr
        vib = 1.0 + 0.012 * np.sin(2 * np.pi * 5.4 * tn) * np.clip(tn / 0.18, 0.0, 1.0)
        phase = 2.0 * np.pi * np.cumsum(freq * vib) / sr
        # Glottal-like sawtooth excitation (band-limited harmonics)
        exc = np.zeros_like(tn)
        for h in range(1, 14):
            if freq * h < 7500:
                exc += (1.0 / (h ** 0.85)) * np.sin(h * phase)
        # Apply 3 vocal formant resonators
        voiced = (
            0.55 * _butter_bandpass(exc, formants[0] * 0.82, formants[0] * 1.18, sr)
            + 0.35 * _butter_bandpass(exc, formants[1] * 0.85, formants[1] * 1.15, sr)
            + 0.18 * _butter_bandpass(exc, formants[2] * 0.88, formants[2] * 1.12, sr)
        )
        atk = np.clip(tn / 0.055, 0.0, 1.0)
        rel = np.clip((tn[-1] - tn) / 0.09, 0.0, 1.0) if tn.size > 1 else 1.0
        vocal_mono[idx:end] += voiced * atk * rel * 0.62

    # Combine full stereo master mix
    left = drums_l * 0.72 + bass_mono * 0.68 + guitar_l * 0.64 + vocal_mono * 0.78
    right = drums_r * 0.72 + bass_mono * 0.68 + guitar_r * 0.64 + vocal_mono * 0.78

    # Gentle stereo room slapback on vocals/guitar
    delay_samples = int(0.032 * sr)
    left[delay_samples:] += vocal_mono[:-delay_samples] * 0.08
    right[delay_samples:] += vocal_mono[:-delay_samples] * 0.06

    stereo = np.stack([left, right], axis=0)
    peak = float(np.max(np.abs(stereo))) or 1.0
    stereo = (stereo / peak) * 0.88

    save_wav(output_wav_path, stereo, sr=sr, bit_depth=16)
    return {"duration": round(total_sec, 2), "sample_rate": sr, "channels": 2}
