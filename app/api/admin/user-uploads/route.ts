import { NextRequest, NextResponse, after } from "next/server";
import { requireAdminOrLeadSession } from "@/lib/adminCommunity";
import { getCreatorRewardConfig } from "@/lib/db";
import { creatorCoinsForDuration } from "@/lib/creatorRewardConfig";
import { REASON_LABELS, REJECTION_REASONS, STRIKES_TO_SUSPEND, STRIKE_REASONS, expireStaleUploads, listUploadsAdmin, uploadsFeatureEnabled, type UploadStatus } from "@/lib/userUploads";
import { deleteStoredFiles, previewUrls } from "@/lib/userUploadStorage";

const STATUSES = new Set(["pending_review", "approved", "rejected", "removed", "all"]);

/**
 * GET /api/admin/user-uploads?status=pending_review|approved|rejected|removed|all&cursor=
 * Admin and lead moderators. Review queue (oldest first) with playable preview links,
 * plus the feature switch and the rejection reasons.
 */
export async function GET(req: NextRequest) {
  const auth = await requireAdminOrLeadSession(req);
  if (!auth.ok) return auth.response;
  const sp = new URL(req.url).searchParams;
  const statusParam = sp.get("status") || "pending_review";
  const status = (STATUSES.has(statusParam) ? statusParam : "pending_review") as UploadStatus | "all";
  try {
    const [data, enabled, rewards] = await Promise.all([
      listUploadsAdmin({ status, cursor: sp.get("cursor"), limit: Number(sp.get("limit")) || 20 }),
      uploadsFeatureEnabled(),
      getCreatorRewardConfig(),
    ]);
    const previews = await previewUrls(data.items.flatMap((u) => [u.videoFile, u.thumbFile]));
    // Uploads never finished within a day: tidy up in the background.
    after(async () => {
      try {
        await deleteStoredFiles(await expireStaleUploads());
      } catch (err) {
        console.error("Failed to expire stale uploads:", err);
      }
    });
    return NextResponse.json({
      ...data,
      items: data.items.map((u) => ({
        ...u,
        previewUrl: previews.get(u.videoFile) ?? null,
        previewThumbnailUrl: u.thumbFile ? previews.get(u.thumbFile) ?? null : null,
        // By the length the app reported; the daily limit or the measured length can change what is paid.
        rewardCoins: rewards.enabled ? creatorCoinsForDuration(rewards, u.durationSeconds) : null,
      })),
      enabled,
      reasons: REJECTION_REASONS.map((value) => ({ value, label: REASON_LABELS[value], strike: STRIKE_REASONS.has(value) })),
      strikesToSuspend: STRIKES_TO_SUSPEND,
    });
  } catch (err) {
    console.error("Failed to list community uploads:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
