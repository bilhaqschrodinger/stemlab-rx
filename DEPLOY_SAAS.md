# Deploy StemLab RX SaaS (Vercel + Supabase + Midtrans QRIS + Pluggable GPU)

Panduan men-deploy folder `web/` ke **Vercel** dengan arsitektur keamanan produksi (RLS ketat, kredit atomik + auto-refund, verifikasi signature webhook SHA-512, dan GPU worker pluggable).

---

## 1. Setup Database & Auth di Supabase (Gratis)
1. Buat project baru di [https://supabase.com](https://supabase.com).
2. Buka **SQL Editor** → jalankan seluruh isi file `web/supabase/schema.sql`.
3. Ambil kunci di **Project Settings → API**:
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY` *(Hanya untuk server Vercel — JANGAN pernah ditaruh di client!)*

## 2. Setup Pembayaran QRIS di Midtrans (Gratis daftar)
1. Daftar di [https://dashboard.midtrans.com](https://dashboard.midtrans.com) (bisa tes dulu di mode **Sandbox**).
2. Ambil `Client Key` (`NEXT_PUBLIC_MIDTRANS_CLIENT_KEY`) dan `Server Key` (`MIDTRANS_SERVER_KEY`).
3. Di **Settings → Configuration → Payment Notification URL**, masukkan:
   `https://<domain-vercel-kamu>/api/payments/webhook`

## 3. Deploy ke Vercel
1. Buka [https://vercel.com/new](https://vercel.com/new) → Import repo **`bilhaqschrodinger/stemlab-rx`**.
2. Set **Root Directory** = **`web`**.
3. Masukkan Environment Variables sesuai `web/.env.example`:
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `NEXT_PUBLIC_MIDTRANS_CLIENT_KEY`
   - `NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION` (`false` untuk sandbox, `true` untuk live)
   - `MIDTRANS_SERVER_KEY`
   - `GPU_WORKER_URL` *(URL Modal / RunPod / Colab Worker kamu)*
   - `GPU_WORKER_SECRET` *(Token rahasia yang sama dengan `STEMLAB_WORKER_SECRET` di worker)*
4. Klik **Deploy**!

---

## Ringkasan Keamanan yang Sudah Diterapkan
- **Strict RLS + Atomic Credit RPC:** User tidak bisa mengubah kreditnya sendiri dari browser; pemotongan kredit bersifat atomik di PostgreSQL (`WHERE credits >= cost`) untuk mencegah *race condition*, dan otomatis **refund** jika GPU worker gagal.
- **Server-Authoritative Pricing + SHA-512 Webhook:** Client hanya mengirim `package_id`; webhook Midtrans diverifikasi dengan `crypto.timingSafeEqual` (SHA-512) dan di-settle secara idempoten (anti *replay attack*).
- **Zero Secret Exposure:** `GPU_WORKER_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, dan `MIDTRANS_SERVER_KEY` hanya dibaca oleh route server Next.js.
- **Security Headers & Rate Limiting:** CSP ketat, `X-Frame-Options: DENY`, `HSTS`, `X-Content-Type-Options: nosniff`, validasi ukuran & ekstensi file, serta rate limiting per user.
