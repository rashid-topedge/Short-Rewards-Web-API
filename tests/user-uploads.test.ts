import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  getDb,
  getOrCreateUser,
  getReel,
  linkGoogleAccount,
  listCreatorRewardPayments,
  listReels,
  payCreatorUploadReward,
  saveCreatorRewardConfig,
} from "@/lib/db";
import { DEFAULT_CREATOR_REWARD_CONFIG, type CreatorRewardConfig } from "@/lib/creatorRewardConfig";
import {
  GUIDELINES_VERSION,
  STRIKES_TO_SUSPEND,
  UPLOAD_LIMITS,
  approveUpload,
  blockCreatorOfReel,
  STALE_UPLOAD_MS,
  deleteOwnUpload,
  expireStaleUploads,
  getCreatorState,
  hideReel,
  listMyUploads,
  listOpenReportsAdmin,
  markUploadReceived,
  optInCreator,
  optOutCreator,
  rejectUpload,
  removePublishedUpload,
  renewUpload,
  reportReel,
  setUploadsFeatureEnabled,
  startUpload,
} from "@/lib/userUploads";

const newUser = async (google = true) => {
  const id = `test-${randomUUID()}`;
  await getOrCreateUser(id);
  if (google) await linkGoogleAccount(id, `sub-${randomUUID()}`, `${id}@example.com`);
  return id;
};

const optIn = (userId: string, name = "Test Creator") =>
  optInCreator(userId, { displayName: name, ageConfirmed: true, guidelinesVersion: GUIDELINES_VERSION });

const video = { title: "My clip", description: "hello", mimeType: "video/mp4", sizeBytes: 1_000_000, durationSeconds: 30, withThumbnail: true, thumbnailBytes: 20_000 };

/** Upload → received → approved; returns the reel id. */
async function publish(userId: string): Promise<number> {
  const started = await startUpload(userId, video);
  if (!started.ok) throw new Error(started.code);
  await markUploadReceived(userId, started.upload.id, 1_000_000, true);
  const approved = await approveUpload(started.upload.id, "tester", {
    videoUrl: `https://cdn.example.com/${started.videoFile}`,
    thumbnailUrl: null,
  });
  if (!approved.ok) throw new Error(approved.code);
  return approved.reelId;
}

