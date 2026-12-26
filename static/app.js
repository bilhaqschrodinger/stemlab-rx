/**
 * StemLab RX — Main Application Controller
 * Connects UI controls, FastAPI backend, Web Audio Engine, and Spectral Visualizer.
 */

import { StudioAudioEngine } from "/static/audioEngine.js";
import { SpectralVisualizer, drawMiniStemWaveform, formatTimecode } from "/static/visualizer.js";

const STEM_META_DEFAULTS = {
  vocals: { label: "Vocals", role: "Lead & Backing", color: "#2cb8e8" },
  instrumental: { label: "Instrumental", role: "Piano, Guitar, Drums, Bass", color: "#4cc38a" },
  bass: { label: "Bass", role: "Sub & Electric Bass", color: "#4cc38a" },
  drums: { label: "Percussion", role: "Kick, Snare, Hats", color: "#f5a623" },
  guitar: { label: "Guitar", role: "Electric & Acoustic", color: "#e56b55" },
  piano: { label: "Piano", role: "Piano & Keys", color: "#d4b46a" },
  other: { label: "Other", role: "Guitar, Keys, Synth", color: "#e08a4e" },
};

const MODEL_STEM_PREVIEW = {
  mel_roformer_ensemble: ["vocals", "instrumental"],
  mel_roformer_inst_v2: ["vocals", "instrumental"],
  mel_roformer_duality_v2: ["vocals", "instrumental"],
  mel_roformer_inst: ["vocals", "instrumental"],
  bs_roformer: ["vocals", "instrumental"],
  htdemucs: ["vocals", "bass", "drums", "other"],
  htdemucs_6s: ["vocals", "bass", "drums", "guitar", "piano", "other"],
  htdemucs_ft: ["vocals", "bass", "drums", "other"],
};

const engine = new StudioAudioEngine();
const el = {
  audioFileInput: document.getElementById("audioFileInput"),
  btnImportAudio: document.getElementById("btnImportAudio"),
  btnLoadDemo: document.getElementById("btnLoadDemo"),
  btnOpenRender: document.getElementById("btnOpenRender"),
  btnDropBrowse: document.getElementById("btnDropBrowse"),
  btnDropDemo: document.getElementById("btnDropDemo"),
  dropzoneOverlay: document.getElementById("dropzoneOverlay"),
  spectralStage: document.getElementById("spectralStage"),
  spectralCanvas: document.getElementById("spectralCanvas"),

  trackName: document.getElementById("trackName"),
  trackSpecs: document.getElementById("trackSpecs"),

  viewButtons: document.querySelectorAll("[data-view]"),
  btnSetLoopA: document.getElementById("btnSetLoopA"),
  btnSetLoopB: document.getElementById("btnSetLoopB"),
  btnToggleLoop: document.getElementById("btnToggleLoop"),
  btnClearLoop: document.getElementById("btnClearLoop"),
  btnMonitorRebalanced: document.getElementById("btnMonitorRebalanced"),
  btnMonitorOriginal: document.getElementById("btnMonitorOriginal"),

  btnRewind: document.getElementById("btnRewind"),
  btnPlayPause: document.getElementById("btnPlayPause"),
  iconPlay: document.getElementById("iconPlay"),
  iconPause: document.getElementById("iconPause"),
  btnStop: document.getElementById("btnStop"),
  timeCurrent: document.getElementById("timeCurrent"),
  timeTotal: document.getElementById("timeTotal"),

  modelSelect: document.getElementById("modelSelect"),
  qualitySelect: document.getElementById("qualitySelect"),
  btnSeparate: document.getElementById("btnSeparate"),

  statusDot: document.getElementById("statusDot"),
  statusText: document.getElementById("statusText"),
  progressTrack: document.getElementById("progressTrack"),
  progressFill: document.getElementById("progressFill"),
  statusPct: document.getElementById("statusPct"),
  deviceTag: document.getElementById("deviceTag"),

  presetsBar: document.getElementById("presetsBar"),
  presetButtons: document.querySelectorAll(".preset-btn"),
  stemsGrid: document.getElementById("stemsGrid"),

  masterFader: document.getElementById("masterFader"),
  masterDbReadout: document.getElementById("masterDbReadout"),
  btnLimiterToggle: document.getElementById("btnLimiterToggle"),
  btnBypassToggle: document.getElementById("btnBypassToggle"),

  masterMeterL: document.getElementById("masterMeterL"),
  masterMeterR: document.getElementById("masterMeterR"),
  masterPeakL: document.getElementById("masterPeakL"),
  masterPeakR: document.getElementById("masterPeakR"),
  masterPeakReadout: document.getElementById("masterPeakReadout"),

  renderModal: document.getElementById("renderModal"),
  btnCloseRender: document.getElementById("btnCloseRender"),
  btnCancelRender: document.getElementById("btnCancelRender"),
  btnStartRender: document.getElementById("btnStartRender"),
  exportSummary: document.getElementById("exportSummary"),
  exportFormat: document.getElementById("exportFormat"),
  exportLimiter: document.getElementById("exportLimiter"),
  exportNormalize: document.getElementById("exportNormalize"),
  renderResult: document.getElementById("renderResult"),
  renderFileName: document.getElementById("renderFileName"),
  renderFileMeta: document.getElementById("renderFileMeta"),
  renderDownloadLink: document.getElementById("renderDownloadLink"),
};

