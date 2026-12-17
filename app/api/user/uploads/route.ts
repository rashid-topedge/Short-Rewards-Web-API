import { NextRequest, NextResponse } from "next/server";
import { takeRateLimit } from "@/lib/db";
import { requireUser } from "@/lib/userAuth";
import { listMyUploads, startUpload, abandonUpload } from "@/lib/userUploads";
import { PRESIGNED_URL_TTL_SECONDS, presignedPut, deleteStoredFiles } from "@/lib/userUploadStorage";
import { uploadError } from "@/lib/userUploadHttp";

/** GET /api/user/uploads → { items: MyUpload[] } (newest first, withdrawn ones left out) */
export async function GET(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  try {
    return NextResponse.json({ items: await listMyUploads(auth.userId) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    console.error("Failed to list uploads:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/user/uploads
 * { title, description?, mimeType: "video/mp4" | "video/webm", sizeBytes, durationSeconds, withThumbnail? }
 * → { upload, video: { url, method: "PUT", headers }, thumbnail?: { … }, expiresInSeconds }
 *
 * PUT the file's bytes to `video.url` (and a JPEG to `thumbnail.url`), then call
 * POST /api/user/uploads/:id/complete. Nothing is visible to anyone until an
 * admin approves it.
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const limit = await takeRateLimit(`upload-start:${auth.userId}`, 20, 60 * 60 * 1000);
  if (!limit.allowed) {
    return NextResponse.json(
      { error: "Too many upload attempts. Try again later.", code: "RATE_LIMITED" },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } }
    );
  }
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    const started = await startUpload(auth.userId, {
      title: body.title,
      description: body.description,
      mimeType: body.mimeType,
      sizeBytes: body.sizeBytes,
      durationSeconds: body.durationSeconds,
      withThumbnail: body.withThumbnail,
    });
    if (!started.ok) return uploadError(started.code);
    try {
      const [videoUrl, thumbUrl] = await Promise.all([
        presignedPut(started.videoFile),
        started.thumbFile ? presignedPut(started.thumbFile) : Promise.resolve(null),
      ]);
      return NextResponse.json(
        {
          upload: started.upload,
          video: { url: videoUrl, method: "PUT", headers: { "Content-Type": String(body.mimeType) } },
          ...(thumbUrl ? { thumbnail: { url: thumbUrl, method: "PUT", headers: { "Content-Type": "image/jpeg" } } } : {}),
          expiresInSeconds: PRESIGNED_URL_TTL_SECONDS,
        },
        { status: 201, headers: { "Cache-Control": "private, no-store" } }
      );
    } catch (err) {
      // Storage isn't reachable: don't leave the upload counting against the user's limits.
      await deleteStoredFiles(await abandonUpload(auth.userId, started.upload.id));
      throw err;
    }
  } catch (err) {
    console.error("Failed to start upload:", err);
    return NextResponse.json({ error: "Couldn't start the upload. Please try again.", code: "STORAGE_ERROR" }, { status: 503 });
  }
}
