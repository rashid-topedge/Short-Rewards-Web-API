import type { Metadata } from "next";
import Link from "next/link";
import { Film, Home, ShieldCheck } from "lucide-react";

export const metadata: Metadata = {
  title: "Page not found - Rayz Clip",
  robots: { index: false },
};

/** 404 for any address that doesn't exist (styled like the admin sign-in page). */
export default function NotFound() {
  return (
    <div className="min-h-screen bg-[#07090E] text-slate-100 flex items-center justify-center p-4 relative overflow-hidden">
      {/* Ambient background glows */}
      <div className="absolute -top-40 -left-40 w-96 h-96 bg-purple-600/20 rounded-full blur-[128px] pointer-events-none" />
      <div className="absolute -bottom-40 -right-40 w-96 h-96 bg-pink-600/20 rounded-full blur-[128px] pointer-events-none" />

      <div className="w-full max-w-md bg-[#0F1420]/90 backdrop-blur-xl border border-white/10 rounded-2xl p-8 shadow-2xl relative z-10 text-center">
        <div className="mx-auto w-14 h-14 rounded-2xl bg-gradient-to-tr from-purple-600 to-pink-500 flex items-center justify-center shadow-lg shadow-purple-500/30 mb-5">
          <Film className="w-7 h-7 text-white" aria-hidden />
        </div>
        <p className="text-6xl font-extrabold tracking-tight bg-gradient-to-r from-white via-slate-200 to-purple-300 bg-clip-text text-transparent">
          404
        </p>
        <h1 className="mt-3 text-xl font-bold text-white">This page doesn&apos;t exist</h1>
        <p className="mt-2 text-sm text-slate-400">
          The link may be broken or the page may have moved. Rayz Clip is an app, so most of it lives on your phone.
        </p>

        <div className="mt-7 flex flex-col gap-3">
          <Link
            href="/privacy"
            className="w-full bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-500 hover:to-pink-500 text-white font-semibold py-2.5 rounded-xl shadow-lg shadow-purple-600/30 transition flex items-center justify-center gap-2 text-sm"
          >
            <Home className="w-4 h-4" aria-hidden /> Go to the home page
          </Link>
          <Link
            href="/community-guidelines"
            className="w-full bg-[#161D2E] hover:bg-[#1c2539] border border-white/10 text-slate-200 font-semibold py-2.5 rounded-xl transition flex items-center justify-center gap-2 text-sm"
          >
            <ShieldCheck className="w-4 h-4" aria-hidden /> Community Guidelines
          </Link>
        </div>
      </div>
    </div>
  );
}
