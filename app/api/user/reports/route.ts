import { NextRequest, NextResponse } from "next/server";
import { takeRateLimit } from "@/lib/db";
import { requireUser } from "@/lib/userAuth";
import { REPORT_REASONS, reportReel } from "@/lib/userUploads";
import { uploadError } from "@/lib/userUploadHttp";

/**
 * POST /api/user/reports { reelId, reason, note? }
 * Reports a video (any reel; community uploads also carry their creator).
 * reason: sexual_content | violence | harassment | hate | child_safety | spam | copyright | other.
 * Reporting the same video twice is accepted and changes nothing.
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const limit = await takeRateLimit(`report:${auth.userId}`, 30, 60 * 60 * 1000);
  if (!limit.allowed) {
    return NextResponse.json({ error: "Too many reports. Try again later.", code: "RATE_LIMITED" }, { status: 429 });
  }
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    const result = await reportReel(auth.userId, { reelId: body.reelId, reason: body.reason, note: body.note });
    if (!result.ok) return uploadError(result.code);
    return NextResponse.json({ reported: true, alreadyReported: result.alreadyReported });
  } catch (err) {
    console.error("Failed to report reel:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/** GET /api/user/reports → the reasons the app can offer. */
export async function GET() {
  return NextResponse.json({ reasons: REPORT_REASONS });
}