let currentJob = null;
let pollTimer = null;
let isSeparating = false;
let peakHoldL = -60;
let peakHoldR = -60;
let peakHoldDecay = 0;

const visualizer = new SpectralVisualizer(el.spectralCanvas, (sec) => {
  engine.seek(sec);
  el.timeCurrent.textContent = formatTimecode(sec);
  visualizer.updatePlayhead(sec, engine.loopEnabled, engine.loopStart, engine.loopEnd);
});

engine.onEnded = () => {
  syncPlayButtonUI();
};

function setStatus(state, message, progress = null) {
  el.statusDot.className = `status-dot ${state}`;
  el.statusText.textContent = message;
  if (progress !== null && progress >= 0) {
    el.progressTrack.hidden = false;
    el.progressFill.style.width = `${Math.min(100, Math.max(0, progress))}%`;
    el.statusPct.textContent = `${Math.round(progress)}%`;
  } else {
    el.progressTrack.hidden = true;
    el.statusPct.textContent = "";
  }
}

async function parseJsonSafe(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { detail: text || `HTTP ${res.status}` };
  }
}

function formatDbLabel(db) {
  if (db <= -59.5) return "-∞ dB";
  const sign = db > 0.05 ? "+" : "";
  return `${sign}${db.toFixed(1)} dB`;
}

function dbToMeterPercent(db) {
  if (db <= -60) return 0;
  return Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
}

function syncPlayButtonUI() {
  el.iconPlay.hidden = engine.isPlaying;
  el.iconPause.hidden = !engine.isPlaying;
}

function setAudioLoadedControls(loaded) {
  el.dropzoneOverlay.hidden = loaded;
  el.btnRewind.disabled = !loaded;
  el.btnPlayPause.disabled = !loaded;
  el.btnStop.disabled = !loaded;
  el.btnSetLoopA.disabled = !loaded;
  el.btnSetLoopB.disabled = !loaded;
  el.btnToggleLoop.disabled = !loaded;
  el.btnClearLoop.disabled = !loaded;
  el.btnSeparate.disabled = !loaded || isSeparating;
}

