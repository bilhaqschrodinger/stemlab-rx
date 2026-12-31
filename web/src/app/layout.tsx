import type { Metadata } from "next";
import Script from "next/script";
import "./globals.css";

export const metadata: Metadata = {
  title: "StemLab RX — Pemisah Stem Audio Studio",
  description:
    "Pisahkan vokal, piano, drum, dan bass dengan Mel-Band RoFormer Ensemble dan HTDemucs di GPU cloud. Bayar eceran pakai QRIS tanpa kartu kredit.",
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
          href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600&display=swap"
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
