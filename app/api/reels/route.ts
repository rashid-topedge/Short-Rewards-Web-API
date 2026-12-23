import { NextRequest, NextResponse } from "next/server";
import { getRewardConfig, likedReelIds, listReelParts, listReels, searchReels } from "@/lib/db";
import { getUrlSigner } from "@/lib/b2";
import { reelCoinsForDuration } from "@/lib/rewardConfig";
import { authError, optionalUser } from "@/lib/userAuth";

/**
 * GET /api/reels?sort=newest|trending|random&limit=&cursor=&dramaId=
 *
 * Works without sign-in. With `Authorization: Bearer <accessToken>`, reels the
 * user hasn't earned coins for come first, then the rest (each item has
 * `rewardClaimed`). Add `personal=0` to get the plain feed while signed in.
 * Every item has `rewardCoins`: what it pays by length (with a watch token).
 * Signed in, every item also has `liked` (this user's like, see POST /api/reels/:id).
 * Pass `nextCursor` back unchanged; it carries which part of the feed you're in.
 *
 * GET /api/reels?partGroup=<item.part.group> → all parts of a video that was
 * split into several reels, in order (for "next part" / "all parts").
 *
 * GET /api/reels?q=<words>&community=1&cursor=&limit= → search: published reels
 * whose title, description or community creator name contains every word,
 * newest first (`community=1`: community uploads only). Signed in, reels the
 * user hid and creators they blocked are left out. Same item shape as the feed.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const cursor = searchParams.get("cursor") || undefined;
  const limit = parseInt(searchParams.get("limit") || "10", 10);
  const dramaIdParam = searchParams.get("dramaId") ?? searchParams.get("drama");
  const dramaId = dramaIdParam ? parseInt(dramaIdParam, 10) : undefined;
  const sortParam = searchParams.get("sort");
  const sort = sortParam === "trending" || sortParam === "random" ? sortParam : "newest";

  const partGroup = searchParams.get("partGroup");
  if (partGroup) {
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(partGroup)) return NextResponse.json({ error: "Invalid partGroup" }, { status: 400 });
    const [items, rewards] = await Promise.all([listReelParts(partGroup), getRewardConfig()]);
    const sign = await getUrlSigner("reels", items.flatMap((r) => [r.videoUrl, r.thumbnailUrl || ""]));
    return NextResponse.json({
      items: items.map((reel) => ({
        ...reel,
        videoUrl: sign(reel.videoUrl),
        thumbnailUrl: reel.thumbnailUrl ? sign(reel.thumbnailUrl) : reel.thumbnailUrl,
        rewardCoins: reelCoinsForDuration(rewards.reel, reel.durationSeconds),
      })),
    });
  }

  const who = searchParams.get("personal") === "0" ? null : optionalUser(req);
  if (who === "expired") return authError(401, "TOKEN_EXPIRED", "Access token expired; refresh it");
  const userId = who?.userId;

  const q = (searchParams.get("q") || "").trim().slice(0, 100);
  const communityOnly = searchParams.get("community") === "1";

  try {
    const [data, rewards] = await Promise.all([
      q || communityOnly
        ? searchReels({
            query: q,
            communityOnly,
            cursor,
            limit: Number.isFinite(limit) ? limit : 20,
            userId: searchParams.get("personal") === "0" ? undefined : userId,
          })
        : listReels({
            cursor,
            limit: Number.isFinite(limit) ? limit : 10,
            dramaId: dramaId !== undefined && !isNaN(dramaId) ? dramaId : undefined,
            sort,
            userId,
          }),
      getRewardConfig(),
    ]);
    const [sign, liked] = await Promise.all([
      getUrlSigner("reels", data.items.flatMap((r) => [r.videoUrl, r.thumbnailUrl || ""])),
      userId ? likedReelIds(userId, data.items.map((r) => r.reelId)) : Promise.resolve(null),
    ]);
    
    return NextResponse.json(
      {
        ...data,
        personalized: Boolean(userId),

    

        items: data.items.map((reel) => ({
          
          ...reel,
          videoUrl: sign(reel.videoUrl),
          thumbnailUrl: reel.thumbnailUrl ? sign(reel.thumbnailUrl) : reel.thumbnailUrl,
          rewardCoins: reelCoinsForDuration(rewards.reel, reel.durationSeconds),
          ...(liked ? { liked: liked.has(reel.reelId) } : {}),
        })),
      },
      // Signed in: per-user order, never shared. Signed out: newest/trending/search pages are the
      // same for everyone, so the CDN may answer repeats for 30 s (random stays uncached).
      {
        headers: {
          "Cache-Control":
            userId ? "private, no-store" : sort === "random" ? "private, max-age=0" : "public, s-maxage=30, stale-while-revalidate=120",
        },
      }
    );
  } catch (err) {
    console.error("Failed to list reels:", err);
    return NextResponse.json({ error: "Failed to load reels" }, { status: 500 });
  }
}
