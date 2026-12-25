# StemLab RX — Music Rebalance Studio

Aplikasi web lokal open-source yang mereplikasi fitur **Music Rebalance** dari **iZotope RX** menggunakan model AI **HTDemucs** (4-stem & 6-stem). Berjalan 100% lokal di komputer Anda tanpa upload ke server pihak ketiga.

## Fitur Utama
- **Pemisahan AI Multi-Stem (HTDemucs)**:
  - **HTDemucs (4-Stem RX Mode)**: `Vocals`, `Bass`, `Percussion`, `Other (Guitar/Keys)`
  - **HTDemucs 6s (6-Stem Pro)**: `Vocals`, `Bass`, `Percussion`, **`Guitar`**, **`Piano`**, `Other`
  - **HTDemucs Fine-Tuned (4-Stem Studio HQ)**: ensemble kualitas tertinggi
- **Spectrogram + Waveform Interaktif**: Mode *Spectrogram + Wave*, *Spectrogram*, dan *Waveform* dengan *scrubbing*, **A-B Loop**, dan **Stereo Output Peak Meter**.
- **Real-Time Music Rebalance Console**:
  - Fader vertikal presisi (`-∞ dB` hingga `+12 dB`) dengan *preview* real-time via Web Audio API.
  - **Mute (`M`)**, **Solo (`S`)**, **Soft Limiter**, **A/B Compare (`Original` vs `Rebalanced`)**, dan preset cepat (*Remove Guitar*, *Karaoke*, *Drumless*, *Bassless*, *Vocals Only*).
- **Render & Export**: Export ke **WAV 16-bit**, **WAV 24-bit**, **MP3 320 kbps**, atau paket **ZIP semua stem**.

## Prasyarat
- **Python 3.10 – 3.12**
- **FFmpeg** (terpasang di `PATH`):
  - **Windows**: `winget install Gyan.FFmpeg`
  - **macOS**: `brew install ffmpeg`
  - **Ubuntu / Debian**: `sudo apt-get install ffmpeg libsndfile1`

## Cara Menjalankan di Laptop / PC

### 1. Clone Repository
```bash
git clone https://github.com/bilhaqschrodinger/stemlab-rx.git
cd stemlab-rx
```

### 2. Jalankan (Otomatis Buat Virtual Env & Install Dependensi)

**macOS / Linux:**
```bash
chmod +x run.sh
./run.sh
```

**Windows (CMD / PowerShell):**
```bat
run.bat
```

Lalu buka **`http://127.0.0.1:8000`** di browser Anda.

> **Tip Percepatan GPU (Opsional):** Jika laptop/PC memiliki GPU NVIDIA (CUDA), install PyTorch versi CUDA di dalam `.venv` agar pemisahan 1 lagu penuh hanya memakan waktu ~10–25 detik. Pada Apple Silicon (M1/M2/M3/M4), akselerasi MPS aktif otomatis.

## Keamanan & Privasi
- **Localhost-only by default**: Server mengikat ke `127.0.0.1:8000` sehingga perangkat lain di jaringan Wi-Fi/LAN tidak dapat mengaksesnya.
- **CORS & Security Headers**: CORS dibatasi hanya untuk origin `localhost` / `127.0.0.1`, dilengkapi header `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, dan `Referrer-Policy: no-referrer`.
- **Proteksi Upload & Path Traversal**: Validasi regex ketat pada session ID, stem, dan nama file; sanitasi path (`is_relative_to`); batas ukuran file 150 MB dan durasi maksimal 30 menit; serta eksekusi `ffmpeg` aman dari flag injection (`-nostdin` + resolved path).
- **100% Lokal**: Semua file audio yang diunggah hanya diproses di folder lokal `workspace_jobs/` (diabaikan oleh `.gitignore`).

## Lisensi
MIT
