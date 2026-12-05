import { NextRequest, NextResponse } from "next/server";
import { getStaffSession, isAdminOrLead } from "@/lib/auth";
import { getModeratorUploadStats } from "@/lib/db";

const APP_TIMEZONE = process.env.APP_TIMEZONE || "Asia/Karachi";
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const tzPartsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: APP_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

/** Converts a YYYY-MM-DD calendar date in APP_TIMEZONE to start/end UTC epoch ms. */
function dayBoundaryMs(isoDay: string, endOfDay: boolean): number | null {
  const m = ISO_DAY_RE.exec(isoDay.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return null;
  }

  const guess = Date.UTC(year, month - 1, day, endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0, endOfDay ? 999 : 0);
  const parts = Object.fromEntries(tzPartsFormatter.formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
  const localAsUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
    endOfDay ? 999 : 0
  );
  return guess - (localAsUtc - guess);
}

/**
 * GET /api/admin/upload-stats?q=&from=YYYY-MM-DD&to=YYYY-MM-DD
 * Admin and lead moderators: per-moderator video counts (reels + drama episodes, including drafts).
 */
export async function GET(req: NextRequest) {
  const session = await getStaffSession(req);
  if (!isAdminOrLead(session)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const query = searchParams.get("q") || "";
  const fromParam = searchParams.get("from")?.trim() || "";
  const toParam = searchParams.get("to")?.trim() || "";
  const pageParam = Number(searchParams.get("page") || "1");
  const pageSizeParam = Number(searchParams.get("pageSize") || "50");
  const videoPage = Number.isFinite(pageParam) && pageParam >= 1 ? Math.trunc(pageParam) : 1;
  const videoPageSize = Number.isFinite(pageSizeParam) && pageSizeParam >= 10 ? Math.min(200, Math.trunc(pageSizeParam)) : 50;

  let fromMs: number | undefined;
  let toMs: number | undefined;

  if (fromParam) {
    const parsed = dayBoundaryMs(fromParam, false);
    if (parsed === null) {
      return NextResponse.json({ error: "Invalid 'from' date (expected YYYY-MM-DD)" }, { status: 400 });
    }
    fromMs = parsed;
  }
  if (toParam) {
    const parsed = dayBoundaryMs(toParam, true);
    if (parsed === null) {
      return NextResponse.json({ error: "Invalid 'to' date (expected YYYY-MM-DD)" }, { status: 400 });
    }
    toMs = parsed;
  }
  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
    return NextResponse.json({ error: "'from' date cannot be after 'to' date" }, { status: 400 });
  }

  try {
    const data = await getModeratorUploadStats({ query, fromMs, toMs, videoPage, videoPageSize });
    return NextResponse.json({ ...data, timezone: APP_TIMEZONE });
  } catch (err) {
    console.error("Failed to load moderator upload stats:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to load upload stats" },
      { status: 500 }
    );
  }
}
