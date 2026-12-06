import type { Metadata } from "next";
import { Fredoka, Inter } from "next/font/google";
import Link from "next/link";
import type { ReactNode } from "react";
import { requireAdmin } from "@/lib/session";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], variable: "--font-inter", display: "swap" });
const fredoka = Fredoka({ subsets: ["latin"], variable: "--font-fredoka", display: "swap" });

export const metadata: Metadata = { title: "Forefi admin", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function RootLayout({ children }: { children: ReactNode }) {
  const admin = await requireAdmin();
  return (
    <html lang="en" className={`${inter.variable} ${fredoka.variable}`}>
      <body>
        <header className="top">
          <Link href="/" className="brand">
            Fore<span>fi</span> admin
          </Link>
          <nav>
            <Link href="/matches">Matches</Link>
            <Link href="/disputes">Disputes</Link>
            <Link href="/coverage">Coverage</Link>
            <Link href="/orders">Orders</Link>
          </nav>
          <span className="who">signed in as {admin}</span>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
