import { NextRequest, NextResponse } from "next/server";
import { requireAdminOrLeadSession } from "@/lib/adminCommunity";
import { getReel } from "@/lib/db";
import { getUrlSigner } from "@/lib/b2";
import { listOpenReportsAdmin } from "@/lib/userUploads";

/** GET /api/admin/content-reports → open reports grouped by video, most reported first (admin and lead moderators). */
export async function GET(req: NextRequest) {
  const auth = await requireAdminOrLeadSession(req);
  if (!auth.ok) return auth.response;
  try {
    const items = await listOpenReportsAdmin(100);
    const reels = await Promise.all(items.map((r) => getReel(r.reelId, true)));
    const sign = await getUrlSigner("reels", reels.flatMap((r) => (r ? [r.videoUrl] : [])));
    return NextResponse.json({
      items: items.map((r, i) => ({ ...r, previewUrl: reels[i] ? sign(reels[i]!.videoUrl) : null })),
    });
  } catch (err) {
    console.error("Failed to list reports:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
