import { NextRequest, NextResponse, after } from "next/server";
import { processB2DeleteQueue } from "@/lib/b2Cleanup";
import { requireAdminSession } from "@/lib/adminCommunity";
import { logActivity } from "@/lib/db";
import { actorOf } from "@/lib/reelPermissions";
import { REASON_LABELS, approveUpload, getUploadAdmin, isRejectionReason, rejectUpload } from "@/lib/userUploads";
import { deleteStoredFiles, storedUrl } from "@/lib/userUploadStorage";

/**
 * POST /api/admin/user-uploads/:id  { action: "approve" }
 *                                   { action: "reject", reason, note? }
 * Admin only. Approve publishes the video as a reel; reject tells the creator
 * why (reason + optional note) and may add a strike. Child safety bans the
 * creator and keeps the file (restricted) for the reporting procedure.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdminSession(req);
  if (!auth.ok) return auth.response;
  const { session } = auth;
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";

  try {
    const upload = await getUploadAdmin(id);
    if (!upload) return NextResponse.json({ error: "Upload not found" }, { status: 404 });

    if (body.action === "approve") {
      const [videoUrl, thumbnailUrl] = await Promise.all([
        storedUrl(upload.videoFile),
        upload.thumbFile ? storedUrl(upload.thumbFile) : Promise.resolve(null),
      ]);
      const result = await approveUpload(id, session.displayName, { videoUrl, thumbnailUrl });
      if (!result.ok) {
        const message =
          result.code === "NOT_PENDING"
            ? "This upload isn't waiting for review any more."
            : result.code === "CREATOR_NOT_ACTIVE"
              ? "The creator is suspended or banned; reject the upload instead."
              : "Upload not found";
        return NextResponse.json({ error: message, code: result.code }, { status: result.code === "NOT_FOUND" ? 404 : 409 });
      }
      await logActivity(actorOf(session), {
        action: "community_upload.approved",
        entityType: "reel",
        entityId: result.reelId,
        summary: `Approved community video "${upload.title}" by ${upload.creator.displayName ?? upload.userId}`,
        details: { uploadId: id, userId: upload.userId },
      });
      return NextResponse.json({ ok: true, reelId: result.reelId });
    }

    if (body.action === "reject") {
      if (!isRejectionReason(body.reason)) return NextResponse.json({ error: "Choose a reason." }, { status: 400 });
      const result = await rejectUpload(id, session.displayName, body.reason, note);
      if (!result.ok) {
        return NextResponse.json(
          { error: result.code === "NOT_PENDING" ? "This upload isn't waiting for review any more." : "Upload not found" },
          { status: result.code === "NOT_FOUND" ? 404 : 409 }
        );
      }
      await deleteStoredFiles(result.files);
      await logActivity(actorOf(session), {
        action: body.reason === "child_safety" ? "community_upload.child_safety" : "community_upload.rejected",
        entityType: "community_upload",
        entityId: id,
        summary:
          `Rejected community video "${upload.title}" by ${upload.creator.displayName ?? upload.userId}: ${REASON_LABELS[body.reason]}` +
          (note ? ` — ${note}` : "") +
          (result.creatorStatus !== "active" ? ` (creator now ${result.creatorStatus})` : ""),
        details: { reason: body.reason, note: note || null, userId: result.userId, creatorStatus: result.creatorStatus },
      });
      after(() => processB2DeleteQueue().catch((err) => console.error("Background B2 cleanup failed:", err)));
      return NextResponse.json({ ok: true, creatorStatus: result.creatorStatus });
    }

    return NextResponse.json({ error: "action must be approve or reject" }, { status: 400 });
  } catch (err) {
    console.error("Failed to review community upload:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
