"use client";

import React, { useEffect, useRef, useState } from "react";
import JSZip from "jszip";
import { AI_MODELS, CREDIT_PACKAGES, MAX_UPLOAD_BYTES } from "@/lib/catalog";
import { createBrowserSupabase } from "@/lib/supabase/client";

interface UserProfile {
  id: string;
  email: string;
  credits: number;
}

interface IntegrationStatus {
  supabase: boolean;
  midtrans: boolean;
  gpuWorker: boolean;
}

interface DecodedStem {
  id: string;
  name: string;
  blobUrl: string;
  buffer: AudioBuffer;
  gainDb: number;
  muted: boolean;
}

declare global {
  interface Window {
    snap?: {
      pay: (
        token: string,
        callbacks?: {
          onSuccess?: () => void;
          onPending?: () => void;
          onError?: () => void;
          onClose?: () => void;
        },
      ) => void;
    };
  }
}

// Plausible studio vocal & acoustic piano envelope shapes for the hero Rebalance Stage
const PIANO_BARS = [
  32, 48, 62, 54, 44, 70, 82, 68, 56, 48, 76, 88, 74, 60, 52, 66, 78, 64,
  46, 58, 74, 86, 72, 62, 50, 68, 84, 76, 58, 44, 62, 72, 64, 52, 40, 34,
];
const VOCAL_BARS = [
  12, 14, 24, 68, 84, 76, 52, 22, 16, 62, 90, 82, 70, 44, 18, 14, 56, 78,
  86, 72, 36, 16, 14, 64, 88, 92, 74, 48, 20, 14, 52, 74, 66, 38, 16, 12,
];

function dbToLinear(db: number): number {
  if (db <= -59.5) return 0;
  return Math.pow(10, db / 20);
}

/* Single consistent 16px, stroke 1.5 line icon set */
function IconUpload() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
  );
}

function IconPlay() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="6 4 20 12 6 20 6 4" />
    </svg>
  );
}

function IconStop() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2" />
    </svg>
  );
}

function IconDownload() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

function IconClose() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

