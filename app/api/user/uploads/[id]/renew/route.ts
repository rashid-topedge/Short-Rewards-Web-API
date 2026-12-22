import { NextRequest, NextResponse } from "next/server";
import { takeRateLimit } from "@/lib/db";
import { requireUser } from "@/lib/userAuth";
import { renewUpload } from "@/lib/userUploads";
import { PRESIGNED_URL_TTL_SECONDS, presignedPut } from "@/lib/userUploadStorage";
import { uploadError } from "@/lib/userUploadHttp";

/**
 * POST /api/user/uploads/:id/renew
 * The upload links from POST /api/user/uploads last an hour. When the phone was
 * offline longer, it asks for fresh ones here (same file names) and uploads
 * again, then calls /complete as usual.
 * → { upload, video: { url, method: "PUT", headers }, thumbnail?: { … }, expiresInSeconds }
 * 410 UPLOAD_EXPIRED → unfinished for too long (3 days) and withdrawn: start a new upload.
 * 409 NOT_UPLOADING → already completed (call /complete or refresh the list).
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const limit = await takeRateLimit(`upload-renew:${auth.userId}`, 30, 60 * 60 * 1000);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Too many upload attempts. Try again later.", code: "RATE_LIMITED" },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } }
    );
  }
  const { id } = await ctx.params;
  try {
    const renewed = await renewUpload(auth.userId, id);
    if (!renewed.ok) return uploadError(renewed.code);
    const [videoUrl, thumbUrl] = await Promise.all([
      presignedPut(renewed.videoFile, { contentType: renewed.mimeType, sizeBytes: renewed.sizeBytes }),
      renewed.thumbFile && renewed.thumbBytes
        ? presignedPut(renewed.thumbFile, { contentType: "image/jpeg", sizeBytes: renewed.thumbBytes })
        : Promise.resolve(null),
    ]);
    return NextResponse.json(
      {
        upload: renewed.upload,
        video: { url: videoUrl, method: "PUT", headers: { "Content-Type": renewed.mimeType } },
        ...(thumbUrl ? { thumbnail: { url: thumbUrl, method: "PUT", headers: { "Content-Type": "image/jpeg" } } } : {}),
        expiresInSeconds: PRESIGNED_URL_TTL_SECONDS,
      },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (err) {
    console.error("Failed to renew upload links:", err);
    return NextResponse.json({ error: "Couldn't continue the upload. Please try again.", code: "STORAGE_ERROR" }, { status: 503 });
  }
}
