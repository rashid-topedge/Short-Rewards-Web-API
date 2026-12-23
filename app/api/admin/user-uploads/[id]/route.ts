import { NextRequest, NextResponse, after } from "next/server";
import { processB2DeleteQueue } from "@/lib/b2Cleanup";
import { requireAdminOrLeadSession } from "@/lib/adminCommunity";
import { logActivity } from "@/lib/db";
import { actorOf } from "@/lib/reelPermissions";
import { REASON_LABELS, approveUpload, getUploadAdmin, isRejectionReason, rejectUpload } from "@/lib/userUploads";
import { deleteStoredFiles, previewUrls, storedUrl } from "@/lib/userUploadStorage";
import { getMp4DurationFromUrl } from "@/lib/mp4Duration";
import { getVideoDurationFromUrl } from "@/lib/video";

/** The video's real length from the stored file, or null when it can't be read (the app's value is used then). */
async function measureSeconds(videoFile: string): Promise<number | null> {
  const signed = (await previewUrls([videoFile]).catch(() => new Map<string, string>())).get(videoFile);
  if (!signed) return null;
  // MP4/MOV: read the header with range requests. Anything else (WebM): ffprobe, where installed (not on Vercel).
  return (await getMp4DurationFromUrl(signed)) ?? (await getVideoDurationFromUrl(signed));
}

/**
 * POST /api/admin/user-uploads/:id  { action: "approve" }
 *                                   { action: "reject", reason, note? }
 * Admin and lead moderators. Approve publishes the video as a reel and, when creator rewards
 * are on, pays the creator by the video's measured length; reject tells the creator
 * why (reason + optional note) and may add a strike. Child safety bans the
 * creator and keeps the file (restricted) for the reporting procedure.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireAdminOrLeadSession(req);
  if (!auth.ok) return auth.response;
  const { session } = auth;
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 500) : "";

  try {
    const upload = await getUploadAdmin(id);
    if (!upload) return NextResponse.json({ error: "Upload not found" }, { status: 404 });

    if (body.action === "approve") {
      const [videoUrl, thumbnailUrl, measuredSeconds] = await Promise.all([
        storedUrl(upload.videoFile),
        upload.thumbFile ? storedUrl(upload.thumbFile) : Promise.resolve(null),
        measureSeconds(upload.videoFile),
      ]);
      const result = await approveUpload(id, session.displayName, { videoUrl, thumbnailUrl, measuredSeconds });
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
        summary:
          `Approved community video "${upload.title}" by ${upload.creator.displayName ?? upload.userId}` +
          (result.reward.paid ? ` (+${result.reward.coins} coins for ${result.reward.seconds}s)` : ""),
        details: { uploadId: id, userId: upload.userId, reward: result.reward },
      });
      return NextResponse.json({ ok: true, reelId: result.reelId, reward: result.reward });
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
