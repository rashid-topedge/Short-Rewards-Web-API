import { NextRequest, NextResponse } from "next/server";
import { takeRateLimit } from "@/lib/db";
import { requireUser } from "@/lib/userAuth";
import { listMyUploads, startUpload, abandonUpload } from "@/lib/userUploads";
import { PRESIGNED_URL_TTL_SECONDS, presignedPut, deleteStoredFiles, previewUrls } from "@/lib/userUploadStorage";
import { uploadError } from "@/lib/userUploadHttp";

/**
 * GET /api/user/uploads → { items: MyUpload[] } (newest first, withdrawn ones left out).
 * Uploads in review or published also have `thumbnailUrl` (a CDN link to their thumbnail).
 */
export async function GET(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  try {
    const uploads = await listMyUploads(auth.userId);
    const thumbs = await previewUrls(uploads.map((u) => u.thumbFile)).catch(() => new Map<string, string>());
    const items = uploads.map(({ thumbFile, ...u }) => ({ ...u, thumbnailUrl: (thumbFile && thumbs.get(thumbFile)) || null }));
    return NextResponse.json({ items }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    console.error("Failed to list uploads:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/user/uploads
 * { title, description?, mimeType: "video/mp4" | "video/webm", sizeBytes, durationSeconds, withThumbnail?, thumbnailBytes? }
 * `sizeBytes` and `thumbnailBytes` must be the files' exact sizes: they're signed
 * into the upload links together with the type, so a PUT of anything else is
 * refused by storage. A thumbnail is only offered when `thumbnailBytes` is sent.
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
      thumbnailBytes: body.thumbnailBytes,
    });
    if (!started.ok) return uploadError(started.code);
    try {
      const [videoUrl, thumbUrl] = await Promise.all([
        presignedPut(started.videoFile, { contentType: started.mimeType, sizeBytes: started.sizeBytes }),
        started.thumbFile && started.thumbBytes
          ? presignedPut(started.thumbFile, { contentType: "image/jpeg", sizeBytes: started.thumbBytes })
          : Promise.resolve(null),
      ]);
      return NextResponse.json(
        {
          upload: started.upload,
          video: { url: videoUrl, method: "PUT", headers: { "Content-Type": started.mimeType } },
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