describe("community uploads", () => {
  beforeAll(async () => {
    await setUploadsFeatureEnabled(true);
  });

  it("is off until the admin turns it on", async () => {
    const user = await newUser();
    await setUploadsFeatureEnabled(false);
    expect((await optIn(user)).ok).toBe(false);
    expect((await getCreatorState(user)).canUpload).toBe(false);
    await setUploadsFeatureEnabled(true);
  });

  it("needs Google, 18+ and the current guidelines to opt in", async () => {
    const guest = await newUser(false);
    expect(await optIn(guest)).toEqual({ ok: false, code: "GOOGLE_LINK_REQUIRED" });

    const user = await newUser();
    expect(await optInCreator(user, { displayName: "Ok Name", ageConfirmed: false, guidelinesVersion: GUIDELINES_VERSION })).toEqual({
      ok: false,
      code: "AGE_CONFIRMATION_REQUIRED",
    });
    expect(await optInCreator(user, { displayName: "Ok Name", ageConfirmed: true, guidelinesVersion: "old" })).toEqual({
      ok: false,
      code: "GUIDELINES_OUTDATED",
    });
    expect(await optInCreator(user, { displayName: "x", ageConfirmed: true, guidelinesVersion: GUIDELINES_VERSION })).toEqual({
      ok: false,
      code: "INVALID_DISPLAY_NAME",
    });
    expect((await optIn(user)).ok).toBe(true);
    const state = await getCreatorState(user);
    expect(state).toMatchObject({ optedIn: true, status: "active", guidelinesAccepted: true, canUpload: true, displayName: "Test Creator" });
  });

  it("can't upload without opting in, and opting out stops new uploads", async () => {
    const user = await newUser();
    expect(await startUpload(user, video)).toEqual({ ok: false, code: "NOT_OPTED_IN" });
    await optIn(user);
    expect((await startUpload(user, video)).ok).toBe(true);
    await optOutCreator(user);
    expect(await startUpload(user, video)).toEqual({ ok: false, code: "NOT_OPTED_IN" });
  });

  it("checks type, size and length, and enforces the daily limit", async () => {
    const user = await newUser();
    await optIn(user);
    expect(await startUpload(user, { ...video, mimeType: "video/x-matroska" })).toEqual({ ok: false, code: "UNSUPPORTED_TYPE" });
    expect(await startUpload(user, { ...video, sizeBytes: UPLOAD_LIMITS.maxBytes + 1 })).toEqual({ ok: false, code: "FILE_TOO_LARGE" });
    expect(await startUpload(user, { ...video, durationSeconds: UPLOAD_LIMITS.maxSeconds + 1 })).toEqual({ ok: false, code: "INVALID_DURATION" });
    for (let i = 0; i < UPLOAD_LIMITS.perDay; i++) expect((await startUpload(user, video)).ok).toBe(true);
    expect(await startUpload(user, video)).toEqual({ ok: false, code: "DAILY_LIMIT" });
  });

  it("publishes approved uploads as reels with the creator's name, never before", async () => {
    const user = await newUser();
    await optIn(user, "Clip Maker");
    const started = await startUpload(user, video);
    if (!started.ok) throw new Error(started.code);
    expect(started.videoFile).toMatch(new RegExp(`^community/${user}/[0-9a-f-]{36}\\.mp4$`));
    // Not approvable before the file arrived.
    expect(await approveUpload(started.upload.id, "tester", { videoUrl: "https://x/y.mp4", thumbnailUrl: null })).toEqual({
      ok: false,
      code: "NOT_PENDING",
    });
    await markUploadReceived(user, started.upload.id, 1_000_000, false);
    const approved = await approveUpload(started.upload.id, "tester", { videoUrl: "https://cdn.example.com/a.mp4", thumbnailUrl: null });
    expect(approved.ok).toBe(true);
    const reel = await getReel((approved as { reelId: number }).reelId);
    expect(reel?.isPublished).toBe(true);
    expect(reel?.creator).toMatchObject({ name: "Clip Maker", community: true });
    expect(reel?.creator?.key).toMatch(/^[A-Za-z0-9_-]{16}$/);
    const mine = await listMyUploads(user);
    expect(mine[0]).toMatchObject({ status: "approved", reelId: reel?.reelId });
  });

  it("hides blocked creators and hidden videos from the viewer's feed only", async () => {
    const creator = await newUser();
    await optIn(creator);
    const reelId = await publish(creator);
    const viewer = await newUser();
    const other = await newUser();

    const inFeed = async (userId: string) => {
      const seen = new Set<number>();
      let cursor: string | undefined;
      for (let i = 0; i < 50; i++) {
        const page = await listReels({ userId, cursor, limit: 50 });
        page.items.forEach((r) => seen.add(r.reelId));
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      return seen.has(reelId);
    };

    expect(await inFeed(viewer)).toBe(true);
    expect(await blockCreatorOfReel(viewer, reelId)).toMatchObject({ ok: true });
    expect(await inFeed(viewer)).toBe(false);
    expect(await inFeed(other)).toBe(true);

    expect(await hideReel(other, reelId)).toBe(true);
    expect(await inFeed(other)).toBe(false);
    expect(await blockCreatorOfReel(creator, reelId)).toEqual({ ok: false, code: "CANNOT_BLOCK_SELF" });
  });

  it("collects reports once per viewer and takes videos down with a strike", async () => {
    const creator = await newUser();
    await optIn(creator);
    const reelId = await publish(creator);
    const a = await newUser();
    const b = await newUser();
    expect(await reportReel(a, { reelId, reason: "spam", note: "ads" })).toEqual({ ok: true, alreadyReported: false });
    expect(await reportReel(a, { reelId, reason: "spam", note: null })).toEqual({ ok: true, alreadyReported: true });
    expect(await reportReel(b, { reelId, reason: "bogus", note: null })).toEqual({ ok: false, code: "INVALID_REASON" });
    await reportReel(b, { reelId, reason: "hate", note: null });
    const group = (await listOpenReportsAdmin(200)).find((r) => r.reelId === reelId);
    expect(group).toMatchObject({ reportCount: 2, community: true, reasons: { spam: 1, hate: 1 } });

    const removed = await removePublishedUpload(reelId, "tester", "hate", "");
    expect(removed).toMatchObject({ ok: true, keepFiles: false, creatorStatus: "active" });
    expect((await listOpenReportsAdmin(200)).some((r) => r.reelId === reelId)).toBe(false);
  });

  it(`suspends after ${STRIKES_TO_SUSPEND} strikes and bans on child safety`, async () => {
    const creator = await newUser();
    await optIn(creator);
    for (let i = 0; i < STRIKES_TO_SUSPEND; i++) {
      const s = await startUpload(creator, video);
      if (!s.ok) throw new Error(s.code);
      await markUploadReceived(creator, s.upload.id, 1, false);
      await rejectUpload(s.upload.id, "tester", "spam", "");
    }
    expect((await getCreatorState(creator)).status).toBe("suspended");
    expect(await startUpload(creator, video)).toEqual({ ok: false, code: "CREATOR_SUSPENDED" });

    const other = await newUser();
    await optIn(other);
    const published = await publish(other);
    const s = await startUpload(other, video);
    if (!s.ok) throw new Error(s.code);
    await markUploadReceived(other, s.upload.id, 1, false);
    const rejected = await rejectUpload(s.upload.id, "tester", "child_safety", "");
    expect(rejected).toMatchObject({ ok: true, files: [], creatorStatus: "banned" });
    expect((await getReel(published))).toBeNull(); // unpublished
    expect((await optIn(other)).ok).toBe(false);
  });

  it("lets creators withdraw or delete their own uploads only", async () => {
    const creator = await newUser();
    await optIn(creator);
    const s = await startUpload(creator, video);
    if (!s.ok) throw new Error(s.code);
    const stranger = await newUser();
    expect(await deleteOwnUpload(stranger, s.upload.id)).toEqual({ ok: false, code: "NOT_FOUND" });
    const res = await deleteOwnUpload(creator, s.upload.id);
    expect(res).toMatchObject({ ok: true, reelId: null });
    expect((res as { files: string[] }).files).toHaveLength(2);
    expect((await listMyUploads(creator)).some((u) => u.id === s.upload.id)).toBe(false);
  });

  it("renews upload links for unfinished uploads until they go stale, then withdraws them", async () => {
    const creator = await newUser();
    await optIn(creator);
    const s = await startUpload(creator, video);
    if (!s.ok) throw new Error(s.code);

    const renewed = await renewUpload(creator, s.upload.id);
    expect(renewed).toMatchObject({ ok: true, videoFile: s.videoFile, thumbFile: s.thumbFile, mimeType: "video/mp4" });
    expect(await renewUpload(await newUser(), s.upload.id)).toEqual({ ok: false, code: "NOT_FOUND" });

    // A day offline is fine; past the stale limit it's withdrawn and can't be renewed.
    const db = await getDb();
    await db.run("UPDATE user_uploads SET created_at = ? WHERE id = ?", [Date.now() - 86_400_000 - 60_000, s.upload.id]);
    expect((await renewUpload(creator, s.upload.id)).ok).toBe(true);
    expect(await expireStaleUploads()).not.toContain(s.videoFile);

    await db.run("UPDATE user_uploads SET created_at = ? WHERE id = ?", [Date.now() - STALE_UPLOAD_MS - 60_000, s.upload.id]);
    expect(await renewUpload(creator, s.upload.id)).toEqual({ ok: false, code: "UPLOAD_EXPIRED" });
    expect(await expireStaleUploads()).toContain(s.videoFile);
    expect(await renewUpload(creator, s.upload.id)).toEqual({ ok: false, code: "UPLOAD_EXPIRED" });
    expect((await listMyUploads(creator)).some((u) => u.id === s.upload.id)).toBe(false);

    // Finished uploads have nothing to renew.
    const t = await startUpload(creator, video);
    if (!t.ok) throw new Error(t.code);
    await markUploadReceived(creator, t.upload.id, 1000, true);
    expect(await renewUpload(creator, t.upload.id)).toEqual({ ok: false, code: "NOT_UPLOADING" });
  });
});

describe("reel search", () => {
  it("finds published reels by title, description and community creator name", async () => {
    await setUploadsFeatureEnabled(true);
    const creator = await newUser();
    const unique = `Zebra${randomUUID().slice(0, 8)}`;
    await optIn(creator, `${unique} Studio`);
    const reelId = await publish(creator);

    const { searchReels } = await import("@/lib/db");
    expect((await searchReels({ query: unique })).items.map((r) => r.reelId)).toContain(reelId);
    expect((await searchReels({ query: `${unique.toLowerCase()} studio` })).items.map((r) => r.reelId)).toContain(reelId);
    expect((await searchReels({ query: "hello", communityOnly: true })).items.every((r) => r.creator)).toBe(true);
    expect((await searchReels({ query: "%" })).items.every((r) => r.title.includes("%") || (r.synopsis ?? "").includes("%"))).toBe(true);

    const viewer = await newUser();
    await blockCreatorOfReel(viewer, reelId);
    expect((await searchReels({ query: unique, userId: viewer })).items.map((r) => r.reelId)).not.toContain(reelId);
  });

  describe("creator rewards", () => {
    const rewards = (patch: Partial<CreatorRewardConfig> = {}): CreatorRewardConfig => ({
      ...DEFAULT_CREATOR_REWARD_CONFIG,
      enabled: true,
      tiers: [
        { upToSeconds: 30, coins: 10 },
        { upToSeconds: 60, coins: 20 },
        { upToSeconds: 120, coins: 40 },
      ],
      longerThanLastTier: 50,
      ...patch,
    });

    /** Upload → received → approved with this measured length; returns the approval result. */
    async function approveWith(userId: string, appSeconds: number, measuredSeconds: number | null) {
      const started = await startUpload(userId, { ...video, durationSeconds: appSeconds });
      if (!started.ok) throw new Error(started.code);
      await markUploadReceived(userId, started.upload.id, 1_000_000, false);
      const approved = await approveUpload(started.upload.id, "tester", {
        videoUrl: `https://cdn.example.com/${started.videoFile}`,
        thumbnailUrl: null,
        measuredSeconds,
      });
      if (!approved.ok) throw new Error(approved.code);
      return { ...approved, uploadId: started.upload.id };
    }

    it("pays nothing while creator rewards are off (the default)", async () => {
      await saveCreatorRewardConfig(DEFAULT_CREATOR_REWARD_CONFIG);
      const user = await newUser();
      await optIn(user);
      const before = (await getOrCreateUser(user)).coins;
      const approved = await approveWith(user, 60, 60);
      expect(approved.reward).toEqual({ paid: false, reason: "REWARDS_OFF" });
      expect((await getOrCreateUser(user)).coins).toBe(before);
      expect((await listMyUploads(user))[0].rewardCoins).toBeNull();
    });

    it("pays once by the measured length and gives the reel that length", async () => {
      await saveCreatorRewardConfig(rewards());
      const user = await newUser();
      await optIn(user, "Paid Creator");
      const before = (await getOrCreateUser(user)).coins;

      // The app claims 30s (10 coins); the file is really 61s (40 coins).
      const approved = await approveWith(user, 30, 61);
      expect(approved.reward).toEqual({ paid: true, coins: 40, seconds: 61, lengthVerified: true, note: null });
      expect((await getOrCreateUser(user)).coins).toBe(before + 40);
      expect((await getReel(approved.reelId))?.durationSeconds).toBe(61);
      expect((await listMyUploads(user))[0]).toMatchObject({ status: "approved", rewardCoins: 40 });

      // A second payment for the same upload is refused.
      expect(
        await payCreatorUploadReward({ uploadId: approved.uploadId, userId: user, title: "x", seconds: 61, coins: 40, maxCoinsPerDay: 0, lengthVerified: true })
      ).toBeNull();
      expect((await getOrCreateUser(user)).coins).toBe(before + 40);

      const payments = await listCreatorRewardPayments(200);
      expect(payments.items.find((p) => p.uploadId === approved.uploadId)).toMatchObject({ creatorName: "Paid Creator", coins: 40, seconds: 61 });
      expect(payments.today.coins).toBeGreaterThanOrEqual(40);
      await saveCreatorRewardConfig(DEFAULT_CREATOR_REWARD_CONFIG);
    });

    it("uses the app's length when the file can't be measured, and pays longer videos the last amount", async () => {
      await saveCreatorRewardConfig(rewards());
      const user = await newUser();
      await optIn(user);
      const unmeasured = await approveWith(user, 25, null);
      expect(unmeasured.reward).toMatchObject({ paid: true, coins: 10, seconds: 25, lengthVerified: false });
      expect((unmeasured.reward as { note: string }).note).toMatch(/length from the app/);
      const long = await approveWith(user, 150, 150);
      expect(long.reward).toMatchObject({ paid: true, coins: 50 });
      await saveCreatorRewardConfig(DEFAULT_CREATOR_REWARD_CONFIG);
    });

    it("caps coins per creator per day", async () => {
      await saveCreatorRewardConfig(rewards({ maxCoinsPerCreatorPerDay: 50 }));
      const user = await newUser();
      await optIn(user);
      const before = (await getOrCreateUser(user)).coins;
      expect((await approveWith(user, 60, 60)).reward).toMatchObject({ paid: true, coins: 20 });
      expect((await approveWith(user, 60, 60)).reward).toMatchObject({ paid: true, coins: 20 });
      const third = await approveWith(user, 60, 60);
      expect(third.reward).toMatchObject({ paid: true, coins: 10 });
      expect((third.reward as { note: string }).note).toMatch(/daily limit/);
      expect((await getOrCreateUser(user)).coins).toBe(before + 50);
      await saveCreatorRewardConfig(DEFAULT_CREATOR_REWARD_CONFIG);
    });

    it("applies the upload limits set by the admin", async () => {
      await saveCreatorRewardConfig(rewards({ uploads: { perDay: 1, maxPending: 5, maxSeconds: 45, maxMegabytes: 10 } }));
      const user = await newUser();
      await optIn(user);
      expect((await getCreatorState(user)).limits).toMatchObject({ perDay: 1, maxSeconds: 45, maxBytes: 10 * 1024 * 1024 });
      expect((await getCreatorState(user)).rewards).toMatchObject({ enabled: true, longerThanLastTier: 50 });
      expect(await startUpload(user, { ...video, durationSeconds: 46 })).toEqual({ ok: false, code: "INVALID_DURATION" });
      expect(await startUpload(user, { ...video, sizeBytes: 11 * 1024 * 1024 })).toEqual({ ok: false, code: "FILE_TOO_LARGE" });
      expect((await startUpload(user, video)).ok).toBe(true);
      expect(await startUpload(user, video)).toEqual({ ok: false, code: "DAILY_LIMIT" });
      await saveCreatorRewardConfig(DEFAULT_CREATOR_REWARD_CONFIG);
    });
  });
});
