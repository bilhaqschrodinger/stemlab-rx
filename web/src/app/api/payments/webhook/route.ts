import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { createServiceSupabase } from "@/lib/supabase/server";

interface MidtransNotification {
  order_id?: string;
  status_code?: string;
  gross_amount?: string;
  signature_key?: string;
  transaction_status?: string;
  fraud_status?: string;
  transaction_id?: string;
}

function verifyMidtransSignature(payload: MidtransNotification, serverKey: string): boolean {
  if (!payload.order_id || !payload.status_code || !payload.gross_amount || !payload.signature_key) {
    return false;
  }
  const raw = `${payload.order_id}${payload.status_code}${payload.gross_amount}${serverKey}`;
  const expected = crypto.createHash("sha512").update(raw).digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(payload.signature_key.toLowerCase(), "utf8");
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

export async function POST(req: Request) {
  const serverKey = process.env.MIDTRANS_SERVER_KEY?.trim();
  const serviceDb = createServiceSupabase();
  if (!serverKey || !serviceDb) {
    return NextResponse.json({ detail: "Not configured" }, { status: 503 });
  }

  let payload: MidtransNotification;
  try {
    payload = await req.json();
  } catch {
    return NextResponse.json({ detail: "Invalid JSON" }, { status: 400 });
  }

  // 1. Cryptographic SHA-512 signature check (constant-time)
  if (!verifyMidtransSignature(payload, serverKey)) {
    return NextResponse.json({ detail: "Invalid signature" }, { status: 403 });
  }

  const orderId = String(payload.order_id);
  const txStatus = String(payload.transaction_status || "");
  const fraudStatus = String(payload.fraud_status || "accept");

  // 2. Verify gross_amount matches our DB order (prevents tampered amount)
  const { data: order } = await serviceDb
    .from("payment_orders")
    .select("order_id, gross_amount, status")
    .eq("order_id", orderId)
    .single();

  if (!order) {
    return NextResponse.json({ detail: "Order not found" }, { status: 404 });
  }

  const paidAmount = Math.round(Number(payload.gross_amount));
  if (paidAmount !== order.gross_amount) {
    return NextResponse.json({ detail: "Amount mismatch" }, { status: 400 });
  }

  // 3. Settle idempotently only on confirmed payment
  const isPaid =
    txStatus === "settlement" || (txStatus === "capture" && fraudStatus === "accept");

  if (isPaid) {
    await serviceDb.rpc("settle_payment_atomic", {
      p_order_id: orderId,
      p_transaction_id: String(payload.transaction_id || ""),
    });
  } else if (txStatus === "expire") {
    await serviceDb
      .from("payment_orders")
      .update({ status: "expired" })
      .eq("order_id", orderId)
      .eq("status", "pending");
  } else if (txStatus === "cancel" || txStatus === "deny") {
    await serviceDb
      .from("payment_orders")
      .update({ status: "failed" })
      .eq("order_id", orderId)
      .eq("status", "pending");
  }

  return NextResponse.json({ ok: true });
}
