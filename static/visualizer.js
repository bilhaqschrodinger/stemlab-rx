/**
 * High-DPI Studio Spectrogram + Waveform Canvas & Stereo Peak Meter renderer.
 * Renders an authentic iZotope RX-inspired thermal spectrogram (log frequency scale)
 * with overlaid stereo waveform, playhead scrubbing, and A-B loop region.
 */

// Fast in-place radix-2 Cooley-Tukey FFT for client-side STFT spectrogram
function fftRadix2(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nextRe;
      }
    }
  }
}

// Curated studio thermal color map (deep obsidian -> warm burnt amber -> bright gold -> white-hot)
function buildStudioPalette() {
  const lut = new Uint8ClampedArray(256 * 3);
  const stops = [
    [0.0, 12, 15, 20],
    [0.2, 22, 34, 48],
    [0.42, 42, 76, 98],
    [0.62, 168, 92, 32],
    [0.82, 240, 162, 38],
    [1.0, 255, 242, 198],
  ];
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k++) {
      if (t >= stops[k][0] && t <= stops[k + 1][0]) {
        s0 = stops[k];
        s1 = stops[k + 1];
        break;
      }
    }
    const f = s1[0] > s0[0] ? (t - s0[0]) / (s1[0] - s0[0]) : 0;
    lut[i * 3] = Math.round(s0[1] + (s1[1] - s0[1]) * f);
    lut[i * 3 + 1] = Math.round(s0[2] + (s1[2] - s0[2]) * f);
    lut[i * 3 + 2] = Math.round(s0[3] + (s1[3] - s0[3]) * f);
  }
  return lut;
}

const PALETTE = buildStudioPalette();

export class SpectralVisualizer {
  constructor(canvas, onSeek) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onSeek = onSeek;

    this.viewMode = "combined"; // combined | spectrogram | waveform
    this.audioBuffer = null;
    this.duration = 0;
    this.currentTime = 0;
    this.loopEnabled = false;
    this.loopStart = 0;
    this.loopEnd = 0;

    // Offscreen pre-rendered spectrogram & waveform cache for 60fps playhead
    this._specCanvas = document.createElement("canvas");
    this._wavePeaksMin = null;
    this._wavePeaksMax = null;
    this._isDragging = false;

