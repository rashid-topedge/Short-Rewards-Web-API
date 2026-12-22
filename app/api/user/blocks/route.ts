import { NextRequest, NextResponse } from "next/server";
import { HOUR, limitRequest } from "@/lib/requestGuard";
import { requireUser } from "@/lib/userAuth";
import { blockCreatorOfReel, listBlocks } from "@/lib/userUploads";
import { uploadError } from "@/lib/userUploadHttp";

/** GET /api/user/blocks → { items: [{ id, name, blockedAt }] } (creators this user blocked) */
export async function GET(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  try {
    return NextResponse.json({ items: await listBlocks(auth.userId) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    console.error("Failed to list blocks:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/user/blocks { reelId }
 * Blocks the creator of a community video: none of their videos show in this
 * user's feeds any more. (Creators are addressed through a video, never by id.)
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const limited = await limitRequest([{ key: `block:${auth.userId}`, max: 60, windowMs: HOUR }]);
  if (limited) return limited;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    const result = await blockCreatorOfReel(auth.userId, body.reelId);
    if (!result.ok) return uploadError(result.code);
    return NextResponse.json({ blocked: true, name: result.name });
  } catch (err) {
    console.error("Failed to block creator:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
