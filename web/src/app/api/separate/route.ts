import { NextResponse } from "next/server";
import { ALLOWED_EXTENSIONS, MAX_UPLOAD_BYTES, MODEL_MAP } from "@/lib/catalog";
import { checkRateLimit } from "@/lib/rateLimit";
import { createServerSupabase, createServiceSupabase } from "@/lib/supabase/server";

export const maxDuration = 300; // Vercel Pro/Fluid Compute up to 5 min

function sanitizeFilename(raw: string): string {
  const base = (raw || "audio.wav").split(/[\\/]/).pop() || "audio.wav";
  return base.replace(/[^A-Za-z0-9._ -]+/g, "_").slice(0, 120) || "audio.wav";
}

function getExtension(filename: string): string {
  const idx = filename.lastIndexOf(".");
  return idx >= 0 ? filename.slice(idx).toLowerCase() : "";
}

export async function POST(req: Request) {
  // 1. Verify server configuration (fail-closed)
  const workerUrl = process.env.GPU_WORKER_URL?.trim().replace(/\/+$/, "");
  const workerSecret = process.env.GPU_WORKER_SECRET?.trim();
  if (!workerUrl || !workerSecret) {
    return NextResponse.json(
      { detail: "GPU Worker belum terhubung. Pasang GPU_WORKER_URL & GPU_WORKER_SECRET di Vercel." },
      { status: 503 },
    );
  }

  // 2. Verify authenticated user via Supabase Auth (never trust client user_id)
  const supabase = await createServerSupabase();
  const serviceDb = createServiceSupabase();
  if (!supabase || !serviceDb) {
    return NextResponse.json(
      { detail: "Supabase Auth/Database belum dikonfigurasi." },
      { status: 503 },
    );
  }

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json(
      { detail: "Silakan login terlebih dahulu untuk memisahkan stem." },
      { status: 401 },
    );
  }

  // 3. Per-user rate limit (max 5 separation jobs per 10 minutes)
  const rl = checkRateLimit(`separate:${user.id}`, 5, 10 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { detail: `Terlalu banyak permintaan. Coba lagi dalam ${rl.retryAfterSec} detik.` },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } },
    );
  }

  // 4. Parse and strictly validate multipart form inputs
  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
    return NextResponse.json({ detail: "Payload upload tidak valid." }, { status: 400 });
  }

  const file = formData.get("file");
  const modelId = String(formData.get("model_id") || "mel_roformer_inst_v2");
  const shiftsRaw = Number(formData.get("shifts") ?? 1);
  const shifts = Number.isInteger(shiftsRaw) && shiftsRaw >= 0 && shiftsRaw <= 2 ? shiftsRaw : 1;

  const modelSpec = MODEL_MAP.get(modelId);
  if (!modelSpec) {
    return NextResponse.json({ detail: "Model AI tidak dikenal." }, { status: 400 });
  }

  if (!(file instanceof File) || file.size === 0) {
    return NextResponse.json({ detail: "File audio wajib diunggah." }, { status: 400 });
  }

  if (file.size > MAX_UPLOAD_BYTES) {
    return NextResponse.json({ detail: "Ukuran file melebihi batas 100 MB." }, { status: 413 });
  }

  const safeName = sanitizeFilename(file.name);
  const ext = getExtension(safeName);
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return NextResponse.json(
      { detail: "Format file tidak didukung. Gunakan MP3, WAV, FLAC, M4A, OGG, atau MP4." },
      { status: 400 },
    );
  }

  // 5. Atomic credit deduction BEFORE invoking paid GPU (prevents race-condition double-spend)
  const { data: remainingCredits, error: deductErr } = await serviceDb.rpc(
    "deduct_credits_atomic",
    {
      p_user_id: user.id,
      p_cost: modelSpec.creditCost,
    },
  );

  if (deductErr) {
    return NextResponse.json({ detail: "Gagal memverifikasi saldo kredit." }, { status: 500 });
  }
  if (typeof remainingCredits !== "number" || remainingCredits < 0) {
    return NextResponse.json(
      {
        detail: `Kredit tidak cukup. Model ${modelSpec.name} membutuhkan ${modelSpec.creditCost} kredit.`,
      },
      { status: 402 },
    );
  }

  // Record audit job row
  const { data: jobRow } = await serviceDb
    .from("separation_jobs")
    .insert({
      user_id: user.id,
      filename: safeName,
      model_id: modelId,
      shifts,
      credits_charged: modelSpec.creditCost,
      status: "processing",
    })
    .select("id")
    .single();

  // 6. Forward audio to pluggable GPU Worker (Modal / RunPod / Colab) using server-only Bearer secret
  const upstreamForm = new FormData();
  upstreamForm.append("file", file, safeName);
  upstreamForm.append("model_id", modelId);
  upstreamForm.append("shifts", String(shifts));

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(`${workerUrl}/separate`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${workerSecret}`,
      },
      body: upstreamForm,
    });
  } catch {
    // Auto-refund credits if worker is unreachable
    await serviceDb.rpc("refund_credits_atomic", {
      p_user_id: user.id,
      p_amount: modelSpec.creditCost,
    });
    if (jobRow?.id) {
      await serviceDb
        .from("separation_jobs")
        .update({ status: "refunded" })
        .eq("id", jobRow.id);
    }
    return NextResponse.json(
      { detail: "GPU Worker sedang tidak dapat dihubungi. Kredit kamu otomatis dikembalikan." },
      { status: 502 },
    );
  }

  if (!upstreamRes.ok) {
    // Auto-refund credits on worker failure
    await serviceDb.rpc("refund_credits_atomic", {
      p_user_id: user.id,
      p_amount: modelSpec.creditCost,
    });
    if (jobRow?.id) {
      await serviceDb
        .from("separation_jobs")
        .update({ status: "refunded" })
        .eq("id", jobRow.id);
    }
    return NextResponse.json(
      { detail: "Pemisahan audio gagal di GPU Worker. Kredit kamu otomatis dikembalikan." },
      { status: upstreamRes.status >= 400 && upstreamRes.status < 500 ? upstreamRes.status : 502 },
    );
  }

  const zipBytes = await upstreamRes.arrayBuffer();
  const elapsedSec = Number(upstreamRes.headers.get("X-StemLab-Elapsed-Sec") || 0) || null;

  if (jobRow?.id) {
    await serviceDb
      .from("separation_jobs")
      .update({ status: "completed", elapsed_sec: elapsedSec })
      .eq("id", jobRow.id);
  }

  return new NextResponse(zipBytes, {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${safeName.replace(/\.[^.]+$/, "")}_${modelId}_stems.zip"`,
      "X-StemLab-Credits-Remaining": String(remainingCredits),
      "X-StemLab-Elapsed-Sec": String(elapsedSec ?? ""),
      "Cache-Control": "no-store",
    },
  });
}
