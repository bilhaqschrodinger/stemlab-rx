# Deploy StemLab RX Serverless GPU Worker (Modal.com — Fase 1)

Panduan cepat men-deploy **StemLab RX GPU Worker** ke **Modal.com** (NVIDIA L4, *scale-to-zero*, free credit \$30/bulan) dengan pengamanan produksi bawaan.

## Proteksi Keamanan & Biaya yang Sudah Aktif di `modal_worker.py`
- **Fail-Closed Auth:** Semua request `POST /separate` wajib menyertakan header `Authorization: Bearer <STEMLAB_WORKER_SECRET>` (dicek dengan `hmac.compare_digest`). Jika secret belum dibuat, worker otomatis menolak semua request (`503`).
- **Anti-Wallet-Draining:**
  - `max_containers=2` (membatasi maksimal 2 GPU aktif bersamaan)
  - `scaledown_window=60` (GPU mati otomatis 60 detik setelah idle → **\$0 saat nganggur**)
  - `timeout=600` (batas keras 10 menit/job)
  - Batas upload **100 MB** & durasi maksimal **15 menit**
- **Privasi Data:** Setiap lagu diproses di folder sementara terisolasi dan langsung dihapus begitu ZIP stem selesai dikirim.
- **Cache Model Permanen:** Bobot model AI disimpan di Modal Volume (`stemlab-rx-model-cache`), sehingga hanya diunduh sekali saja.

---

## Langkah Deploy (5 Menit)

### 1. Daftar akun Modal.com
Buka [https://modal.com](https://modal.com) dan login (pakai GitHub/Google) untuk mengaktifkan free credit **\$30/bulan**.

### 2. Login Modal CLI dari laptop
Di PowerShell:
```powershell
cd "$env:USERPROFILE\stemlab-rx"
.\.venv\Scripts\modal.exe setup
```
Browser akan terbuka otomatis untuk konfirmasi login Modal.

### 3. Buat Secret Acak (Wajib sebelum deploy)
Generate token rahasia 32-byte lalu simpan di Modal Secret bernama `stemlab-worker-secret`:
```powershell
$secret = .\.venv\Scripts\python.exe -c "import secrets; print(secrets.token_urlsafe(32))"
Write-Host "SIMPAN SECRET INI (hanya untuk backend Vercel kamu nanti): $secret"
.\.venv\Scripts\modal.exe secret create stemlab-worker-secret STEMLAB_WORKER_SECRET="$secret"
```

### 4. Deploy Worker ke GPU NVIDIA L4
```powershell
.\.venv\Scripts\modal.exe deploy modal_worker.py
```
Modal akan menampilkan URL endpoint seperti:
`https://<username>--stemlab-rx-gpu-worker-stemlabgpuworker-web-app.modal.run`

### 5. Tes Kecepatan & Biaya Asli 1 Lagu
1. Cek health:
   ```powershell
   Invoke-RestMethod "https://<URL-MODAL-KAMU>/health"
   ```
2. Tes pisahkan 1 lagu (ganti path lagu & `$secret`):
   ```powershell
   curl.exe -X POST "https://<URL-MODAL-KAMU>/separate" `
     -H "Authorization: Bearer $secret" `
     -F "file=@C:\path\ke\lagu.mp3" `
     -F "model_id=mel_roformer_inst_v2" `
     -F "shifts=1" `
     -D - -o hasil_stems.zip
   ```
3. Cek biaya pemakaian real-time di dashboard **Modal → Usage** (biasanya sekitar **\$0.01 – \$0.03** per lagu!).

> **Penting:** Jangan pernah menaruh `STEMLAB_WORKER_SECRET` di kode frontend browser/JS. Di Fase 2 (Vercel + Supabase + QRIS), secret ini hanya disimpan di **Vercel Server Environment Variables** sehingga browser user tidak pernah bisa melihatnya.
