"use client";

import React, { useEffect, useState } from "react";
import { Link2, Loader2 } from "lucide-react";
import type { StoredLinksReport } from "@/lib/storedLinks";

async function request(method: "GET" | "POST"): Promise<{ report?: StoredLinksReport; converted?: number; error?: string }> {
  try {
    const res = await fetch("/api/admin/stored-links", { method, cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { error: data.error || "Couldn't check the links." };
    return method === "GET" ? { report: data } : data;
  } catch {
    return { error: "Couldn't reach the server." };
  }
}

/** Settings: which pull zone the app's links use, and the one-time conversion of older stored links. */
export default function MediaLinksCard({ refreshKey }: { refreshKey: number }) {
  const [report, setReport] = useState<StoredLinksReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const show = (r: { report?: StoredLinksReport; error?: string }) => {
    setError(r.error ?? "");
    if (r.report) setReport(r.report);
  };
  useEffect(() => {
    let cancelled = false;
    void request("GET").then((r) => {
      if (!cancelled) show(r);
    });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);

  const convert = async () => {
    setBusy(true);
    setMessage("");
    const r = await request("POST");
    setBusy(false);
    show(r);
    if (r.converted !== undefined) setMessage(`Converted ${r.converted} link${r.converted === 1 ? "" : "s"}.`);
  };

  return (
    <section aria-labelledby="media-links" className="space-y-3 rounded-2xl border border-[#1d273a] bg-[#0e131f] p-6 shadow-xl">
      <h2 id="media-links" className="flex items-center gap-2 text-sm font-bold text-white">
        <Link2 className="h-4 w-4 text-cyan-400" aria-hidden="true" /> Media links
      </h2>
      <p className="max-w-3xl text-xs leading-relaxed text-neutral-400">
        The database keeps each file&apos;s Backblaze link. The pull zone is added when the app asks for a link, so changing it above
        and saving changes every video, cover and thumbnail within a few minutes. Keep the old zone running for a week: the app may still
        hold links to it. Payout receipts never use a pull zone.
      </p>

      {error && <p role="alert" className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-2.5 text-xs text-rose-100">{error}</p>}
      {!report && !error && (
        <p role="status" className="flex items-center gap-2 text-xs text-neutral-300">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Checking links…
        </p>
      )}
      {report && (
        <>
          <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[max-content_1fr]">
            <dt className="text-neutral-400">Dramas are served from</dt>
            <dd className="break-all font-mono text-neutral-100">{report.pullZones.dramas}</dd>
            <dt className="text-neutral-400">Reels are served from</dt>
            <dd className="break-all font-mono text-neutral-100">{report.pullZones.reels}</dd>
            <dt className="text-neutral-400">Stored as Backblaze links</dt>
            <dd className="text-neutral-100">{report.backblaze.toLocaleString()}</dd>
            {report.external > 0 && (
              <>
                <dt className="text-neutral-400">Links to other places</dt>
                <dd className="text-neutral-100">{report.external.toLocaleString()} (left as they are)</dd>
              </>
            )}
          </dl>
          {Object.keys(report.hosts).length > 0 && (
            <p className="break-all text-xs text-neutral-400">
              Other addresses found:{" "}
              {Object.entries(report.hosts)
                .map(([host, n]) => `${host} (${n})`)
                .join(", ")}
            </p>
          )}
          {report.problems.map((p) => (
            <p key={p} role="alert" className="text-xs text-amber-200">
              Couldn&apos;t check {p}
            </p>
          ))}
          {report.toConvert > 0 ? (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-100">
              <span className="flex-1">
                {report.toConvert.toLocaleString()} older link{report.toConvert === 1 ? " is" : "s are"} still saved with a pull zone address. They
                work, and converting them changes only the link in the database, not the files.
              </span>
              <button
                type="button"
                onClick={convert}
                disabled={busy}
                className="inline-flex h-9 items-center gap-2 rounded-lg bg-cyan-700 px-3 font-bold text-white hover:bg-cyan-600 disabled:opacity-50"
              >
                {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />} Convert to Backblaze links
              </button>
            </div>
          ) : (
            report.problems.length === 0 && <p className="text-xs text-emerald-300">{message || "Every link to your files is stored as a Backblaze link."}</p>
          )}
        </>
      )}
    </section>
  );
}
