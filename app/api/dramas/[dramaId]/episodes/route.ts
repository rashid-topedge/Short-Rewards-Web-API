import { NextRequest } from "next/server";
import {
  claimedEpisodeNumbers,
  claimedReelIds,
  getDrama,
  getRewardConfig,
  likedEpisodeNumbers,
  listEpisodes,
} from "@/lib/db";
import { signEpisodes } from "@/lib/dramaMedia";
import { reelCoinsForDuration } from "@/lib/rewardConfig";
import { authError, optionalUser } from "@/lib/userAuth";

export const dynamic = "force-dynamic";

/**
 * GET /api/dramas/:id/episodes
 *
 * Each episode: ep, title, playUrl, thumbnailUrl, durationSeconds, viewCount,
 * likeCount, and `rewardCoins`. When backed by a linked reel (drama has 0
 * episodes), also includes `reelId` and uses reel reward tiers / `user_reel_rewards`.
 * With `Authorization: Bearer <accessToken>` each also has `rewardClaimed` and `liked`.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ dramaId: string }> },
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
    // Listing episodes never counts views; see POST /api/dramas/:id/episodes/:ep.
    const [drama, rewards, rawEpisodes, liked] = await Promise.all([
      getDrama(id),
      getRewardConfig(),
      listEpisodes(id),
      userId ? likedEpisodeNumbers(userId, id) : Promise.resolve(null),
    ]);
    if (!drama) return Response.json({ error: "Drama not found" }, { status: 404 });

    const reelIds = rawEpisodes
      .map((e) => e.reelId)
      .filter((rid): rid is number => typeof rid === "number");
    const hasNormalEpisodes = reelIds.length < rawEpisodes.length;

    const [signed, claimedEps, claimedReels] = await Promise.all([
      signEpisodes(rawEpisodes),
      userId && hasNormalEpisodes ? claimedEpisodeNumbers(userId, id) : Promise.resolve(null),
      userId && reelIds.length > 0 ? claimedReelIds(userId, reelIds) : Promise.resolve(null),
    ]);

    const episodes = signed.map((e) => {
      const isReelBacked = typeof e.reelId === "number";
      const rewardCoins = isReelBacked
        ? reelCoinsForDuration(rewards.reel, e.durationSeconds ?? 0)
        : rewards.episode.coins;
      const rewardClaimed = userId
        ? isReelBacked
          ? Boolean(claimedReels?.has(e.reelId!))
          : Boolean(claimedEps?.has(e.ep))
        : undefined;

      return {
        ...e,
        rewardCoins,
        ...(userId ? { rewardClaimed } : {}),
        ...(liked ? { liked: liked.has(e.ep) } : {}),
      };
    });

    return Response.json(
      { dramaId: id, episodes },
      {
        headers: {
          // Signed in: has rewardClaimed / liked, per user. Signed out: shared (see the drama detail route).
          "Cache-Control": userId ? "private, no-store" : "public, s-maxage=60, stale-while-revalidate=300",
        },
      },
    );
  } catch (error) {
    console.error("Failed to list episodes:", error);
    return Response.json({ error: "Failed to load episodes" }, { status: 500 });
  }
}
