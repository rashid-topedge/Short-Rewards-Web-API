import crypto from "node:crypto";
import {
  createReelAdmin,
  getAdminConfig,
  getCreatorRewardConfig,
  getDb,
  isGoogleLinked,
  payCreatorUploadReward,
  setAdminConfig,
  type InValue,
  type QueryApi,
} from "@/lib/db";
import { creatorCoinsForDuration, publicCreatorRewards } from "@/lib/creatorRewardConfig";

/**
 * Community video uploads.
 *
 * - Creators OPT IN (Settings → Creator uploads): Google-linked accounts only,
 *   18 or older (self-confirmed), with the current Community Guidelines accepted.
 *   Opting out hides the upload button; their published videos stay.
 * - Every upload is private until an admin approves it. Approval publishes it
 *   as a reel (reels.uploader_user_id = the creator) and, when creator rewards
 *   are on (Admin → Creator Rewards), pays the creator once by the video's
 *   length. Coins aren't taken back if the video is removed later.
 * - Uploads per day, uploads waiting, longest video and largest file are set on
 *   Admin → Creator Rewards (see currentUploadLimits).
 * - Viewers can report a community video and block its creator or hide the video.
 * - The whole feature is off until an admin turns it on (admin_config
 *   `user_uploads_enabled`).
 *
 * Storage: files go straight from the phone to the private reels bucket with a
 * presigned PUT (app/api/user/uploads), under `community/<userId>/`. Signed
 * playback links are only handed out for published reels, so pending files
 * are never reachable from the app.
 */

export const GUIDELINES_VERSION = "2026-12-1";
/** Built-in limits; the four set on Admin → Creator Rewards override these (see currentUploadLimits). */
export const UPLOAD_LIMITS = {
  maxBytes: 200 * 1024 * 1024,
  minSeconds: 3,
  maxSeconds: 180,
  maxThumbnailBytes: 2 * 1024 * 1024,
  perDay: 3,
  maxPending: 5,
  titleMax: 80,
  descriptionMax: 500,
} as const;
export const VIDEO_TYPES: Record<string, string> = { "video/mp4": "mp4", "video/webm": "webm" };

/** Strikes that suspend uploading for SUSPENSION_DAYS. */
export const STRIKES_TO_SUSPEND = 3;
export const SUSPENSION_DAYS = 30;

export const REJECTION_REASONS = [
  "sexual_content",
  "violence",
  "harassment",
  "hate",
  "child_safety",
  "spam",
  "copyright",
  "dangerous",
  "low_quality",
  "other",
] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

/** Reasons that add a strike (low quality / other don't). */
export const STRIKE_REASONS: ReadonlySet<string> = new Set<string>(["sexual_content", "violence", "harassment", "hate", "spam", "copyright", "dangerous"]);

export const REPORT_REASONS = [
  "sexual_content",
  "violence",
  "harassment",
  "hate",
  "child_safety",
  "spam",
  "copyright",
  "other",
] as const;

export const REASON_LABELS: Record<string, string> = {
  sexual_content: "Sexual content",
  violence: "Violence or gore",
  harassment: "Harassment or bullying",
  hate: "Hate speech",
  child_safety: "Child safety",
  spam: "Spam or misleading",
  copyright: "Copyright",
  dangerous: "Dangerous acts",
  low_quality: "Low quality / not a fit",
  other: "Other",
};

export type UploadLimits = { -readonly [K in keyof typeof UPLOAD_LIMITS]: number };

/** The limits in force: built-in ones plus those the admin set. */
export async function currentUploadLimits(): Promise<UploadLimits> {
  const { uploads } = await getCreatorRewardConfig();
  return {
    ...UPLOAD_LIMITS,
    perDay: uploads.perDay,
    maxPending: uploads.maxPending,
    maxSeconds: uploads.maxSeconds,
    maxBytes: uploads.maxMegabytes * 1024 * 1024,
  };
}

const FEATURE_KEY = "user_uploads_enabled";

export async function uploadsFeatureEnabled(): Promise<boolean> {
  return (await getAdminConfig(FEATURE_KEY).catch(() => null)) === "1";
}

export async function setUploadsFeatureEnabled(enabled: boolean): Promise<void> {
  await setAdminConfig(FEATURE_KEY, enabled ? "1" : "0");
}

// ------------------------------------------------------------------
// Creator opt-in

export type CreatorStatus = "none" | "active" | "suspended" | "banned";

export type CreatorState = {
  /** Uploads are switched on for the app (admin setting). */
  featureEnabled: boolean;
  googleLinked: boolean;
  optedIn: boolean;
  status: CreatorStatus;
  displayName: string | null;
  /** Epoch ms; set while suspended. */
  suspendedUntil: number | null;
  guidelinesVersion: string;
  /** False when the creator accepted an older version (must accept again). */
  guidelinesAccepted: boolean;
  /** True when this user may start an upload right now (ignoring daily limits). */
  canUpload: boolean;
  limits: UploadLimits;
  /** Coins paid when an upload is published, by length (`enabled` false = none). */
  rewards: ReturnType<typeof publicCreatorRewards>;
};

type ProfileRow = {
  user_id: string;
  display_name: string;
  opted_in: number;
  status: "active" | "suspended" | "banned";
  suspended_until: number | null;
  strikes: number;
  guidelines_version: string;
};

