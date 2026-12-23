"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Check, Loader2, Pause, Play, Volume2, VolumeX, X } from "lucide-react";

/**
 * Community uploads → Review: one video at a time, the next opens as soon as
 * you decide.
 *
 * Every decision is HELD for UNDO_MS before it's sent, because publishing pays
 * the creator at once: undoing simply never sends it. Only the latest decision
 * is held; deciding on the next video, leaving the tab or closing the page
 * sends it right away. Child safety is never held (it needs its own confirm).
 *
 * Keys: A publish, R reject, 1-9 pick a reason, Z undo, Space play/pause,
 * M sound, ↑/↓ other videos, Esc cancel. On touch: swipe right to publish,
 * left to reject.
 */

const UNDO_MS = 7000;
/** Ignores a second decision this soon after the last, so a double press can't publish an unseen video. */
const COOLDOWN_MS = 500;
const SWIPE_PX = 110;
/** Loads the next page when this few videos are left. */
const LOAD_AHEAD = 4;

export type ReviewReason = { value: string; label: string; strike: boolean };

export type ReviewUpload = {
  id: string;
  userId: string;
  title: string;
  description: string | null;
  sizeBytes: number;
  durationSeconds: number;
  createdAt: number;
  previewUrl: string | null;
  previewThumbnailUrl: string | null;
  /** Coins the creator gets by the app's length; null while creator rewards are off. */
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

type Decision = {
  item: ReviewUpload;
  /** Where it was in the queue, to put it back. */
  index: number;
  body: { action: "approve" } | { action: "reject"; reason: string; note: string };
  text: string;
};
type Reply = { ok: boolean; status: number; data: { error?: string; code?: string; creatorStatus?: string; reward?: { paid: boolean; coins?: number; reason?: string } } };

// Most used first; child safety has its own button.
const REASON_ORDER = ["low_quality", "spam", "copyright", "sexual_content", "violence", "harassment", "hate", "dangerous", "other"];

const fmtDuration = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const fmtSize = (b: number) => `${(b / 1024 / 1024).toFixed(1)} MB`;
const fmtDay = (ts: number | null) => (ts ? new Date(ts).toLocaleDateString() : "unknown");

async function post(url: string, body: unknown): Promise<Reply> {
  try {
    // keepalive: still delivered when the page is being closed.
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive: true });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  } catch {
    return { ok: false, status: 0, data: { error: "Couldn't reach the server." } };
  }
}

function creatorHint(u: ReviewUpload, strikesToSuspend: number): { text: string; warn: boolean } {
  const c = u.creator;
  if (c.status === "suspended" || c.status === "banned") return { text: `This creator is ${c.status}, so the video can only be rejected.`, warn: true };
  if (c.strikes >= strikesToSuspend - 1) return { text: "One more strike suspends this creator for 30 days.", warn: true };
  if (c.approved === 0 && c.rejected === 0) return { text: "First upload from this creator, so watch it to the end.", warn: false };
  if (c.rejected > c.approved) return { text: "More of this creator's videos were rejected than published.", warn: true };
  return { text: c.strikes ? "Has a strike already." : "No strikes.", warn: false };
}

