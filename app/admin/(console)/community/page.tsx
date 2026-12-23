"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Check, Flag, Loader2, ShieldAlert, Users, X } from "lucide-react";
import ReviewQueue, { type ReviewReason } from "@/components/admin/ReviewQueue";

type Upload = {
  id: string;
  userId: string;
  title: string;
  description: string | null;
  status: "pending_review" | "approved" | "rejected" | "removed";
  sizeBytes: number;
  durationSeconds: number;
  reelId: number | null;
  reason: string | null;
  note: string | null;
  reviewedBy: string | null;
  reviewedAt: number | null;
  createdAt: number;
  previewUrl: string | null;
  previewThumbnailUrl: string | null;
  rewardCoins: number | null;
  creator: {
    displayName: string | null;
    status: "none" | "active" | "suspended" | "banned";
    strikes: number;
    googleEmail: string | null;
    accountCreatedAt: number | null;
    approved: number;
    rejected: number;
  };
};

type Report = {
  reelId: number;
  reelTitle: string | null;
  isPublished: boolean;
  community: boolean;
  uploaderUserId: string | null;
  creatorName: string | null;
  reportCount: number;
  reasons: Record<string, number>;
  notes: string[];
  firstReportedAt: number;
  previewUrl: string | null;
};

type Reason = ReviewReason;

const TABS = [
  { value: "pending_review", label: "Review queue" },
  { value: "all", label: "History" },
  { value: "reports", label: "Reports" },
] as const;
type Tab = (typeof TABS)[number]["value"];

const STATUS_LABEL: Record<string, string> = {
  pending_review: "Waiting for review",
  approved: "Published",
  rejected: "Rejected",
  removed: "Taken down",
};

const fmtDate = (ts: number | null) => (ts ? new Date(ts).toLocaleString() : "—");
const fmtSize = (b: number) => `${(b / 1024 / 1024).toFixed(1)} MB`;
const fmtDuration = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

async function post(url: string, body: unknown): Promise<{ ok: boolean; data: { error?: string } & Record<string, unknown> }> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { ok: res.ok, data: await res.json().catch(() => ({})) };
}