async function profileOf(q: QueryApi, userId: string): Promise<ProfileRow | null> {
  const row = (await q.get(
    `SELECT user_id, display_name, opted_in, status, suspended_until, strikes, guidelines_version
     FROM creator_profiles WHERE user_id = ?`,
    [userId]
  )) as ProfileRow | undefined;
  if (!row) return null;
  // A finished suspension lifts itself.
  if (row.status === "suspended" && row.suspended_until !== null && row.suspended_until <= Date.now()) {
    await q.run(
      "UPDATE creator_profiles SET status = 'active', suspended_until = NULL, updated_at = ? WHERE user_id = ? AND status = 'suspended'",
      [Date.now(), userId]
    );
    return { ...row, status: "active", suspended_until: null };
  }
  return row;
}

export async function getCreatorState(userId: string): Promise<CreatorState> {
  const db = await getDb();
  const [featureEnabled, googleLinked, profile, limits, rewardConfig] = await Promise.all([
    uploadsFeatureEnabled(),
    isGoogleLinked(userId),
    profileOf(db, userId),
    currentUploadLimits(),
    getCreatorRewardConfig(),
  ]);
  const optedIn = Boolean(profile?.opted_in);
  const status: CreatorStatus = profile ? profile.status : "none";
  const guidelinesAccepted = profile?.guidelines_version === GUIDELINES_VERSION;
  return {
    featureEnabled,
    googleLinked,
    optedIn,
    status,
    displayName: profile?.display_name ?? null,
    suspendedUntil: profile?.status === "suspended" ? profile.suspended_until : null,
    guidelinesVersion: GUIDELINES_VERSION,
    guidelinesAccepted,
    canUpload: featureEnabled && googleLinked && optedIn && status === "active" && guidelinesAccepted,
    limits,
    rewards: publicCreatorRewards(rewardConfig),
  };
}

export type CreatorError =
  | "FEATURE_DISABLED"
  | "GOOGLE_LINK_REQUIRED"
  | "AGE_CONFIRMATION_REQUIRED"
  | "GUIDELINES_OUTDATED"
  | "INVALID_DISPLAY_NAME"
  | "CREATOR_BANNED";

const DISPLAY_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,29}$/u;

export function cleanDisplayName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim().replace(/\s+/g, " ");
  return DISPLAY_NAME.test(name) ? name : null;
}

/** Turns creator uploads on: the user confirms they're 18+ and accepts the guidelines. */
export async function optInCreator(
  userId: string,
  input: { displayName: unknown; ageConfirmed: unknown; guidelinesVersion: unknown }
): Promise<{ ok: true } | { ok: false; code: CreatorError }> {
  if (!(await uploadsFeatureEnabled())) return { ok: false, code: "FEATURE_DISABLED" };
  if (!(await isGoogleLinked(userId))) return { ok: false, code: "GOOGLE_LINK_REQUIRED" };
  if (input.ageConfirmed !== true) return { ok: false, code: "AGE_CONFIRMATION_REQUIRED" };
  if (input.guidelinesVersion !== GUIDELINES_VERSION) return { ok: false, code: "GUIDELINES_OUTDATED" };
  const displayName = cleanDisplayName(input.displayName);
  if (!displayName) return { ok: false, code: "INVALID_DISPLAY_NAME" };

  const db = await getDb();
  const now = Date.now();
  const existing = await profileOf(db, userId);
  if (existing?.status === "banned") return { ok: false, code: "CREATOR_BANNED" };
  await db.run(
    `INSERT INTO creator_profiles
       (user_id, display_name, opted_in, status, strikes, age_confirmed_at, guidelines_version, guidelines_accepted_at, created_at, updated_at)
     VALUES (?, ?, 1, 'active', 0, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       display_name = excluded.display_name, opted_in = 1, age_confirmed_at = excluded.age_confirmed_at,
       guidelines_version = excluded.guidelines_version, guidelines_accepted_at = excluded.guidelines_accepted_at,
       updated_at = excluded.updated_at`,
    [userId, displayName, now, GUIDELINES_VERSION, now, now, now]
  );
  // Keep the name on their published videos in step.
  await db.run("UPDATE reels SET created_by_name = ? WHERE uploader_user_id = ?", [displayName, userId]);
  return { ok: true };
}

/** Turns creator uploads off. Published videos stay; status and strikes are kept. */
export async function optOutCreator(userId: string): Promise<void> {
  const db = await getDb();
  await db.run("UPDATE creator_profiles SET opted_in = 0, updated_at = ? WHERE user_id = ?", [Date.now(), userId]);
}

// ------------------------------------------------------------------
// Uploads (creator side)

export type UploadStatus = "uploading" | "pending_review" | "approved" | "rejected" | "removed" | "withdrawn";

type UploadRow = {
  id: string;
  user_id: string;
  title: string;
  description: string | null;
  status: UploadStatus;
  video_file: string;
  thumb_file: string | null;
  size_bytes: number;
  duration_seconds: number;
  mime_type: string;
  reel_id: number | null;
  reason: string | null;
  note: string | null;
  reviewed_by: string | null;
  reviewed_at: number | null;
  created_at: number;
  updated_at: number;
  reward_coins: number | null;
  rewarded_at: number | null;
  thumb_size_bytes: number | null;
};

export type MyUpload = {
  id: string;
  title: string;
  description: string | null;
  status: UploadStatus;
  durationSeconds: number;
  sizeBytes: number;
  reelId: number | null;
  /** Rejected / removed: the reason code and a readable label. */
  reason: string | null;
  reasonLabel: string | null;
  /** Rejected / removed: the reviewer's note to the creator. */
  note: string | null;
  createdAt: number;
  reviewedAt: number | null;
  /** Coins paid when it was published (null = not paid: not published yet, or rewards were off). */
  rewardCoins: number | null;
};

