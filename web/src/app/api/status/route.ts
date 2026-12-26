import { NextResponse } from "next/server";
import { isSupabaseServerConfigured } from "@/lib/supabase/server";

export async function GET() {
  const supabaseReady = isSupabaseServerConfigured();
  const midtransReady = Boolean(
    process.env.MIDTRANS_SERVER_KEY && process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY,
  );
  const gpuWorkerReady = Boolean(
    process.env.GPU_WORKER_URL && process.env.GPU_WORKER_SECRET,
  );

  return NextResponse.json({
    status: "ok",
    integrations: {
      supabase: supabaseReady,
      midtrans: midtransReady,
      gpuWorker: gpuWorkerReady,
    },
  });
}
