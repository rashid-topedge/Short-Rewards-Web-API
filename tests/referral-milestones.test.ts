import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  applyReferralCode,
  awardReelWatched,
  checkReferralQualification,
  createReelAdmin,
  getOrCreateUser,
  getReferralSummary,
  getRewardConfig,
  grantReferralMilestone,
  linkGoogleAccount,
  saveRewardConfig,
} from "@/lib/db";
import { DEFAULT_REWARD_CONFIG, parseRewardConfig, type ReferralMilestone } from "@/lib/rewardConfig";

const userId = () => `test-${randomUUID()}`;
const milestoneId = () => `test-milestone-${randomUUID()}`;

async function configureReferrals(options: {
  milestones: ReferralMilestone[];
  /** Inviter's per-referral reward; 0 by default so milestone tests count milestone coins only. */
  referrerCoins?: number;
  requireGoogleLink?: boolean;
  minReelsWatched?: number;
  maxRewardsPerReferrerPerDay?: number;
  maxRewardsPerReferrer?: number;
  refereeCoins?: number;
  applyWithinDays?: number;
}) {
  const current = await getRewardConfig();
  const candidate = {
    ...current,
    referral: {
      ...current.referral,
      enabled: true,
      milestones: options.milestones,
      referrerCoins: options.referrerCoins ?? 0,
      refereeCoins: options.refereeCoins ?? 7,
      applyWithinDays: options.applyWithinDays ?? current.referral.applyWithinDays,
      qualify: {
        requireGoogleLink: options.requireGoogleLink ?? false,
        minReelsWatched: options.minReelsWatched ?? 0,
      },
      maxRewardsPerReferrerPerDay: options.maxRewardsPerReferrerPerDay ?? 1000,
      maxRewardsPerReferrer: options.maxRewardsPerReferrer ?? 10_000,
    },
  };
  const parsed = parseRewardConfig(candidate, current);
  if (!parsed.ok) throw new Error(parsed.errors.join(". "));
  await saveRewardConfig(parsed.config);
}

async function inviteCodeFor(user: string): Promise<string> {
  return (await getReferralSummary(user)).code;
}

