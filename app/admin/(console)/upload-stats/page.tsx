"use client";

import React, { useCallback, useEffect, useState } from "react";
import { BarChart3, Calendar, Clock, Film, RefreshCw, Search, Tv2, Users, Video, X } from "lucide-react";

type ModeratorUploadStat = {
  moderatorId: number;
  actorId: string;
  username: string;
  displayName: string;
  lead: boolean;
  disabled: boolean;
  reelsCount: number;
  reelsDraftCount: number;
  dramaVideosCount: number;
  dramaVideosDraftCount: number;
  dramasCount: number;
  dramasDraftCount: number;
  totalVideos: number;
  totalDraftVideos: number;
  reelsDurationSeconds: number;
  dramaDurationSeconds: number;
  totalDurationSeconds: number;
};

type UploadStatsResponse = {
  summary: {
    moderatorCount: number;
    totalReels: number;
    totalReelsDraft: number;
    totalDramaVideos: number;
    totalDramaVideosDraft: number;
    totalDramas: number;
    totalDramasDraft: number;
    totalVideos: number;
    totalDraftVideos: number;
    totalReelsDurationSeconds: number;
    totalDramaDurationSeconds: number;
    totalDurationSeconds: number;
  };
  items: ModeratorUploadStat[];
  timezone?: string;
};