    this._bindPointer();
    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(canvas.parentElement);
    this.resize();
  }

  _bindPointer() {
    const getSecFromEvent = (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
      return (x / Math.max(1, rect.width)) * this.duration;
    };

    this.canvas.addEventListener("pointerdown", (e) => {
      if (!this.duration) return;
      this._isDragging = true;
      this.canvas.setPointerCapture(e.pointerId);
      const sec = getSecFromEvent(e);
      if (this.onSeek) this.onSeek(sec);
    });

    this.canvas.addEventListener("pointermove", (e) => {
      if (!this._isDragging || !this.duration) return;
      const sec = getSecFromEvent(e);
      if (this.onSeek) this.onSeek(sec);
    });

    const endDrag = () => {
      this._isDragging = false;
    };
    this.canvas.addEventListener("pointerup", endDrag);
    this.canvas.addEventListener("pointercancel", endDrag);
  }

  resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(300, Math.floor(parent.clientWidth));
    const h = Math.max(180, Math.floor(parent.clientHeight));
    this.canvas.width = Math.floor(w * dpr);
    this.canvas.height = Math.floor(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.width = w;
    this.height = h;
    this.render();
  }

  setViewMode(mode) {
    this.viewMode = mode;
    this.render();
  }

  setAudioBuffer(audioBuffer) {
    this.audioBuffer = audioBuffer;
    this.duration = audioBuffer ? audioBuffer.duration : 0;
    if (audioBuffer) {
      this._computeWaveformCache(audioBuffer);
      this._computeSpectrogramBitmap(audioBuffer);
    } else {
      this._wavePeaksMin = null;
      this._wavePeaksMax = null;
    }
    this.render();
  }

  _computeWaveformCache(audioBuffer) {
    const bins = 900;
    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : ch0;
    const len = ch0.length;
    const step = Math.max(1, Math.floor(len / bins));
    const mins = new Float32Array(bins);
    const maxs = new Float32Array(bins);

    for (let i = 0; i < bins; i++) {
      const start = i * step;
      const end = Math.min(len, start + step);
      let lo = 1.0;
      let hi = -1.0;
      const stride = Math.max(1, Math.floor((end - start) / 64));
      for (let j = start; j < end; j += stride) {
        const v = 0.5 * (ch0[j] + ch1[j]);
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      mins[i] = lo;
      maxs[i] = hi;
    }
    this._wavePeaksMin = mins;
    this._wavePeaksMax = maxs;
  }

  _computeSpectrogramBitmap(audioBuffer) {
    const fftSize = 1024;
    const halfBins = fftSize >> 1;
    const cols = 420;
    const rows = 180;
    const sr = audioBuffer.sampleRate;

    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : ch0;
    const totalSamples = ch0.length;

    // Precompute Hann window
    const hann = new Float32Array(fftSize);
    for (let i = 0; i < fftSize; i++) {
      hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
    }

    // Logarithmic frequency mapping (40 Hz to Nyquist)
    const minFreq = 40;
    const maxFreq = Math.min(18000, sr * 0.5);
    const logMin = Math.log(minFreq);
    const logMax = Math.log(maxFreq);
    const rowBinMap = new Int32Array(rows);
    for (let y = 0; y < rows; y++) {
      const normY = 1 - y / (rows - 1); // top = high freq, bottom = low freq
      const freq = Math.exp(logMin + normY * (logMax - logMin));
      const bin = Math.round((freq / (sr * 0.5)) * (halfBins - 1));
      rowBinMap[y] = Math.max(1, Math.min(halfBins - 1, bin));
    }

    this._specCanvas.width = cols;
    this._specCanvas.height = rows;
    const sCtx = this._specCanvas.getContext("2d");
    const imgData = sCtx.createImageData(cols, rows);
    const pixels = imgData.data;

    const re = new Float32Array(fftSize);
    const im = new Float32Array(fftSize);
    const magDb = new Float32Array(halfBins);

    for (let x = 0; x < cols; x++) {
      const center = Math.floor((x / cols) * Math.max(0, totalSamples - fftSize));
      for (let i = 0; i < fftSize; i++) {
        const idx = center + i;
        const s = idx < totalSamples ? 0.5 * (ch0[idx] + ch1[idx]) : 0;
        re[i] = s * hann[i];
        im[i] = 0;
      }
      fftRadix2(re, im);

      for (let b = 0; b < halfBins; b++) {
        const mag = Math.sqrt(re[b] * re[b] + im[b] * im[b]) / (fftSize * 0.5);
        magDb[b] = 20 * Math.log10(mag + 1e-6);
      }

      for (let y = 0; y < rows; y++) {
        const b = rowBinMap[y];
        // Average neighbor bins lightly for smooth studio display
        const db = (magDb[b] + magDb[Math.min(halfBins - 1, b + 1)]) * 0.5;
        // Map [-88 dB .. -12 dB] -> [0 .. 255]
        const norm = Math.max(0, Math.min(1, (db + 88) / 76));
        const pIdx = Math.floor(Math.pow(norm, 1.15) * 255) * 3;
        const o = (y * cols + x) * 4;
        pixels[o] = PALETTE[pIdx];
        pixels[o + 1] = PALETTE[pIdx + 1];
        pixels[o + 2] = PALETTE[pIdx + 2];
        pixels[o + 3] = 255;
      }
    }
    sCtx.putImageData(imgData, 0, 0);
  }

  updatePlayhead(currentTime, loopEnabled, loopStart, loopEnd) {
    this.currentTime = currentTime;
    this.loopEnabled = loopEnabled;
    this.loopStart = loopStart;
    this.loopEnd = loopEnd;
    this.render();
  }

  render() {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    if (!w || !h) return;

    // Deep studio background
    ctx.fillStyle = "#0e1116";
    ctx.fillRect(0, 0, w, h);

    if (!this.audioBuffer) return;

    const rulerH = 22;
    const plotH = h - rulerH;

    // 1. Spectrogram layer
    if (this.viewMode === "spectrogram" || this.viewMode === "combined") {
      ctx.save();
      ctx.globalAlpha = this.viewMode === "combined" ? 0.88 : 1.0;
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(this._specCanvas, 0, rulerH, w, plotH);
      ctx.restore();
    }

    // 2. Waveform layer
    if ((this.viewMode === "waveform" || this.viewMode === "combined") && this._wavePeaksMin) {
      const mins = this._wavePeaksMin;
      const maxs = this._wavePeaksMax;
      const bins = mins.length;
      const midY = rulerH + plotH * 0.5;
      const amp = plotH * (this.viewMode === "combined" ? 0.36 : 0.44);

      ctx.save();
      // Subtle center zero line
      ctx.strokeStyle = "rgba(255, 255, 255, 0.12)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, midY);
      ctx.lineTo(w, midY);
      ctx.stroke();

      ctx.fillStyle = this.viewMode === "combined" ? "rgba(44, 184, 232, 0.34)" : "rgba(44, 184, 232, 0.82)";
      ctx.strokeStyle = this.viewMode === "combined" ? "rgba(130, 224, 255, 0.72)" : "rgba(165, 236, 255, 0.95)";
      ctx.lineWidth = 1;

      ctx.beginPath();
      for (let i = 0; i < bins; i++) {
        const x = (i / (bins - 1)) * w;
        const y = midY - maxs[i] * amp;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      for (let i = bins - 1; i >= 0; i--) {
        const x = (i / (bins - 1)) * w;
        const y = midY - mins[i] * amp;
        ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // 3. Top Time Ruler
    ctx.fillStyle = "#141820";
    ctx.fillRect(0, 0, w, rulerH);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
    ctx.beginPath();
    ctx.moveTo(0, rulerH + 0.5);
    ctx.lineTo(w, rulerH + 0.5);
    ctx.stroke();

    if (this.duration > 0) {
      const targetTicks = Math.max(4, Math.floor(w / 95));
      const rawStep = this.duration / targetTicks;
      const niceSteps = [0.5, 1, 2, 5, 10, 15, 30, 60];
      const step = niceSteps.find((s) => s >= rawStep) || 60;

      ctx.fillStyle = "#8894a6";
      ctx.font = "10px 'JetBrains Mono', monospace";
      ctx.textBaseline = "middle";
      for (let t = 0; t <= this.duration; t += step) {
        const x = (t / this.duration) * w;
        ctx.strokeStyle = "rgba(255,255,255,0.14)";
        ctx.beginPath();
        ctx.moveTo(x + 0.5, rulerH - 5);
        ctx.lineTo(x + 0.5, rulerH);
        ctx.stroke();
        if (x < w - 36) {
          ctx.fillText(formatShortTime(t), x + 4, rulerH * 0.5);
        }
      }
    }

    // 4. Right-edge frequency axis labels in spectrogram modes
    if (this.viewMode !== "waveform") {
      const freqs = [
        { hz: 12000, label: "12k" },
        { hz: 4000, label: "4k" },
        { hz: 1000, label: "1k" },
        { hz: 250, label: "250" },
        { hz: 60, label: "60Hz" },
      ];
      const logMin = Math.log(40);
      const logMax = Math.log(Math.min(18000, this.audioBuffer.sampleRate * 0.5));
      ctx.font = "10px 'JetBrains Mono', monospace";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (const f of freqs) {
        const norm = (Math.log(f.hz) - logMin) / (logMax - logMin);
        const y = rulerH + (1 - norm) * plotH;
        if (y > rulerH + 10 && y < h - 8) {
          ctx.fillStyle = "rgba(14, 17, 22, 0.72)";
          ctx.fillRect(w - 36, y - 7, 34, 14);
          ctx.fillStyle = "#c4cedc";
          ctx.fillText(f.label, w - 5, y);
        }
      }
      ctx.textAlign = "left";
    }

    // 5. A-B Loop Highlight Region
    if (this.loopEnabled && this.duration > 0 && this.loopEnd > this.loopStart + 0.1) {
      const x1 = (this.loopStart / this.duration) * w;
      const x2 = (this.loopEnd / this.duration) * w;
      ctx.fillStyle = "rgba(245, 166, 35, 0.14)";
      ctx.fillRect(x1, rulerH, x2 - x1, plotH);
      ctx.fillStyle = "#f5a623";
      ctx.fillRect(x1, 0, x2 - x1, 3);
      ctx.strokeStyle = "rgba(245, 166, 35, 0.75)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x1 + 0.5, rulerH);
      ctx.lineTo(x1 + 0.5, h);
      ctx.moveTo(x2 + 0.5, rulerH);
      ctx.lineTo(x2 + 0.5, h);
      ctx.stroke();
    }

    // 6. Playhead
    if (this.duration > 0) {
      const px = (this.currentTime / this.duration) * w;
      ctx.strokeStyle = "#f4f7fb";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.stroke();

      // Playhead cap triangle
      ctx.fillStyle = "#f5a623";
      ctx.beginPath();
      ctx.moveTo(px - 5, 0);
      ctx.lineTo(px + 5, 0);
      ctx.lineTo(px, 8);
      ctx.closePath();
      ctx.fill();
    }
  }
}

export function formatShortTime(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatTimecode(sec) {
  const safe = Math.max(0, sec || 0);
  const m = Math.floor(safe / 60);
  const s = Math.floor(safe % 60);
  const cs = Math.floor((safe - Math.floor(safe)) * 100);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

/** Draw tiny inline waveform thumbnail inside each stem strip. */
export function drawMiniStemWaveform(canvas, peaks, color = "#2cb8e8") {
  if (!canvas || !peaks || peaks.length === 0) return;
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#0c0f14";
  ctx.fillRect(0, 0, w, h);

  const mid = h * 0.5;
  ctx.fillStyle = color;
  const step = w / peaks.length;
  for (let i = 0; i < peaks.length; i++) {
    const p = peaks[i];
    const barH = Math.max(1.5, p * (h * 0.84));
    ctx.fillRect(i * step, mid - barH * 0.5, Math.max(1, step - 0.4), barH);
  }
}