function toMyUpload(r: UploadRow): MyUpload {
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    status: r.status,
    durationSeconds: r.duration_seconds,
    sizeBytes: r.size_bytes,
    reelId: r.status === "approved" ? r.reel_id : null,
    reason: r.reason,
    reasonLabel: r.reason ? REASON_LABELS[r.reason] ?? r.reason : null,
    note: r.note,
    createdAt: r.created_at,
    reviewedAt: r.reviewed_at,
    rewardCoins: r.rewarded_at ? Number(r.reward_coins ?? 0) : null,
  };
}

export type StartUploadError =
  | CreatorError
  | "NOT_OPTED_IN"
  | "CREATOR_SUSPENDED"
  | "INVALID_TITLE"
  | "INVALID_DESCRIPTION"
  | "UNSUPPORTED_TYPE"
  | "FILE_TOO_LARGE"
  | "INVALID_DURATION"
  | "DAILY_LIMIT"
  | "TOO_MANY_PENDING";

/**
 * Checks everything and records a new upload in `uploading` state. The route
 * then hands out presigned URLs for the returned file names.
 */
export async function startUpload(
  userId: string,
  input: {
    title: unknown;
    description: unknown;
    mimeType: unknown;
    sizeBytes: unknown;
    durationSeconds: unknown;
    withThumbnail: unknown;
    /** The JPEG's exact size; required for a thumbnail (it's signed into the upload link). */
    thumbnailBytes?: unknown;
  }
): Promise<
  | { ok: true; upload: MyUpload; videoFile: string; thumbFile: string | null; mimeType: string; sizeBytes: number; thumbBytes: number | null }
  | { ok: false; code: StartUploadError }
