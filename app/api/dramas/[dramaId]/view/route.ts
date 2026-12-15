import { NextRequest, NextResponse } from "next/server";
import { recordDramaView } from "@/lib/dramaViews";

export const dynamic = "force-dynamic";

/**
 * POST /api/dramas/:dramaId/view → { success, counted, playCount }
 *
 * The app calls this once when the user opens the drama's detail screen or
 * starts playback. A viewer (signed-in user, else `X-Device-Id`, else IP + user
 * agent) adds at most one view per drama per 30 minutes; repeats return
 * `counted: false` with the current count. No body needed; works signed out.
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
    const result = await recordDramaView(request, id);
    if (!result) return NextResponse.json({ error: "Drama not found" }, { status: 404 });
    return NextResponse.json({ success: true, ...result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Failed to record drama view:", error);
    return NextResponse.json({ error: "Failed to record view" }, { status: 500 });
  }
}
