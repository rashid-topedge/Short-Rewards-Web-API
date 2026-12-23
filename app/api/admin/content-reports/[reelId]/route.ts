import { NextRequest, NextResponse, after } from "next/server";
import { processB2DeleteQueue } from "@/lib/b2Cleanup";
import { requireAdminOrLeadSession } from "@/lib/adminCommunity";
import { deleteReelAdmin, logActivity } from "@/lib/db";
import { actorOf } from "@/lib/reelPermissions";
import { REASON_LABELS, dismissReportsAdmin, isRejectionReason, removePublishedUpload } from "@/lib/userUploads";

/**
 * POST /api/admin/content-reports/:reelId
 *   { action: "dismiss" }                     → closes the open reports, video stays
 *   { action: "remove", reason, note? }       → takes a community video down (strike / ban as for rejections)
 * Admin and lead moderators. Official (non-community) reels are managed on the Reels page.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ reelId: string }> }) {
  const auth = await requireAdminOrLeadSession(req);
  if (!auth.ok) return auth.response;
  const { session } = auth;
  const reelId = parseInt((await ctx.params).reelId, 10);
  if (!Number.isFinite(reelId)) return NextResponse.json({ error: "Invalid reel id" }, { status: 400 });
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";

  try {
    if (body.action === "dismiss") {
      const n = await dismissReportsAdmin(reelId, session.displayName);
      await logActivity(actorOf(session), {
        action: "report.dismissed",
        entityType: "reel",
        entityId: reelId,
        summary: `Dismissed ${n} report${n === 1 ? "" : "s"} on reel #${reelId}`,
      });
      return NextResponse.json({ ok: true, dismissed: n });
    }
    if (body.action === "remove") {
      if (!isRejectionReason(body.reason)) return NextResponse.json({ error: "Choose a reason." }, { status: 400 });
      const result = await removePublishedUpload(reelId, session.displayName, body.reason, note);
      if (!result.ok) {
        return NextResponse.json(
          {
            error:
              result.code === "NOT_COMMUNITY_REEL"
                ? "This is an official reel; manage it on the Reels page."
                : "Video not found",
          },
          { status: result.code === "NOT_FOUND" ? 404 : 400 }
        );
      }
      if (!result.keepFiles) await deleteReelAdmin(reelId);
      await logActivity(actorOf(session), {
        action: body.reason === "child_safety" ? "community_upload.child_safety" : "community_upload.removed",
        entityType: "reel",
        entityId: reelId,
        summary:
          `Removed community video #${reelId}: ${REASON_LABELS[body.reason]}` +
          (note ? ` — ${note}` : "") +
          (result.creatorStatus !== "active" ? ` (creator now ${result.creatorStatus})` : ""),
        details: { reason: body.reason, note: note || null, userId: result.userId, uploadId: result.uploadId },
      });
      after(() => processB2DeleteQueue().catch((err) => console.error("Background B2 cleanup failed:", err)));
      return NextResponse.json({ ok: true, creatorStatus: result.creatorStatus });
    }
    return NextResponse.json({ error: "action must be dismiss or remove" }, { status: 400 });
  } catch (err) {
    console.error("Failed to handle report:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
