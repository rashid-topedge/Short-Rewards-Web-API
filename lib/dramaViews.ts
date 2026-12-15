import crypto from "node:crypto";
import type { NextRequest } from "next/server";
import {
  claimViewSlot,
  getDrama,
  getEpisodeViewCount,
  getReel,
  incrementDramaViews,
  incrementEpisodeViews,
  incrementReelViews,
  resolveFallbackReelId,
} from "@/lib/db";
import { optionalUser } from "@/lib/userAuth";

/** A viewer counts at most one view per drama (and per episode) in this window. */
export const VIEW_DEDUPE_WINDOW_MS = 30 * 60 * 1000;

const DEVICE_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Who is viewing, for de-duplication only: the signed-in user, else the app's
 * `X-Device-Id` header, else IP + user agent. Stored hashed, so the table
 * doesn't hold user ids or IPs; rows are deleted after a day by the cron.
 * An expired or invalid token is not an error here, it just falls back.
 */
export function viewerKey(req: NextRequest): string {
  const who = optionalUser(req);
  let raw: string;
  if (who && who !== "expired") {
    raw = `u:${who.userId}`;
  } else {
    const device = req.headers.get("x-device-id")?.trim();
    if (device && DEVICE_ID.test(device)) {
      raw = `d:${device}`;
    } else {
      const ip = (req.headers.get("x-forwarded-for")?.split(",")[0] || req.headers.get("x-real-ip") || "").trim();
      raw = `i:${ip}|${req.headers.get("user-agent") || ""}`;
    }
  }
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

/**
 * Counts one drama view unless this viewer already had one counted within the window.
 * Null when the drama doesn't exist or isn't published.
 */
export async function recordDramaView(
  req: NextRequest,
  dramaId: number
): Promise<{ counted: boolean; playCount: number } | null> {
  const drama = await getDrama(dramaId);
  if (!drama) return null;
  if (!(await claimViewSlot(viewerKey(req), `d:${dramaId}`, VIEW_DEDUPE_WINDOW_MS))) {
    return { counted: false, playCount: drama.playCount };
  }
  const playCount = await incrementDramaViews(dramaId);
  return playCount === null ? null : { counted: true, playCount };
}

/**
 * Counts one episode view (or its linked reel's view when the drama has no
 * episodes of its own), de-duplicated the same way. Null when not found.
 */
export async function recordEpisodeView(
  req: NextRequest,
  dramaId: number,
  ep: number
): Promise<{ counted: boolean; viewCount: number } | null> {
  const drama = await getDrama(dramaId);
  if (!drama) return null;
  const fallbackReelId = await resolveFallbackReelId(dramaId, ep);

  const current = async () =>
    fallbackReelId !== null
      ? ((await getReel(fallbackReelId))?.viewCount ?? null)
      : await getEpisodeViewCount(dramaId, ep);

  const before = await current();
  if (before === null) return null;
  if (!(await claimViewSlot(viewerKey(req), `e:${dramaId}:${ep}`, VIEW_DEDUPE_WINDOW_MS))) {
    return { counted: false, viewCount: before };
  }
  const viewCount =
    fallbackReelId !== null ? await incrementReelViews(fallbackReelId) : await incrementEpisodeViews(dramaId, ep);
  return viewCount === null ? null : { counted: true, viewCount };
}
