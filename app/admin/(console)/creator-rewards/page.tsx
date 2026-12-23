"use client";

import React, { useEffect, useId, useMemo, useState } from "react";
import { AlertCircle, BadgeDollarSign, CheckCircle2, Coins, Loader2, Plus, RotateCcw, Save, Trash2, Upload, X } from "lucide-react";
import {
  CREATOR_LIMIT_BOUNDS,
  creatorCoinsForDuration,
  parseCreatorRewardConfig,
  type CreatorRewardConfig,
} from "@/lib/creatorRewardConfig";

type Payment = {
  uploadId: string;
  userId: string;
  creatorName: string | null;
  title: string;
  seconds: number;
  coins: number;
  note: string | null;
  reelId: number | null;
  paidAt: number;
};
type Payments = { items: Payment[]; today: { coins: number; videos: number }; month: { coins: number; videos: number } };

const inputClass =
  "h-10 w-full rounded-lg border border-[#2b3850] bg-[#161c28] px-3 text-sm text-white placeholder:text-neutral-500 focus:border-purple-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400/60";

type Loaded = { config: CreatorRewardConfig; payments: Payments | null } | { error: string };

async function fetchCreatorRewards(): Promise<Loaded> {
  try {
    const res = await fetch("/api/admin/creator-rewards", { cache: "no-store" });
    const data = (await res.json().catch(() => ({}))) as { config?: CreatorRewardConfig; payments?: Payments; error?: string };
    if (!res.ok || !data.config) return { error: data.error || "Couldn't load creator rewards. Refresh to try again." };
    return { config: data.config, payments: data.payments ?? null };
  } catch {
    return { error: "Couldn't load creator rewards. Refresh to try again." };
  }
}

const fmtSeconds = (s: number) => (s % 60 === 0 && s >= 60 ? `${s / 60} min` : `${s}s`);

