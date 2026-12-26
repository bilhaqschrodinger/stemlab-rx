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

function dbToLinear(db: number): number {
  if (db <= -59.5) return 0;
  return Math.pow(10, db / 20);
}

export default function StudioSaaS() {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [modelId, setModelId] = useState<string>("mel_roformer_inst_v2");
  const [shifts, setShifts] = useState<number>(1);
  const [busy, setBusy] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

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
      // Ignore transient network errors on initial boot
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
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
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
      setFeedback({ kind: "error", text: "Ukuran file maksimal 100 MB." });
      return;
    }
    setSelectedFile(file);
    setFeedback(null);
  }

  async function handleSeparate() {
    if (!selectedFile || busy) return;
    if (!user) {
      setAuthOpen(true);
      setFeedback({ kind: "error", text: "Silakan login dulu (dapat 2 kredit gratis saat daftar)." });
      return;
    }

    setBusy(true);
    setFeedback({
      kind: "ok",
      text: `Mengirim ke GPU Cloud (${selectedModel.name})... Estimasi 30–90 detik.`,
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
        throw new Error(errData.detail || "Gagal memisahkan audio.");
      }

      const remaining = res.headers.get("X-StemLab-Credits-Remaining");
      const elapsed = res.headers.get("X-StemLab-Elapsed-Sec");
      if (remaining !== null) {
        setUser((prev) => (prev ? { ...prev, credits: Number(remaining) } : prev));
      }

      const zipBlob = await res.blob();
      if (zipDownloadUrl) URL.revokeObjectURL(zipDownloadUrl);
      setZipDownloadUrl(URL.createObjectURL(zipBlob));

      // Unzip stems in browser and decode for real-time Web Audio playback
      const zip = await JSZip.loadAsync(zipBlob);
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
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
        text: `Selesai${elapsed ? ` (${elapsed} detik)` : ""}! ${decoded.length} stem siap diputar, di-mix, dan di-download.`,
      });
    } catch (err) {
      setFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : "Terjadi kesalahan saat memproses audio.",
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
      if (!res.ok) throw new Error(data.detail || "Gagal membuat transaksi QRIS.");

      if (window.snap && data.snap_token) {
        window.snap.pay(data.snap_token, {
          onSuccess: () => {
            setFeedback({
              kind: "ok",
              text: "Pembayaran berhasil! Saldo kredit akan masuk otomatis dalam beberapa detik.",
            });
            setTimeout(refreshSession, 2500);
          },
          onPending: () => {
            setFeedback({ kind: "ok", text: "Menunggu pembayaran QRIS selesai..." });
          },
          onError: () => {
            setFeedback({ kind: "error", text: "Pembayaran gagal atau dibatalkan." });
          },
        });
      } else if (data.redirect_url) {
        window.open(data.redirect_url, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : "Gagal memproses pembayaran.",
      });
    }
  }

  async function handleEmailAuth(e: React.FormEvent) {
    e.preventDefault();
    const sb = createBrowserSupabase();
    if (!sb) {
      setFeedback({ kind: "error", text: "Supabase belum dikonfigurasi di environment Vercel." });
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
            ? "Akun dibuat! Cek email verifikasi (jika aktif) lalu mulai dengan 2 kredit gratis."
            : "Login berhasil!",
      });
    } catch (err) {
      setFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : "Autentikasi gagal.",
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
        !status.supabase && "Supabase (Auth & DB)",
        !status.midtrans && "Midtrans (QRIS)",
        !status.gpuWorker && "GPU Worker (Modal/RunPod)",
      ].filter(Boolean)
    : [];

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-bars" aria-hidden="true">
            <span style={{ height: 12, background: "#2cb8e8" }} />
            <span style={{ height: 22, background: "#f5a623" }} />
            <span style={{ height: 16, background: "#2cb8e8" }} />
            <span style={{ height: 24, background: "#f5a623" }} />
          </div>
          <div>
            <h1>StemLab RX</h1>
            <small>Cloud Music Rebalance Studio</small>
          </div>
        </div>

        <div className="top-actions">
          {user ? (
            <>
              <span className="pill pill-credit mono">⚡ {user.credits} Kredit</span>
              <span className="pill">{user.email}</span>
              <a href="#pricing" className="btn btn-amber">
                Top-Up QRIS
              </a>
              <button type="button" className="btn btn-ghost" onClick={handleLogout}>
                Logout
              </button>
            </>
          ) : (
            <>
              <a href="#pricing" className="btn btn-ghost">
                Harga QRIS
              </a>
              <button type="button" className="btn btn-primary" onClick={() => setAuthOpen(true)}>
                Login / Daftar (2 Kredit Gratis)
              </button>
            </>
          )}
        </div>
      </header>

      <section className="hero">
        <h2>Hapus Vokal, Piano Tetap Jernih &amp; Anti-Fals</h2>
        <p>
          Didukung <strong>Mel-Band RoFormer Ensemble</strong> &amp; <strong>HTDemucs</strong> di
          GPU Cloud. Cukup upload MP3/WAV/FLAC dari HP Android atau laptop — bayar eceran pakai{" "}
          <strong>QRIS</strong> mulai Rp 15.000, tanpa kartu kredit &amp; tanpa langganan wajib.
        </p>

        {missingServices.length > 0 && (
          <div className="status-banner">
            <strong>Mode Preview Deploy:</strong> Integrasi belum diisi di Vercel Env:{" "}
            <span className="mono">{missingServices.join(" · ")}</span>
          </div>
        )}
      </section>

      <div className="grid-2">
        {/* Left: Upload & Separation Controls */}
        <section className="card">
          <h3>
            <span>1. Upload &amp; Pilih Engine AI</span>
            <span className="pill mono">{selectedModel.creditCost} Kredit</span>
          </h3>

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
            {selectedFile ? (
              <div>
                <strong>{selectedFile.name}</strong>
                <div style={{ color: "var(--muted)", fontSize: 12, marginTop: 4 }}>
                  {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB · Klik untuk ganti file
                </div>
              </div>
            ) : (
              <div>
                <strong>Klik atau Drop File Audio ke Sini</strong>
                <div style={{ color: "var(--muted)", fontSize: 12, marginTop: 4 }}>
                  MP3, WAV, FLAC, M4A, OGG, MP4 · Maks. 100 MB (Disarankan WAV/FLAC/320kbps)
                </div>
              </div>
            )}
          </div>

          <div className="field">
            <label htmlFor="modelSelect">AI Engine</label>
            <select
              id="modelSelect"
              className="select"
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
            >
              {AI_MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} — {m.badge} ({m.creditCost} Kredit)
                </option>
              ))}
            </select>
            <div style={{ color: "var(--muted)", fontSize: 12, marginTop: 5 }}>
              {selectedModel.description}
            </div>
          </div>

          <div className="field">
            <label htmlFor="qualitySelect">Quality</label>
            <select
              id="qualitySelect"
              className="select"
              value={shifts}
              onChange={(e) => setShifts(Number(e.target.value))}
            >
              <option value={0}>Cepat (Overlap 2)</option>
              <option value={1}>Bersih — Rekomendasi (Overlap 4)</option>
              <option value={2}>Studio HQ (Overlap 8)</option>
            </select>
          </div>

          <div className="row" style={{ marginTop: 18 }}>
            <button
              type="button"
              className="btn btn-amber"
              style={{ flex: 1 }}
              disabled={!selectedFile || busy}
              onClick={handleSeparate}
            >
              {busy ? "Memproses di GPU Cloud..." : `Separate Stems (${selectedModel.creditCost} Kredit)`}
            </button>
          </div>

          {feedback && (
            <div className={`alert ${feedback.kind === "error" ? "alert-error" : "alert-ok"}`}>
              {feedback.text}
            </div>
          )}
        </section>

        {/* Right: Live Web Audio Stem Mixer */}
        <section className="card">
          <h3>
            <span>2. Live Stem Mixer</span>
            {stems.length > 0 && (
              <div className="row">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => (isPlaying ? stopPlayback() : startPlayback())}
                >
                  {isPlaying ? "Stop" : "Play Mix"}
                </button>
                <button type="button" className="btn" onClick={applyKaraokePreset}>
                  Karaoke (-Vocals)
                </button>
              </div>
            )}
          </h3>

          {stems.length === 0 ? (
            <div style={{ color: "var(--muted)", fontSize: 13, lineHeight: 1.6, padding: "18px 0" }}>
              Hasil pemisahan stem akan langsung muncul di sini. Kamu bisa:
              <ul>
                <li>Atur volume tiap stem (Vocals / Instrumental / Bass / Drums) secara real-time</li>
                <li>Klik 1 tombol <strong>Karaoke (-Vocals)</strong> untuk cek kejernihan piano</li>
                <li>Download masing-masing stem WAV atau paket ZIP lengkap</li>
              </ul>
            </div>
          ) : (
            <div>
              {stems.map((st) => (
                <div className="stem-strip" key={st.id}>
                  <div className="stem-strip-head">
                    <strong style={{ fontSize: 13 }}>{st.name}</strong>
                    <div className="row">
                      <span className="mono" style={{ fontSize: 12, color: "var(--muted)" }}>
                        {st.muted || st.gainDb <= -59.5 ? "-∞ dB" : `${st.gainDb.toFixed(1)} dB`}
                      </span>
                      <button
                        type="button"
                        className={`btn ${st.muted ? "btn-amber" : ""}`}
                        style={{ padding: "4px 9px", fontSize: 12 }}
                        onClick={() => updateStem(st.id, { muted: !st.muted })}
                      >
                        {st.muted ? "Muted" : "Mute"}
                      </button>
                      <a
                        href={st.blobUrl}
                        download={st.name}
                        className="btn"
                        style={{ padding: "4px 9px", fontSize: 12 }}
                      >
                        WAV
                      </a>
                    </div>
                  </div>
                  <input
                    type="range"
                    className="stem-slider"
                    min={-60}
                    max={6}
                    step={0.5}
                    value={st.gainDb}
                    onChange={(e) => updateStem(st.id, { gainDb: Number(e.target.value), muted: false })}
                  />
                </div>
              ))}

              {zipDownloadUrl && (
                <a
                  href={zipDownloadUrl}
                  download={`stemlab_${modelId}_stems.zip`}
                  className="btn btn-primary"
                  style={{ width: "100%", marginTop: 8 }}
                >
                  Download Semua Stem (.ZIP)
                </a>
              )}
            </div>
          )}
        </section>
      </div>

      {/* QRIS Credit Pricing */}
      <section id="pricing" style={{ marginTop: 34 }}>
        <h2 style={{ fontSize: 20, margin: "0 0 6px" }}>Beli Kredit Eceran (QRIS / E-Wallet / VA)</h2>
        <p style={{ margin: 0, color: "var(--muted)", fontSize: 13 }}>
          Kredit tidak pernah hangus. Jika GPU gagal memproses lagu, kredit otomatis dikembalikan 100%.
        </p>

        <div className="pricing-grid">
          {CREDIT_PACKAGES.map((pkg) => (
            <div key={pkg.id} className={`price-card ${pkg.popular ? "popular" : ""}`}>
              <div>
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <strong>{pkg.name}</strong>
                  {pkg.popular && <span className="pill pill-credit">Terlaris</span>}
                </div>
                <div className="price-tag mono" style={{ marginTop: 10 }}>
                  Rp {pkg.priceIdr.toLocaleString("id-ID")}
                </div>
                <div style={{ color: "var(--cyan)", fontWeight: 600, fontSize: 13, marginTop: 4 }}>
                  {pkg.credits} Kredit Stem
                </div>
                <p style={{ color: "var(--muted)", fontSize: 12, marginTop: 8, lineHeight: 1.5 }}>
                  {pkg.tagline}
                </p>
              </div>
              <button
                type="button"
                className={`btn ${pkg.popular ? "btn-amber" : "btn-primary"}`}
                onClick={() => handleBuyPackage(pkg.id)}
              >
                Bayar pakai QRIS
              </button>
            </div>
          ))}
        </div>
      </section>

      <footer className="footer">
        <strong>StemLab RX Cloud</strong> · File audio diproses sementara di memori terisolasi dan
        otomatis dihapus setelah selesai. Pengguna bertanggung jawab penuh atas hak cipta audio yang
        diunggah (gunakan hanya untuk latihan, produksi pribadi, atau materi yang memiliki izin).
      </footer>

      {/* Auth Modal */}
      {authOpen && (
        <div className="modal-backdrop" onClick={() => setAuthOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 14 }}>
              <h3 style={{ margin: 0 }}>
                {authMode === "login" ? "Login ke StemLab RX" : "Daftar Akun Baru (+2 Kredit Gratis)"}
              </h3>
              <button type="button" className="btn btn-ghost" onClick={() => setAuthOpen(false)}>
                ✕
              </button>
            </div>
            <form onSubmit={handleEmailAuth}>
              <div className="field">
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
                <label htmlFor="authPass">Password (min. 6 karakter)</label>
                <input
                  id="authPass"
                  type="password"
                  required
                  minLength={6}
                  className="input"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </div>
              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: "100%", marginTop: 16 }}
                disabled={authBusy}
              >
                {authBusy ? "Memproses..." : authMode === "login" ? "Masuk" : "Buat Akun"}
              </button>
            </form>
            <div style={{ marginTop: 14, textAlign: "center", fontSize: 12, color: "var(--muted)" }}>
              {authMode === "login" ? (
                <>
                  Belum punya akun?{" "}
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ padding: "2px 6px", fontSize: 12, color: "var(--cyan)" }}
                    onClick={() => setAuthMode("register")}
                  >
                    Daftar (Gratis 2 Kredit)
                  </button>
                </>
              ) : (
                <>
                  Sudah punya akun?{" "}
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ padding: "2px 6px", fontSize: 12, color: "var(--cyan)" }}
                    onClick={() => setAuthMode("login")}
                  >
                    Login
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
