import type { Metadata } from "next";
import Script from "next/script";
import "./globals.css";

export const metadata: Metadata = {
  title: "StemLab RX — AI Music Rebalance & Piano-Clean Vocal Remover",
  description:
    "Pisahkan vokal, piano, drum, dan bass kualitas studio dengan Mel-Band RoFormer Ensemble & HTDemucs. Bayar eceran pakai QRIS tanpa kartu kredit.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const midtransClientKey = process.env.NEXT_PUBLIC_MIDTRANS_CLIENT_KEY || "";
  const isProd = process.env.NEXT_PUBLIC_MIDTRANS_IS_PRODUCTION === "true";
  const snapScriptUrl = isProd
    ? "https://app.midtrans.com/snap/snap.js"
    : "https://app.sandbox.midtrans.com/snap/snap.js";

  return (
    <html lang="id">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap"
          rel="stylesheet"
        />
      </head>
      <body>
        {children}
        {midtransClientKey ? (
          <Script
            src={snapScriptUrl}
            data-client-key={midtransClientKey}
            strategy="afterInteractive"
          />
        ) : null}
      </body>
    </html>
  );
}
