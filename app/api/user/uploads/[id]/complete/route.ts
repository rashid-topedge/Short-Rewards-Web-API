import { NextRequest, NextResponse } from "next/server";
import { HOUR, limitRequest } from "@/lib/requestGuard";
import { requireUser } from "@/lib/userAuth";
import { UPLOAD_LIMITS, abandonUpload, currentUploadLimits, getOwnUpload, markUploadReceived } from "@/lib/userUploads";
import { deleteStoredFiles, storedSize } from "@/lib/userUploadStorage";
import { uploadError } from "@/lib/userUploadHttp";

/**
 * POST /api/user/uploads/:id/complete
 * The phone finished its PUT(s). Checks the stored file really exists and is
 * within the size limit, then sends the upload to review.
 * 409 FILE_NOT_RECEIVED → the PUT didn't land; upload again and retry.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const limited = await limitRequest([{ key: `upload-complete:${auth.userId}`, max: 60, windowMs: HOUR }]);
  if (limited) return limited;
  const { id } = await ctx.params;
  try {
    const upload = await getOwnUpload(auth.userId, id);
    if (!upload) return uploadError("NOT_FOUND");
    if (upload.status !== "uploading") return NextResponse.json({ upload });

    const size = await storedSize(upload.videoFile);
    if (size === null) return uploadError("FILE_NOT_RECEIVED");
    if (size > (await currentUploadLimits()).maxBytes) {
      // The declared size lied: drop it.
      await deleteStoredFiles(await abandonUpload(auth.userId, id));
      return uploadError("FILE_TOO_LARGE");
    }
    let thumbStored = false;
    if (upload.thumbFile) {
      const thumbSize = await storedSize(upload.thumbFile);
      thumbStored = thumbSize !== null && thumbSize <= UPLOAD_LIMITS.maxThumbnailBytes;
      if (thumbSize !== null && !thumbStored) await deleteStoredFiles([upload.thumbFile]);
    }
    const result = await markUploadReceived(auth.userId, id, size, thumbStored);
    if (!result.ok) return uploadError(result.code);
    return NextResponse.json({ upload: result.upload });
  } catch (err) {
    console.error("Failed to complete upload:", err);
    return NextResponse.json({ error: "Couldn't check the upload. Please try again.", code: "STORAGE_ERROR" }, { status: 503 });
  }
}
