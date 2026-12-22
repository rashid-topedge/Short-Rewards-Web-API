import { NextRequest, NextResponse, after } from "next/server";
import { HOUR, limitRequest } from "@/lib/requestGuard";
import { processB2DeleteQueue } from "@/lib/b2Cleanup";
import { deleteReelAdmin } from "@/lib/db";
import { requireUser } from "@/lib/userAuth";
import { deleteOwnUpload } from "@/lib/userUploads";
import { deleteStoredFiles } from "@/lib/userUploadStorage";
import { uploadError } from "@/lib/userUploadHttp";

/**
 * DELETE /api/user/uploads/:id
 * Withdraws a video waiting for review, or takes a published one down. Its files are deleted.
 */
export async function DELETE(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const limited = await limitRequest([{ key: `upload-delete:${auth.userId}`, max: 60, windowMs: HOUR }]);
  if (limited) return limited;
  const { id } = await ctx.params;
  try {
    const result = await deleteOwnUpload(auth.userId, id);
    if (!result.ok) return uploadError(result.code);
    if (result.reelId) await deleteReelAdmin(result.reelId);
    await deleteStoredFiles(result.files);
    after(() => processB2DeleteQueue().catch((err) => console.error("Background B2 cleanup failed:", err)));
    return NextResponse.json({ deleted: true });
  } catch (err) {
    console.error("Failed to delete upload:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
