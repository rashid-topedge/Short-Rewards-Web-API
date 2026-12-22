import { NextRequest, NextResponse } from "next/server";
import { HOUR, limitRequest } from "@/lib/requestGuard";
import { requireUser } from "@/lib/userAuth";
import { hideReel } from "@/lib/userUploads";

/** POST /api/user/hidden-reels { reelId } → this video no longer shows in the user's feeds. */
export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const limited = await limitRequest([{ key: `hide-reel:${auth.userId}`, max: 200, windowMs: HOUR }]);
  if (limited) return limited;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    const hidden = await hideReel(auth.userId, body.reelId);
    return hidden
      ? NextResponse.json({ hidden: true })
      : NextResponse.json({ error: "Video not found", code: "REEL_NOT_FOUND" }, { status: 404 });
  } catch (err) {
    console.error("Failed to hide reel:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