export default function StudioSaaS() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [modelId, setModelId] = useState<string>("mel_roformer_inst_v2");
  const [shifts, setShifts] = useState<number>(1);
  const [busy, setBusy] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Interactive Hero Rebalance Stage preview state
  const [stageMode, setStageMode] = useState<"karaoke" | "original">("karaoke");

  // Auth modal
  const [authOpen, setAuthOpen] = useState<boolean>(false);
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [email, setEmail] = useState<string>("");
  const [password, setPassword] = useState<string>("");
  const [authBusy, setAuthBusy] = useState<boolean>(false);

  // Live Multi-Stem Web Audio Mixer
  const [stems, setStems] = useState<DecodedStem[]>([]);
  const [zipDownloadUrl, setZipDownloadUrl] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const gainNodesRef = useRef<Map<string, GainNode>>(new Map());
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const selectedModel = AI_MODELS.find((m) => m.id === modelId) ?? AI_MODELS[0];

  async function refreshSession() {
    try {
      const [stRes, meRes] = await Promise.all([fetch("/api/status"), fetch("/api/me")]);
      const stJson = await stRes.json();
      const meJson = await meRes.json();
      setStatus(stJson.integrations ?? null);
      setUser(meJson.authenticated ? meJson.user : null);
    } catch {
      // Ignore transient boot error
    }
  }

  useEffect(() => {
    refreshSession();
    return () => {
      stopPlayback();
    };
  }, []);

  function stopPlayback() {
    for (const s of sourcesRef.current) {
      try {
        s.stop();
        s.disconnect();
      } catch {
        // ignore
      }
    }
    sourcesRef.current = [];
    gainNodesRef.current.clear();
    setIsPlaying(false);
  }

  function startPlayback(currentStems: DecodedStem[] = stems) {
    if (currentStems.length === 0) return;
    stopPlayback();
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!audioCtxRef.current) {
      audioCtxRef.current = new AudioCtx();
    }
    const ctx = audioCtxRef.current;
    if (ctx.state === "suspended") {
      ctx.resume();
    }

    const startAt = ctx.currentTime + 0.05;
    for (const st of currentStems) {
      const src = ctx.createBufferSource();
      src.buffer = st.buffer;
      const gain = ctx.createGain();
      gain.gain.value = st.muted ? 0 : dbToLinear(st.gainDb);
      src.connect(gain);
      gain.connect(ctx.destination);
      src.start(startAt);
      sourcesRef.current.push(src);
      gainNodesRef.current.set(st.id, gain);
    }
    if (sourcesRef.current[0]) {
      sourcesRef.current[0].onended = () => setIsPlaying(false);
    }
    setIsPlaying(true);
  }

  function updateStem(stemId: string, patch: Partial<Pick<DecodedStem, "gainDb" | "muted">>) {
    setStems((prev) =>
      prev.map((s) => {
        if (s.id !== stemId) return s;
        const updated = { ...s, ...patch };
        const node = gainNodesRef.current.get(stemId);
        if (node && audioCtxRef.current) {
          node.gain.setTargetAtTime(
            updated.muted ? 0 : dbToLinear(updated.gainDb),
            audioCtxRef.current.currentTime,
            0.015,
          );
        }
        return updated;
      }),
    );
  }

  function applyKaraokePreset() {
    setStems((prev) =>
      prev.map((s) => {
        const isVocal = s.id.toLowerCase().includes("vocal");
        const nextMuted = isVocal;
        const nextDb = isVocal ? -60 : 0;
        const node = gainNodesRef.current.get(s.id);
        if (node && audioCtxRef.current) {
          node.gain.setTargetAtTime(
            nextMuted ? 0 : dbToLinear(nextDb),
            audioCtxRef.current.currentTime,
            0.015,
          );
        }
        return { ...s, muted: nextMuted, gainDb: nextDb };
      }),
    );
  }

  function onFilePicked(file: File | null) {
    if (!file) return;
    if (file.size > MAX_UPLOAD_BYTES) {
      setFeedback({ kind: "error", text: "Ukuran file maksimal 100 MB" });
      return;
    }
    setSelectedFile(file);
    setFeedback(null);
  }

  async function handleSeparate() {
    if (!selectedFile || busy) return;
    if (!user) {
      setAuthOpen(true);
      setFeedback({ kind: "error", text: "Masuk terlebih dahulu untuk mulai memisahkan stem" });
      return;
    }

    setBusy(true);
    setFeedback({
      kind: "ok",
      text: `Memproses dengan ${selectedModel.name} di GPU cloud (estimasi 30–90 detik)`,
    });
    stopPlayback();

    try {
      const form = new FormData();
      form.append("file", selectedFile);
      form.append("model_id", modelId);
      form.append("shifts", String(shifts));

      const res = await fetch("/api/separate", { method: "POST", body: form });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({ detail: `HTTP ${res.status}` }));
        throw new Error(errData.detail || "Gagal memisahkan audio");
      }

      const remaining = res.headers.get("X-StemLab-Credits-Remaining");
      const elapsed = res.headers.get("X-StemLab-Elapsed-Sec");
      if (remaining !== null) {
        setUser((prev) => (prev ? { ...prev, credits: Number(remaining) } : prev));
      }

      const zipBlob = await res.blob();
      if (zipDownloadUrl) URL.revokeObjectURL(zipDownloadUrl);
      setZipDownloadUrl(URL.createObjectURL(zipBlob));

      const zip = await JSZip.loadAsync(zipBlob);
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!audioCtxRef.current) audioCtxRef.current = new AudioCtx();
      const ctx = audioCtxRef.current;

      const decoded: DecodedStem[] = [];
      for (const [name, entry] of Object.entries(zip.files)) {
        if (entry.dir || !name.toLowerCase().endsWith(".wav")) continue;
        const arrBuf = await entry.async("arraybuffer");
        const wavBlob = new Blob([arrBuf], { type: "audio/wav" });
        const audioBuf = await ctx.decodeAudioData(arrBuf.slice(0));
        const cleanId = name.replace(/\.wav$/i, "");
        decoded.push({
          id: cleanId,
          name,
          blobUrl: URL.createObjectURL(wavBlob),
          buffer: audioBuf,
          gainDb: 0,
          muted: false,
        });
      }

      setStems(decoded);
      setFeedback({
        kind: "ok",
        text: `Selesai${elapsed ? ` dalam ${elapsed} detik` : ""} — ${decoded.length} stem siap diputar dan diunduh`,
      });
    } catch (err) {
      setFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : "Terjadi kesalahan saat memproses audio",
      });
      await refreshSession();
    } finally {
      setBusy(false);
    }
  }

  async function handleBuyPackage(packageId: string) {
    if (!user) {
      setAuthOpen(true);
      return;
    }
    setFeedback(null);
    try {
      const res = await fetch("/api/payments/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ package_id: packageId }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Gagal membuat transaksi QRIS");

      if (window.snap && data.snap_token) {
        window.snap.pay(data.snap_token, {
          onSuccess: () => {
            setFeedback({
              kind: "ok",
              text: "Pembayaran diterima — saldo kredit akan bertambah otomatis",
            });
            setTimeout(refreshSession, 2500);
          },
          onPending: () => {
            setFeedback({ kind: "ok", text: "Menunggu konfirmasi pembayaran QRIS" });
          },
          onError: () => {
            setFeedback({ kind: "error", text: "Pembayaran gagal atau dibatalkan" });
          },
        });
      } else if (data.redirect_url) {
        window.open(data.redirect_url, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : "Gagal memproses pembayaran",
      });
    }
  }

  async function handleEmailAuth(e: React.FormEvent) {
    e.preventDefault();
    const sb = createBrowserSupabase();
    if (!sb) {
      setFeedback({ kind: "error", text: "Supabase belum dikonfigurasi di environment Vercel" });
      return;
    }
    setAuthBusy(true);
    try {
      const res =
        authMode === "login"
          ? await sb.auth.signInWithPassword({ email, password })
          : await sb.auth.signUp({ email, password });

      if (res.error) throw res.error;
      setAuthOpen(false);
      setEmail("");
      setPassword("");
      await refreshSession();
      setFeedback({
        kind: "ok",
        text:
          authMode === "register"
            ? "Akun dibuat dengan 2 kredit awal — periksa email verifikasi jika diminta"
            : "Berhasil masuk",
      });
    } catch (err) {
      setFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : "Autentikasi gagal",
      });
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleLogout() {
    const sb = createBrowserSupabase();
    if (sb) await sb.auth.signOut();
    setUser(null);
    stopPlayback();
  }

  const missingServices = status
    ? [
        !status.supabase && "Supabase",
        !status.midtrans && "Midtrans QRIS",
        !status.gpuWorker && "GPU Worker",
      ].filter(Boolean)
    : [];

  return (
    <div className="shell">
      {/* Quiet Studio Top Navigation */}
      <header className="topbar">
        <a href="#studio" className="brand">
          <span className="brand-mark" aria-hidden="true">
            <span style={{ height: 8 }} />
            <span style={{ height: 15 }} />
            <span style={{ height: 11 }} />
            <span style={{ height: 16 }} />
          </span>
          <span className="brand-name">StemLab RX</span>
          <span className="brand-context">Music Rebalance</span>
        </a>

        <nav className="nav-right" aria-label="Utama">
          <a href="#studio" className="nav-link">
            Studio
          </a>
          <a href="#pricing" className="nav-link">
            Harga QRIS
          </a>

          {user ? (
            <>
              <span className="nav-meta mono">
                <span className="status-dot" />
                {user.credits} kredit
              </span>
              <button type="button" className="nav-link" onClick={handleLogout}>
                Keluar
              </button>
              <a href="#pricing" className="btn btn-primary btn-sm">
                Beli kredit
              </a>
            </>
          ) : (
            <>
              <button type="button" className="nav-link" onClick={() => { setAuthMode("login"); setAuthOpen(true); }}>
                Masuk
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => { setAuthMode("register"); setAuthOpen(true); }}
              >
                Mulai gratis
              </button>
            </>
          )}
        </nav>
      </header>

      {/* Asymmetric Split Hero + Live Rebalance Stage Moment */}
      <section className="hero">
        <div>
          <h1 className="hero-headline">
            Pisahkan vokal tanpa merusak nada piano
          </h1>
          <p className="hero-sub">
            Studio pemisah stem berbasis Mel-Band RoFormer Ensemble dan HTDemucs di GPU cloud.
            Dirancang untuk penyanyi cover, musisi akustik, dan sound engineer — bayar eceran lewat
            QRIS tanpa langganan bulanan.
          </p>
          <div className="hero-actions">
            <a href="#studio" className="btn btn-primary btn-lg">
              Buka studio
            </a>
            <a href="#pricing" className="btn btn-lg">
              Lihat tarif QRIS
            </a>
          </div>
        </div>

        {/* Moment 1: Interactive Rebalance Stage */}
        <div className="stage-panel" aria-label="Pratinjau pemisahan stem">
          <div className="stage-header">
            <span className="stage-title mono">
              <span className="status-dot" />
              Ensemble Inst V1E + V2 · 44.1 kHz
            </span>
            <div className="segmented" role="group" aria-label="Mode pratinjau">
              <button
                type="button"
                className={`seg-btn ${stageMode === "karaoke" ? "active" : ""}`}
                onClick={() => setStageMode("karaoke")}
              >
                Karaoke (-Vocals)
              </button>
              <button
                type="button"
                className={`seg-btn ${stageMode === "original" ? "active" : ""}`}
                onClick={() => setStageMode("original")}
              >
                Original
              </button>
            </div>
          </div>

          <div className="track-lane">
            <div className="track-lane-head">
              <span className="track-lane-name">Vocals</span>
              <span className="track-lane-db mono">
                {stageMode === "karaoke" ? "-∞ dB · Muted" : "0.0 dB"}
              </span>
            </div>
            <div className="wave-bars" aria-hidden="true">
              {VOCAL_BARS.map((h, i) => (
                <span
                  key={i}
                  className={`wave-bar vocal ${stageMode === "karaoke" ? "muted" : ""}`}
                  style={{ height: `${h}%` }}
                />
              ))}
            </div>
          </div>

          <div className="track-lane">
            <div className="track-lane-head">
              <span className="track-lane-name">Instrumental (Piano &amp; Music)</span>
              <span className="track-lane-db active mono">0.0 dB · Intact</span>
            </div>
            <div className="wave-bars" aria-hidden="true">
              {PIANO_BARS.map((h, i) => (
                <span key={i} className="wave-bar piano" style={{ height: `${h}%` }} />
              ))}
            </div>
          </div>

          <div className="db-scale mono" aria-hidden="true">
            <span>-∞</span>
            <span>-24</span>
            <span>-12</span>
            <span>-6</span>
            <span>0 dB</span>
            <span>+6</span>
          </div>
        </div>
      </section>

      {missingServices.length > 0 && (
        <div className="notice-bar">
          <span className="status-dot warn" />
          <span>
            Mode pratinjau deploy — env Vercel yang belum diisi:{" "}
            <span className="mono">{missingServices.join(", ")}</span>
          </span>
        </div>
      )}

      {/* Main Studio Workspace */}
      <section id="studio" className="studio-section">
        <div className="section-head">
          <h2 className="section-title">Studio pemisahan stem</h2>
          <span className="section-meta mono">
            {user ? `${user.email} · ${user.credits} kredit tersedia` : "2 kredit gratis saat daftar"}
          </span>
        </div>

        <div className="studio-grid">
          {/* Left: Upload & Engine */}
          <div className="panel">
            <div className="panel-head">
              <h3 className="panel-title">Sumber audio &amp; model</h3>
              <span className="section-meta mono">{selectedModel.creditCost} kredit / proses</span>
            </div>

            <div
              className="dropzone"
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                onFilePicked(e.dataTransfer.files?.[0] ?? null);
              }}
            >
              <input
                ref={fileInputRef}
                type="file"
                hidden
                accept="audio/*,video/*,.mp3,.wav,.flac,.m4a,.aac,.ogg,.opus,.mp4"
                onChange={(e) => onFilePicked(e.target.files?.[0] ?? null)}
              />
              <div className="dropzone-icon">
                <IconUpload />
              </div>
              {selectedFile ? (
                <>
                  <div className="dropzone-title">{selectedFile.name}</div>
                  <div className="dropzone-sub mono">
                    {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB · Klik untuk mengganti
                  </div>
                </>
              ) : (
                <>
                  <div className="dropzone-title">Pilih atau seret file audio</div>
                  <div className="dropzone-sub">
                    WAV, FLAC, MP3 320 kbps, M4A, OGG, MP4 · Maksimal 100 MB
                  </div>
                </>
              )}
            </div>

            <div className="field">
              <label htmlFor="modelSelect">Engine AI</label>
              <select
                id="modelSelect"
                className="select"
                value={modelId}
                onChange={(e) => setModelId(e.target.value)}
              >
                {AI_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} ({m.creditCost} kredit)
                  </option>
                ))}
              </select>
              <div className="field-hint">{selectedModel.description}</div>
            </div>

            <div className="field">
              <label htmlFor="qualitySelect">Kualitas overlap</label>
              <select
                id="qualitySelect"
                className="select"
                value={shifts}
                onChange={(e) => setShifts(Number(e.target.value))}
              >
                <option value={0}>Cepat (overlap 2)</option>
                <option value={1}>Bersih — standar (overlap 4)</option>
                <option value={2}>Studio HQ (overlap 8)</option>
              </select>
            </div>

            <div style={{ marginTop: 20 }}>
              <button
                type="button"
                className="btn btn-primary btn-lg"
                style={{ width: "100%" }}
                disabled={!selectedFile || busy}
                onClick={handleSeparate}
              >
                {busy
                  ? "Memproses di GPU cloud..."
                  : `Pisahkan stem (${selectedModel.creditCost} kredit)`}
              </button>
            </div>

            {feedback && (
              <div className={`alert ${feedback.kind === "error" ? "alert-error" : "alert-ok"}`}>
                {feedback.text}
              </div>
            )}
          </div>

          {/* Right: Moment 2 — Hardware-grade Channel Strips */}
          <div className="panel">
            <div className="panel-head">
              <h3 className="panel-title">Mixer stem real-time</h3>
              {stems.length > 0 && (
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => (isPlaying ? stopPlayback() : startPlayback())}
                  >
                    {isPlaying ? <IconStop /> : <IconPlay />}
                    {isPlaying ? "Stop" : "Putar"}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={applyKaraokePreset}>
                    Karaoke
                  </button>
                </div>
              )}
            </div>

            {stems.length === 0 ? (
              <div className="empty-mixer">
                Stem hasil pemisahan akan muncul di sini dalam format WAV stereo 44.1 kHz.
                <ul>
                  <li>Atur level dB tiap instrumen secara langsung saat diputar</li>
                  <li>Bandingkan hasil piano bersih dengan preset Karaoke (-Vocals)</li>
                  <li>Unduh stem satu per satu (WAV) atau paket lengkap (ZIP)</li>
                </ul>
                <div className="db-scale mono" style={{ marginTop: 20 }} aria-hidden="true">
                  <span>-∞</span>
                  <span>-24</span>
                  <span>-12</span>
                  <span>-6</span>
                  <span>0 dB</span>
                  <span>+6</span>
                </div>
              </div>
            ) : (
              <div>
                {stems.map((st) => (
                  <div className="channel-strip" key={st.id}>
                    <div className="channel-head">
                      <span className="channel-name">{st.name}</span>
                      <div className="channel-controls">
                        <span className="db-readout mono">
                          {st.muted || st.gainDb <= -59.5 ? "-∞ dB" : `${st.gainDb.toFixed(1)} dB`}
                        </span>
                        <button
                          type="button"
                          className={`btn btn-sm ${st.muted ? "btn-accent-active" : ""}`}
                          onClick={() => updateStem(st.id, { muted: !st.muted })}
                        >
                          {st.muted ? "Muted" : "Mute"}
                        </button>
                        <a href={st.blobUrl} download={st.name} className="btn btn-sm" title="Unduh WAV">
                          <IconDownload />
                          WAV
                        </a>
                      </div>
                    </div>
                    <input
                      type="range"
                      className="fader"
                      min={-60}
                      max={6}
                      step={0.5}
                      value={st.gainDb}
                      aria-label={`Volume ${st.name}`}
                      onChange={(e) =>
                        updateStem(st.id, { gainDb: Number(e.target.value), muted: false })
                      }
                    />
                  </div>
                ))}

                <div className="db-scale mono" style={{ marginBottom: 16 }} aria-hidden="true">
                  <span>-∞</span>
                  <span>-24</span>
                  <span>-12</span>
                  <span>-6</span>
                  <span>0 dB</span>
                  <span>+6</span>
                </div>

                {zipDownloadUrl && (
                  <a
                    href={zipDownloadUrl}
                    download={`stemlab_${modelId}_stems.zip`}
                    className="btn btn-primary btn-lg"
                    style={{ width: "100%" }}
                  >
                    <IconDownload />
                    Unduh semua stem (.zip)
                  </a>
                )}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Asymmetric QRIS Pricing Table */}
      <section id="pricing" className="pricing-section">
        <div className="pricing-copy">
          <h2 className="section-title">Kredit eceran lewat QRIS</h2>
          <p>
            Tanpa langganan otomatis dan tanpa kartu kredit. Saldo kredit tidak memiliki masa
            kedaluwarsa. Jika proses di GPU worker gagal karena alasan teknis, kredit dikembalikan
            otomatis ke akun kamu.
          </p>
          <p className="mono" style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 16 }}>
            1 kredit = 1 lagu (Inst V2, Duality V2, BS-RoFormer, HTDemucs) · 2 kredit = Ensemble
            Studio (2 model)
          </p>
        </div>

        <div className="pricing-list">
          {CREDIT_PACKAGES.map((pkg) => {
            const perCredit = Math.round(pkg.priceIdr / pkg.credits);
            return (
              <div className="pricing-row" key={pkg.id}>
                <div>
                  <div className="pricing-row-name">
                    <span>{pkg.name}</span>
                    {pkg.popular && <span className="pricing-row-tag mono">Pilihan studio</span>}
                  </div>
                  <div className="pricing-row-sub">
                    {pkg.credits} kredit · Rp {perCredit.toLocaleString("id-ID")} per kredit
                  </div>
                </div>
                <div className="pricing-row-price mono">
                  <div className="pricing-amount">Rp {pkg.priceIdr.toLocaleString("id-ID")}</div>
                  <div className="pricing-unit">QRIS / E-Wallet / VA</div>
                </div>
                <div className="pricing-row-action">
                  <button
                    type="button"
                    className={`btn btn-sm ${pkg.popular ? "btn-primary" : ""}`}
                    onClick={() => handleBuyPackage(pkg.id)}
                  >
                    Beli paket
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <footer className="footer">
        <span>
          StemLab RX — Audio diproses di folder sementara terisolasi dan langsung dihapus setelah
          selesai.
        </span>
        <span>Pengguna bertanggung jawab penuh atas hak cipta materi audio yang diunggah.</span>
      </footer>

      {/* Auth Modal */}
      {authOpen && (
        <div className="modal-backdrop" onClick={() => setAuthOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head">
              <h3 className="panel-title">
                {authMode === "login" ? "Masuk ke StemLab RX" : "Buat akun baru"}
              </h3>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label="Tutup"
                onClick={() => setAuthOpen(false)}
              >
                <IconClose />
              </button>
            </div>
            <form onSubmit={handleEmailAuth}>
              <div className="field" style={{ marginTop: 0 }}>
                <label htmlFor="authEmail">Email</label>
                <input
                  id="authEmail"
                  type="email"
                  required
                  className="input"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="nama@email.com"
                />
              </div>
              <div className="field">
                <label htmlFor="authPass">Kata sandi</label>
                <input
                  id="authPass"
                  type="password"
                  required
                  minLength={6}
                  className="input"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Minimal 6 karakter"
                />
              </div>
              <button
                type="submit"
                className="btn btn-primary btn-lg"
                style={{ width: "100%", marginTop: 20 }}
                disabled={authBusy}
              >
                {authBusy ? "Memproses..." : authMode === "login" ? "Masuk" : "Daftar (2 kredit gratis)"}
              </button>
            </form>
            <div style={{ marginTop: 16, textAlign: "center", fontSize: 13, color: "var(--text-muted)" }}>
              {authMode === "login" ? (
                <>
                  Belum punya akun?{" "}
                  <button
                    type="button"
                    className="nav-link"
                    style={{ color: "var(--text-primary)", fontSize: 13 }}
                    onClick={() => setAuthMode("register")}
                  >
                    Daftar
                  </button>
                </>
              ) : (
                <>
                  Sudah punya akun?{" "}
                  <button
                    type="button"
                    className="nav-link"
                    style={{ color: "var(--text-primary)", fontSize: 13 }}
                    onClick={() => setAuthMode("login")}
                  >
                    Masuk
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
