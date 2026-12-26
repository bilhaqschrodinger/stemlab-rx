import { NextResponse } from "next/server";
import { createServerSupabase } from "@/lib/supabase/server";

export async function GET() {
  const supabase = await createServerSupabase();
  if (!supabase) {
    return NextResponse.json({ authenticated: false, configured: false, user: null });
  }

  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    return NextResponse.json({ authenticated: false, configured: true, user: null });
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("id, email, credits, created_at")
    .eq("id", user.id)
    .single();

  const { data: jobs } = await supabase
    .from("separation_jobs")
    .select("id, filename, model_id, credits_charged, status, elapsed_sec, created_at")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false })
    .limit(10);

  return NextResponse.json({
    authenticated: true,
    configured: true,
    user: {
      id: user.id,
      email: profile?.email ?? user.email ?? "",
      credits: profile?.credits ?? 0,
    },
    recentJobs: jobs ?? [],
  });
}
