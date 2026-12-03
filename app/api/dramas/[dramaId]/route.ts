import { NextRequest, NextResponse, after } from "next/server";
import {
  decrementDramaLikes,
  getDrama,
  hasUserLikedDrama,
  incrementDramaLikes,
  setUserDramaLike,
} from "@/lib/db";
import { signDramaDetail } from "@/lib/dramaMedia";
import { authError, optionalUser } from "@/lib/userAuth";
import { dramaViewsFlushDue, flushDramaViews, recordDramaView } from "@/lib/viewCounter";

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
 * - view: increments `playCount` (buffered in memory via lib/viewCounter.ts).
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
      const drama = await getDrama(id);
      if (!drama) return NextResponse.json({ error: "Drama not found" }, { status: 404 });
      recordDramaView(id);
      if (dramaViewsFlushDue()) after(() => flushDramaViews());
      return NextResponse.json({ success: true, message: "View recorded" });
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
