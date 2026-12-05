import { NextRequest, NextResponse, after } from "next/server";
import {
  decrementEpisodeLikes,
  decrementReelLikes,
  getDrama,
  getReel,
  incrementEpisodeLikes,
  incrementReelLikes,
  listEpisodes,
  resolveFallbackReelId,
  setUserEpisodeLike,
  setUserReelLike,
} from "@/lib/db";
import { authError, optionalUser } from "@/lib/userAuth";
import {
  episodeViewsFlushDue,
  flushEpisodeViews,
  flushReelViews,
  recordEpisodeView,
  recordReelView,
  reelViewsFlushDue,
} from "@/lib/viewCounter";

export const dynamic = "force-dynamic";

/**
 * POST /api/dramas/:dramaId/episodes/:ep { action: "view" | "like" | "unlike" }
 *
 * - view: increments episode `viewCount` (or underlying reel `viewCount` when using reel fallback).
 * - like / unlike: with Bearer token, deduplicated per user (`liked`, `likeCount`);
 *   without token (legacy), increments/decrements `likeCount` directly.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ dramaId: string; ep: string }> }
) {
  const { dramaId, ep } = await context.params;
  const id = Number(dramaId);
  const epNum = Number(ep);
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(epNum) || epNum <= 0) {
    return NextResponse.json({ error: "Invalid drama or episode id" }, { status: 400 });
  }

  try {
    const body = await request.json().catch(() => ({}));

    if (body?.action === "view") {
      const drama = await getDrama(id);
      if (!drama) return NextResponse.json({ error: "Drama not found" }, { status: 404 });
      const fallbackReelId = await resolveFallbackReelId(id, epNum);
      if (fallbackReelId !== null) {
        recordReelView(fallbackReelId);
        if (reelViewsFlushDue()) after(() => flushReelViews());
        return NextResponse.json({ success: true, message: "View recorded" });
      }
      const exists = (await listEpisodes(id)).some((e) => e.ep === epNum);
      if (!exists) return NextResponse.json({ error: "Episode not found" }, { status: 404 });
      recordEpisodeView(id, epNum);
      if (episodeViewsFlushDue()) after(() => flushEpisodeViews());
      return NextResponse.json({ success: true, message: "View recorded" });
    }

    if (body?.action !== "like" && body?.action !== "unlike") {
      return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }
    const like = body.action === "like";

    const who = optionalUser(request);
    if (who === "expired") return authError(401, "TOKEN_EXPIRED", "Access token expired; refresh it");

    const fallbackReelId = await resolveFallbackReelId(id, epNum);
    if (fallbackReelId !== null) {
      if (who) {
        const result = await setUserReelLike(who.userId, fallbackReelId, like);
        if (!result) return NextResponse.json({ error: "Episode not found" }, { status: 404 });
        return NextResponse.json({
          success: true,
          message: like ? "Episode liked" : "Like removed",
          dramaId: id,
          ep: epNum,
          ...result,
        });
      }
      if (like) await incrementReelLikes(fallbackReelId);
      else await decrementReelLikes(fallbackReelId);
      const reel = await getReel(fallbackReelId);
      if (!reel) return NextResponse.json({ error: "Episode not found" }, { status: 404 });
      return NextResponse.json({
        success: true,
        message: like ? "Episode liked" : "Like removed",
        dramaId: id,
        ep: epNum,
        likeCount: reel.likeCount,
      });
    }

    if (who) {
      const result = await setUserEpisodeLike(who.userId, id, epNum, like);
      if (!result) return NextResponse.json({ error: "Episode not found" }, { status: 404 });
      return NextResponse.json({
        success: true,
        message: like ? "Episode liked" : "Like removed",
        dramaId: id,
        ep: epNum,
        ...result,
      });
    }

    const likeCount = like
      ? await incrementEpisodeLikes(id, epNum)
      : await decrementEpisodeLikes(id, epNum);
    if (likeCount === null) return NextResponse.json({ error: "Episode not found" }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: like ? "Episode liked" : "Like removed",
      dramaId: id,
      ep: epNum,
      likeCount,
    });
  } catch {
    return NextResponse.json({ error: "Failed to process episode action" }, { status: 500 });
  }
}