describe("referral milestones", () => {
  beforeAll(async () => {
    await getOrCreateUser(userId());
  });

  it("uses unconfigured 100/200 placeholders and validates unique thresholds", () => {
    expect(DEFAULT_REWARD_CONFIG.referral.milestones).toEqual([
      { id: "referrals-100", referralCount: 100, coins: 0 },
      { id: "referrals-200", referralCount: 200, coins: 0 },
    ]);

    const invalid = parseRewardConfig({
      ...DEFAULT_REWARD_CONFIG,
      referral: {
        ...DEFAULT_REWARD_CONFIG.referral,
        milestones: [
          { id: "one", referralCount: 100, coins: 10 },
          { id: "two", referralCount: 100, coins: 20 },
        ],
      },
    });
    expect(invalid.ok).toBe(false);
  });

  it("awards exactly at the 100 and 200 valid-referral boundaries", async () => {
    const inviterId = userId();
    const firstMilestone = milestoneId();
    const secondMilestone = milestoneId();
    await configureReferrals({
      milestones: [
        { id: firstMilestone, referralCount: 100, coins: 11 },
        { id: secondMilestone, referralCount: 200, coins: 23 },
      ],
    });
    const code = await inviteCodeFor(inviterId);
    let firstReferralUser = "";

    for (let i = 1; i <= 200; i++) {
      const refereeId = userId();
      if (i === 1) firstReferralUser = refereeId;
      const result = await applyReferralCode(refereeId, code);
      expect(result.ok).toBe(true);

      if (i === 99 || i === 100 || i === 199 || i === 200) {
        const summary = await getReferralSummary(inviterId);
        expect(summary.validReferralCount).toBe(i);
        expect(summary.milestones.find((item) => item.id === firstMilestone)?.status).toBe(
          i >= 100 ? "awarded" : "upcoming"
        );
        expect(summary.milestones.find((item) => item.id === secondMilestone)?.status).toBe(
          i >= 200 ? "awarded" : "upcoming"
        );
      }
    }

    expect((await getOrCreateUser(firstReferralUser)).coins).toBe(
      DEFAULT_REWARD_CONFIG.signupBonus + 7
    );
    const summary = await getReferralSummary(inviterId);
    expect(summary.coinsEarned).toBe(34);
    expect(summary.invited.rewarded).toBe(200);
  });

  it("pays the inviter for every valid referral and adds the milestone bonus on top", async () => {
    const inviterId = userId();
    const milestone = milestoneId();
    await configureReferrals({
      referrerCoins: 9,
      milestones: [{ id: milestone, referralCount: 2, coins: 17 }],
      maxRewardsPerReferrerPerDay: 2,
    });
    const code = await inviteCodeFor(inviterId);
    const startCoins = (await getOrCreateUser(inviterId)).coins;

    expect(await applyReferralCode(userId(), code)).toMatchObject({ ok: true, status: "rewarded" });
    expect((await getReferralSummary(inviterId)).coinsEarned).toBe(9);

    expect(await applyReferralCode(userId(), code)).toMatchObject({ ok: true, status: "rewarded" });
    let summary = await getReferralSummary(inviterId);
    expect(summary.referrerCoins).toBe(9);
    expect(summary.milestones.find((item) => item.id === milestone)?.status).toBe("awarded");
    expect(summary.coinsEarned).toBe(9 + 9 + 17);

    // Over the daily limit: the referral still counts, its per-referral reward waits.
    const third = userId();
    expect(await applyReferralCode(third, code)).toMatchObject({ ok: true, status: "pending" });
    summary = await getReferralSummary(inviterId);
    expect(summary.validReferralCount).toBe(3);
    expect(summary.coinsEarned).toBe(35);

    const current = await getRewardConfig();
    await saveRewardConfig({ ...current, referral: { ...current.referral, maxRewardsPerReferrerPerDay: 3 } });
    expect(await checkReferralQualification(third)).toEqual({ paid: true, refereeCoins: 7 });
    expect((await getReferralSummary(inviterId)).coinsEarned).toBe(44);
    expect((await getOrCreateUser(inviterId)).coins).toBe(startCoins + 44);
  });

  it("serializes concurrent qualifications, preserves new-user caps, and retries without double-awarding", async () => {
    const inviterId = userId();
    const milestone = milestoneId();
    const referees = [userId(), userId()];
    await configureReferrals({
      milestones: [{ id: milestone, referralCount: 2, coins: 17 }],
      maxRewardsPerReferrerPerDay: 1,
    });
    const code = await inviteCodeFor(inviterId);

    const results = await Promise.all(referees.map((id) => applyReferralCode(id, code)));
    expect(results.every((result) => result.ok)).toBe(true);
    expect(results.filter((result) => result.ok && result.status === "rewarded")).toHaveLength(1);
    expect(results.filter((result) => result.ok && result.status === "pending")).toHaveLength(1);

    const summary = await getReferralSummary(inviterId);
    expect(summary.validReferralCount).toBe(2);
    expect(summary.milestones.find((item) => item.id === milestone)?.status).toBe("awarded");
    expect(summary.coinsEarned).toBe(17);

    const pendingReferee = referees[results.findIndex((result) => result.ok && result.status === "pending")];
    const current = await getRewardConfig();
    await saveRewardConfig({
      ...current,
      referral: { ...current.referral, maxRewardsPerReferrerPerDay: 2 },
    });
    const retry = await checkReferralQualification(pendingReferee);
    expect(retry).toEqual({ paid: true, refereeCoins: 7 });

    const duplicate = await applyReferralCode(pendingReferee, code);
    expect(duplicate).toMatchObject({ ok: false, code: "ALREADY_REFERRED" });
    expect(await checkReferralQualification(pendingReferee)).toEqual({ paid: false, refereeCoins: 0 });
    expect((await getReferralSummary(inviterId)).validReferralCount).toBe(2);
    expect((await getReferralSummary(inviterId)).coinsEarned).toBe(17);
  });

  it("marks milestones historical without retroactive pay and permits one explicit admin grant", async () => {
    const inviterId = userId();
    const existingMilestone = milestoneId();
    const historicalMilestone = milestoneId();
    await configureReferrals({
      milestones: [{ id: existingMilestone, referralCount: 2, coins: 13 }],
    });
    const code = await inviteCodeFor(inviterId);
    await applyReferralCode(userId(), code);
    await applyReferralCode(userId(), code);
    expect((await getReferralSummary(inviterId)).coinsEarned).toBe(13);

    const current = await getRewardConfig();
    await saveRewardConfig({
      ...current,
      referral: {
        ...current.referral,
        milestones: [
          ...current.referral.milestones,
          { id: historicalMilestone, referralCount: 1, coins: 19 },
        ],
      },
    });
    const historical = await getReferralSummary(inviterId);
    expect(historical.milestones.find((item) => item.id === historicalMilestone)?.status).toBe("historical");
    expect(historical.coinsEarned).toBe(13);

    expect(await grantReferralMilestone(inviterId, historicalMilestone, "admin:test", "approved")).toMatchObject({
      ok: true,
      coins: 19,
    });
    expect(await grantReferralMilestone(inviterId, historicalMilestone, "admin:test")).toMatchObject({
      ok: false,
      code: "ALREADY_AWARDED",
    });
    expect((await getReferralSummary(inviterId)).coinsEarned).toBe(32);
  });

  it("does not pay TBD milestones and does not pay them later without an explicit admin grant", async () => {
    const inviterId = userId();
    const milestone = milestoneId();
    await configureReferrals({
      milestones: [{ id: milestone, referralCount: 1, coins: 0 }],
    });
    const result = await applyReferralCode(userId(), await inviteCodeFor(inviterId));
    expect(result).toMatchObject({ ok: true, status: "rewarded", refereeCoins: 7 });

    let summary = await getReferralSummary(inviterId);
    expect(summary.coinsEarned).toBe(0);
    expect(summary.milestones.find((item) => item.id === milestone)?.status).toBe("historical");

    const current = await getRewardConfig();
    await saveRewardConfig({
      ...current,
      referral: {
        ...current.referral,
        milestones: current.referral.milestones.map((item) =>
          item.id === milestone ? { ...item, coins: 29 } : item
        ),
      },
    });
    summary = await getReferralSummary(inviterId);
    expect(summary.coinsEarned).toBe(0);
    expect(summary.milestones.find((item) => item.id === milestone)?.status).toBe("historical");
    expect(await grantReferralMilestone(inviterId, milestone, "admin:test")).toMatchObject({ ok: true, coins: 29 });
    expect((await getReferralSummary(inviterId)).coinsEarned).toBe(29);
  });

  it("rejects self, duplicate, circular, and unknown-code referrals", async () => {
    await configureReferrals({ milestones: [] });
    const alice = userId();
    const bob = userId();
    const aliceCode = await inviteCodeFor(alice);
    const bobCode = await inviteCodeFor(bob);

    expect(await applyReferralCode(alice, aliceCode)).toMatchObject({ ok: false, code: "SELF_REFERRAL" });
    expect(await applyReferralCode(alice, bobCode)).toMatchObject({ ok: true, status: "rewarded" });
    expect(await applyReferralCode(alice, aliceCode)).toMatchObject({ ok: false, code: "ALREADY_REFERRED" });
    expect(await applyReferralCode(bob, aliceCode)).toMatchObject({ ok: false, code: "CIRCULAR" });
    expect(await applyReferralCode(userId(), "ABCDEFG")).toMatchObject({ ok: false, code: "INVALID_CODE" });
  });

  it("rejects applying a referral code after the allowed period", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    try {
      await configureReferrals({ milestones: [], applyWithinDays: 1 });
      const code = await inviteCodeFor(userId());
      const refereeId = userId();
      await getOrCreateUser(refereeId);
      vi.setSystemTime(now + 2 * 24 * 60 * 60 * 1000);
      expect(await applyReferralCode(refereeId, code)).toMatchObject({ ok: false, code: "TOO_LATE" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts referrals only after Google and the configured reel rewards are verified", async () => {
    const inviterId = userId();
    const refereeId = userId();
    await configureReferrals({
      milestones: [],
      requireGoogleLink: true,
      minReelsWatched: 1,
    });
    const code = await inviteCodeFor(inviterId);
    expect(await applyReferralCode(refereeId, code)).toMatchObject({ ok: true, status: "pending" });
    expect(await checkReferralQualification(refereeId)).toEqual({ paid: false, refereeCoins: 0 });
    expect((await getReferralSummary(inviterId)).validReferralCount).toBe(0);

    await linkGoogleAccount(refereeId, `google-${randomUUID()}`, null);
    expect(await checkReferralQualification(refereeId)).toEqual({ paid: false, refereeCoins: 0 });
    expect((await getReferralSummary(inviterId)).validReferralCount).toBe(0);

    const reel = await createReelAdmin({
      title: `Milestone qualification ${randomUUID()}`,
      videoUrl: "https://example.invalid/reel.mp4",
      isPublished: true,
    });
    const reward = await awardReelWatched(refereeId, reel.reelId, { claimId: randomUUID() });
    expect(reward.referralBonus).toBe(7);
    expect((await getReferralSummary(inviterId)).validReferralCount).toBe(1);
    expect((await getOrCreateUser(refereeId)).coins).toBe(DEFAULT_REWARD_CONFIG.signupBonus + 7 + reward.coinsEarned);
  });
});
