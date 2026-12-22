import { NextRequest, NextResponse } from "next/server";
import { anonymousLikeGuard } from "@/lib/requestGuard";
import {
  decrementEpisodeLikes,
  decrementReelLikes,
  getReel,
  incrementEpisodeLikes,
  incrementReelLikes,
  resolveFallbackReelId,
  setUserEpisodeLike,
  setUserReelLike,
} from "@/lib/db";
import { recordEpisodeView } from "@/lib/dramaViews";
import { authError, optionalUser } from "@/lib/userAuth";

export const dynamic = "force-dynamic";

/**
 * POST /api/dramas/:dramaId/episodes/:ep { action: "view" | "like" | "unlike" }
 *
 * - view: counted at most once per viewer per episode per 30 minutes; returns
 *   `{ counted, viewCount }` (the episode's count, or the underlying reel's).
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
      const result = await recordEpisodeView(request, id, epNum);
      if (!result) return NextResponse.json({ error: "Episode not found" }, { status: 404 });
      return NextResponse.json({ success: true, message: result.counted ? "View recorded" : "View already counted", ...result });
    }

    if (body?.action !== "like" && body?.action !== "unlike") {
      return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }
    const like = body.action === "like";

    const who = optionalUser(request);
    if (who === "expired") return authError(401, "TOKEN_EXPIRED", "Access token expired; refresh it");

    if (!who) {
      // Old app builds (no token): not tied to a user.
      const refused = await anonymousLikeGuard(request);
      if (refused) return refused;
    }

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