export default function CreatorRewardsPage() {
  const [saved, setSaved] = useState<CreatorRewardConfig | null>(null);
  const [form, setForm] = useState<CreatorRewardConfig | null>(null);
  const [payments, setPayments] = useState<Payments | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let cancelled = false;
    void fetchCreatorRewards().then((loaded) => {
      if (cancelled) return;
      if ("error" in loaded) {
        setLoadError(loaded.error);
        return;
      }
      setSaved(loaded.config);
      setForm(structuredClone(loaded.config));
      setPayments(loaded.payments);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const dirty = useMemo(() => JSON.stringify(form) !== JSON.stringify(saved), [form, saved]);
  const update = (fn: (c: CreatorRewardConfig) => void) =>
    setForm((prev) => {
      if (!prev) return prev;
      const next = structuredClone(prev);
      fn(next);
      return next;
    });

  const save = async () => {
    if (!form) return;
    setNotice("");
    const check = parseCreatorRewardConfig(form);
    if (!check.ok) {
      setErrors(check.errors);
      return;
    }
    setErrors([]);
    setSaving(true);
    try {
      const res = await fetch("/api/admin/creator-rewards", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config: form }),
      });
      const data = (await res.json().catch(() => ({}))) as { config?: CreatorRewardConfig; errors?: string[]; error?: string; changed?: boolean };
      if (!res.ok || !data.config) {
        setErrors(data.errors ?? [data.error ?? "Couldn't save. Please try again."]);
        return;
      }
      setSaved(data.config);
      setForm(structuredClone(data.config));
      setNotice(data.changed ? "Saved. New uploads and approvals use it within a minute." : "Nothing changed.");
    } catch {
      setErrors(["Couldn't reach the server. Check your connection and try again."]);
    } finally {
      setSaving(false);
    }
  };

  if (loadError) {
    return (
      <p role="alert" className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-100">
        {loadError}
      </p>
    );
  }
  if (!form) {
    return (
      <div className="flex items-center gap-2 py-16 text-sm text-neutral-300" role="status">
        <Loader2 className="h-5 w-5 animate-spin text-purple-400" aria-hidden="true" /> Loading creator rewards…
      </div>
    );
  }

  const lastTier = form.tiers[form.tiers.length - 1]?.upToSeconds ?? 0;
  const maxPerVideo = Math.max(form.longerThanLastTier, ...form.tiers.map((t) => t.coins));
  const examples = [30, 60, 90, 120, 180].filter((s) => s <= form.uploads.maxSeconds);

  return (
    <div className="space-y-6 pb-24 text-neutral-100">
      <div>
        <h1 className="flex items-center gap-2.5 text-2xl font-bold text-white">
          <BadgeDollarSign className="h-6 w-6 text-emerald-300" aria-hidden="true" /> Creator Rewards
        </h1>
        <p className="mt-1 max-w-3xl text-sm text-neutral-300">
          Coins app creators get when their uploaded video is approved and published, by its length, and the limits on what they
          can upload. Paid once per video; not taken back if the video is removed later. Every change is recorded in the Activity log.
        </p>
      </div>

      <Card
        icon={<Coins className="h-4 w-4 text-amber-300" />}
        title="Coins by video length"
        description="A video pays the first row its length fits in. The length is read from the uploaded file when it's an MP4; otherwise the app's value is used (marked in the list below)."
      >
        <Toggle label="Pay creators when their video is published" checked={form.enabled} onChange={(v) => update((c) => void (c.enabled = v))} />
        <div className="overflow-x-auto">
          <table className="w-full min-w-[420px] text-left text-sm">
            <thead className="text-xs uppercase tracking-wide text-neutral-400">
              <tr>
                <th scope="col" className="pb-2 pr-3 font-semibold">Video length</th>
                <th scope="col" className="pb-2 pr-3 font-semibold">Coins</th>
                <th scope="col" className="pb-2"><span className="sr-only">Remove</span></th>
              </tr>
            </thead>
            <tbody>
              {form.tiers.map((tier, i) => {
                const from = i === 0 ? 1 : form.tiers[i - 1].upToSeconds + 1;
                return (
                  <tr key={i} className="border-t border-[#1e283b]">
                    <td className="py-2 pr-3">
                      <div className="flex items-center gap-2 whitespace-nowrap text-neutral-300">
                        <span>{from}s to</span>
                        <div className="w-28">
                          <Num label={`Tier ${i + 1} ends at`} hideLabel suffix="s" value={tier.upToSeconds} onChange={(v) => update((c) => void (c.tiers[i].upToSeconds = v))} compact />
                        </div>
                      </div>
                    </td>
                    <td className="py-2 pr-3">
                      <div className="w-32">
                        <Num label={`Coins for videos up to ${tier.upToSeconds}s`} hideLabel suffix="coins" value={tier.coins} onChange={(v) => update((c) => void (c.tiers[i].coins = v))} compact />
                      </div>
                    </td>
                    <td className="py-2 text-right">
                      {form.tiers.length > 1 && (
                        <IconBtn label={`Remove the ${tier.upToSeconds}s tier`} onClick={() => update((c) => void c.tiers.splice(i, 1))}>
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </IconBtn>
                      )}
                    </td>
                  </tr>
                );
              })}
              <tr className="border-t border-[#1e283b]">
                <td className="py-2 pr-3 text-neutral-300">Longer than {lastTier}s</td>
                <td className="py-2 pr-3">
                  <div className="w-32">
                    <Num label="Coins for longer videos" hideLabel suffix="coins" value={form.longerThanLastTier} onChange={(v) => update((c) => void (c.longerThanLastTier = v))} compact />
                  </div>
                </td>
                <td />
              </tr>
            </tbody>
          </table>
        </div>
        {form.tiers.length < 12 && (
          <AddBtn
            onClick={() =>
              update((c) => {
                const last = c.tiers[c.tiers.length - 1];
                c.tiers.push({ upToSeconds: (last?.upToSeconds ?? 0) + 30, coins: last?.coins ?? 0 });
              })
            }
          >
            Add a length tier
          </AddBtn>
        )}
        <div className="grid gap-3 border-t border-[#1e283b] pt-4 sm:grid-cols-2">
          <Num
            label="Coins per creator per day"
            suffix="coins"
            value={form.maxCoinsPerCreatorPerDay}
            onChange={(v) => update((c) => void (c.maxCoinsPerCreatorPerDay = v))}
            hint="0 = no limit. Over the limit, a video is still published but pays less or nothing."
          />
        </div>
        <Summary>
          {form.enabled ? (
            <>
              Examples: {examples.map((s) => `${fmtSeconds(s)} pays ${creatorCoinsForDuration(form, s)}`).join(", ")} coins. At most{" "}
              {(maxPerVideo * form.uploads.perDay).toLocaleString()} coins per creator per day from {form.uploads.perDay} uploads
              {form.maxCoinsPerCreatorPerDay > 0 ? ` (capped at ${form.maxCoinsPerCreatorPerDay.toLocaleString()})` : ""}.
            </>
          ) : (
            "Off: published videos don't pay anything. Videos approved while this is off are never paid later."
          )}
        </Summary>
      </Card>

      <Card
        icon={<Upload className="h-4 w-4 text-sky-300" />}
        title="Upload limits"
        description="Apply to new uploads in the app within a minute. Lowering a limit doesn't affect videos already uploaded."
      >
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <Num
            label="Uploads per creator per day"
            value={form.uploads.perDay}
            onChange={(v) => update((c) => void (c.uploads.perDay = v))}
            hint={`Any 24 hours. ${CREATOR_LIMIT_BOUNDS.perDay[0]}–${CREATOR_LIMIT_BOUNDS.perDay[1]}.`}
          />
          <Num
            label="Waiting for review at once"
            value={form.uploads.maxPending}
            onChange={(v) => update((c) => void (c.uploads.maxPending = v))}
            hint={`Per creator. ${CREATOR_LIMIT_BOUNDS.maxPending[0]}–${CREATOR_LIMIT_BOUNDS.maxPending[1]}.`}
          />
          <Num
            label="Longest video"
            suffix="sec"
            value={form.uploads.maxSeconds}
            onChange={(v) => update((c) => void (c.uploads.maxSeconds = v))}
            hint={`${CREATOR_LIMIT_BOUNDS.maxSeconds[0]}–${CREATOR_LIMIT_BOUNDS.maxSeconds[1]} seconds.`}
          />
          <Num
            label="Largest file"
            suffix="MB"
            value={form.uploads.maxMegabytes}
            onChange={(v) => update((c) => void (c.uploads.maxMegabytes = v))}
            hint={`${CREATOR_LIMIT_BOUNDS.maxMegabytes[0]}–${CREATOR_LIMIT_BOUNDS.maxMegabytes[1]} MB.`}
          />
        </div>
      </Card>

      <Card icon={<Coins className="h-4 w-4 text-emerald-300" />} title="Recent creator payments">
        {payments && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Stat label="Today" coins={payments.today.coins} videos={payments.today.videos} />
            <Stat label="This month" coins={payments.month.coins} videos={payments.month.videos} />
          </div>
        )}
        {!payments || payments.items.length === 0 ? (
          <p className="text-sm text-neutral-400">No creator payments yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-sm">
              <thead className="text-xs uppercase tracking-wide text-neutral-400">
                <tr>
                  <th scope="col" className="pb-2 pr-3 font-semibold">Creator</th>
                  <th scope="col" className="pb-2 pr-3 font-semibold">Video</th>
                  <th scope="col" className="pb-2 pr-3 font-semibold">Length</th>
                  <th scope="col" className="pb-2 pr-3 font-semibold">Coins</th>
                  <th scope="col" className="pb-2 font-semibold">Paid</th>
                </tr>
              </thead>
              <tbody>
                {payments.items.map((p) => (
                  <tr key={p.uploadId} className="border-t border-[#1e283b] align-top">
                    <td className="py-2 pr-3">
                      <span className="block text-white">{p.creatorName ?? "Creator"}</span>
                      <span className="block font-mono text-xs text-neutral-500">{p.userId}</span>
                    </td>
                    <td className="py-2 pr-3 text-neutral-200">
                      {p.title}
                      {p.reelId !== null && <span className="block text-xs text-neutral-500">Reel #{p.reelId}</span>}
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap text-neutral-300">{p.seconds}s</td>
                    <td className="py-2 pr-3 whitespace-nowrap">
                      <span className="font-semibold text-amber-200">{p.coins.toLocaleString()}</span>
                      {p.note && <span className="mt-0.5 block max-w-[220px] text-xs text-neutral-400">{p.note}</span>}
                    </td>
                    <td className="py-2 whitespace-nowrap text-neutral-400">{new Date(p.paidAt).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Sticky save bar */}
      <div className="fixed bottom-0 left-0 right-0 z-20 transition-[left] duration-200 ease-out motion-reduce:transition-none lg:left-[var(--admin-sidebar)] border-t border-[#1e283b] bg-[#0b1019]/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-col gap-2 px-6 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-h-5 text-sm" aria-live="polite">
            {errors.length > 0 ? (
              <span role="alert" className="flex items-start gap-2 text-rose-200">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{errors.slice(0, 3).join(". ")}{errors.length > 3 ? ` (+${errors.length - 3} more)` : ""}</span>
              </span>
            ) : notice ? (
              <span className="flex items-center gap-2 text-emerald-300">
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> {notice}
                <button type="button" onClick={() => setNotice("")} aria-label="Dismiss" className="rounded p-0.5 hover:bg-white/10">
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </span>
            ) : dirty ? (
              <span className="text-amber-200">You have unsaved changes.</span>
            ) : (
              <span className="text-neutral-400">All changes saved.</span>
            )}
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={!dirty || saving}
              onClick={() => {
                setForm(structuredClone(saved));
                setErrors([]);
              }}
              className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-[#1a2232] px-4 text-sm font-semibold text-neutral-200 hover:bg-[#232d41] focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 disabled:opacity-40"
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" /> Undo changes
            </button>
            <button
              type="button"
              disabled={!dirty || saving}
              onClick={save}
              className="inline-flex h-10 items-center gap-1.5 rounded-xl bg-purple-600 px-5 text-sm font-bold text-white hover:bg-purple-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-300 disabled:opacity-40"
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Save className="h-4 w-4" aria-hidden="true" />}
              Save
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Stat({ label, coins, videos }: { label: string; coins: number; videos: number }) {
  return (
    <div className="rounded-xl border border-[#1e283b] bg-[#121a29] px-4 py-3">
      <p className="text-xs uppercase tracking-wide text-neutral-400">{label}</p>
      <p className="mt-1 text-lg font-bold text-white">
        {coins.toLocaleString()} <span className="text-sm font-medium text-neutral-400">coins · {videos} video{videos === 1 ? "" : "s"}</span>
      </p>
    </div>
  );
}

function Card({ icon, title, description, children }: { icon: React.ReactNode; title: string; description?: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-4 rounded-2xl border border-[#1e283b] bg-[#0f141f] p-5">
      <div>
        <h2 id={id} className="flex items-center gap-2 text-base font-bold text-white">
          {icon}
          {title}
        </h2>
        {description && <p className="mt-1 text-sm text-neutral-400">{description}</p>}
      </div>
      {children}
    </section>
  );
}

function Num({
  label,
  value,
  onChange,
  suffix,
  hint,
  compact,
  hideLabel,
}: {
  label: string;
  value: number;
  onChange: (v: number) => void;
  suffix?: string;
  hint?: string;
  compact?: boolean;
  hideLabel?: boolean;
}) {
  const id = useId();
  return (
    <div className="space-y-1">
      <label htmlFor={id} className={hideLabel ? "sr-only" : `block font-medium text-neutral-200 ${compact ? "text-xs" : "text-sm"}`}>
        {label}
      </label>
      <div className="relative">
        <input
          id={id}
          type="number"
          inputMode="numeric"
          min={0}
          step={1}
          value={Number.isFinite(value) ? value : ""}
          onChange={(e) => onChange(e.target.value === "" ? NaN : Math.floor(Number(e.target.value)))}
          aria-describedby={hint ? `${id}-hint` : undefined}
          className={`${inputClass} font-mono ${suffix ? (suffix.length <= 2 ? "pr-9" : "pr-14") : ""}`}
        />
        {suffix && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-neutral-400">{suffix}</span>}
      </div>
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-neutral-400">
          {hint}
        </p>
      )}
    </div>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  const id = useId();
  return (
    <div className="flex items-center gap-3">
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative h-6 w-11 shrink-0 rounded-full transition focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-300 ${checked ? "bg-emerald-500" : "bg-[#3a4760]"}`}
      >
        <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${checked ? "left-[22px]" : "left-0.5"}`} />
      </button>
      <label htmlFor={id} className="cursor-pointer select-none text-sm text-neutral-200">
        {label}
      </label>
    </div>
  );
}

function IconBtn({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#161c28] text-rose-300 hover:bg-rose-500/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
    >
      {children}
    </button>
  );
}

function AddBtn({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-dashed border-[#3a4760] px-3 text-sm font-semibold text-neutral-200 hover:bg-white/5 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
    >
      <Plus className="h-4 w-4" aria-hidden="true" /> {children}
    </button>
  );
}

function Summary({ children }: { children: React.ReactNode }) {
  return <p className="rounded-lg bg-[#121a29] px-3 py-2 text-xs text-neutral-300">{children}</p>;
}
