/**
 * Sample-accurate Web Audio API multi-stem playback & real-time Music Rebalance engine.
 */

export function dbToGain(db) {
  if (db <= -59.5) return 0;
  return Math.pow(10, db / 20);
}

export function gainToDb(gain) {
  if (gain <= 1e-6) return -60;
  return 20 * Math.log10(gain);
}

export class StudioAudioEngine {
  constructor() {
    this.ctx = null;
    this.originalBuffer = null;
    this.stemBuffers = new Map(); // stemId -> AudioBuffer
    this.stemOrder = [];

    // Mixer state
    this.gainsDb = {};   // stemId -> number (-60..+12)
    this.mutes = {};     // stemId -> boolean
    this.solos = {};     // stemId -> boolean
    this.masterDb = 0.0;
    this.bypassOriginal = false;
    this.limiterEnabled = true;

    // Transport state
    this.isPlaying = false;
    this.duration = 0;
    this.pauseOffset = 0;
    this.playStartCtxTime = 0;
    this.loopEnabled = false;
    this.loopStart = 0;
    this.loopEnd = 0;

    // Live audio nodes
    this._sources = [];
    this._stemGainNodes = new Map();
    this._stemAnalysers = new Map();
    this._origGainNode = null;
    this._rebalanceBus = null;
    this._masterGainNode = null;
    this._limiterNode = null;
    this._analyserL = null;
    this._analyserR = null;
    this._meterBuf = new Float32Array(1024);

    this.onEnded = null;
  }