function isoDateOffset(daysAgo: number): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function isoMonthStart(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}-01`;
}

function formatHms(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = s % 60;
  return `${hours}h ${minutes}m ${seconds}s`;
}

function formatExactUnits(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const mins = (s / 60).toFixed(1);
  const hrs = (s / 3600).toFixed(2);
  return `${s.toLocaleString()}s · ${mins}m · ${hrs}h`;
}

export default function UploadStatsPage() {
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [data, setData] = useState<UploadStatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  const loadStats = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (debouncedQuery) params.set("q", debouncedQuery);
      if (fromDate) params.set("from", fromDate);
      if (toDate) params.set("to", toDate);
      const qs = params.toString();
      const res = await fetch(`/api/admin/upload-stats${qs ? `?${qs}` : ""}`, { cache: "no-store" });
      const body = await res.json();
      if (!res.ok) {
        setError(body?.error || "Failed to load upload stats");
        return;
      }
      setData(body);
    } catch {
      setError("Network error while loading upload stats");
    } finally {
      setLoading(false);
    }
  }, [debouncedQuery, fromDate, toDate]);

  useEffect(() => {
    loadStats();
  }, [loadStats]);

  const applyPreset = (preset: "today" | "7d" | "30d" | "month" | "all") => {
    if (preset === "all") {
      setFromDate("");
      setToDate("");
      return;
    }
    const today = isoDateOffset(0);
    setToDate(today);
    if (preset === "today") setFromDate(today);
    else if (preset === "7d") setFromDate(isoDateOffset(6));
    else if (preset === "30d") setFromDate(isoDateOffset(29));
    else if (preset === "month") setFromDate(isoMonthStart());
  };

  const summary = data?.summary;
  const items = data?.items ?? [];

  return (
    <div className="p-6 md:p-8 max-w-7xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-2.5">
            <BarChart3 className="w-6 h-6 text-rose-400" />
            Moderator Upload Stats
          </h1>
          <p className="text-xs text-neutral-400 mt-1">
            Tracks videos uploaded by lead and other moderators across Reels and Dramas (including drafts).
          </p>
        </div>

        <button
          type="button"
          onClick={loadStats}
          disabled={loading}
          className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-[#161c28] hover:bg-[#1d2638] border border-[#232f46] text-xs font-semibold text-neutral-200 transition disabled:opacity-50 self-start"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </button>
      </div>

      {/* Filters */}
      <div className="p-4 rounded-2xl bg-[#0e131f] border border-[#1d273a] space-y-3">
        <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
          <div className="md:col-span-5 relative">
            <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter by moderator name or username..."
              className="w-full pl-9 pr-8 py-2 rounded-xl bg-[#141b2b] border border-[#232f46] text-xs text-white placeholder:text-neutral-500 focus:outline-none focus:border-rose-500"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear name filter"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-neutral-500 hover:text-white"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="md:col-span-3 flex items-center gap-2">
            <Calendar className="w-4 h-4 text-neutral-500 shrink-0" />
            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              aria-label="From date"
              className="w-full px-3 py-2 rounded-xl bg-[#141b2b] border border-[#232f46] text-xs text-white focus:outline-none focus:border-rose-500"
            />
          </div>

          <div className="md:col-span-3 flex items-center gap-2">
            <span className="text-[11px] text-neutral-500 shrink-0">to</span>
            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              aria-label="To date"
              className="w-full px-3 py-2 rounded-xl bg-[#141b2b] border border-[#232f46] text-xs text-white focus:outline-none focus:border-rose-500"
            />
          </div>

          <div className="md:col-span-1 flex items-center justify-end">
            {(query || fromDate || toDate) && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setFromDate("");
                  setToDate("");
                }}
                className="px-3 py-2 rounded-xl bg-[#161c28] hover:bg-[#1f293d] text-[11px] font-semibold text-neutral-300 transition w-full md:w-auto"
              >
                Reset
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <span className="text-[11px] text-neutral-500 mr-1">Quick range:</span>
          {[
            { id: "today", label: "Today" },
            { id: "7d", label: "Last 7 Days" },
            { id: "30d", label: "Last 30 Days" },
            { id: "month", label: "This Month" },
            { id: "all", label: "All Time" },
          ].map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => applyPreset(p.id as "today" | "7d" | "30d" | "month" | "all")}
              className="px-2.5 py-1 rounded-lg bg-[#141b2b] hover:bg-[#1c263b] border border-[#232f46] text-[11px] font-medium text-neutral-300 transition"
            >
              {p.label}
            </button>
          ))}
          {data?.timezone && (
            <span className="ml-auto text-[10px] text-neutral-500 font-mono">TZ: {data.timezone}</span>
          )}
        </div>
      </div>

      {/* Error */}
      {error && (
        <div className="p-3 rounded-xl bg-rose-950/40 border border-rose-500/30 text-xs text-rose-300">
          {error}
        </div>
      )}

      {/* Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
        <div className="p-4 rounded-2xl bg-[#0e131f] border border-[#1d273a]">
          <div className="flex items-center justify-between text-xs text-neutral-400">
            <span>Moderators</span>
            <Users className="w-4 h-4 text-sky-400" />
          </div>
          <p className="text-2xl font-bold text-white mt-2">{summary?.moderatorCount ?? "—"}</p>
          <p className="text-[11px] text-neutral-500 mt-1">Lead &amp; regular moderators</p>
        </div>

        <div className="p-4 rounded-2xl bg-[#0e131f] border border-[#1d273a]">
          <div className="flex items-center justify-between text-xs text-neutral-400">
            <span>Reels Videos</span>
            <Video className="w-4 h-4 text-purple-400" />
          </div>
          <p className="text-2xl font-bold text-white mt-2">{summary?.totalReels ?? "—"}</p>
          <p className="text-[11px] text-neutral-500 mt-1">
            {summary ? `${summary.totalReelsDraft} in draft · ${formatHms(summary.totalReelsDurationSeconds)}` : "—"}
          </p>
        </div>

        <div className="p-4 rounded-2xl bg-[#0e131f] border border-[#1d273a]">
          <div className="flex items-center justify-between text-xs text-neutral-400">
            <span>Drama Videos</span>
            <Tv2 className="w-4 h-4 text-rose-400" />
          </div>
          <p className="text-2xl font-bold text-white mt-2">{summary?.totalDramaVideos ?? "—"}</p>
          <p className="text-[11px] text-neutral-500 mt-1">
            {summary
              ? `${summary.totalDramaVideosDraft} in draft · ${summary.totalDramas} series · ${formatHms(summary.totalDramaDurationSeconds)}`
              : "—"}
          </p>
        </div>

        <div className="p-4 rounded-2xl bg-[#0e131f] border border-[#1d273a]">
          <div className="flex items-center justify-between text-xs text-neutral-400">
            <span>Total Videos</span>
            <Film className="w-4 h-4 text-emerald-400" />
          </div>
          <p className="text-2xl font-bold text-emerald-400 mt-2">{summary?.totalVideos ?? "—"}</p>
          <p className="text-[11px] text-neutral-500 mt-1">
            {summary ? `${summary.totalDraftVideos} in draft` : "—"}
          </p>
        </div>

        <div className="p-4 rounded-2xl bg-[#0e131f] border border-[#1d273a]">
          <div className="flex items-center justify-between text-xs text-neutral-400">
            <span>Total Length</span>
            <Clock className="w-4 h-4 text-amber-400" />
          </div>
          <p className="text-xl font-bold text-amber-300 mt-2">
            {summary ? formatHms(summary.totalDurationSeconds) : "—"}
          </p>
          <p className="text-[11px] text-neutral-500 mt-1">
            {summary ? formatExactUnits(summary.totalDurationSeconds) : "—"}
          </p>
        </div>
      </div>

      {/* Breakdown Table */}
      <div className="rounded-2xl bg-[#0e131f] border border-[#1d273a] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1d273a] bg-[#121826] text-[11px] font-semibold uppercase tracking-wider text-neutral-400">
                <th className="py-3.5 px-4">Moderator</th>
                <th className="py-3.5 px-4 text-right">Reels Videos</th>
                <th className="py-3.5 px-4 text-right">Drama Videos</th>
                <th className="py-3.5 px-4 text-right">Total Videos</th>
                <th className="py-3.5 px-4 text-right">Overall Length</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1a2234] text-sm">
              {loading && items.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-xs text-neutral-500">
                    Loading upload stats...
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-xs text-neutral-500">
                    No moderators matched your filter.
                  </td>
                </tr>
              ) : (
                items.map((row) => (
                  <tr key={row.actorId} className="hover:bg-[#141b2b]/60 transition-colors">
                    <td className="py-3.5 px-4">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-white">{row.displayName}</span>
                        {row.lead && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                            Lead
                          </span>
                        )}
                        {row.disabled && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-neutral-700/40 text-neutral-400 border border-neutral-600/40">
                            Disabled
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-neutral-500 font-mono mt-0.5">@{row.username}</p>
                    </td>

                    <td className="py-3.5 px-4 text-right">
                      <span className="font-bold text-purple-300">{row.reelsCount}</span>
                      <p className="text-[11px] text-neutral-500">
                        {row.reelsDraftCount > 0 ? `${row.reelsDraftCount} draft · ` : ""}
                        {formatHms(row.reelsDurationSeconds)}
                      </p>
                    </td>

                    <td className="py-3.5 px-4 text-right">
                      <span className="font-bold text-rose-300">{row.dramaVideosCount}</span>
                      <p className="text-[11px] text-neutral-500">
                        {row.dramaVideosDraftCount > 0 ? `${row.dramaVideosDraftCount} draft · ` : ""}
                        {row.dramasCount} series · {formatHms(row.dramaDurationSeconds)}
                      </p>
                    </td>

                    <td className="py-3.5 px-4 text-right">
                      <span className="text-base font-extrabold text-emerald-400">{row.totalVideos}</span>
                      {row.totalDraftVideos > 0 && (
                        <p className="text-[11px] text-neutral-500">{row.totalDraftVideos} draft</p>
                      )}
                    </td>

                    <td className="py-3.5 px-4 text-right">
                      <span className="font-bold text-amber-300">{formatHms(row.totalDurationSeconds)}</span>
                      <p className="text-[11px] text-neutral-500 font-mono">
                        {formatExactUnits(row.totalDurationSeconds)}
                      </p>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
