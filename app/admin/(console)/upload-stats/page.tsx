"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, BarChart3, Calendar, ChevronLeft, ChevronRight, Clock, Film, Loader2, RefreshCw, Search, Tv2, Users, Video, X } from "lucide-react";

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

type ModeratorUploadedVideo = {
  type: "reel" | "drama";
  id: string;
  title: string;
  dramaId: number | null;
  dramaTitle: string | null;
  ep: number | null;
  durationSeconds: number;
  isPublished: boolean;
  uploadedAt: number;
  actorId: string;
  moderatorName: string;
  moderatorUsername: string;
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
  videos?: ModeratorUploadedVideo[];
  videoPagination?: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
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

function formatUploadedAt(ms: number, timeZone?: string): string {
  if (!ms) return "—";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timeZone || undefined,
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

export default function UploadStatsPage() {
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [videoPage, setVideoPage] = useState(1);
  const [videoPageSize, setVideoPageSize] = useState(50);
  const [data, setData] = useState<UploadStatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedQuery(query.trim());
      setVideoPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [query]);

  const loadStats = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (debouncedQuery) {
        params.set("q", debouncedQuery);
        params.set("page", String(videoPage));
        params.set("pageSize", String(videoPageSize));
      }
      if (fromDate) params.set("from", fromDate);
      if (toDate) params.set("to", toDate);
      const qs = params.toString();
      const res = await fetch(`/api/admin/upload-stats${qs ? `?${qs}` : ""}`, {
        cache: "no-store",
        signal: controller.signal,
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        setError(body?.error || `Failed to load upload stats (HTTP ${res.status})`);
        return;
      }
      setData(body);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setError(err instanceof Error ? err.message : "Network error while loading upload stats");
    } finally {
      if (abortRef.current === controller) {
        setLoading(false);
      }
    }
  }, [debouncedQuery, fromDate, toDate, videoPage, videoPageSize]);

  useEffect(() => {
    loadStats();
    return () => abortRef.current?.abort();
  }, [loadStats]);

  const isSearching = loading || query.trim() !== debouncedQuery;

  const applyPreset = (preset: "today" | "7d" | "30d" | "month" | "all") => {
    setVideoPage(1);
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
              onChange={(e) => {
                setFromDate(e.target.value);
                setVideoPage(1);
              }}
              aria-label="From date"
              className="w-full px-3 py-2 rounded-xl bg-[#141b2b] border border-[#232f46] text-xs text-white focus:outline-none focus:border-rose-500"
            />
          </div>

          <div className="md:col-span-3 flex items-center gap-2">
            <span className="text-[11px] text-neutral-500 shrink-0">to</span>
            <input
              type="date"
              value={toDate}
              onChange={(e) => {
                setToDate(e.target.value);
                setVideoPage(1);
              }}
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
          {isSearching && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-rose-500/10 border border-rose-500/30 text-[11px] font-medium text-rose-300">
              <Loader2 className="w-3 h-3 animate-spin" />
              {debouncedQuery || query.trim() ? "Searching..." : "Loading..."}
            </span>
          )}
          {data?.timezone && (
            <span className="ml-auto text-[10px] text-neutral-500 font-mono">TZ: {data.timezone}</span>
          )}
        </div>
      </div>

      {/* Error */}
      {error && (
        <div className="p-3.5 rounded-xl bg-rose-950/40 border border-rose-500/30 text-xs text-rose-300 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={loadStats}
            className="px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 font-semibold shrink-0 transition"
          >
            Retry
          </button>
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
      <div className={`rounded-2xl bg-[#0e131f] border border-[#1d273a] overflow-hidden transition-opacity ${isSearching ? "opacity-60" : ""}`}>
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

      {/* Videos Uploaded in Period (shown when searching by moderator name) */}
      {debouncedQuery && (
        <div className={`rounded-2xl bg-[#0e131f] border border-[#1d273a] overflow-hidden transition-opacity ${isSearching ? "opacity-60" : ""}`}>
          <div className="px-4 py-3.5 border-b border-[#1d273a] bg-[#121826] flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-white flex items-center gap-2">
                <Film className="w-4 h-4 text-rose-400" />
                Videos Uploaded by &ldquo;{debouncedQuery}&rdquo;
              </h2>
              <p className="text-[11px] text-neutral-400 mt-0.5">
                {fromDate || toDate
                  ? `Filtered from ${fromDate || "beginning"} to ${toDate || "today"} (including drafts)`
                  : "All time (including drafts)"}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs text-neutral-400">
              {data?.videoPagination ? (
                <span>
                  {data.videoPagination.total === 0
                    ? "0 videos"
                    : `Showing ${(data.videoPagination.page - 1) * data.videoPagination.pageSize + 1}–${Math.min(
                        data.videoPagination.page * data.videoPagination.pageSize,
                        data.videoPagination.total
                      )} of ${data.videoPagination.total.toLocaleString()} videos`}
                </span>
              ) : null}
              <label className="inline-flex items-center gap-1.5">
                <span className="text-[11px] text-neutral-500">Per page</span>
                <select
                  value={videoPageSize}
                  onChange={(e) => {
                    setVideoPageSize(Number(e.target.value));
                    setVideoPage(1);
                  }}
                  className="px-2 py-1 rounded-lg bg-[#141b2b] border border-[#232f46] text-xs text-white focus:outline-none focus:border-rose-500"
                >
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                  <option value={200}>200</option>
                </select>
              </label>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#1d273a] bg-[#101521] text-[11px] font-semibold uppercase tracking-wider text-neutral-400">
                  <th className="py-3 px-4">Type</th>
                  <th className="py-3 px-4">Title</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Uploaded By</th>
                  <th className="py-3 px-4 text-right">Length</th>
                  <th className="py-3 px-4 text-right">Uploaded At</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1a2234] text-sm">
                {loading && !data?.videos ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-xs text-neutral-500">
                      Loading uploaded videos...
                    </td>
                  </tr>
                ) : !data?.videos || data.videos.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-8 text-center text-xs text-neutral-500">
                      No videos uploaded by matching moderators in this time period.
                    </td>
                  </tr>
                ) : (
                  data.videos.map((v) => (
                    <tr key={v.id} className="hover:bg-[#141b2b]/60 transition-colors">
                      <td className="py-3 px-4">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                            v.type === "reel"
                              ? "bg-purple-500/15 text-purple-300 border-purple-500/30"
                              : "bg-rose-500/15 text-rose-300 border-rose-500/30"
                          }`}
                        >
                          {v.type === "reel" ? <Video className="w-3 h-3" /> : <Tv2 className="w-3 h-3" />}
                          {v.type === "reel" ? "Reel" : "Drama"}
                        </span>
                      </td>
                      <td className="py-3 px-4 font-medium text-white max-w-md truncate" title={v.title}>
                        {v.title}
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                            v.isPublished
                              ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                              : "bg-amber-500/15 text-amber-300 border-amber-500/30"
                          }`}
                        >
                          {v.isPublished ? "Published" : "Draft"}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <span className="text-xs text-neutral-200">{v.moderatorName}</span>
                        {v.moderatorUsername && (
                          <span className="ml-1.5 text-[11px] text-neutral-500 font-mono">@{v.moderatorUsername}</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs text-amber-300">
                        {formatHms(v.durationSeconds)}
                      </td>
                      <td className="py-3 px-4 text-right text-xs text-neutral-400 whitespace-nowrap">
                        {formatUploadedAt(v.uploadedAt, data.timezone)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {data?.videoPagination && data.videoPagination.totalPages > 1 && (
            <div className="px-4 py-3 border-t border-[#1d273a] bg-[#121826] flex flex-wrap items-center justify-between gap-3 text-xs">
              <span className="text-neutral-400">
                Page <span className="font-semibold text-white">{data.videoPagination.page}</span> of{" "}
                <span className="font-semibold text-white">{data.videoPagination.totalPages}</span>
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={loading || data.videoPagination.page <= 1}
                  onClick={() => setVideoPage((p) => Math.max(1, p - 1))}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#141b2b] hover:bg-[#1c263b] border border-[#232f46] text-neutral-200 font-semibold disabled:opacity-40 transition"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  Prev
                </button>
                <button
                  type="button"
                  disabled={loading || data.videoPagination.page >= data.videoPagination.totalPages}
                  onClick={() => setVideoPage((p) => p + 1)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#141b2b] hover:bg-[#1c263b] border border-[#232f46] text-neutral-200 font-semibold disabled:opacity-40 transition"
                >
                  Next
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
