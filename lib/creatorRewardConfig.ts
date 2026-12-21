/**
 * Creator rewards and upload limits (Admin → Creator Rewards; admin and lead
 * moderators). Stored as one JSON document in admin_config
 * (`creator_reward_config`), separate from the user reward settings. Pure
 * helpers only: the same validation runs in the API and the admin page.
 *
 * A creator (an app user who uploads a community video) is paid once, when an
 * admin approves the upload and it's published, by the video's length. The
 * length is measured from the stored file when possible, else the app's value.
 * Coins are not taken back if the video is removed later.
 */

export type CreatorRewardTier = { upToSeconds: number; coins: number };

export type CreatorUploadLimits = {
  /** Uploads a creator may start per 24 hours. */
  perDay: number;
  /** Uploads waiting for review (or still uploading) at once. */
  maxPending: number;
  /** Longest video accepted, in seconds. */
  maxSeconds: number;
  /** Largest video file accepted, in MB. */
  maxMegabytes: number;
};

export type CreatorRewardConfig = {
  /** Pay creators when their upload is published. */
  enabled: boolean;
  /** Sorted by upToSeconds; a video pays the first tier its length fits in. */
  tiers: CreatorRewardTier[];
  /** Videos longer than the last tier. */
  longerThanLastTier: number;
  /** Most coins one creator can get from uploads per day (0 = no limit). */
  maxCoinsPerCreatorPerDay: number;
  uploads: CreatorUploadLimits;
};

/** Off, with every amount at 0, until the admin sets it up. Limits = the previous built-in ones. */
export const DEFAULT_CREATOR_REWARD_CONFIG: CreatorRewardConfig = {
  enabled: false,
  tiers: [
    { upToSeconds: 30, coins: 0 },
    { upToSeconds: 60, coins: 0 },
    { upToSeconds: 90, coins: 0 },
    { upToSeconds: 120, coins: 0 },
    { upToSeconds: 180, coins: 0 },
  ],
  longerThanLastTier: 0,
  maxCoinsPerCreatorPerDay: 0,
  uploads: { perDay: 3, maxPending: 5, maxSeconds: 180, maxMegabytes: 200 },
};

/** Bounds for the admin's values. */
export const CREATOR_LIMIT_BOUNDS = {
  perDay: [1, 100],
  maxPending: [1, 50],
  maxSeconds: [10, 600],
  maxMegabytes: [10, 500],
} as const;

const MAX_COINS = 100_000;

function int(value: unknown, path: string, errors: string[], min: number, max: number): number {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || !Number.isInteger(n)) {
    errors.push(`${path} must be a whole number`);
    return min;
  }
  if (n < min || n > max) {
    errors.push(`${path} must be between ${min} and ${max}`);
    return Math.min(max, Math.max(min, n));
  }
  return n;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Validates a config sent by the admin (or read from the database). Missing
 * fields fall back to `base`, so older stored configs pick up new fields.
 */
export function parseCreatorRewardConfig(
  input: unknown,
  base: CreatorRewardConfig = DEFAULT_CREATOR_REWARD_CONFIG
): { ok: true; config: CreatorRewardConfig } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const root = obj(input);
  const pick = (o: Record<string, unknown>, key: string, fallback: unknown) => (key in o ? o[key] : fallback);

  const tiersRaw = pick(root, "tiers", base.tiers);
  let tiers: CreatorRewardTier[] = [];
  if (!Array.isArray(tiersRaw) || tiersRaw.length < 1 || tiersRaw.length > 12) {
    errors.push("Add 1 to 12 length tiers");
  } else {
    tiers = tiersRaw.map((t, i) => {
      const tier = obj(t);
      return {
        upToSeconds: int(tier.upToSeconds, `Tier ${i + 1} length`, errors, 1, 3600),
        coins: int(tier.coins, `Tier ${i + 1} coins`, errors, 0, MAX_COINS),
      };
    });
    tiers.sort((a, b) => a.upToSeconds - b.upToSeconds);
    for (let i = 1; i < tiers.length; i++) {
      if (tiers[i].upToSeconds === tiers[i - 1].upToSeconds) errors.push(`Two tiers both end at ${tiers[i].upToSeconds}s`);
    }
  }

  const uploads = obj(pick(root, "uploads", base.uploads));
  const b = CREATOR_LIMIT_BOUNDS;
  const config: CreatorRewardConfig = {
    enabled: Boolean(pick(root, "enabled", base.enabled)),
    tiers,
    longerThanLastTier: int(pick(root, "longerThanLastTier", base.longerThanLastTier), "Coins for longer videos", errors, 0, MAX_COINS),
    maxCoinsPerCreatorPerDay: int(
      pick(root, "maxCoinsPerCreatorPerDay", base.maxCoinsPerCreatorPerDay),
      "Coins per creator per day",
      errors,
      0,
      10_000_000
    ),
    uploads: {
      perDay: int(pick(uploads, "perDay", base.uploads.perDay), "Uploads per day", errors, ...b.perDay),
      maxPending: int(pick(uploads, "maxPending", base.uploads.maxPending), "Uploads waiting for review", errors, ...b.maxPending),
      maxSeconds: int(pick(uploads, "maxSeconds", base.uploads.maxSeconds), "Longest video", errors, ...b.maxSeconds),
      maxMegabytes: int(pick(uploads, "maxMegabytes", base.uploads.maxMegabytes), "Largest file", errors, ...b.maxMegabytes),
    },
  };
  return errors.length ? { ok: false, errors } : { ok: true, config };
}

/** Coins a published video pays by its length in seconds. */
export function creatorCoinsForDuration(config: Pick<CreatorRewardConfig, "tiers" | "longerThanLastTier">, seconds: number): number {
  for (const tier of config.tiers) {
    if (seconds <= tier.upToSeconds) return tier.coins;
  }
  return config.longerThanLastTier;
}

/** What the app may see: amounts and limits, nothing internal. */
export function publicCreatorRewards(c: CreatorRewardConfig) {
  return {
    enabled: c.enabled,
    tiers: c.tiers,
    longerThanLastTier: c.longerThanLastTier,
    maxCoinsPerDay: c.maxCoinsPerCreatorPerDay,
  };
}
