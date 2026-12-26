/**
 * Server-authoritative catalog of AI models and QRIS credit packages.
 * Client NEVER sends price or credit cost — server always looks up by ID.
 */

export interface ModelOption {
  id: string;
  name: string;
  badge: string;
  description: string;
  creditCost: number;
  stems: string[];
}

export interface CreditPackage {
  id: string;
  name: string;
  credits: number;
  priceIdr: number;
  tagline: string;
  popular?: boolean;
}

export const AI_MODELS: readonly ModelOption[] = [
  {
    id: "mel_roformer_ensemble",
    name: "Ensemble Studio (Inst V1E + V2)",
    badge: "Piano Paling Bersih",
    description: "Gabungan 2 model Instrumental-first — piano stabil & anti-fals.",
    creditCost: 2,
    stems: ["vocals", "instrumental"],
  },
  {
    id: "mel_roformer_inst_v2",
    name: "Mel-Band RoFormer Inst V2",
    badge: "Rekomendasi",
    description: "Instrumental-first generasi terbaru — cepat & sangat bersih di mid-range.",
    creditCost: 1,
    stems: ["vocals", "instrumental"],
  },
  {
    id: "mel_roformer_duality_v2",
    name: "Mel-Band RoFormer Duality V2",
    badge: "Fase Natural",
    description: "Memprediksi vokal & instrumental bersamaan agar fase natural.",
    creditCost: 1,
    stems: ["vocals", "instrumental"],
  },
  {
    id: "bs_roformer",
    name: "BS-RoFormer 1297",
    badge: "Vokal Ultra-Clean",
    description: "Terbaik untuk mengambil acapella / vokal super bersih (SDR 12.97 dB).",
    creditCost: 1,
    stems: ["vocals", "instrumental"],
  },
  {
    id: "htdemucs_ft",
    name: "HTDemucs Fine-Tuned (4-Stem)",
    badge: "4-Stem HQ",
    description: "Memisahkan Vocals, Bass, Drums, dan Other (Piano/Guitar).",
    creditCost: 1,
    stems: ["vocals", "bass", "drums", "other"],
  },
  {
    id: "htdemucs_6s",
    name: "HTDemucs 6s (6-Stem Pro)",
    badge: "6-Stem",
    description: "Memisahkan Vocals, Bass, Drums, Guitar, Piano, dan Other.",
    creditCost: 1,
    stems: ["vocals", "bass", "drums", "guitar", "piano", "other"],
  },
] as const;

export const MODEL_MAP = new Map<string, ModelOption>(AI_MODELS.map((m) => [m.id, m]));

export const CREDIT_PACKAGES: readonly CreditPackage[] = [
  {
    id: "starter_10",
    name: "Paket Hemat",
    credits: 10,
    priceIdr: 15000,
    tagline: "Cocok untuk latihan & cover beberapa lagu (Rp 1.500/kredit)",
  },
  {
    id: "studio_30",
    name: "Paket Studio",
    credits: 30,
    priceIdr: 39000,
    tagline: "Paling populer untuk musisi & wedding (Rp 1.300/kredit)",
    popular: true,
  },
  {
    id: "pro_100",
    name: "Paket Pro",
    credits: 100,
    priceIdr: 99000,
    tagline: "Untuk studio, tim musik & produksi rutin (Rp 990/kredit)",
  },
] as const;

export const PACKAGE_MAP = new Map<string, CreditPackage>(
  CREDIT_PACKAGES.map((p) => [p.id, p]),
);

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB
export const ALLOWED_EXTENSIONS = new Set([
  ".mp3",
  ".wav",
  ".flac",
  ".m4a",
  ".aac",
  ".ogg",
  ".opus",
  ".webm",
  ".mp4",
  ".aiff",
]);