function setStemsReadyControls(ready) {
  el.btnOpenRender.disabled = !ready;
  el.btnMonitorRebalanced.disabled = !ready;
  el.btnMonitorOriginal.disabled = !ready;
  el.btnBypassToggle.disabled = !ready;
  el.presetButtons.forEach((btn) => {
    btn.disabled = !ready;
  });
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderStemStrips(stemsList, locked = false) {
  el.stemsGrid.innerHTML = "";

  for (const stem of stemsList) {
    const stemId = String(typeof stem === "string" ? stem : stem.id).replace(/[^a-z0-9_]/gi, "");
    const defaults = STEM_META_DEFAULTS[stemId] || { label: stemId, role: "Instrument", color: "#2cb8e8" };
    const label = escapeHtml((typeof stem === "object" && stem.label) ? stem.label : defaults.label);
    const role = escapeHtml((stemId === "other" && stemsList.length >= 6) ? "Synth, Strings, FX" : defaults.role);
    const safeUrl = (typeof stem === "object" && typeof stem.url === "string" && stem.url.startsWith("/api/"))
      ? escapeHtml(stem.url)
      : "#";
    const db = engine.gainsDb[stemId] ?? 0.0;
    const muted = Boolean(engine.mutes[stemId]);
    const soloed = Boolean(engine.solos[stemId]);

    const strip = document.createElement("div");
    strip.className = `channel-strip${locked ? " is-locked" : ""}${muted ? " is-muted" : ""}${soloed ? " is-solo" : ""}`;
    strip.dataset.stemId = stemId;

    strip.innerHTML = `
      <div class="strip-head">
        <div class="strip-name-row">
          <span class="strip-color-bar" style="background:${defaults.color}"></span>
          <span class="strip-name">${label}</span>
        </div>
        <div class="strip-role">${role}</div>
      </div>

      <canvas class="mini-wave" width="180" height="30" id="miniWave_${stemId}"></canvas>

      <div class="fader-assembly">
        <div class="fader-scale" aria-hidden="true">
          <span>+12</span>
          <span>0</span>
          <span>-12</span>
          <span>-30</span>
          <span>-∞</span>
        </div>
        <div class="fader-slot">
          <input
            type="range"
            class="vertical-fader"
            id="fader_${stemId}"
            min="-60"
            max="12"
            step="0.5"
            value="${db}"
            ${locked ? "disabled" : ""}
            aria-label="${label} Gain dB"
          />
        </div>
        <div class="stem-meter" aria-hidden="true">
          <div class="stem-meter-fill" id="stemMeter_${stemId}"></div>
        </div>
      </div>

      <div class="db-readout${db <= -59.5 ? " is-cut" : db > 0.05 ? " is-boost" : ""}" id="dbReadout_${stemId}" title="Double-click untuk reset 0.0 dB">${formatDbLabel(db)}</div>

      <div class="strip-controls">
        <button type="button" class="ms-btn mute${muted ? " active" : ""}" id="mute_${stemId}" ${locked ? "disabled" : ""} title="Mute ${label}">M</button>
        <button type="button" class="ms-btn solo${soloed ? " active" : ""}" id="solo_${stemId}" ${locked ? "disabled" : ""} title="Solo ${label}">S</button>
        <a class="stem-dl-btn${locked ? " disabled" : ""}" id="dl_${stemId}" href="${safeUrl}" download="${stemId}.wav" title="Download stem ${label} (.wav)">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
        </a>
      </div>
    `;

    el.stemsGrid.appendChild(strip);

    // Draw mini waveform if stem peaks exist
    if (typeof stem === "object" && stem.peaks) {
      const miniCanvas = strip.querySelector(`#miniWave_${stemId}`);
      drawMiniStemWaveform(miniCanvas, stem.peaks, defaults.color);
    }

    if (!locked) {
      const fader = strip.querySelector(`#fader_${stemId}`);
      const readout = strip.querySelector(`#dbReadout_${stemId}`);
      const muteBtn = strip.querySelector(`#mute_${stemId}`);
      const soloBtn = strip.querySelector(`#solo_${stemId}`);

      const updateReadout = (val) => {
        readout.textContent = formatDbLabel(val);
        readout.classList.toggle("is-cut", val <= -59.5);
        readout.classList.toggle("is-boost", val > 0.05);
      };

      fader.addEventListener("input", () => {
        const val = parseFloat(fader.value);
        engine.setStemGain(stemId, val);
        updateReadout(val);
        clearActivePresetHighlight();
      });

      const resetZero = () => {
        fader.value = "0";
        engine.setStemGain(stemId, 0);
        updateReadout(0);
        clearActivePresetHighlight();
      };
      fader.addEventListener("dblclick", resetZero);
      readout.addEventListener("dblclick", resetZero);

      muteBtn.addEventListener("click", () => {
        const next = !engine.mutes[stemId];
        engine.setStemMute(stemId, next);
        muteBtn.classList.toggle("active", next);
        strip.classList.toggle("is-muted", next);
        clearActivePresetHighlight();
      });

      soloBtn.addEventListener("click", () => {
        const next = !engine.solos[stemId];
        engine.setStemSolo(stemId, next);
        soloBtn.classList.toggle("active", next);
        strip.classList.toggle("is-solo", next);
        clearActivePresetHighlight();
      });
    }
  }
}

function clearActivePresetHighlight() {
  el.presetButtons.forEach((b) => b.classList.remove("active"));
}

function applyPreset(presetName) {
  if (!engine.hasStems()) return;
  const ids = engine.stemOrder;
  const hasGuitarStem = ids.includes("guitar");

  // Reset all first
  for (const id of ids) {
    engine.setStemGain(id, 0);
    engine.setStemMute(id, false);
    engine.setStemSolo(id, false);
  }

  switch (presetName) {
    case "reset":
      break;
    case "no_guitar":
      if (hasGuitarStem) {
        engine.setStemGain("guitar", -60);
        engine.setStemMute("guitar", true);
      } else if (ids.includes("other")) {
        engine.setStemGain("other", -60);
        engine.setStemMute("other", true);
      }
      break;
    case "karaoke":
      if (ids.includes("vocals")) {
        engine.setStemGain("vocals", -60);
        engine.setStemMute("vocals", true);
      }
      break;
    case "drumless":
      if (ids.includes("drums")) {
        engine.setStemGain("drums", -60);
        engine.setStemMute("drums", true);
      }
      break;
    case "bassless":
      if (ids.includes("bass")) {
        engine.setStemGain("bass", -60);
        engine.setStemMute("bass", true);
      }
      break;
    case "acapella":
      if (ids.includes("vocals")) {
        engine.setStemSolo("vocals", true);
      }
      break;
  }

  // Ensure bypass is off so user hears the preset immediately
  setBypassState(false);

  // Sync UI
  if (currentJob && currentJob.stems) {
    renderStemStrips(currentJob.stems, false);
  }
  el.presetButtons.forEach((b) => {
    b.classList.toggle("active", b.dataset.preset === presetName);
  });
}

function setBypassState(bypass) {
  engine.setBypassOriginal(bypass);
  el.btnMonitorRebalanced.classList.toggle("active", !bypass);
  el.btnMonitorOriginal.classList.toggle("active", bypass);
  el.btnBypassToggle.classList.toggle("bypass-active", bypass);
  el.btnBypassToggle.textContent = bypass ? "Bypass: ORIGINAL" : "Bypass: OFF";
}

function updateLoopUI() {
  el.btnToggleLoop.classList.toggle("active", engine.loopEnabled);
  el.btnToggleLoop.textContent = engine.loopEnabled
    ? `Loop ${formatTimecode(engine.loopStart).slice(0, 5)}–${formatTimecode(engine.loopEnd).slice(0, 5)}`
    : "Loop Off";
  visualizer.updatePlayhead(engine.getCurrentTime(), engine.loopEnabled, engine.loopStart, engine.loopEnd);
}

async function handleJobLoaded(job) {
  currentJob = job;
  isSeparating = false;
  if (pollTimer) clearInterval(pollTimer);

  el.trackName.textContent = job.filename;
  el.trackSpecs.textContent = `${(job.sample_rate / 1000).toFixed(1)} kHz · Stereo · ${formatTimecode(job.duration)}`;
  el.timeCurrent.textContent = "00:00.00";
  el.timeTotal.textContent = formatTimecode(job.duration);

  setStatus("working", "Mendekode audio & merender spectrogram di browser...");
  const origBuf = await engine.loadOriginal(job.original_audio_url);
  visualizer.setAudioBuffer(origBuf);
  syncPlayButtonUI();
  setAudioLoadedControls(true);
  setStemsReadyControls(false);
  updateLoopUI();

  // Render preview stem slots for selected model (locked until separated)
  const previewIds = MODEL_STEM_PREVIEW[el.modelSelect.value] || MODEL_STEM_PREVIEW.htdemucs;
  renderStemStrips(previewIds, true);

  setStatus("ready", job.message || "Audio siap dipisahkan. Klik 'Separate Stems'.");
}

async function uploadAudioFile(file) {
  if (!file) return;
  try {
    setStatus("working", `Mengunggah ${file.name}...`);
    const form = new FormData();
    form.append("file", file);
    const res = await fetch("/api/upload", { method: "POST", body: form });
    const data = await parseJsonSafe(res);
    if (!res.ok) throw new Error(data.detail || "Upload gagal.");
    await handleJobLoaded(data);
  } catch (err) {
    setStatus("error", err.message);
  }
}

async function loadDemoTrack() {
  try {
    setStatus("working", "Membuat lagu demo studio (Am · 120 BPM · 16 detik)...");
    const res = await fetch("/api/demo", { method: "POST" });
    const data = await parseJsonSafe(res);
    if (!res.ok) throw new Error(data.detail || "Gagal memuat demo.");
    await handleJobLoaded(data);
  } catch (err) {
    setStatus("error", err.message);
  }
}

async function startSeparation() {
  if (!currentJob || isSeparating) return;
  const modelId = el.modelSelect.value;
  isSeparating = true;
  el.btnSeparate.disabled = true;
  setStemsReadyControls(false);
  setStatus("working", `Memulai pemisahan AI dengan ${modelId}...`, 3);

  try {
    const qualityShifts = parseInt(el.qualitySelect?.value ?? "1", 10);
    const res = await fetch(`/api/jobs/${currentJob.job_id}/separate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_id: modelId, shifts: Number.isNaN(qualityShifts) ? 1 : qualityShifts }),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok) throw new Error(data.detail || "Gagal memulai pemisahan.");
    currentJob = data;

    pollTimer = setInterval(async () => {
      try {
        const pollRes = await fetch(`/api/jobs/${currentJob.job_id}`);
        const job = await parseJsonSafe(pollRes);
        currentJob = job;

        if (job.status === "completed") {
          clearInterval(pollTimer);
          pollTimer = null;
          setStatus("working", "Memuat stem ke Web Audio Engine...", 98);
          await engine.loadStems(job.stems);
          isSeparating = false;
          el.btnSeparate.disabled = false;
          setStemsReadyControls(true);
          setBypassState(false);
          renderStemStrips(job.stems, false);
          setStatus("done", job.message);
        } else if (job.status === "error") {
          clearInterval(pollTimer);
          pollTimer = null;
          isSeparating = false;
          el.btnSeparate.disabled = false;
          setStatus("error", job.message || "Pemisahan gagal.");
        } else {
          setStatus("working", job.message, job.progress);
        }
      } catch (e) {
        clearInterval(pollTimer);
        pollTimer = null;
        isSeparating = false;
        el.btnSeparate.disabled = false;
        setStatus("error", `Koneksi terputus: ${e.message}`);
      }
    }, 650);
  } catch (err) {
    isSeparating = false;
    el.btnSeparate.disabled = false;
    setStatus("error", err.message);
  }
}

function openRenderModal() {
  if (!currentJob || !engine.hasStems()) return;
  el.renderResult.hidden = true;
  el.btnStartRender.disabled = false;
  el.btnStartRender.textContent = "Render Sekarang";
  el.exportLimiter.checked = engine.limiterEnabled;

  // Build concise stem gain summary
  const anySolo = engine.stemOrder.some((id) => Boolean(engine.solos[id]));
  el.exportSummary.innerHTML = "";
  for (const s of currentJob.stems) {
    const id = s.id;
    const active = anySolo ? Boolean(engine.solos[id]) : !engine.mutes[id];
    const chip = document.createElement("span");
    chip.className = `summary-chip${!active ? " muted" : ""}`;
    chip.textContent = !active
      ? `${s.label}: MUTED`
      : `${s.label}: ${formatDbLabel(engine.gainsDb[id] ?? 0)}`;
    el.exportSummary.appendChild(chip);
  }

  el.renderModal.hidden = false;
}

async function runServerRender() {
  if (!currentJob) return;
  el.btnStartRender.disabled = true;
  el.btnStartRender.textContent = "Rendering...";
  el.renderResult.hidden = true;

  try {
    const payload = {
      gains_db: engine.gainsDb,
      mutes: engine.mutes,
      solos: engine.solos,
      master_db: engine.masterDb,
      limiter: el.exportLimiter.checked,
      normalize: el.exportNormalize.checked,
      format: el.exportFormat.value,
    };
    const res = await fetch(`/api/jobs/${currentJob.job_id}/render`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await parseJsonSafe(res);
    if (!res.ok) throw new Error(data.detail || "Render gagal.");

    const mb = (data.size_bytes / (1024 * 1024)).toFixed(2);
    el.renderFileName.textContent = data.filename;
    el.renderFileMeta.textContent = data.peak_dbfs !== null
      ? `${mb} MB · Peak ${data.peak_dbfs} dBFS`
      : `${mb} MB · ZIP Stem Pack`;
    el.renderDownloadLink.href = data.download_url;
    el.renderDownloadLink.download = data.filename;
    el.renderResult.hidden = false;
  } catch (err) {
    alert(`Gagal render: ${err.message}`);
  } finally {
    el.btnStartRender.disabled = false;
    el.btnStartRender.textContent = "Render Ulang";
  }
}

// 60fps animation loop for playhead & live audio meters
function animationLoop() {
  const nowSec = engine.getCurrentTime();
  if (engine.isPlaying) {
    el.timeCurrent.textContent = formatTimecode(nowSec);
    visualizer.updatePlayhead(nowSec, engine.loopEnabled, engine.loopStart, engine.loopEnd);
  }

  // Master stereo meters
  const master = engine.getMasterLevelsDb();
  const pctL = dbToMeterPercent(master.left);
  const pctR = dbToMeterPercent(master.right);
  el.masterMeterL.style.height = `${pctL}%`;
  el.masterMeterR.style.height = `${pctR}%`;

  if (master.left > peakHoldL) { peakHoldL = master.left; peakHoldDecay = 40; }
  if (master.right > peakHoldR) { peakHoldR = master.right; peakHoldDecay = 40; }
  if (peakHoldDecay > 0) {
    peakHoldDecay--;
  } else {
    peakHoldL = Math.max(-60, peakHoldL - 1.2);
    peakHoldR = Math.max(-60, peakHoldR - 1.2);
  }

  el.masterPeakL.style.bottom = `${dbToMeterPercent(peakHoldL)}%`;
  el.masterPeakL.style.opacity = peakHoldL > -58 ? "0.9" : "0";
  el.masterPeakR.style.bottom = `${dbToMeterPercent(peakHoldR)}%`;
  el.masterPeakR.style.opacity = peakHoldR > -58 ? "0.9" : "0";

  const maxPeak = Math.max(peakHoldL, peakHoldR);
  el.masterPeakReadout.textContent = maxPeak <= -58 ? "-∞ dB" : `${maxPeak.toFixed(1)} dB`;

  // Per-stem live meters
  if (engine.hasStems()) {
    const stemLevels = engine.getStemLevelsDb();
    for (const [stemId, db] of Object.entries(stemLevels)) {
      const meterEl = document.getElementById(`stemMeter_${stemId}`);
      if (meterEl) {
        meterEl.style.height = `${dbToMeterPercent(db)}%`;
      }
    }
  }

  requestAnimationFrame(animationLoop);
}

// Event Bindings — native <label for="audioFileInput"> triggers picker reliably across all browsers/iframes
el.audioFileInput.addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (file) uploadAudioFile(file);
  el.audioFileInput.value = "";
});

el.btnLoadDemo.addEventListener("click", loadDemoTrack);
el.btnDropDemo.addEventListener("click", loadDemoTrack);

// Drag & Drop support across the entire studio window
["dragenter", "dragover"].forEach((evt) => {
  window.addEventListener(evt, (e) => {
    e.preventDefault();
    el.spectralStage.classList.add("drag-over");
  });
});
["dragleave", "drop"].forEach((evt) => {
  window.addEventListener(evt, (e) => {
    e.preventDefault();
    if (evt === "drop" || e.relatedTarget === null) {
      el.spectralStage.classList.remove("drag-over");
    }
  });
});
window.addEventListener("drop", (e) => {
  const file = e.dataTransfer?.files?.[0];
  if (file) uploadAudioFile(file);
});

// View Mode switcher
el.viewButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    el.viewButtons.forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    visualizer.setViewMode(btn.dataset.view);
  });
});

// Transport controls
el.btnPlayPause.addEventListener("click", () => {
  if (engine.isPlaying) engine.pause();
  else engine.play();
  syncPlayButtonUI();
});

el.btnStop.addEventListener("click", () => {
  engine.stop();
  syncPlayButtonUI();
  el.timeCurrent.textContent = formatTimecode(engine.getCurrentTime());
  visualizer.updatePlayhead(engine.getCurrentTime(), engine.loopEnabled, engine.loopStart, engine.loopEnd);
});

el.btnRewind.addEventListener("click", () => {
  engine.seek(engine.loopEnabled ? engine.loopStart : 0);
  el.timeCurrent.textContent = formatTimecode(engine.getCurrentTime());
  visualizer.updatePlayhead(engine.getCurrentTime(), engine.loopEnabled, engine.loopStart, engine.loopEnd);
});

// Spacebar shortcut for Play/Pause
window.addEventListener("keydown", (e) => {
  if (e.code === "Space" && !["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(document.activeElement?.tagName)) {
    if (engine.duration > 0) {
      e.preventDefault();
      if (engine.isPlaying) engine.pause();
      else engine.play();
      syncPlayButtonUI();
    }
  }
});

// A-B Loop buttons
el.btnSetLoopA.addEventListener("click", () => {
  const cur = engine.getCurrentTime();
  const end = engine.loopEnd > cur + 0.2 ? engine.loopEnd : engine.duration;
  engine.setLoop(true, cur, end);
  updateLoopUI();
});

el.btnSetLoopB.addEventListener("click", () => {
  const cur = engine.getCurrentTime();
  const start = engine.loopStart < cur - 0.2 ? engine.loopStart : 0;
  engine.setLoop(true, start, cur);
  updateLoopUI();
});

el.btnToggleLoop.addEventListener("click", () => {
  engine.setLoop(!engine.loopEnabled);
  updateLoopUI();
});

el.btnClearLoop.addEventListener("click", () => {
  engine.setLoop(false, 0, engine.duration);
  updateLoopUI();
});

// A/B Monitor Compare & Bypass
el.btnMonitorRebalanced.addEventListener("click", () => setBypassState(false));
el.btnMonitorOriginal.addEventListener("click", () => setBypassState(true));
el.btnBypassToggle.addEventListener("click", () => setBypassState(!engine.bypassOriginal));

// Master fader & Soft Limiter
el.masterFader.addEventListener("input", () => {
  const val = parseFloat(el.masterFader.value);
  engine.setMasterGain(val);
  el.masterDbReadout.textContent = formatDbLabel(val);
  el.masterDbReadout.classList.toggle("is-boost", val > 0.05);
});
const resetMaster = () => {
  el.masterFader.value = "0";
  engine.setMasterGain(0);
  el.masterDbReadout.textContent = "0.0 dB";
  el.masterDbReadout.classList.remove("is-boost");
};
el.masterFader.addEventListener("dblclick", resetMaster);
el.masterDbReadout.addEventListener("dblclick", resetMaster);

el.btnLimiterToggle.addEventListener("click", () => {
  const next = !engine.limiterEnabled;
  engine.setLimiter(next);
  el.btnLimiterToggle.classList.toggle("active", next);
  el.btnLimiterToggle.textContent = next ? "Soft Limiter: ON" : "Soft Limiter: OFF";
});

// Model selection preview update when stems aren't separated yet
el.modelSelect.addEventListener("change", () => {
  if (!engine.hasStems()) {
    const previewIds = MODEL_STEM_PREVIEW[el.modelSelect.value] || MODEL_STEM_PREVIEW.htdemucs;
    renderStemStrips(previewIds, true);
  }
});

// Separate Stems & Presets
el.btnSeparate.addEventListener("click", startSeparation);
el.presetButtons.forEach((btn) => {
  btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
});

// Render Modal
el.btnOpenRender.addEventListener("click", openRenderModal);
el.btnCloseRender.addEventListener("click", () => { el.renderModal.hidden = true; });
el.btnCancelRender.addEventListener("click", () => { el.renderModal.hidden = true; });
el.renderModal.addEventListener("click", (e) => {
  if (e.target === el.renderModal) el.renderModal.hidden = true;
});
el.btnStartRender.addEventListener("click", runServerRender);

// Initial boot
async function boot() {
  const initialPreview = MODEL_STEM_PREVIEW[el.modelSelect.value] || MODEL_STEM_PREVIEW.htdemucs;
  renderStemStrips(initialPreview, true);
  requestAnimationFrame(animationLoop);
  try {
    const res = await fetch("/api/health");
    const info = await res.json();
    const dev = (info.device || "cpu").toUpperCase();
    const gpuShort = info.gpu_name && info.device === "cuda"
      ? info.gpu_name.replace(/NVIDIA GeForce\s*/i, "").replace(/\s*Laptop GPU/i, "")
      : "";
    el.deviceTag.textContent = gpuShort ? `${dev} · ${gpuShort}` : dev;
  } catch (_) {
    setStatus("error", "Backend belum merespons.");
  }
}

boot();