/** Reason + note form shared by reject and take-down. */
function ReasonForm({
  reasons,
  submitLabel,
  busy,
  onSubmit,
  onCancel,
}: {
  reasons: Reason[];
  submitLabel: string;
  busy: boolean;
  onSubmit: (reason: string, note: string) => void;
  onCancel: () => void;
}) {
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  return (
    <div className="mt-3 space-y-2 rounded-xl border border-[#2b3850] bg-[#0b1018] p-3">
      <label className="block text-xs font-semibold text-neutral-300">
        Reason
        <select
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="mt-1 block w-full rounded-lg border border-[#2b3850] bg-[#161c28] px-2 py-2 text-sm text-white"
        >
          <option value="">Choose…</option>
          {reasons.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>
      </label>
      {reason === "child_safety" && (
        <p role="alert" className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-2 text-xs text-rose-100">
          Child safety: the creator is banned, all their videos come down, and the file is kept (not deleted) so it can be
          reported to NCMEC or the relevant authority. Report it before closing this page.
        </p>
      )}
      <label className="block text-xs font-semibold text-neutral-300">
        Note to the creator (optional)
        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          maxLength={500}
          rows={2}
          className="mt-1 block w-full rounded-lg border border-[#2b3850] bg-[#161c28] px-2 py-2 text-sm text-white"
        />
      </label>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="h-9 rounded-lg px-3 text-sm text-neutral-300 hover:text-white">
          Cancel
        </button>
        <button
          type="button"
          disabled={!reason || busy}
          onClick={() => onSubmit(reason, note)}
          className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-rose-600 px-3 text-sm font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

export default function CommunityPage() {
  const [tab, setTab] = useState<Tab>("pending_review");
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [reports, setReports] = useState<Report[]>([]);
  const [reasons, setReasons] = useState<Reason[]>([]);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [strikesToSuspend, setStrikesToSuspend] = useState(3);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [formFor, setFormFor] = useState<string | null>(null);

  const loadUploads = useCallback(async (status: Tab, cursor: string | null) => {
    const params = new URLSearchParams({ status, limit: "20" });
    if (cursor) params.set("cursor", cursor);
    const res = await fetch(`/api/admin/user-uploads?${params}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as {
      items: Upload[];
      nextCursor: string | null;
      pendingCount: number;
      enabled: boolean;
      reasons: Reason[];
      strikesToSuspend: number;
    };
  }, []);

  /** Loads the current tab; the queue meta (switch, reasons, pending count) comes with it. */
  const fetchTab = useCallback(async () => {
    const first = await loadUploads(tab === "reports" ? "pending_review" : tab, null);
    let reportItems: Report[] = [];
    if (tab === "reports") {
      const res = await fetch("/api/admin/content-reports");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      reportItems = ((await res.json()) as { items: Report[] }).items;
    }
    return { first, reportItems };
  }, [tab, loadUploads]);

  const apply = useCallback(
    ({ first, reportItems }: Awaited<ReturnType<typeof fetchTab>>) => {
      setEnabled(first.enabled);
      setReasons(first.reasons);
      setPendingCount(first.pendingCount);
      setStrikesToSuspend(first.strikesToSuspend);
      setReports(reportItems);
      setUploads(tab === "reports" ? [] : first.items);
      setNextCursor(tab === "reports" ? null : first.nextCursor);
      setError("");
      setLoading(false);
    },
    [tab]
  );

  useEffect(() => {
    let cancelled = false;
    fetchTab()
      .then((d) => !cancelled && apply(d))
      .catch(() => {
        if (cancelled) return;
        setError("Couldn't load community uploads.");
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fetchTab, apply]);

  /** After an action: reload in place. */
  const refresh = useCallback(async () => {
    try {
      apply(await fetchTab());
    } catch {
      setError("Couldn't refresh the list.");
    }
  }, [fetchTab, apply]);

  const loadMore = async () => {
    if (!nextCursor || tab === "reports") return;
    try {
      const d = await loadUploads(tab, nextCursor);
      setUploads((prev) => [...prev, ...d.items]);
      setNextCursor(d.nextCursor);
    } catch {
      setError("Couldn't load more.");
    }
  };

  const loadQueuePage = useCallback((cursor: string | null) => loadUploads("pending_review", cursor), [loadUploads]);
  const changePendingCount = useCallback((delta: number) => setPendingCount((n) => Math.max(0, n + delta)), []);

  const toggleEnabled = async () => {
    if (enabled === null) return;
    const { ok, data } = await post("/api/admin/user-uploads/settings", { enabled: !enabled });
    if (ok) setEnabled(Boolean(data.enabled));
    else setError(data.error || "Couldn't change the setting.");
  };

  const review = async (u: Upload, action: "approve" | "reject", reason?: string, note?: string) => {
    setBusyId(u.id);
    setMessage("");
    const { ok, data } = await post(`/api/admin/user-uploads/${u.id}`, { action, reason, note });
    setBusyId(null);
    if (!ok) {
      setError(data.error || "Action failed.");
      return;
    }
    setFormFor(null);
    const reward = (data as { reward?: { paid: boolean; coins?: number; seconds?: number; reason?: string } }).reward;
    const paidText = reward?.paid
      ? ` The creator got ${reward.coins} coins (${reward.seconds}s).`
      : reward?.reason === "ERROR"
        ? " The creator reward couldn't be paid; check the server log."
        : "";
    setMessage(action === "approve" ? `Published "${u.title}".${paidText}` : `Rejected "${u.title}".`);
    void refresh();
  };

  const handleReport = async (r: Report, action: "dismiss" | "remove", reason?: string, note?: string) => {
    const key = `r${r.reelId}`;
    setBusyId(key);
    setMessage("");
    const { ok, data } = await post(`/api/admin/content-reports/${r.reelId}`, { action, reason, note });
    setBusyId(null);
    if (!ok) {
      setError(data.error || "Action failed.");
      return;
    }
    setFormFor(null);
    setMessage(action === "dismiss" ? "Reports dismissed." : "Video taken down.");
    void refresh();
  };

  const setCreatorStatus = async (userId: string, status: "active" | "suspended" | "banned") => {
    if (status === "banned" && !window.confirm("Ban this creator? All their videos come off the app.")) return;
    const { ok, data } = await post(`/api/admin/creators/${encodeURIComponent(userId)}`, { status });
    if (!ok) setError(data.error || "Couldn't change the creator's status.");
    else {
      setMessage(`Creator ${status === "active" ? "restored" : status}.`);
      void refresh();
    }
  };

  return (
    <div className="space-y-3 text-neutral-100 lg:space-y-6">
      <div className="flex items-center justify-between gap-4 lg:items-start">
        <div>
          <h1 className="flex items-center gap-2.5 whitespace-nowrap text-lg font-bold text-white lg:text-2xl">
            <Users className="h-6 w-6 shrink-0 text-purple-300 max-lg:hidden" aria-hidden="true" /> Community uploads
          </h1>
          <p className="mt-1 text-sm text-neutral-300 max-lg:hidden">
            Videos uploaded by creators in the app. Nothing is public until you approve it.
          </p>
        </div>
        <div className="flex items-center gap-3 rounded-xl border border-[#2b3850] bg-[#161c28] px-3 py-2 lg:px-4">
          <span className="text-sm text-neutral-200">Uploads<span className="max-lg:sr-only"> in the app</span></span>
          <button
            type="button"
            role="switch"
            aria-checked={Boolean(enabled)}
            disabled={enabled === null}
            onClick={toggleEnabled}
            className={`relative h-6 w-11 rounded-full transition ${enabled ? "bg-emerald-500" : "bg-neutral-600"}`}
          >
            <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition ${enabled ? "left-5" : "left-0.5"}`} />
            <span className="sr-only">{enabled ? "On" : "Off"}</span>
          </button>
          <span className="text-xs font-semibold text-neutral-300">{enabled ? "On" : "Off"}</span>
        </div>
      </div>

      <div role="tablist" aria-label="Community uploads" className="flex gap-1 self-start rounded-xl border border-[#2b3850] bg-[#161c28] p-1">
        {TABS.map((t) => (
          <button
            key={t.value}
            type="button"
            role="tab"
            aria-selected={tab === t.value}
            onClick={() => {
              if (t.value === tab) return;
              setLoading(true);
              setUploads([]);
              setNextCursor(null);
              setTab(t.value);
            }}
            className={`h-9 rounded-lg px-3 text-sm font-semibold transition ${tab === t.value ? "bg-purple-600 text-white" : "text-neutral-300 hover:text-white"}`}
          >
            {t.label}
            {t.value === "pending_review" && pendingCount > 0 && (
              <span className="ml-1.5 rounded-full bg-amber-500 px-1.5 text-xs text-black">{pendingCount}</span>
            )}
          </button>
        ))}
      </div>

      {message && <p role="status" className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm text-emerald-100">{message}</p>}
      {error && <p role="alert" className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-sm text-rose-100">{error}</p>}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-16 text-sm text-neutral-300" role="status">
          <Loader2 className="h-5 w-5 animate-spin text-purple-400" aria-hidden="true" /> Loading…
        </div>
      ) : tab === "reports" ? (
        reports.length === 0 ? (
          <p className="rounded-2xl border border-[#1e283b] bg-[#0f141f] py-14 text-center text-sm text-neutral-400">No open reports.</p>
        ) : (
          <ul className="space-y-4">
            {reports.map((r) => (
              <li key={r.reelId} className="rounded-2xl border border-[#1e283b] bg-[#0f141f] p-4">
                <div className="flex flex-col gap-4 md:flex-row">
                  {r.previewUrl && (
                    <video src={r.previewUrl} controls preload="metadata" className="h-64 w-36 shrink-0 rounded-xl bg-black object-contain" />
                  )}
                  <div className="min-w-0 flex-1 space-y-2">
                    <p className="flex items-center gap-2 font-semibold text-white">
                      <Flag className="h-4 w-4 text-amber-400" aria-hidden="true" />
                      {r.reelTitle ?? `Reel #${r.reelId}`} · {r.reportCount} report{r.reportCount === 1 ? "" : "s"}
                    </p>
                    <p className="text-sm text-neutral-300">
                      {r.community ? `Community video by ${r.creatorName ?? "unknown"}` : "Official reel"}
                      {!r.isPublished && " · not published"}
                    </p>
                    <p className="text-sm text-neutral-300">
                      {Object.entries(r.reasons)
                        .map(([k, n]) => `${reasons.find((x) => x.value === k)?.label ?? k} (${n})`)
                        .join(", ")}
                    </p>
                    {r.notes.length > 0 && (
                      <ul className="list-disc pl-5 text-sm text-neutral-400">
                        {r.notes.map((n, i) => (
                          <li key={i}>{n}</li>
                        ))}
                      </ul>
                    )}
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        type="button"
                        disabled={busyId === `r${r.reelId}`}
                        onClick={() => handleReport(r, "dismiss")}
                        className="h-9 rounded-lg border border-[#2b3850] px-3 text-sm font-semibold text-neutral-100 hover:bg-white/5"
                      >
                        Dismiss
                      </button>
                      {r.community ? (
                        <button
                          type="button"
                          onClick={() => setFormFor(`r${r.reelId}`)}
                          className="h-9 rounded-lg bg-rose-600 px-3 text-sm font-semibold text-white hover:bg-rose-500"
                        >
                          Take down…
                        </button>
                      ) : (
                        <a href="/admin/reels" className="inline-flex h-9 items-center rounded-lg border border-[#2b3850] px-3 text-sm text-neutral-100 hover:bg-white/5">
                          Open Reels page
                        </a>
                      )}
                      {r.uploaderUserId && (
                        <button
                          type="button"
                          onClick={() => setCreatorStatus(r.uploaderUserId!, "banned")}
                          className="h-9 rounded-lg border border-rose-500/50 px-3 text-sm text-rose-200 hover:bg-rose-500/10"
                        >
                          Ban creator
                        </button>
                      )}
                    </div>
                    {formFor === `r${r.reelId}` && (
                      <ReasonForm
                        reasons={reasons}
                        submitLabel="Take down"
                        busy={busyId === `r${r.reelId}`}
                        onCancel={() => setFormFor(null)}
                        onSubmit={(reason, note) => handleReport(r, "remove", reason, note)}
                      />
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )
      ) : tab === "pending_review" && reasons.length === 0 ? (
        // Never loaded: the error above says why.
        <button type="button" onClick={() => void refresh()} className="h-10 rounded-xl border border-[#2b3850] px-4 text-sm font-semibold text-neutral-100 hover:bg-white/5">
          Try again
        </button>
      ) : tab === "pending_review" ? (
        <ReviewQueue
          initialItems={uploads}
          initialCursor={nextCursor}
          reasons={reasons}
          strikesToSuspend={strikesToSuspend}
          loadPage={loadQueuePage}
          onCountChange={changePendingCount}
        />
      ) : uploads.length === 0 ? (
        <p className="rounded-2xl border border-[#1e283b] bg-[#0f141f] py-14 text-center text-sm text-neutral-400">No uploads yet.</p>
      ) : (
        <ul className="space-y-4">
          {uploads.map((u) => (
            <li key={u.id} className="rounded-2xl border border-[#1e283b] bg-[#0f141f] p-4">
              <div className="flex flex-col gap-4 md:flex-row">
                {u.previewUrl ? (
                  <video
                    src={u.previewUrl}
                    poster={u.previewThumbnailUrl ?? undefined}
                    controls
                    preload="metadata"
                    className="h-80 w-44 shrink-0 rounded-xl bg-black object-contain"
                  />
                ) : (
                  <div className="flex h-80 w-44 shrink-0 items-center justify-center rounded-xl bg-black text-xs text-neutral-500">No preview</div>
                )}
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-lg font-semibold text-white">{u.title}</h2>
                    <span className="rounded-full bg-white/10 px-2 py-0.5 text-xs text-neutral-200">{STATUS_LABEL[u.status] ?? u.status}</span>
                  </div>
                  {u.description && <p className="whitespace-pre-wrap text-sm text-neutral-300">{u.description}</p>}
                  <p className="text-xs text-neutral-400">
                    {fmtDuration(u.durationSeconds)} · {fmtSize(u.sizeBytes)} · uploaded {fmtDate(u.createdAt)}
                  </p>
                  <div className="rounded-xl border border-[#1e283b] bg-[#0b1018] p-3 text-sm">
                    <p className="font-semibold text-white">
                      {u.creator.displayName ?? "Unknown creator"}{" "}
                      <span className="text-xs font-normal text-neutral-400">({u.creator.googleEmail ?? u.userId})</span>
                    </p>
                    <p className="text-xs text-neutral-400">
                      Account since {fmtDate(u.creator.accountCreatedAt)} · {u.creator.approved} published · {u.creator.rejected} rejected or removed ·{" "}
                      {u.creator.strikes} strike{u.creator.strikes === 1 ? "" : "s"} · status {u.creator.status}
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      {u.creator.status !== "active" && u.creator.status !== "none" && (
                        <button type="button" onClick={() => setCreatorStatus(u.userId, "active")} className="h-8 rounded-lg border border-[#2b3850] px-2.5 text-xs text-neutral-100 hover:bg-white/5">
                          Restore creator
                        </button>
                      )}
                      {u.creator.status === "active" && (
                        <button type="button" onClick={() => setCreatorStatus(u.userId, "suspended")} className="h-8 rounded-lg border border-amber-500/50 px-2.5 text-xs text-amber-200 hover:bg-amber-500/10">
                          Suspend 30 days
                        </button>
                      )}
                      {u.creator.status !== "banned" && (
                        <button type="button" onClick={() => setCreatorStatus(u.userId, "banned")} className="h-8 rounded-lg border border-rose-500/50 px-2.5 text-xs text-rose-200 hover:bg-rose-500/10">
                          Ban creator
                        </button>
                      )}
                    </div>
                  </div>
                  {u.reason && (
                    <p className="flex items-start gap-1.5 text-sm text-rose-200">
                      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                      {reasons.find((x) => x.value === u.reason)?.label ?? u.reason}
                      {u.note ? ` — ${u.note}` : ""} ({u.reviewedBy}, {fmtDate(u.reviewedAt)})
                    </p>
                  )}
                  {u.status === "pending_review" && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        type="button"
                        disabled={busyId === u.id}
                        onClick={() => review(u, "approve")}
                        className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        {busyId === u.id ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Check className="h-4 w-4" aria-hidden="true" />}
                        Approve and publish
                      </button>
                      <button
                        type="button"
                        onClick={() => setFormFor(u.id)}
                        className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-rose-500/50 px-3 text-sm font-semibold text-rose-200 hover:bg-rose-500/10"
                      >
                        <X className="h-4 w-4" aria-hidden="true" /> Reject…
                      </button>
                    </div>
                  )}
                  {u.status === "approved" && u.reelId && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setFormFor(u.id)}
                        className="h-9 rounded-lg border border-rose-500/50 px-3 text-sm text-rose-200 hover:bg-rose-500/10"
                      >
                        Take down…
                      </button>
                    </div>
                  )}
                  {formFor === u.id && (
                    <ReasonForm
                      reasons={reasons}
                      submitLabel={u.status === "approved" ? "Take down" : "Reject"}
                      busy={busyId === u.id}
                      onCancel={() => setFormFor(null)}
                      onSubmit={(reason, note) =>
                        u.status === "approved" && u.reelId
                          ? handleReport({ reelId: u.reelId } as Report, "remove", reason, note)
                          : review(u, "reject", reason, note)
                      }
                    />
                  )}
                </div>
              </div>
            </li>
          ))}
          {nextCursor && (
            <li className="flex justify-center">
              <button type="button" onClick={loadMore} className="h-10 rounded-xl border border-[#2b3850] px-4 text-sm font-semibold text-neutral-100 hover:bg-white/5">
                Load more
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
