import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { PACKAGE_MAP } from "@/lib/catalog";
import { checkRateLimit } from "@/lib/rateLimit";
import { createServerSupabase, createServiceSupabase } from "@/lib/supabase/server";

export async function POST(req: Request) {
  const serverKey = process.env.MIDTRANS_SERVER_KEY?.trim();
  const isProd = process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION === "true";

  if (!serverKey) {
    return NextResponse.json(
      { detail: "Midtrans QRIS belum dikonfigurasi di server." },
      { status: 503 },
    );
  }

  const supabase = await createServerSupabase();
  const serviceDb = createServiceSupabase();
  if (!supabase || !serviceDb) {
    return NextResponse.json({ detail: "Supabase belum dikonfigurasi." }, { status: 503 });
  }

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ detail: "Silakan login terlebih dahulu." }, { status: 401 });
  }

  const rl = checkRateLimit(`pay:${user.id}`, 10, 10 * 60 * 1000);
  if (!rl.allowed) {
    return NextResponse.json(
      { detail: "Terlalu banyak permintaan pembayaran. Coba lagi sebentar." },
      { status: 429 },
    );
  }

  let body: { package_id?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ detail: "Body JSON tidak valid." }, { status: 400 });
  }

  // Server-authoritative pricing lookup — client NEVER supplies price or credit count
  const pkg = PACKAGE_MAP.get(String(body.package_id || ""));
  if (!pkg) {
    return NextResponse.json({ detail: "Paket kredit tidak valid." }, { status: 400 });
  }

  const orderId = `SLRX-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

  const { error: insertErr } = await serviceDb.from("payment_orders").insert({
    order_id: orderId,
    user_id: user.id,
    package_id: pkg.id,
    credits_amount: pkg.credits,
    gross_amount: pkg.priceIdr,
    status: "pending",
  });

  if (insertErr) {
    return NextResponse.json({ detail: "Gagal membuat pesanan pembayaran." }, { status: 500 });
  }

  const snapUrl = isProd
    ? "https://app.midtrans.com/snap/v1/transactions"
    : "https://app.sandbox.midtrans.com/snap/v1/transactions";

  const authHeader = "Basic " + Buffer.from(`${serverKey}:`).toString("base64");

  const snapRes = await fetch(snapUrl, {
    method: "POST",
    headers: {
      Authorization: authHeader,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      transaction_details: {
        order_id: orderId,
        gross_amount: pkg.priceIdr,
      },
      item_details: [
        {
          id: pkg.id,
          price: pkg.priceIdr,
          quantity: 1,
          name: `StemLab RX ${pkg.name} (${pkg.credits} Kredit)`,
        },
      ],
      customer_details: {
        email: user.email ?? "user@stemlab.local",
      },
      enabled_payments: [
        "other_qris",
        "gopay",
        "shopeepay",
        "bca_va",
        "bni_va",
        "bri_va",
        "permata_va",
      ],
    }),
  });

  const snapData = await snapRes.json().catch(() => null);
  if (!snapRes.ok || !snapData?.token) {
    await serviceDb.from("payment_orders").update({ status: "failed" }).eq("order_id", orderId);
    return NextResponse.json(
      { detail: "Gagal terhubung ke Midtrans QRIS. Coba lagi." },
      { status: 502 },
    );
  }

  return NextResponse.json({
    order_id: orderId,
    snap_token: snapData.token,
    redirect_url: snapData.redirect_url,
  });
}