  _ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx({ sampleRate: 44100 });
    }
    if (this.ctx.state === "suspended") {
      this.ctx.resume();
    }
  }

  async loadOriginal(url) {
    this.stop();
    this._ensureContext();
    this.stemBuffers.clear();
    this.stemOrder = [];
    this.gainsDb = {};
    this.mutes = {};
    this.solos = {};
    this.bypassOriginal = false;

    const res = await fetch(url);
    if (!res.ok) throw new Error("Gagal memuat file audio asli.");
    const arrayBuf = await res.arrayBuffer();
    this.originalBuffer = await this.ctx.decodeAudioData(arrayBuf);
    this.duration = this.originalBuffer.duration;
    this.pauseOffset = 0;
    this.loopStart = 0;
    this.loopEnd = this.duration;
    return this.originalBuffer;
  }

  async loadStems(stemsMeta) {
    const wasPlaying = this.isPlaying;
    const currentPos = this.getCurrentTime();
    this.pause();
    this._ensureContext();

    this.stemBuffers.clear();
    this.stemOrder = stemsMeta.map((s) => s.id);

    const decodedList = await Promise.all(
      stemsMeta.map(async (s) => {
        const res = await fetch(s.url);
        if (!res.ok) throw new Error(`Gagal memuat stem ${s.label}`);
        const buf = await res.arrayBuffer();
        const audioBuf = await this.ctx.decodeAudioData(buf);
        return { id: s.id, audioBuf };
      })
    );

    for (const item of decodedList) {
      this.stemBuffers.set(item.id, item.audioBuf);
      if (typeof this.gainsDb[item.id] !== "number") this.gainsDb[item.id] = 0.0;
      if (typeof this.mutes[item.id] !== "boolean") this.mutes[item.id] = false;
      if (typeof this.solos[item.id] !== "boolean") this.solos[item.id] = false;
    }

    if (decodedList.length > 0 && !this.originalBuffer) {
      this.duration = decodedList[0].audioBuf.duration;
    }
    this.pauseOffset = Math.min(currentPos, this.duration);
    if (wasPlaying) {
      this.play();
    }
  }

  hasStems() {
    return this.stemBuffers.size > 0;
  }

  getEffectiveStemLinearGain(stemId) {
    if (!this.hasStems()) return 0;
    if (this.bypassOriginal) return 0;
    const anySolo = this.stemOrder.some((id) => Boolean(this.solos[id]));
    if (anySolo) {
      if (!this.solos[stemId]) return 0;
    } else if (this.mutes[stemId]) {
      return 0;
    }
    return dbToGain(this.gainsDb[stemId] ?? 0);
  }

  _applyMixerGains(immediate = false) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const tc = immediate ? 0.001 : 0.015;

    const useOrig = !this.hasStems() || this.bypassOriginal;
    if (this._origGainNode) {
      this._origGainNode.gain.setTargetAtTime(useOrig ? 1.0 : 0.0, now, tc);
    }

    for (const [stemId, node] of this._stemGainNodes.entries()) {
      const target = this.getEffectiveStemLinearGain(stemId);
      node.gain.setTargetAtTime(target, now, tc);
    }

    if (this._masterGainNode) {
      const mGain = dbToGain(this.masterDb);
      this._masterGainNode.gain.setTargetAtTime(mGain, now, tc);
    }
  }

  setStemGain(stemId, db) {
    this.gainsDb[stemId] = Math.max(-60, Math.min(12, db));
    this._applyMixerGains();
  }

  setStemMute(stemId, muted) {
    this.mutes[stemId] = Boolean(muted);
    this._applyMixerGains();
  }

  setStemSolo(stemId, soloed) {
    this.solos[stemId] = Boolean(soloed);
    this._applyMixerGains();
  }

  setMasterGain(db) {
    this.masterDb = Math.max(-24, Math.min(12, db));
    this._applyMixerGains();
  }

  setBypassOriginal(bypass) {
    this.bypassOriginal = Boolean(bypass);
    this._applyMixerGains();
  }

  setLimiter(enabled) {
    this.limiterEnabled = Boolean(enabled);
    if (this.isPlaying) {
      const pos = this.getCurrentTime();
      this._stopNodesOnly();
      this._startNodesAt(pos);
    }
  }

  setLoop(enabled, startSec = null, endSec = null) {
    this.loopEnabled = Boolean(enabled);
    if (startSec !== null) this.loopStart = Math.max(0, Math.min(this.duration, startSec));
    if (endSec !== null) this.loopEnd = Math.max(0, Math.min(this.duration, endSec));
    if (this.loopEnd <= this.loopStart + 0.1) {
      this.loopStart = 0;
      this.loopEnd = this.duration;
    }
  }

  getCurrentTime() {
    if (!this.isPlaying || !this.ctx) {
      return this.pauseOffset;
    }
    const elapsed = this.ctx.currentTime - this.playStartCtxTime;
    let pos = this.pauseOffset + elapsed;
    if (this.loopEnabled && this.loopEnd > this.loopStart + 0.1) {
      if (pos >= this.loopEnd) {
        const loopLen = this.loopEnd - this.loopStart;
        pos = this.loopStart + ((pos - this.loopStart) % loopLen);
      }
    }
    return Math.max(0, Math.min(this.duration, pos));
  }

  _stopNodesOnly() {
    for (const src of this._sources) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch (_) {}
    }
    this._sources = [];
    this._stemGainNodes.clear();
    this._stemAnalysers.clear();
    this._origGainNode = null;
    this._rebalanceBus = null;
    this._masterGainNode = null;
    this._limiterNode = null;
  }

  _startNodesAt(offsetSec) {
    if (!this.originalBuffer && this.stemBuffers.size === 0) return;
    this._ensureContext();
    this._stopNodesOnly();

    const ctx = this.ctx;
    const masterGain = ctx.createGain();
    masterGain.gain.value = dbToGain(this.masterDb);
    this._masterGainNode = masterGain;

    let finalOutNode = masterGain;
    if (this.limiterEnabled) {
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -1.5;
      comp.knee.value = 6.0;
      comp.ratio.value = 20.0;
      comp.attack.value = 0.002;
      comp.release.value = 0.08;
      masterGain.connect(comp);
      this._limiterNode = comp;
      finalOutNode = comp;
    }

    // Stereo output metering
    const splitter = ctx.createChannelSplitter(2);
    const analyserL = ctx.createAnalyser();
    const analyserR = ctx.createAnalyser();
    analyserL.fftSize = 1024;
    analyserR.fftSize = 1024;
    finalOutNode.connect(splitter);
    splitter.connect(analyserL, 0);
    splitter.connect(analyserR, 1);
    finalOutNode.connect(ctx.destination);
    this._analyserL = analyserL;
    this._analyserR = analyserR;

    const startTime = ctx.currentTime + 0.025;
    const safeOffset = Math.max(0, Math.min(this.duration - 0.01, offsetSec));
    const useLoop = this.loopEnabled && this.loopEnd > this.loopStart + 0.1;

    // Original buffer source (always synchronized for instant A/B bypass)
    if (this.originalBuffer) {
      const origSrc = ctx.createBufferSource();
      origSrc.buffer = this.originalBuffer;
      if (useLoop) {
        origSrc.loop = true;
        origSrc.loopStart = this.loopStart;
        origSrc.loopEnd = this.loopEnd;
      }
      const origGain = ctx.createGain();
      origGain.gain.value = !this.hasStems() || this.bypassOriginal ? 1.0 : 0.0;
      origSrc.connect(origGain);
      origGain.connect(masterGain);
      origSrc.start(startTime, safeOffset);
      this._origGainNode = origGain;
      this._sources.push(origSrc);

      if (!useLoop) {
        origSrc.onended = () => {
          if (this.isPlaying && this.getCurrentTime() >= this.duration - 0.08) {
            this.stop();
            if (typeof this.onEnded === "function") this.onEnded();
          }
        };
      }
    }

    // Separated stem sources
    for (const stemId of this.stemOrder) {
      const buf = this.stemBuffers.get(stemId);
      if (!buf) continue;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      if (useLoop) {
        src.loop = true;
        src.loopStart = this.loopStart;
        src.loopEnd = this.loopEnd;
      }
      const gainNode = ctx.createGain();
      gainNode.gain.value = this.getEffectiveStemLinearGain(stemId);

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;

      src.connect(gainNode);
      gainNode.connect(analyser);
      analyser.connect(masterGain);
      src.start(startTime, safeOffset);

      this._stemGainNodes.set(stemId, gainNode);
      this._stemAnalysers.set(stemId, analyser);
      this._sources.push(src);
    }

    this.pauseOffset = safeOffset;
    this.playStartCtxTime = startTime;
    this.isPlaying = true;
  }

  play() {
    if (!this.originalBuffer && this.stemBuffers.size === 0) return;
    if (this.isPlaying) return;
    if (this.pauseOffset >= this.duration - 0.05) {
      this.pauseOffset = this.loopEnabled ? this.loopStart : 0;
    }
    this._startNodesAt(this.pauseOffset);
  }

  pause() {
    if (!this.isPlaying) return;
    this.pauseOffset = this.getCurrentTime();
    this._stopNodesOnly();
    this.isPlaying = false;
  }

  stop() {
    this._stopNodesOnly();
    this.isPlaying = false;
    this.pauseOffset = this.loopEnabled ? this.loopStart : 0;
  }

  seek(sec) {
    const clamped = Math.max(0, Math.min(this.duration, sec));
    this.pauseOffset = clamped;
    if (this.isPlaying) {
      this._startNodesAt(clamped);
    }
  }

  _readPeakDb(analyser) {
    if (!analyser || !this.isPlaying) return -60;
    const size = Math.min(analyser.fftSize, this._meterBuf.length);
    const slice = this._meterBuf.subarray(0, size);
    analyser.getFloatTimeDomainData(slice);
    let peak = 0;
    for (let i = 0; i < size; i++) {
      const a = Math.abs(slice[i]);
      if (a > peak) peak = a;
    }
    if (peak <= 1e-5) return -60;
    return Math.max(-60, Math.min(3, 20 * Math.log10(peak)));
  }

  getMasterLevelsDb() {
    return {
      left: this._readPeakDb(this._analyserL),
      right: this._readPeakDb(this._analyserR),
    };
  }

  getStemLevelsDb() {
    const levels = {};
    for (const [stemId, analyser] of this._stemAnalysers.entries()) {
      levels[stemId] = this._readPeakDb(analyser);
    }
    return levels;
  }
}
