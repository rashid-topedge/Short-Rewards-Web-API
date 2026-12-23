import { NextRequest, NextResponse } from "next/server";
import { anonymousLikeGuard } from "@/lib/requestGuard";
import {
  decrementDramaLikes,
  getDrama,
  hasUserLikedDrama,
  incrementDramaLikes,
  setUserDramaLike,
} from "@/lib/db";
import { signDramaDetail } from "@/lib/dramaMedia";
import { recordDramaView } from "@/lib/dramaViews";
import { authError, optionalUser } from "@/lib/userAuth";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ dramaId: string }> }
) {
  const { dramaId } = await context.params;
  const id = Number(dramaId);
  if (!Number.isInteger(id) || id <= 0) {
    return Response.json({ error: "Invalid drama id" }, { status: 400 });
  }
  const who = optionalUser(request);
  if (who === "expired") return authError(401, "TOKEN_EXPIRED", "Access token expired; refresh it");
  const userId = who?.userId;

  // Reading a drama never counts a view; the app sends POST /api/dramas/:id/view for that.
  try {
    const [drama, liked] = await Promise.all([
      getDrama(id),
      userId ? hasUserLikedDrama(userId, id) : Promise.resolve(undefined),
    ]);
    if (!drama) return Response.json({ error: "Drama not found" }, { status: 404 });
    const signed = await signDramaDetail(drama);
    return Response.json(
      { ...signed, ...(userId ? { liked: Boolean(liked) } : {}) },
      {
        headers: {
          // Signed in: has `liked`, per user. Signed out: the same for everyone, so the CDN
          // can answer repeats (it never caches requests that carry an Authorization header).
          "Cache-Control": userId ? "private, no-store" : "public, s-maxage=60, stale-while-revalidate=300",
        },
      }
    );
  } catch (error) {
    console.error("Failed to load drama:", error);
    return Response.json({ error: "Failed to load drama" }, { status: 500 });
  }
}

/**
 * POST /api/dramas/:dramaId { action: "view" | "like" | "unlike" }
 *
 * - view (legacy; prefer POST /api/dramas/:id/view): counted at most once per
 *   viewer per 30 minutes, returns `{ counted, playCount }`.
 * - like / unlike: with Bearer token, deduplicated per user (`liked`, `likeCount`);
 *   without token (legacy), increments/decrements `likeCount` directly.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ dramaId: string }> }
) {
  const { dramaId } = await context.params;
  const id = Number(dramaId);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ error: "Invalid drama id" }, { status: 400 });
  }

  try {
    const body = await request.json().catch(() => ({}));

    if (body?.action === "view") {
      const result = await recordDramaView(request, id);
      if (!result) return NextResponse.json({ error: "Drama not found" }, { status: 404 });
      return NextResponse.json({ success: true, message: result.counted ? "View recorded" : "View already counted", ...result });
    }

    if (body?.action !== "like" && body?.action !== "unlike") {
      return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }
    const like = body.action === "like";

    const who = optionalUser(request);
    if (who === "expired") return authError(401, "TOKEN_EXPIRED", "Access token expired; refresh it");
    if (who) {
      const result = await setUserDramaLike(who.userId, id, like);
      if (!result) return NextResponse.json({ error: "Drama not found" }, { status: 404 });
      return NextResponse.json({
        success: true,
        message: like ? "Drama liked" : "Like removed",
        dramaId: id,
        ...result,
      });
    }

    const refused = await anonymousLikeGuard(request);
    if (refused) return refused;
    const likeCount = like ? await incrementDramaLikes(id) : await decrementDramaLikes(id);
    if (likeCount === null) return NextResponse.json({ error: "Drama not found" }, { status: 404 });
    return NextResponse.json({
      success: true,
      message: like ? "Drama liked" : "Like removed",
      dramaId: id,
      likeCount,
    });
  } catch {
    return NextResponse.json({ error: "Failed to process drama action" }, { status: 500 });
  }
}