> {
  const state = await getCreatorState(userId);
  if (!state.featureEnabled) return { ok: false, code: "FEATURE_DISABLED" };
  if (!state.googleLinked) return { ok: false, code: "GOOGLE_LINK_REQUIRED" };
  if (state.status === "banned") return { ok: false, code: "CREATOR_BANNED" };
  if (state.status === "suspended") return { ok: false, code: "CREATOR_SUSPENDED" };
  if (!state.optedIn) return { ok: false, code: "NOT_OPTED_IN" };
  if (!state.guidelinesAccepted) return { ok: false, code: "GUIDELINES_OUTDATED" };

  const limits = await currentUploadLimits();
  const title = typeof input.title === "string" ? input.title.trim().replace(/\s+/g, " ") : "";
  if (title.length < 2 || title.length > UPLOAD_LIMITS.titleMax) return { ok: false, code: "INVALID_TITLE" };
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (description.length > UPLOAD_LIMITS.descriptionMax) return { ok: false, code: "INVALID_DESCRIPTION" };
  const mimeType = typeof input.mimeType === "string" ? input.mimeType.toLowerCase() : "";
  const ext = VIDEO_TYPES[mimeType];
  if (!ext) return { ok: false, code: "UNSUPPORTED_TYPE" };
  const sizeBytes = Number(input.sizeBytes);
  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > limits.maxBytes) {
    return { ok: false, code: "FILE_TOO_LARGE" };
  }
  const thumbBytesRaw = Number(input.thumbnailBytes);
  const thumbBytes =
    input.withThumbnail === true && Number.isInteger(thumbBytesRaw) && thumbBytesRaw > 0 && thumbBytesRaw <= UPLOAD_LIMITS.maxThumbnailBytes
      ? thumbBytesRaw
      : null;
  const durationSeconds = Math.round(Number(input.durationSeconds));
  if (!Number.isFinite(durationSeconds) || durationSeconds < limits.minSeconds || durationSeconds > limits.maxSeconds) {
    return { ok: false, code: "INVALID_DURATION" };
  }

  const db = await getDb();
  const now = Date.now();
  const id = crypto.randomUUID();
  const base = `community/${userId}/${id}`;
  const videoFile = `${base}.${ext}`;
  const thumbFile = thumbBytes !== null ? `${base}.jpg` : null;

  const result = await db.tx(async (tx) => {
    const counts = (await tx.get(
      `SELECT
         SUM(CASE WHEN created_at >= ? AND status != 'withdrawn' THEN 1 ELSE 0 END) AS today,
         SUM(CASE WHEN status IN ('uploading', 'pending_review') THEN 1 ELSE 0 END) AS pending
       FROM user_uploads WHERE user_id = ?`,
      [now - 86_400_000, userId]
    )) as { today: number | null; pending: number | null } | undefined;
    if (Number(counts?.today ?? 0) >= limits.perDay) return "DAILY_LIMIT" as const;
    if (Number(counts?.pending ?? 0) >= limits.maxPending) return "TOO_MANY_PENDING" as const;
    await tx.run(
      `INSERT INTO user_uploads
         (id, user_id, title, description, status, video_file, thumb_file, thumb_size_bytes, size_bytes, duration_seconds, mime_type, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, title, description || null, videoFile, thumbFile, thumbBytes, sizeBytes, durationSeconds, mimeType, now, now]
    );
    return null;
  });
  if (result) return { ok: false, code: result };
  const row = await getUploadRow(id);
  return { ok: true, upload: toMyUpload(row!), videoFile, thumbFile, mimeType, sizeBytes, thumbBytes };
}

async function getUploadRow(id: string, q?: QueryApi): Promise<UploadRow | null> {
  const db = q ?? (await getDb());
  return ((await db.get("SELECT * FROM user_uploads WHERE id = ?", [id])) as UploadRow | undefined) ?? null;
}

/** The upload as its owner may see it (null if missing or someone else's). */
export async function getOwnUpload(userId: string, id: string): Promise<(MyUpload & { videoFile: string; thumbFile: string | null; mimeType: string }) | null> {
  const row = await getUploadRow(id);
  if (!row || row.user_id !== userId) return null;
  return { ...toMyUpload(row), videoFile: row.video_file, thumbFile: row.thumb_file, mimeType: row.mime_type };
}

/**
 * After the phone finished the PUT: the route has checked the stored object
 * ([actualSize], [thumbStored]); this moves the upload to review.
 */
export async function markUploadReceived(
  userId: string,
  id: string,
  actualSize: number,
  thumbStored: boolean
): Promise<{ ok: true; upload: MyUpload } | { ok: false; code: "NOT_FOUND" | "NOT_UPLOADING" | "FILE_TOO_LARGE" }> {
  const db = await getDb();
  const row = await getUploadRow(id, db);
  if (!row || row.user_id !== userId) return { ok: false, code: "NOT_FOUND" };
  if (row.status !== "uploading") return { ok: false, code: "NOT_UPLOADING" };
  if (actualSize > (await currentUploadLimits()).maxBytes) return { ok: false, code: "FILE_TOO_LARGE" };
  await db.run(
    `UPDATE user_uploads SET status = 'pending_review', size_bytes = ?, thumb_file = ?, updated_at = ?
     WHERE id = ? AND status = 'uploading'`,
    [actualSize, thumbStored ? row.thumb_file : null, Date.now(), id]
  );
  return { ok: true, upload: toMyUpload((await getUploadRow(id, db))!) };
}

/** Marks an upload whose file never arrived (or failed checks) as withdrawn; returns its files for deletion. */
/**
 * How long an upload may stay unfinished ("uploading") before it's withdrawn:
 * the phone may be offline that long and still finish (it asks for fresh
 * upload links with [renewUpload]). Cleared by the daily cron and when an
 * admin opens the review queue.
 */
export const STALE_UPLOAD_MS = 3 * 86_400_000;

/**
 * The phone's upload links expired (it was offline): files to sign again, or
 * why not. Only the owner, only while the upload is unfinished and not stale.
 */
export async function renewUpload(
  userId: string,
  id: string
): Promise<
  | {
      ok: true;
      upload: MyUpload;
      videoFile: string;
      thumbFile: string | null;
      mimeType: string;
      sizeBytes: number;
      thumbBytes: number | null;
    }
  | { ok: false; code: "NOT_FOUND" | "NOT_UPLOADING" | "UPLOAD_EXPIRED" }
> {
  const row = await getUploadRow(id);
  if (!row || row.user_id !== userId) return { ok: false, code: "NOT_FOUND" };
  if (row.status === "withdrawn") return { ok: false, code: "UPLOAD_EXPIRED" };
  if (row.status !== "uploading") return { ok: false, code: "NOT_UPLOADING" };
  if (row.created_at < Date.now() - STALE_UPLOAD_MS) return { ok: false, code: "UPLOAD_EXPIRED" };
  // Uploads started before thumbnail sizes were recorded get no new thumbnail link.
  const thumbBytes = row.thumb_size_bytes ? Number(row.thumb_size_bytes) : null;
  return {
    ok: true,
    upload: toMyUpload(row),
    videoFile: row.video_file,
    thumbFile: thumbBytes ? row.thumb_file : null,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    thumbBytes,
  };
}

export async function abandonUpload(userId: string, id: string): Promise<string[]> {
  const db = await getDb();
  const row = await getUploadRow(id, db);
  if (!row || row.user_id !== userId || row.status !== "uploading") return [];
  await db.run("UPDATE user_uploads SET status = 'withdrawn', updated_at = ? WHERE id = ?", [Date.now(), id]);
  return [row.video_file, row.thumb_file].filter((f): f is string => Boolean(f));
}

/** [listMyUploads] plus the stored thumbnail's file name (null when there's none to show). */
export type MyUploadWithThumb = MyUpload & { thumbFile: string | null };

export async function listMyUploads(userId: string, limit = 50): Promise<MyUploadWithThumb[]> {
  const db = await getDb();
  const rows = (await db.all(
    `SELECT * FROM user_uploads WHERE user_id = ? AND status != 'withdrawn' ORDER BY created_at DESC LIMIT ?`,
    [userId, Math.max(1, Math.min(limit, 100))]
  )) as UploadRow[];
  // Files of rejected / removed uploads are deleted, so only these have a thumbnail.
  return rows.map((r) => ({
    ...toMyUpload(r),
    thumbFile: r.thumb_file && (r.status === "pending_review" || r.status === "approved") ? r.thumb_file : null,
  }));
}

/**
 * The creator deletes their upload: withdrawn before review, or taken off the
 * feed after approval. Returns the reel to delete (if published) and files to
 * delete (if not published; a published reel's files go with the reel).
 */
export async function deleteOwnUpload(
  userId: string,
  id: string
): Promise<{ ok: true; reelId: number | null; files: string[] } | { ok: false; code: "NOT_FOUND" }> {
  const db = await getDb();
  const row = await getUploadRow(id, db);
  if (!row || row.user_id !== userId || row.status === "withdrawn") return { ok: false, code: "NOT_FOUND" };
  await db.run("UPDATE user_uploads SET status = 'withdrawn', updated_at = ? WHERE id = ?", [Date.now(), id]);
  const reelId = row.status === "approved" ? row.reel_id : null;
  // A removed / child-safety-escalated video's files are handled by admins, not deleted here.
  const keepForReview = row.status === "removed" && row.reason === "child_safety";
  const files = reelId || keepForReview ? [] : [row.video_file, row.thumb_file].filter((f): f is string => Boolean(f));
  return { ok: true, reelId, files };
}

// ------------------------------------------------------------------
// Reports, blocks, hidden videos (viewer side)

export async function reportReel(
  reporterId: string,
  input: { reelId: unknown; reason: unknown; note: unknown }
): Promise<{ ok: true; alreadyReported: boolean } | { ok: false; code: "INVALID_REASON" | "REEL_NOT_FOUND" }> {
  const reelId = Number(input.reelId);
  const reason = typeof input.reason === "string" ? input.reason : "";
  if (!(REPORT_REASONS as readonly string[]).includes(reason)) return { ok: false, code: "INVALID_REASON" };
  const note = typeof input.note === "string" ? input.note.trim().slice(0, 500) : "";
  const db = await getDb();
  const reel = (await db.get("SELECT reel_id, uploader_user_id FROM reels WHERE reel_id = ?", [
    Number.isFinite(reelId) ? reelId : -1,
  ])) as { reel_id: number; uploader_user_id: string | null } | undefined;
  if (!reel) return { ok: false, code: "REEL_NOT_FOUND" };
  const res = await db.run(
    `INSERT INTO content_reports (reporter_id, reel_id, uploader_user_id, reason, note, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'open', ?)
     ON CONFLICT(reporter_id, reel_id) DO NOTHING`,
    [reporterId, reel.reel_id, reel.uploader_user_id, reason, note || null, Date.now()]
  );
  return { ok: true, alreadyReported: res.changes === 0 };
}

/** Blocks the creator of a community reel. */
export async function blockCreatorOfReel(
  blockerId: string,
  reelId: unknown
): Promise<{ ok: true; name: string } | { ok: false; code: "REEL_NOT_FOUND" | "NOT_COMMUNITY_REEL" | "CANNOT_BLOCK_SELF" }> {
  const id = Number(reelId);
  const db = await getDb();
  const reel = (await db.get("SELECT uploader_user_id, created_by_name FROM reels WHERE reel_id = ?", [
    Number.isFinite(id) ? id : -1,
  ])) as { uploader_user_id: string | null; created_by_name: string | null } | undefined;
  if (!reel) return { ok: false, code: "REEL_NOT_FOUND" };
  if (!reel.uploader_user_id) return { ok: false, code: "NOT_COMMUNITY_REEL" };
  if (reel.uploader_user_id === blockerId) return { ok: false, code: "CANNOT_BLOCK_SELF" };
  const name = reel.created_by_name || "Creator";
  await db.run(
    `INSERT INTO user_blocks (blocker_id, blocked_user_id, blocked_name, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(blocker_id, blocked_user_id) DO UPDATE SET blocked_name = excluded.blocked_name`,
    [blockerId, reel.uploader_user_id, name, Date.now()]
  );
  return { ok: true, name };
}

export async function listBlocks(blockerId: string): Promise<{ id: number; name: string; blockedAt: number }[]> {
  const db = await getDb();
  const rows = (await db.all(
    "SELECT id, blocked_name, created_at FROM user_blocks WHERE blocker_id = ? ORDER BY created_at DESC LIMIT 500",
    [blockerId]
  )) as { id: number; blocked_name: string | null; created_at: number }[];
  return rows.map((r) => ({ id: r.id, name: r.blocked_name || "Creator", blockedAt: r.created_at }));
}

export async function unblock(blockerId: string, blockId: number): Promise<boolean> {
  const db = await getDb();
  const res = await db.run("DELETE FROM user_blocks WHERE id = ? AND blocker_id = ?", [blockId, blockerId]);
  return res.changes > 0;
}

export async function hideReel(userId: string, reelId: unknown): Promise<boolean> {
  const id = Number(reelId);
  if (!Number.isFinite(id)) return false;
  const db = await getDb();
  const exists = await db.get("SELECT 1 AS hit FROM reels WHERE reel_id = ?", [id]);
  if (!exists) return false;
  await db.run(
    "INSERT INTO user_hidden_reels (user_id, reel_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
    [userId, id, Date.now()]
  );
  return true;
}

// ------------------------------------------------------------------
// Admin review

export type AdminUpload = {
  id: string;
  userId: string;
  title: string;
  description: string | null;
  status: UploadStatus;
  videoFile: string;
  thumbFile: string | null;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number;
  reelId: number | null;
  reason: string | null;
  note: string | null;
  reviewedBy: string | null;
  reviewedAt: number | null;
  createdAt: number;
  creator: {
    displayName: string | null;
    status: CreatorStatus;
    strikes: number;
    googleEmail: string | null;
    accountCreatedAt: number | null;
    approved: number;
    rejected: number;
  };
};

const ADMIN_UPLOAD_SELECT = `SELECT u.*, p.display_name, p.status AS creator_status, p.strikes, us.google_email,
       us.created_at AS account_created_at,
       (SELECT COUNT(*) FROM user_uploads a WHERE a.user_id = u.user_id AND a.status = 'approved') AS approved_count,
       (SELECT COUNT(*) FROM user_uploads a WHERE a.user_id = u.user_id AND a.status IN ('rejected', 'removed')) AS rejected_count
     FROM user_uploads u
     LEFT JOIN creator_profiles p ON p.user_id = u.user_id
     LEFT JOIN users us ON us.user_id = u.user_id`;

type AdminUploadRow = UploadRow & {
  display_name: string | null;
  creator_status: "active" | "suspended" | "banned" | null;
  strikes: number | null;
  google_email: string | null;
  account_created_at: number | null;
  approved_count: number;
  rejected_count: number;
};

function toAdminUpload(r: AdminUploadRow): AdminUpload {
  return {
    id: r.id,
    userId: r.user_id,
    title: r.title,
    description: r.description,
    status: r.status,
    videoFile: r.video_file,
    thumbFile: r.thumb_file,
    mimeType: r.mime_type,
    sizeBytes: r.size_bytes,
    durationSeconds: r.duration_seconds,
    reelId: r.reel_id,
    reason: r.reason,
    note: r.note,
    reviewedBy: r.reviewed_by,
    reviewedAt: r.reviewed_at,
    createdAt: r.created_at,
    creator: {
      displayName: r.display_name,
      status: r.creator_status ?? "none",
      strikes: Number(r.strikes ?? 0),
      googleEmail: r.google_email,
      accountCreatedAt: r.account_created_at === null ? null : Math.round(Number(r.account_created_at)),
      approved: Number(r.approved_count),
      rejected: Number(r.rejected_count),
    },
  };
}

export async function listUploadsAdmin(options: {
  status?: UploadStatus | "all";
  cursor?: string | null;
  limit?: number;
}): Promise<{ items: AdminUpload[]; nextCursor: string | null; pendingCount: number }> {
  const db = await getDb();
  const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
  const status = options.status ?? "pending_review";
  const where: string[] = [];
  const params: InValue[] = [];
  if (status !== "all") {
    where.push("u.status = ?");
    params.push(status);
  } else {
    where.push("u.status NOT IN ('uploading', 'withdrawn')");
  }
  // Review queue oldest first; everything else newest first.
  const asc = status === "pending_review";
  if (options.cursor) {
    const [at, id] = options.cursor.split("_");
    if (Number.isFinite(Number(at)) && id) {
      where.push(asc ? "(u.created_at > ? OR (u.created_at = ? AND u.id > ?))" : "(u.created_at < ? OR (u.created_at = ? AND u.id < ?))");
      params.push(Number(at), Number(at), id);
    }
  }
  const rows = (await db.all(
    `${ADMIN_UPLOAD_SELECT}
     WHERE ${where.join(" AND ")}
     ORDER BY u.created_at ${asc ? "ASC" : "DESC"}, u.id ${asc ? "ASC" : "DESC"}
     LIMIT ?`,
    [...params, limit + 1]
  )) as AdminUploadRow[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const pending = (await db.get("SELECT COUNT(*) AS n FROM user_uploads WHERE status = 'pending_review'")) as { n: number } | undefined;
  return {
    items: page.map(toAdminUpload),
    nextCursor: rows.length > limit && last ? `${last.created_at}_${last.id}` : null,
    pendingCount: Number(pending?.n ?? 0),
  };
}

export async function getUploadAdmin(id: string): Promise<AdminUpload | null> {
  const db = await getDb();
  const row = (await db.get(`${ADMIN_UPLOAD_SELECT} WHERE u.id = ?`, [id])) as AdminUploadRow | undefined;
  return row ? toAdminUpload(row) : null;
}

export type CreatorRewardResult =
  | { paid: true; coins: number; seconds: number; lengthVerified: boolean; note: string | null }
  | { paid: false; reason: "REWARDS_OFF" | "ALREADY_PAID" | "ERROR" };

/**
 * Approve: publishes the upload as a reel, then pays the creator (when creator
 * rewards are on). [videoUrl] / [thumbnailUrl] are the stored (unsigned) public
 * URLs of its files, worked out by the route. [measuredSeconds] is the length
 * read from the stored file (null when it couldn't be read: the app's value is
 * used). The reel gets the same length, so viewers' reel rewards use it too.
 */
export async function approveUpload(
  id: string,
  reviewer: string,
  urls: { videoUrl: string; thumbnailUrl: string | null; measuredSeconds?: number | null }
): Promise<
  | { ok: true; reelId: number; reward: CreatorRewardResult }
  | { ok: false; code: "NOT_FOUND" | "NOT_PENDING" | "CREATOR_NOT_ACTIVE" }
> {
  const db = await getDb();
  const row = await getUploadRow(id, db);
  if (!row) return { ok: false, code: "NOT_FOUND" };
  if (row.status !== "pending_review") return { ok: false, code: "NOT_PENDING" };
  const profile = await profileOf(db, row.user_id);
  if (!profile || profile.status !== "active") return { ok: false, code: "CREATOR_NOT_ACTIVE" };

  // Claim the row first so two admins can't publish it twice.
  const claimed = await db.run(
    "UPDATE user_uploads SET status = 'approved', reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending_review'",
    [reviewer, Date.now(), Date.now(), id]
  );
  if (claimed.changes === 0) return { ok: false, code: "NOT_PENDING" };
  const lengthVerified = typeof urls.measuredSeconds === "number" && urls.measuredSeconds > 0;
  const seconds = lengthVerified ? Math.round(urls.measuredSeconds!) : row.duration_seconds;
  let reelId: number;
  try {
    const reel = await createReelAdmin({
      title: row.title,
      synopsis: row.description ?? undefined,
      videoUrl: urls.videoUrl,
      thumbnailUrl: urls.thumbnailUrl ?? undefined,
      durationSeconds: seconds,
      // Created unpublished, then tagged with its creator and published in one
      // statement, so it never shows in a feed without the creator (block/report).
      isPublished: false,
      createdBy: { id: `user:${row.user_id}`, name: profile.display_name },
    });
    const now = Date.now();
    await db.run(
      `UPDATE reels SET uploader_user_id = ?, user_upload_id = ?, is_published = 1, first_published_at = ?, updated_at = ?
       WHERE reel_id = ?`,
      [row.user_id, id, now, now, reel.reelId]
    );
    await db.run("UPDATE user_uploads SET reel_id = ? WHERE id = ?", [reel.reelId, id]);
    reelId = reel.reelId;
  } catch (err) {
    await db.run("UPDATE user_uploads SET status = 'pending_review', reviewed_by = NULL, reviewed_at = NULL WHERE id = ?", [id]);
    throw err;
  }
  // The video is live now; a payment problem must not take it down again.
  return { ok: true, reelId, reward: await payForPublishedUpload(row, seconds, lengthVerified) };
}

async function payForPublishedUpload(row: UploadRow, seconds: number, lengthVerified: boolean): Promise<CreatorRewardResult> {
  try {
    const config = await getCreatorRewardConfig();
    if (!config.enabled) return { paid: false, reason: "REWARDS_OFF" };
    const paid = await payCreatorUploadReward({
      uploadId: row.id,
      userId: row.user_id,
      title: row.title,
      seconds,
      coins: creatorCoinsForDuration(config, seconds),
      maxCoinsPerDay: config.maxCoinsPerCreatorPerDay,
      lengthVerified,
    });
    if (!paid) return { paid: false, reason: "ALREADY_PAID" };
    return { paid: true, coins: paid.coins, seconds, lengthVerified, note: paid.note };
  } catch (err) {
    console.error(`Creator reward for upload ${row.id} failed:`, err);
    return { paid: false, reason: "ERROR" };
  }
}

/** Adds a strike (serious reasons only) and suspends at the threshold. Returns the creator's new status. */
async function addStrike(q: QueryApi, userId: string, reason: string): Promise<CreatorStatus> {
  if (reason === "child_safety") {
    const now = Date.now();
    await q.run("UPDATE creator_profiles SET status = 'banned', opted_in = 0, suspended_until = NULL, updated_at = ? WHERE user_id = ?", [
      now,
      userId,
    ]);
    // Every other video of theirs comes off the feed too (files kept for review).
    await q.run("UPDATE reels SET is_published = 0, updated_at = ? WHERE uploader_user_id = ?", [now, userId]);
    return "banned";
  }
  if (!STRIKE_REASONS.has(reason)) return ((await profileOf(q, userId))?.status ?? "none") as CreatorStatus;
  const now = Date.now();
  await q.run(
    `UPDATE creator_profiles SET strikes = strikes + 1,
       status = CASE WHEN status = 'banned' THEN 'banned' WHEN strikes + 1 >= ? THEN 'suspended' ELSE status END,
       suspended_until = CASE WHEN status != 'banned' AND strikes + 1 >= ? THEN ? ELSE suspended_until END,
       updated_at = ?
     WHERE user_id = ?`,
    [STRIKES_TO_SUSPEND, STRIKES_TO_SUSPEND, now + SUSPENSION_DAYS * 86_400_000, now, userId]
  );
  return ((await profileOf(q, userId))?.status ?? "none") as CreatorStatus;
}

export function isRejectionReason(v: unknown): v is RejectionReason {
  return typeof v === "string" && (REJECTION_REASONS as readonly string[]).includes(v);
}

/**
 * Reject a pending upload. Returns files to delete (none for child safety,
 * which keeps the file restricted for the reporting procedure).
 */
export async function rejectUpload(
  id: string,
  reviewer: string,
  reason: RejectionReason,
  note: string
): Promise<{ ok: true; files: string[]; creatorStatus: CreatorStatus; userId: string } | { ok: false; code: "NOT_FOUND" | "NOT_PENDING" }> {
  const db = await getDb();
  return db.tx(async (tx) => {
    const row = await getUploadRow(id, tx);
    if (!row) return { ok: false as const, code: "NOT_FOUND" as const };
    if (row.status !== "pending_review") return { ok: false as const, code: "NOT_PENDING" as const };
    const now = Date.now();
    await tx.run(
      "UPDATE user_uploads SET status = 'rejected', reason = ?, note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?",
      [reason, note || null, reviewer, now, now, id]
    );
    const creatorStatus = await addStrike(tx, row.user_id, reason);
    const files = reason === "child_safety" ? [] : [row.video_file, row.thumb_file].filter((f): f is string => Boolean(f));
    return { ok: true as const, files, creatorStatus, userId: row.user_id };
  });
}

/**
 * Take down a published community video (from review history or a report).
 * Returns the reel to delete, or to only unpublish (child safety keeps files).
 */
export async function removePublishedUpload(
  reelId: number,
  reviewer: string,
  reason: RejectionReason,
  note: string
): Promise<
  | { ok: true; uploadId: string | null; userId: string; keepFiles: boolean; creatorStatus: CreatorStatus }
  | { ok: false; code: "NOT_FOUND" | "NOT_COMMUNITY_REEL" }
> {
  const db = await getDb();
  return db.tx(async (tx) => {
    const reel = (await tx.get("SELECT reel_id, uploader_user_id, user_upload_id FROM reels WHERE reel_id = ?", [reelId])) as
      | { reel_id: number; uploader_user_id: string | null; user_upload_id: string | null }
      | undefined;
    if (!reel) return { ok: false as const, code: "NOT_FOUND" as const };
    if (!reel.uploader_user_id) return { ok: false as const, code: "NOT_COMMUNITY_REEL" as const };
    const now = Date.now();
    if (reel.user_upload_id) {
      await tx.run(
        "UPDATE user_uploads SET status = 'removed', reason = ?, note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?",
        [reason, note || null, reviewer, now, now, reel.user_upload_id]
      );
    }
    await tx.run(
      "UPDATE content_reports SET status = 'actioned', handled_by = ?, handled_at = ? WHERE reel_id = ? AND status = 'open'",
      [reviewer, now, reelId]
    );
    const keepFiles = reason === "child_safety";
    if (keepFiles) await tx.run("UPDATE reels SET is_published = 0, updated_at = ? WHERE reel_id = ?", [now, reelId]);
    const creatorStatus = await addStrike(tx, reel.uploader_user_id, reason);
    return { ok: true as const, uploadId: reel.user_upload_id, userId: reel.uploader_user_id, keepFiles, creatorStatus };
  });
}

/** Published reels of a creator (to unpublish when banned). */
export async function creatorReelIds(userId: string): Promise<number[]> {
  const db = await getDb();
  const rows = (await db.all("SELECT reel_id FROM reels WHERE uploader_user_id = ? AND is_published = 1", [userId])) as { reel_id: number }[];
  return rows.map((r) => r.reel_id);
}

export async function setCreatorStatusAdmin(
  userId: string,
  status: "active" | "suspended" | "banned",
  suspendDays?: number
): Promise<boolean> {
  const db = await getDb();
  const now = Date.now();
  const until = status === "suspended" ? now + Math.max(1, Math.min(Number(suspendDays) || SUSPENSION_DAYS, 365)) * 86_400_000 : null;
  const res = await db.run(
    `UPDATE creator_profiles SET status = ?, suspended_until = ?, opted_in = CASE WHEN ? = 'banned' THEN 0 ELSE opted_in END,
       strikes = CASE WHEN ? = 'active' THEN 0 ELSE strikes END, updated_at = ? WHERE user_id = ?`,
    [status, until, status, status, now, userId]
  );
  if (status === "banned" && res.changes > 0) {
    await db.run("UPDATE reels SET is_published = 0, updated_at = ? WHERE uploader_user_id = ?", [now, userId]);
  }
  return res.changes > 0;
}

export type AdminReport = {
  reelId: number;
  reelTitle: string | null;
  isPublished: boolean;
  community: boolean;
  uploaderUserId: string | null;
  creatorName: string | null;
  reportCount: number;
  reasons: Record<string, number>;
  notes: string[];
  firstReportedAt: number;
  lastReportedAt: number;
};

/** Open reports grouped by reel, most reported first. */
export async function listOpenReportsAdmin(limit = 50): Promise<AdminReport[]> {
  const db = await getDb();
  const rows = (await db.all(
    `SELECT c.reel_id, r.title, r.is_published, r.uploader_user_id, r.created_by_name, c.reason, c.note, c.created_at
     FROM content_reports c LEFT JOIN reels r ON r.reel_id = c.reel_id
     WHERE c.status = 'open'
     ORDER BY c.created_at ASC
     LIMIT 2000`
  )) as {
    reel_id: number;
    title: string | null;
    is_published: number | null;
    uploader_user_id: string | null;
    created_by_name: string | null;
    reason: string;
    note: string | null;
    created_at: number;
  }[];
  const byReel = new Map<number, AdminReport>();
  for (const r of rows) {
    let g = byReel.get(r.reel_id);
    if (!g) {
      g = {
        reelId: r.reel_id,
        reelTitle: r.title,
        isPublished: Boolean(r.is_published),
        community: Boolean(r.uploader_user_id),
        uploaderUserId: r.uploader_user_id,
        creatorName: r.uploader_user_id ? r.created_by_name : null,
        reportCount: 0,
        reasons: {},
        notes: [],
        firstReportedAt: r.created_at,
        lastReportedAt: r.created_at,
      };
      byReel.set(r.reel_id, g);
    }
    g.reportCount++;
    g.reasons[r.reason] = (g.reasons[r.reason] ?? 0) + 1;
    if (r.note && g.notes.length < 10) g.notes.push(r.note);
    g.lastReportedAt = Math.max(g.lastReportedAt, r.created_at);
  }
  return [...byReel.values()]
    .sort((a, b) => b.reportCount - a.reportCount || a.firstReportedAt - b.firstReportedAt)
    .slice(0, Math.max(1, Math.min(limit, 200)));
}

export async function dismissReportsAdmin(reelId: number, reviewer: string): Promise<number> {
  const db = await getDb();
  const res = await db.run(
    "UPDATE content_reports SET status = 'dismissed', handled_by = ?, handled_at = ? WHERE reel_id = ? AND status = 'open'",
    [reviewer, Date.now(), reelId]
  );
  return res.changes;
}

/** Abandoned uploads (never completed within a day): marked withdrawn; returns their files to delete. */
export async function expireStaleUploads(olderThanMs = STALE_UPLOAD_MS): Promise<string[]> {
  const db = await getDb();
  const rows = (await db.all("SELECT id, video_file, thumb_file FROM user_uploads WHERE status = 'uploading' AND created_at < ? LIMIT 200", [
    Date.now() - olderThanMs,
  ])) as { id: string; video_file: string; thumb_file: string | null }[];
  for (const r of rows) {
    await db.run("UPDATE user_uploads SET status = 'withdrawn', updated_at = ? WHERE id = ? AND status = 'uploading'", [Date.now(), r.id]);
  }
  return rows.flatMap((r) => [r.video_file, r.thumb_file]).filter((f): f is string => Boolean(f));
}