export default function ReviewQueue({
  initialItems,
  initialCursor,
  reasons,
  strikesToSuspend,
  loadPage,
  onCountChange,
}: {
  initialItems: ReviewUpload[];
  initialCursor: string | null;
  reasons: ReviewReason[];
  strikesToSuspend: number;
  loadPage: (cursor: string | null) => Promise<{ items: ReviewUpload[]; nextCursor: string | null }>;
  /** The number waiting changed by this much. */
  onCountChange: (delta: number) => void;
}) {
  const [items, setItems] = useState(initialItems);
  const [cursor, setCursor] = useState(initialCursor);
  const [currentId, setCurrentId] = useState<string | null>(initialItems[0]?.id ?? null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [held, setHeld] = useState<Decision | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [safetyOpen, setSafetyOpen] = useState(false);
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState("");
  const [creatorMenu, setCreatorMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sound, setSound] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [tally, setTally] = useState({ published: 0, rejected: 0 });

  const heldRef = useRef<Decision | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastDecisionAt = useRef(0);
  /** Decided here, so a later page load can't bring them back. */
  const decided = useRef(new Set<string>());
  const stage = useRef<HTMLDivElement>(null);

  const index = Math.max(0, items.findIndex((x) => x.id === currentId));
  const current: ReviewUpload | undefined = items[index];
  const next = items[index + 1] ?? items[index - 1];
  const reasonList = [...reasons]
    .filter((r) => r.value !== "child_safety")
    .sort((a, b) => (REASON_ORDER.indexOf(a.value) + 1 || 99) - (REASON_ORDER.indexOf(b.value) + 1 || 99));
  const canPublish = current ? current.creator.status !== "suspended" && current.creator.status !== "banned" : false;

  const updateCreator = useCallback((userId: string, change: (c: ReviewUpload["creator"]) => ReviewUpload["creator"]) => {
    setItems((prev) => prev.map((x) => (x.userId === userId ? { ...x, creator: change(x.creator) } : x)));
  }, []);

  /** Sends a decision for good. A failed one goes back in the queue. */
  const send = useCallback(
    async (d: Decision) => {
      const { ok, status, data } = await post(`/api/admin/user-uploads/${d.item.id}`, d.body);
      if (ok) {
        const strike = d.body.action === "reject" && reasons.some((r) => d.body.action === "reject" && r.value === d.body.reason && r.strike);
        updateCreator(d.item.userId, (c) => ({
          ...c,
          approved: c.approved + (d.body.action === "approve" ? 1 : 0),
          rejected: c.rejected + (d.body.action === "reject" ? 1 : 0),
          strikes: c.strikes + (strike ? 1 : 0),
          status: (data.creatorStatus as ReviewUpload["creator"]["status"] | undefined) ?? c.status,
        }));
        if (data.reward?.reason === "ERROR") {
          setNotice({ text: `Published “${d.item.title}”, but the creator's coins couldn't be paid. Check the server log.`, error: true });
        } else if (data.creatorStatus && data.creatorStatus !== "active") {
          setNotice({ text: `${d.item.creator.displayName ?? "The creator"} is now ${data.creatorStatus}.`, error: false });
        }
        return;
      }
      setTally((t) => (d.body.action === "approve" ? { ...t, published: t.published - 1 } : { ...t, rejected: t.rejected - 1 }));
      if (status === 404 || (status === 409 && data.code !== "CREATOR_NOT_ACTIVE")) {
        setNotice({ text: `“${d.item.title}” was already handled by someone else, or the creator deleted it.`, error: false });
        return;
      }
      decided.current.delete(d.item.id);
      setItems((prev) => (prev.some((x) => x.id === d.item.id) ? prev : [...prev.slice(0, d.index), d.item, ...prev.slice(d.index)]));
      onCountChange(1);
      setNotice({ text: `“${d.item.title}” is back in the queue: ${data.error || "the decision couldn't be saved."}`, error: true });
    },
    [onCountChange, reasons, updateCreator]
  );

  const takeHeld = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const d = heldRef.current;
    heldRef.current = null;
    setHeld(null);
    return d;
  }, []);

  const flush = useCallback(() => {
    const d = takeHeld();
    if (d) void send(d);
  }, [send, takeHeld]);

  // Leaving the tab or closing the page sends the held decision.
  useEffect(() => {
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
    };
  }, [flush]);
  const flushRef = useRef(flush);
  useEffect(() => {
    flushRef.current = flush;
  }, [flush]);
  useEffect(() => () => flushRef.current(), []);

  const loadMore = async (from: string | null) => {
    setLoadingMore(true);
    try {
      const page = await loadPage(from);
      setItems((prev) => {
        const known = new Set(prev.map((x) => x.id));
        return [...prev, ...page.items.filter((x) => !known.has(x.id) && !decided.current.has(x.id))];
      });
      setCursor(page.nextCursor);
    } catch {
      setNotice({ text: "Couldn't load more uploads.", error: true });
    } finally {
      setLoadingMore(false);
    }
  };

  const closePanels = () => {
    setRejecting(false);
    setSafetyOpen(false);
    setNoteOpen(false);
    setNote("");
    setCreatorMenu(false);
  };

  /** Takes the video out of the queue and moves on to the next. */
  const advance = (item: ReviewUpload, action: "approve" | "reject") => {
    const at = items.findIndex((x) => x.id === item.id);
    const rest = items.filter((x) => x.id !== item.id);
    decided.current.add(item.id);
    setItems(rest);
    setCurrentId((rest[at] ?? rest[rest.length - 1])?.id ?? null);
    setTally((t) => (action === "approve" ? { ...t, published: t.published + 1 } : { ...t, rejected: t.rejected + 1 }));
    onCountChange(-1);
    closePanels();
    lastDecisionAt.current = Date.now();
    // Off the button just pressed, so Space or Enter can't press it again for the next video.
    stage.current?.focus({ preventScroll: true });
    if (rest.length <= LOAD_AHEAD && cursor && !loadingMore) void loadMore(cursor);
    return Math.max(0, at);
  };

  const decide = (body: Decision["body"], label: string) => {
    if (!current || busy || Date.now() - lastDecisionAt.current < COOLDOWN_MS) return;
    if (body.action === "approve" && !canPublish) return;
    flush();
    setNotice(null);
    const item = current;
    const d: Decision = { item, index: advance(item, body.action), body, text: label };
    heldRef.current = d;
    setHeld(d);
    timer.current = setTimeout(flush, UNDO_MS);
  };
  const publish = () => decide({ action: "approve" }, `Publishing “${current?.title}”`);
  const reject = (r: ReviewReason) => decide({ action: "reject", reason: r.value, note: note.trim() }, `Rejecting “${current?.title}”: ${r.label}`);

  const undo = () => {
    const d = takeHeld();
    if (!d) return;
    decided.current.delete(d.item.id);
    setItems((prev) => [...prev.slice(0, d.index), d.item, ...prev.slice(d.index)]);
    setCurrentId(d.item.id);
    setTally((t) => (d.body.action === "approve" ? { ...t, published: t.published - 1 } : { ...t, rejected: t.rejected - 1 }));
    onCountChange(1);
    closePanels();
    lastDecisionAt.current = 0;
    stage.current?.focus({ preventScroll: true });
  };

  /** Bans the creator and keeps the file; sent at once and only leaves the queue when it worked. */
  const rejectChildSafety = async () => {
    if (!current || busy) return;
    flush();
    setBusy(true);
    setNotice(null);
    const item = current;
    const { ok, data } = await post(`/api/admin/user-uploads/${item.id}`, { action: "reject", reason: "child_safety", note: note.trim() });
    setBusy(false);
    if (!ok) {
      setNotice({ text: data.error || "Couldn't reject the video. Try again.", error: true });
      return;
    }
    advance(item, "reject");
    updateCreator(item.userId, (c) => ({ ...c, status: "banned" }));
    setNotice({ text: "Creator banned and the file kept. Report it to NCMEC or the relevant authority now.", error: true });
  };

  const setCreatorStatus = async (status: "active" | "suspended" | "banned") => {
    if (!current || busy) return;
    if (status === "banned" && !window.confirm("Ban this creator? All their videos come off the app.")) return;
    setBusy(true);
    const { userId, creator } = current;
    const { ok, data } = await post(`/api/admin/creators/${encodeURIComponent(userId)}`, { status });
    setBusy(false);
    setCreatorMenu(false);
    if (!ok) {
      setNotice({ text: data.error || "Couldn't change the creator's status.", error: true });
      return;
    }
    updateCreator(userId, (c) => ({ ...c, status, strikes: status === "active" ? 0 : c.strikes }));
    setNotice({ text: `${creator.displayName ?? "Creator"} ${status === "active" ? "restored" : status}.`, error: false });
  };

  const select = (id: string) => {
    if (busy) return;
    closePanels();
    setCurrentId(id);
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const el = e.target as HTMLElement;
    const range = el instanceof HTMLInputElement && el.type === "range";
    if (e.key === "Escape") {
      closePanels();
      return;
    }
    if (el.closest("textarea, select, [contenteditable]") || (el instanceof HTMLInputElement && !range)) return;
    const key = e.key.toLowerCase();
    if (key === "z" && held) return undo();
    if (!current || busy) return;
    if (rejecting && /^[1-9]$/.test(key)) {
      const r = reasonList[Number(key) - 1];
      if (r) reject(r);
    } else if (key === "a" && !rejecting) publish();
    else if (key === "r") setRejecting(true);
    else if (key === "m") setSound((s) => !s);
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !range) {
      const to = items[index + (e.key === "ArrowDown" ? 1 : -1)];
      if (!to) return;
      e.preventDefault();
      select(to.id);
    } else if (e.key === " " && !el.closest("button, a, input")) {
      e.preventDefault();
      const v = stage.current?.querySelector("video");
      if (v) void (v.paused ? v.play().catch(() => {}) : v.pause());
    }
  };
  const onKeyRef = useRef(onKey);
  useEffect(() => {
    onKeyRef.current = onKey;
  });
  useEffect(() => {
    const handler = (e: KeyboardEvent) => onKeyRef.current(e);
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const hint = current ? creatorHint(current, strikesToSuspend) : null;

  return (
    <div>
      {/*
        Undo: over the page title, so it never covers the video or its buttons. The button is on the
        left because the uploads on/off switch is under the right side: a tap that lands just after
        the bar goes away must not turn uploads off.
      */}
      <div role="status" className="pointer-events-none fixed left-4 right-4 top-[4.5rem] z-30 flex justify-center lg:left-[var(--admin-sidebar)] lg:right-0">
        {held && (
          <div className="pointer-events-auto flex w-full max-w-md items-center gap-3 rounded-2xl bg-[#f4f5f8] py-2 pl-2 pr-5 text-[15px] font-medium text-[#11151d] shadow-2xl shadow-black/60">
            <button
              type="button"
              onClick={undo}
              className="h-11 shrink-0 rounded-xl bg-[#11151d] px-4 font-semibold text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-500"
            >
              Undo
            </button>
            <span className="line-clamp-2 min-w-0 leading-snug">{held.text}</span>
          </div>
        )}
      </div>

      {notice && (
        <div
          role={notice.error ? "alert" : "status"}
          className={`mb-4 flex items-start justify-between gap-3 rounded-xl border p-3 text-sm ${
            notice.error ? "border-rose-500/40 bg-rose-500/10 text-rose-100" : "border-[#2b3850] bg-[#161c28] text-neutral-100"
          }`}
        >
          <span>{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss" className="shrink-0 rounded p-0.5 hover:bg-white/10">
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {!current ? (
        <div className="flex flex-col items-center gap-3 py-24 text-center" ref={stage} tabIndex={-1}>
          {loadingMore ? (
            <p className="flex items-center gap-2 text-sm text-neutral-300">
              <Loader2 className="h-5 w-5 animate-spin text-purple-400" aria-hidden="true" /> Loading more…
            </p>
          ) : (
            <>
              <h2 className="text-3xl font-bold text-white">All caught up</h2>
              <p className="text-neutral-400">
                {tally.published + tally.rejected > 0 ? `You published ${tally.published} and rejected ${tally.rejected}.` : "Nothing is waiting for review."}
              </p>
              <button type="button" onClick={() => void loadMore(cursor)} className="mt-1 h-11 rounded-xl border border-[#2b3850] px-4 text-[15px] font-semibold text-white hover:bg-white/5">
                Check for new uploads
              </button>
            </>
          )}
        </div>
      ) : (
        <div className="flex items-start justify-center gap-8 pb-24 max-lg:flex-col max-lg:items-stretch max-lg:gap-4 lg:pb-0">
          <section aria-label="Up next" className="hidden w-52 shrink-0 xl:block">
            <h2 className="mb-2 text-sm font-semibold text-neutral-400">Up next, oldest first</h2>
            <ul className="max-h-[calc(100dvh-15rem)] min-h-80 space-y-1 overflow-y-auto">
              {items.map((x) => (
                <li key={x.id}>
                  <button
                    type="button"
                    onClick={() => select(x.id)}
                    aria-current={x.id === current.id ? "true" : undefined}
                    className={`flex w-full items-center gap-3 rounded-xl p-2 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-purple-400 ${
                      x.id === current.id ? "bg-[#241a3a]" : "hover:bg-[#161c28]"
                    }`}
                  >
                    {x.previewThumbnailUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element -- signed storage link, not for the image optimizer
                      <img src={x.previewThumbnailUrl} alt="" className="h-16 w-10 shrink-0 rounded-md bg-black object-cover" />
                    ) : (
                      <span className="flex h-16 w-10 shrink-0 items-center justify-center rounded-md bg-[#1b2333]">
                        <Play className="h-4 w-4 text-neutral-400" aria-hidden="true" />
                      </span>
                    )}
                    <span className="min-w-0">
                      <span className="line-clamp-2 text-sm font-semibold leading-tight text-neutral-100">{x.title}</span>
                      <span className="mt-0.5 block truncate text-[13px] text-neutral-400">
                        {fmtDuration(x.durationSeconds)}, {x.creator.displayName ?? "Unknown"}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>

          <section aria-label="Video" className="flex flex-col items-center gap-4 lg:shrink-0">
            <div ref={stage} tabIndex={-1} className="w-full focus:outline-none">
              <VideoCard
                key={current.id}
                upload={current}
                hint={hint!}
                sound={sound}
                onSound={() => setSound(!sound)}
                canPublish={canPublish && !busy}
                onPublish={publish}
                onReject={() => setRejecting(true)}
              />
            </div>
            <div className="flex w-full gap-3 max-lg:fixed max-lg:inset-x-0 max-lg:bottom-0 max-lg:z-20 max-lg:border-t max-lg:border-[#1e283b] max-lg:bg-[#0b1019] max-lg:p-4 lg:w-[21.5rem]">
              <button
                type="button"
                disabled={busy}
                onClick={() => setRejecting(true)}
                className="flex h-14 flex-1 items-center justify-center gap-2.5 rounded-2xl border border-rose-400 bg-[#1d1119] text-[17px] font-semibold text-rose-200 hover:bg-[#2a1622] focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 disabled:opacity-50"
              >
                <X className="h-5 w-5" aria-hidden="true" /> Reject <Key>R</Key>
              </button>
              <button
                type="button"
                disabled={busy || !canPublish}
                onClick={publish}
                className="flex h-14 flex-1 items-center justify-center gap-2.5 rounded-2xl bg-emerald-700 text-[17px] font-semibold text-white hover:bg-emerald-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 disabled:opacity-40"
              >
                <Check className="h-5 w-5" aria-hidden="true" /> Publish <Key>A</Key>
              </button>
            </div>
          </section>

          <aside className="space-y-4 lg:w-80 lg:shrink-0">
            {rejecting && (
              <>
                <div aria-hidden="true" onClick={closePanels} className="fixed inset-0 z-40 bg-black/60 lg:hidden" />
                <div
                  role="group"
                  aria-label="Why reject it?"
                  className="z-50 space-y-1.5 border-[#9f1239] bg-[#0f141f] p-5 max-lg:fixed max-lg:inset-x-0 max-lg:bottom-0 max-lg:max-h-[85dvh] max-lg:overflow-y-auto max-lg:rounded-t-3xl max-lg:border-t lg:rounded-2xl lg:border"
                >
                  <div className="flex items-start justify-between gap-3 pb-2">
                    <div>
                      <h2 className="text-lg font-bold text-white">Why reject it?</h2>
                      <p className="text-sm text-neutral-400">Pick one and it&apos;s done. The creator sees the reason.</p>
                    </div>
                    <button type="button" onClick={closePanels} className="-mr-2 -mt-1.5 h-11 shrink-0 rounded-lg px-2 text-sm font-semibold text-purple-300 hover:text-white">
                      Cancel
                    </button>
                  </div>
                  <div className="grid gap-1.5 max-lg:grid-cols-2">
                    {reasonList.map((r, i) => (
                      <button
                        key={r.value}
                        type="button"
                        disabled={busy}
                        onClick={() => reject(r)}
                        className="flex min-h-11 items-center gap-3 rounded-xl bg-[#1b2333] px-3 py-2 text-left text-[15px] font-medium text-white hover:bg-[#26314a] focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 max-lg:min-h-14"
                      >
                        <span aria-hidden="true" className="hidden w-3 text-sm text-neutral-400 lg:inline">{i + 1}</span>
                        <span className="flex-1 leading-tight">{r.label}</span>
                        {r.strike && <span className="shrink-0 text-[13px] text-rose-300">1 strike</span>}
                      </button>
                    ))}
                  </div>
                  {noteOpen ? (
                    <label className="block pt-1 text-sm text-neutral-300">
                      Note to the creator, sent with the reason you pick
                      <textarea
                        autoFocus
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        maxLength={500}
                        rows={2}
                        className="mt-1 block w-full rounded-lg border border-[#2b3850] bg-[#0b1018] px-3 py-2 text-base text-white lg:text-sm"
                      />
                    </label>
                  ) : (
                    <button type="button" onClick={() => setNoteOpen(true)} className="h-11 rounded-lg px-1 text-sm font-semibold text-purple-300 hover:text-white">
                      Add a note first
                    </button>
                  )}
                  {reasons.some((r) => r.value === "child_safety") &&
                    (safetyOpen ? (
                      <div role="alert" className="space-y-2.5 rounded-xl bg-[#2a0f18] p-3 text-sm text-rose-100">
                        <p>
                          This bans the creator, takes down all their videos and keeps the file so you can report it to NCMEC or the
                          relevant authority. There is no undo.
                        </p>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={rejectChildSafety}
                          className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-rose-700 px-3 text-[15px] font-semibold text-white hover:bg-rose-600 disabled:opacity-50"
                        >
                          {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />} Ban creator and keep the file
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setSafetyOpen(true)}
                        className="flex min-h-11 w-full items-center justify-between gap-3 rounded-xl border border-rose-400 px-3 text-left text-[15px] font-semibold text-rose-200 hover:bg-rose-500/10"
                      >
                        Child safety <span className="text-[13px] font-medium">bans the creator</span>
                      </button>
                    ))}
                </div>
              </>
            )}

            <div className={`space-y-4 ${rejecting ? "lg:hidden" : ""}`}>
              <div className="space-y-4 rounded-2xl border border-[#1e283b] bg-[#0f141f] p-5">
                <div className="flex items-center gap-3">
                  <span aria-hidden="true" className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[#3b2360] text-lg font-bold text-purple-100">
                    {(current.creator.displayName ?? "?").slice(0, 1).toUpperCase()}
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-[17px] font-bold text-white">{current.creator.displayName ?? "Unknown creator"}</p>
                    <p className="truncate text-sm text-neutral-400">{current.creator.googleEmail ?? current.userId}</p>
                  </div>
                </div>
                <dl className="grid grid-cols-3 gap-2">
                  <Stat label="published" value={current.creator.approved} />
                  <Stat label="rejected" value={current.creator.rejected} />
                  <Stat label="strikes" value={current.creator.strikes} warn={current.creator.strikes > 0} />
                </dl>
                <p className={`text-sm ${hint!.warn ? "text-rose-300" : "text-neutral-300"}`}>{hint!.text}</p>
                {current.creator.status === "suspended" || current.creator.status === "banned" ? (
                  <SmallButton disabled={busy} onClick={() => setCreatorStatus("active")}>Restore creator</SmallButton>
                ) : creatorMenu ? (
                  <div className="flex flex-wrap gap-2">
                    <SmallButton disabled={busy} onClick={() => setCreatorStatus("suspended")}>Suspend 30 days</SmallButton>
                    <SmallButton disabled={busy} danger onClick={() => setCreatorStatus("banned")}>Ban creator</SmallButton>
                    <SmallButton onClick={() => setCreatorMenu(false)}>Cancel</SmallButton>
                  </div>
                ) : (
                  <SmallButton onClick={() => setCreatorMenu(true)}>Suspend or ban…</SmallButton>
                )}
              </div>
              <dl className="space-y-2.5 rounded-2xl border border-[#1e283b] bg-[#0f141f] p-5 text-sm">
                <Row label="Length">{fmtDuration(current.durationSeconds)}</Row>
                <Row label="Size">{fmtSize(current.sizeBytes)}</Row>
                <Row label="Uploaded">{new Date(current.createdAt).toLocaleString()}</Row>
                <Row label="Account since">{fmtDay(current.creator.accountCreatedAt)}</Row>
                <Row label="Creator gets if published">
                  {current.rewardCoins === null ? "Rewards are off" : <strong className="text-amber-300">up to {current.rewardCoins.toLocaleString()} coins</strong>}
                </Row>
              </dl>
            </div>
          </aside>

          {/* Starts loading the next video, so it plays as soon as you decide. */}
          {next?.previewUrl && <video key={`next-${next.id}`} src={next.previewUrl} preload="auto" muted aria-hidden="true" tabIndex={-1} className="hidden" />}
        </div>
      )}
    </div>
  );
}

function VideoCard({
  upload,
  hint,
  sound,
  onSound,
  canPublish,
  onPublish,
  onReject,
}: {
  upload: ReviewUpload;
  hint: { text: string; warn: boolean };
  sound: boolean;
  onSound: () => void;
  canPublish: boolean;
  onPublish: () => void;
  onReject: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [progress, setProgress] = useState(0);
  const [paused, setPaused] = useState(false);
  const [failed, setFailed] = useState(false);
  const [dx, setDx] = useState(0);
  const dragFrom = useRef<number | null>(null);
  const swiped = useRef(false);

  // React doesn't keep `muted` in step on its own; browsers may also refuse to autoplay with sound.
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.muted = !sound;
    v.play().catch(() => {
      v.muted = true;
      v.play().catch(() => {});
    });
  }, [sound]);

  const toggle = () => {
    const v = video.current;
    if (v) void (v.paused ? v.play().catch(() => {}) : v.pause());
  };

  const endDrag = (cancelled: boolean) => {
    if (dragFrom.current === null) return;
    dragFrom.current = null;
    swiped.current = Math.abs(dx) > 8;
    setDx(0);
    if (cancelled) return;
    if (dx > SWIPE_PX && canPublish) onPublish();
    else if (dx < -SWIPE_PX) onReject();
  };

  return (
    <div
      onPointerDown={(e) => {
        swiped.current = false;
        // Touch only: a mouse has the buttons and keys. Not on the seek bar.
        if (e.pointerType === "mouse" || (e.target as HTMLElement).closest("input, button[data-plain]")) return;
        dragFrom.current = e.clientX;
      }}
      onPointerMove={(e) => {
        if (dragFrom.current !== null) setDx(e.clientX - dragFrom.current);
      }}
      onPointerUp={() => endDrag(false)}
      onPointerCancel={() => endDrag(true)}
      style={{ transform: dx ? `translateX(${dx}px) rotate(${dx / 28}deg)` : undefined, touchAction: "pan-y" }}
      className={`relative mx-auto h-[max(20rem,calc(100dvh-18.5rem))] w-full select-none overflow-hidden rounded-3xl bg-black lg:aspect-[9/16] lg:h-[clamp(18rem,calc(100dvh-22.5rem),38rem)] lg:w-auto ${
        dx ? "" : "transition-transform duration-200 motion-reduce:transition-none"
      }`}
    >
      {upload.previewUrl && !failed ? (
        <video
          ref={video}
          src={upload.previewUrl}
          poster={upload.previewThumbnailUrl ?? undefined}
          autoPlay
          muted
          loop
          playsInline
          aria-label={upload.title}
          onTimeUpdate={(e) => setProgress(e.currentTarget.duration ? e.currentTarget.currentTime / e.currentTarget.duration : 0)}
          onPlay={() => setPaused(false)}
          onPause={() => setPaused(true)}
          onError={() => setFailed(true)}
          className="h-full w-full object-contain"
        />
      ) : (
        <p className="flex h-full items-center justify-center px-8 text-center text-sm text-neutral-300">
          This video can&apos;t be played here. Try another browser before you publish it.
        </p>
      )}

      {upload.previewUrl && !failed && (
        <>
          <button
            type="button"
            aria-label={paused ? "Play" : "Pause"}
            onClick={() => {
              if (!swiped.current) toggle();
            }}
            className="absolute inset-0 flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-purple-400"
          >
            {paused ? (
              <span className="flex h-16 w-16 items-center justify-center rounded-full bg-black/60 text-white">
                <Play className="ml-1 h-8 w-8" aria-hidden="true" />
              </span>
            ) : (
              <Pause className="h-8 w-8 opacity-0" aria-hidden="true" />
            )}
          </button>
          <input
            type="range"
            min={0}
            max={1000}
            value={Math.round(progress * 1000)}
            onChange={(e) => {
              const v = video.current;
              if (v?.duration) v.currentTime = (Number(e.target.value) / 1000) * v.duration;
            }}
            aria-label="Position in the video"
            className="absolute inset-x-4 top-2 h-5 cursor-pointer accent-white"
          />
          <button
            type="button"
            data-plain
            onClick={onSound}
            aria-label={sound ? "Turn sound off" : "Turn sound on"}
            className="absolute right-3 top-9 flex h-11 w-11 items-center justify-center rounded-full bg-black/70 text-white hover:bg-black focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
          >
            {sound ? <Volume2 className="h-5 w-5" aria-hidden="true" /> : <VolumeX className="h-5 w-5" aria-hidden="true" />}
          </button>
        </>
      )}

      <strong aria-hidden="true" style={{ opacity: canPublish ? Math.min(1, Math.max(0, dx / 90)) : 0 }} className="pointer-events-none absolute left-5 top-12 rounded-xl bg-emerald-700 px-4 py-2 text-2xl text-white">
        Publish
      </strong>
      <strong aria-hidden="true" style={{ opacity: Math.min(1, Math.max(0, -dx / 90)) }} className="pointer-events-none absolute right-5 top-12 rounded-xl bg-rose-700 px-4 py-2 text-2xl text-white">
        Reject
      </strong>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 space-y-1 bg-[#090b10]/80 px-4 pb-4 pt-3">
        <h2 className="line-clamp-2 text-lg font-bold leading-tight text-white">{upload.title}</h2>
        {upload.description && <p className="line-clamp-3 whitespace-pre-line text-sm text-neutral-200">{upload.description}</p>}
        <p className="text-sm text-neutral-200 lg:hidden">
          {upload.creator.displayName ?? "Unknown creator"}, {fmtDuration(upload.durationSeconds)}
        </p>
        <p className={`text-sm lg:hidden ${hint.warn ? "text-rose-300" : "text-neutral-300"}`}>{hint.text}</p>
      </div>
    </div>
  );
}

function Key({ children }: { children: React.ReactNode }) {
  return (
    <kbd aria-hidden="true" className="hidden rounded-md bg-black/30 px-1.5 py-0.5 font-sans text-[13px] font-semibold lg:inline">
      {children}
    </kbd>
  );
}

function Stat({ label, value, warn }: { label: string; value: number; warn?: boolean }) {
  return (
    <div className="flex flex-col-reverse">
      <dt className="text-[13px] text-neutral-400">{label}</dt>
      <dd className={`text-[22px] font-bold leading-tight ${warn ? "text-rose-300" : "text-white"}`}>{value}</dd>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-neutral-400">{label}</dt>
      <dd className="text-right text-neutral-100">{children}</dd>
    </div>
  );
}

function SmallButton({ children, onClick, disabled, danger }: { children: React.ReactNode; onClick: () => void; disabled?: boolean; danger?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`h-10 rounded-lg border px-3.5 text-sm font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 disabled:opacity-50 ${
        danger ? "border-rose-500/60 text-rose-200 hover:bg-rose-500/10" : "border-[#2b3850] text-neutral-100 hover:bg-white/5"
      }`}
    >
      {children}
    </button>
  );
}
