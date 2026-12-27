import crypto from "node:crypto";
import { createClient } from "@libsql/client";

import type {
  DramaCard,
  DramaDetail,
  EpisodeItem,
  UserProfile,
  CoinTransaction,
  CheckInResult,
  RewardResult,
  StreakDayInfo,
  AdminDashboardStats,
  AdminReelItem,
  ReelChanges,
  ReelReviewStatus,
  StaffAccountInfo,
  ActivityEntry,
  ReelItem,
  RedemptionRequest,
  RedemptionStatus,
  SystemSettings,
} from "@/lib/types";
import {
  DEFAULT_REWARD_CONFIG,
  minWatchSeconds,
  parseRewardConfig,
  reelCoinsForDuration,
  type ReferralMilestone,
  type RewardConfig,
} from "@/lib/rewardConfig";
import {
  DEFAULT_CREATOR_REWARD_CONFIG,
  parseCreatorRewardConfig,
  type CreatorRewardConfig,
} from "@/lib/creatorRewardConfig";
import { readWatchToken } from "@/lib/watchToken";

// Thin facade over the async libSQL client.
export type InValue = null | string | number | boolean | Uint8Array;

export interface QueryApi {
  all(sql: string, args?: (InValue)[]): Promise<unknown[]>;
  get(sql: string, args?: (InValue)[]): Promise<unknown>;
  run(sql: string, args?: (InValue)[]): Promise<{ changes: number; lastInsertRowid: number | bigint }>;
}

export interface DbApi extends QueryApi {
  /**
   * Runs `fn` inside a single write transaction (BEGIN IMMEDIATE).
   * Every read and write made through the `tx` argument is atomic and
   * serialized against other writers; on any thrown error it is rolled back.
   */
  tx<T>(fn: (tx: QueryApi) => Promise<T>): Promise<T>;
  /** Runs several statements in one round trip (atomic). Returns each statement's rows. */
  batch(stmts: { sql: string; args?: InValue[] }[], mode: "read" | "write"): Promise<unknown[][]>;
}

type Executor = (stmt: { sql: string; args: InValue[] }) => Promise<{
  rows: unknown[];
  rowsAffected: number;
  lastInsertRowid?: bigint;
}>;

function makeQueryApi(exec: Executor): QueryApi {
  return {
    async all(sql, args) {
      const { rows } = await exec({ sql, args: args || [] });
      return rows as unknown[];
    },
    async get(sql, args) {
      const { rows } = await exec({ sql, args: args || [] });
      return rows[0];
    },
    async run(sql, args) {
      const result = await exec({ sql, args: args || [] });
      return { changes: result.rowsAffected, lastInsertRowid: result.lastInsertRowid ?? 0 };
    },
  };
}
interface DramaListRow {
  drama_id: number;
  slug: string;
  title: string | null;
  cover: string | null;
  play_count: number | null;
  episode_count: number | null;
  latest_episode_label: string | null;
  is_published: number;
  created_by_id?: string | null;
  created_by_name?: string | null;
  tags_json?: string | null;
}

interface DramaDetailRow extends DramaListRow {
  synopsis: string | null;
  tags_json: string | null;
  like_count: number | null;
}

interface EpisodeRow {
  ep: number;
  title: string | null;
  url: string | null;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  view_count?: number | null;
  like_count?: number | null;
  is_published: number;
}

interface ReelRow {
  reel_id: number;
  title: string;
  synopsis: string | null;
  video_url: string;
  thumbnail_url: string | null;
  duration_seconds: number;
  drama_id: number | null;
  drama_title?: string | null;
  episode_number: number | null;
  tags_json: string | null;
  view_count: number;
  like_count: number;
  is_published: number;
  created_at: number;
  updated_at: number;
  part_group?: string | null;
  part_number?: number | null;
  part_count?: number | null;
  /** Community uploads only: the creator's display name (see lib/userUploads.ts). */
  community_creator_name?: string | null;
  community_uploader_id?: string | null;
  // admin-only columns (present when selected with REEL_ADMIN_COLUMNS)
  created_by_id?: string | null;
  created_by_name?: string | null;
  updated_by_name?: string | null;
  review_status?: string | null;
  review_note?: string | null;
  first_published_at?: number | null;
  pending_changes_json?: string | null;
  pending_by_name?: string | null;
  pending_at?: number | null;
}

interface UserRow {
  user_id: string;
  coins: number;
  streak_day: number;
  last_check_in_date: string | null;
  created_at: number;
  updated_at: number;
  google_sub?: string | null;
  google_email?: string | null;
  referral_code?: string | null;
  referred_by?: string | null;
  referral_status?: string | null;
  referral_count?: number;
  referral_coins?: number;
  deletion_requested_at?: number | null;
  deletion_due_at?: number | null;
}

interface TransactionRow {
  id: number;
  user_id: string;
  type: string;
  amount: number;
  description: string;
  created_at: number;
}

interface RedemptionRow {
  id: number;
  user_id: string;
  coins_amount: number;
  exchange_rate: number;
  pkr_amount: number;
  payment_method: string;
  account_title: string;
  account_number: string;
  bank_name: string | null;
  status: string;
  transaction_ref: string | null;
  receipt_url: string | null;
  admin_notes: string | null;
  created_at: number;
  processed_at: number | null;
}


// The client and schema setup are created once per process. Caching the
// promise (not the result) means concurrent cold-start requests share one init.
let dbPromise: Promise<DbApi> | null = null;
let writeQueue: Promise<void> = Promise.resolve();

export function getDb(): Promise<DbApi> {
  if (!dbPromise) {
    dbPromise = initDb().catch((err) => {
      dbPromise = null; // allow a retry on the next request
      throw err;
    });
  }
  return dbPromise;
}

async function initDb(): Promise<DbApi> {
  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;

  if (!url || !authToken) {
    throw new Error(
      "Missing Turso credentials. Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in your environment."
    );
  }

  const client = createClient({ url, authToken });
  const base = makeQueryApi((stmt) => client.execute(stmt));

  const api: DbApi = {
    ...base,
    async batch(stmts, mode) {
      const results = await client.batch(
        stmts.map((s) => ({ sql: s.sql, args: s.args || [] })),
        mode
      );
      return results.map((r) => r.rows as unknown[]);
    },
    async tx<T>(fn: (tx: QueryApi) => Promise<T>): Promise<T> {
      const previousWrite = writeQueue;
      let releaseWrite!: () => void;
      writeQueue = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      await previousWrite;

      try {
        const transaction = await client.transaction("write");
        try {
          const result = await fn(makeQueryApi((stmt) => transaction.execute(stmt)));
          await transaction.commit();
          return result;
        } catch (err) {
          try {
            await transaction.rollback();
          } catch {
            // ignore rollback failure; original error is more useful
          }
          throw err;
        } finally {
          transaction.close();
        }
      } finally {
        releaseWrite();
      }
    },
  };

  await createSchema(api);
  return api;
}

// Bump this whenever `statements` below changes. On a cold start we read one
// row instead of re-running ~40 DDL statements against Turso.
const SCHEMA_VERSION = 26;

async function createSchema(db: DbApi): Promise<void> {
  await db.run(`CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const current = (await db.get("SELECT value FROM schema_meta WHERE key = 'version'")) as
    | { value: string }
    | undefined;
  if (current && Number(current.value) >= SCHEMA_VERSION) return;

  // Turso/libsql does NOT allow multiple SQL statements in a single execute() call.
  // Each statement must be sent separately.
  const statements = [
    // ---- v15: your own dramas and episodes (see migrateDramaTablesV15 for existing databases)
    `CREATE TABLE IF NOT EXISTS dramas (
      drama_id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      synopsis TEXT,
      cover TEXT,
      cover_url_b2 TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]',
      play_count INTEGER NOT NULL DEFAULT 0,
      like_count INTEGER NOT NULL DEFAULT 0,
      episode_count INTEGER NOT NULL DEFAULT 0,
      latest_episode_label TEXT,
      is_published INTEGER NOT NULL DEFAULT 0,
      storage_folder TEXT,
      created_by_id TEXT,
      created_by_name TEXT,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
      updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
    )`,
    `CREATE TABLE IF NOT EXISTS episodes (
      drama_id INTEGER NOT NULL,
      ep INTEGER NOT NULL,
      title TEXT,
      url TEXT NOT NULL,
      url_b2 TEXT,
      thumbnail_url TEXT,
      duration_seconds INTEGER,
      is_published INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
      updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
      PRIMARY KEY (drama_id, ep)
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS users (
      user_id TEXT PRIMARY KEY,
      coins INTEGER NOT NULL DEFAULT 50,
      streak_day INTEGER NOT NULL DEFAULT 0,
      last_check_in_date TEXT,
      created_at REAL NOT NULL,
      updated_at REAL NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS coin_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      amount INTEGER NOT NULL,
      description TEXT NOT NULL,
      created_at REAL NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS reels (
      reel_id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      synopsis TEXT,
      video_url TEXT NOT NULL,
      thumbnail_url TEXT,
      duration_seconds INTEGER DEFAULT 0,
      drama_id INTEGER,
      episode_number INTEGER,
      tags_json TEXT DEFAULT '[]',
      view_count INTEGER DEFAULT 0,
      like_count INTEGER DEFAULT 0,
      is_published INTEGER NOT NULL DEFAULT 0,
      created_at REAL NOT NULL,
      updated_at REAL NOT NULL,
      FOREIGN KEY (drama_id) REFERENCES dramas(drama_id) ON DELETE SET NULL
    )`,
    `CREATE TABLE IF NOT EXISTS redemption_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      coins_amount INTEGER NOT NULL,
      exchange_rate REAL NOT NULL,
      pkr_amount REAL NOT NULL,
      payment_method TEXT NOT NULL,
      account_title TEXT NOT NULL,
      account_number TEXT NOT NULL,
      bank_name TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING',
      transaction_ref TEXT,
      receipt_url TEXT,
      admin_notes TEXT,
      created_at REAL NOT NULL,
      processed_at REAL,
      FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
    )`,
    `CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at REAL NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_coin_transactions_user ON coin_transactions(user_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_dramas_published ON dramas (is_published, drama_id DESC)`,
    // (episodes need no index besides their (drama_id, ep) primary key)
    `CREATE INDEX IF NOT EXISTS idx_reels_published ON reels (is_published, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_reels_drama ON reels (drama_id)`,
    // Reel feed indexes matching the actual queries (they sort by reel_id, not created_at).
    `CREATE INDEX IF NOT EXISTS idx_reels_pub_id ON reels (is_published, reel_id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_reels_drama_pub_id ON reels (drama_id, is_published, reel_id DESC)`,
    // Trending score as an indexed virtual column, so "trending" doesn't scan the table.
    `ALTER TABLE reels ADD COLUMN trending_score INTEGER GENERATED ALWAYS AS (view_count * 2 + like_count * 5) VIRTUAL`,
    `CREATE INDEX IF NOT EXISTS idx_reels_trending ON reels (is_published, trending_score DESC, reel_id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_redemptions_status ON redemption_requests(status, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_redemptions_user ON redemption_requests(user_id, created_at DESC)`,
    // Migration for B2 URL columns and settings
    `ALTER TABLE dramas ADD COLUMN cover_url_b2 TEXT`,
    `ALTER TABLE reels ADD COLUMN video_url_b2 TEXT`,
    `ALTER TABLE redemption_requests ADD COLUMN receipt_url_b2 TEXT`,
    // Multi-account B2 config (one account per folder type: dramas / reels / payouts)
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_dramas_key_id', '', 0)`,
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_dramas_app_key', '', 0)`,
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_dramas_bucket_id', '', 0)`,
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_dramas_public_url', '', 0)`,
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_reels_key_id', '', 0)`,
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_reels_app_key', '', 0)`,
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_reels_bucket_id', '', 0)`,
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_reels_public_url', '', 0)`,
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_payouts_key_id', '', 0)`,
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_payouts_app_key', '', 0)`,
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_payouts_bucket_id', '', 0)`,
    `INSERT OR IGNORE INTO system_settings (key, value, updated_at) VALUES ('b2_payouts_public_url', '', 0)`,
    // User auth: set once a server-signed token has been issued for this user.
    `ALTER TABLE users ADD COLUMN auth_claimed_at REAL`,
    // Google account linking (one Google account per app account, and vice versa).
    `ALTER TABLE users ADD COLUMN google_sub TEXT`,
    `ALTER TABLE users ADD COLUMN google_email TEXT`,
    `ALTER TABLE users ADD COLUMN google_linked_at REAL`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users (google_sub)`,
    // Firebase Authentication: one Firebase user per app account (v8).
    `ALTER TABLE users ADD COLUMN firebase_uid TEXT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_firebase_uid ON users (firebase_uid)`,
    // Refresh tokens (stored as SHA-256 hashes). family_id groups one login
    // session's rotations so a replayed token can revoke the whole session.
    `CREATE TABLE IF NOT EXISTS user_refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      family_id TEXT NOT NULL,
      created_at REAL NOT NULL,
      expires_at REAL NOT NULL,
      rotated_at REAL,
      revoked_at REAL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_refresh_user ON user_refresh_tokens (user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_refresh_family ON user_refresh_tokens (family_id)`,
    // Backblaze files waiting to be deleted (from deleted/replaced reels, dramas, episodes).
    // Payout receipts are never queued.
    `CREATE TABLE IF NOT EXISTS b2_delete_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      folder_type TEXT NOT NULL,
      file_url TEXT,
      file_name TEXT,
      enqueued_at REAL NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at REAL NOT NULL,
      last_error TEXT
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_b2_delete_url ON b2_delete_queue (folder_type, file_url)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_b2_delete_name ON b2_delete_queue (folder_type, file_name)`,
    `CREATE INDEX IF NOT EXISTS idx_b2_delete_due ON b2_delete_queue (next_attempt_at)`,
    // Keyset paging indexes (admin lists and the app's transaction history).
    `CREATE INDEX IF NOT EXISTS idx_users_updated ON users (updated_at DESC, user_id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_tx_created ON coin_transactions (created_at DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_tx_user_created_id ON coin_transactions (user_id, created_at DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_tx_type_created ON coin_transactions (type, created_at DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_redemptions_created ON redemption_requests (created_at DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_redemptions_status_created ON redemption_requests (status, created_at DESC, id DESC)`,
    // Claim IDs (Idempotency-Key) already used per user, with the answer given,
    // so a retried claim gets the same answer and a reused ID never pays twice.
    `CREATE TABLE IF NOT EXISTS reward_claim_keys (
      user_id TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at REAL NOT NULL,
      PRIMARY KEY (user_id, claim_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_claim_keys_created ON reward_claim_keys (created_at)`,
    // ---- v12: long videos split into parts (one reel per part, linked)
    `ALTER TABLE reels ADD COLUMN part_group TEXT`,
    `ALTER TABLE reels ADD COLUMN part_number INTEGER`,
    `ALTER TABLE reels ADD COLUMN part_count INTEGER`,
    `CREATE INDEX IF NOT EXISTS idx_reels_part_group ON reels (part_group, part_number) WHERE part_group IS NOT NULL`,
    // ---- v11: referrals
    `ALTER TABLE users ADD COLUMN referral_code TEXT`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_referral_code ON users (referral_code) WHERE referral_code IS NOT NULL`,
    `ALTER TABLE users ADD COLUMN referred_by TEXT`,
    // NULL = not referred; 'pending' | 'rewarded' | 'rejected' for the referred (new) user
    `ALTER TABLE users ADD COLUMN referral_status TEXT`,
    `ALTER TABLE users ADD COLUMN referral_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN referral_coins INTEGER NOT NULL DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS idx_users_top_referrers ON users (referral_count) WHERE referral_count > 0`,
    `CREATE TABLE IF NOT EXISTS referrals (
      referee_user_id TEXT PRIMARY KEY,
      referrer_user_id TEXT NOT NULL,
      code TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at REAL NOT NULL,
      rewarded_at REAL,
      referrer_coins INTEGER NOT NULL DEFAULT 0,
      referee_coins INTEGER NOT NULL DEFAULT 0,
      note TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals (referrer_user_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_referrals_status ON referrals (status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_referrals_created ON referrals (created_at, referee_user_id)`,
    // ---- v10: console settings kept in the database (session-signing secret)
    `CREATE TABLE IF NOT EXISTS admin_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at REAL NOT NULL
    )`,
    // ---- v9: moderators, reel ownership & review, activity log
    `CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'moderator',
      disabled INTEGER NOT NULL DEFAULT 0,
      session_version INTEGER NOT NULL DEFAULT 0,
      created_at REAL NOT NULL,
      updated_at REAL NOT NULL,
      last_login_at REAL
    )`,
    // ---- v13: lead moderators
    `ALTER TABLE admin_users ADD COLUMN is_lead INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE reels ADD COLUMN created_by_id TEXT`,
    `ALTER TABLE reels ADD COLUMN created_by_name TEXT`,
    `ALTER TABLE reels ADD COLUMN updated_by_name TEXT`,
    // NULL = normal (admin-managed / approved); 'draft' | 'pending' | 'rejected' for moderator reels
    `ALTER TABLE reels ADD COLUMN review_status TEXT`,
    `ALTER TABLE reels ADD COLUMN review_note TEXT`,
    `ALTER TABLE reels ADD COLUMN first_published_at REAL`,
    // Edits a moderator made to a live reel, waiting for approval (the live row is unchanged).
    `ALTER TABLE reels ADD COLUMN pending_changes_json TEXT`,
    `ALTER TABLE reels ADD COLUMN pending_by_name TEXT`,
    `ALTER TABLE reels ADD COLUMN pending_at REAL`,
    `UPDATE reels SET first_published_at = COALESCE(updated_at, created_at) WHERE is_published = 1 AND first_published_at IS NULL`,
    `CREATE INDEX IF NOT EXISTS idx_reels_review ON reels (review_status)`,
    `CREATE INDEX IF NOT EXISTS idx_reels_owner ON reels (created_by_id, reel_id DESC)`,
    `CREATE TABLE IF NOT EXISTS admin_activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      summary TEXT NOT NULL,
      details_json TEXT,
      created_at REAL NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_activity_created ON admin_activity (created_at DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_activity_actor ON admin_activity (actor_id, created_at DESC, id DESC)`,
    // One row per (user, drama, episode) reward; the primary key makes double-claims impossible.
    // Per-user, per-day reward counters (day = server-side date in APP_TIMEZONE).
    `CREATE TABLE IF NOT EXISTS user_daily_reward_counts (
      user_id TEXT NOT NULL,
      day TEXT NOT NULL,
      kind TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      last_at REAL NOT NULL,
      PRIMARY KEY (user_id, day, kind)
    )`,
    // One reward per (user, reel).
    `CREATE TABLE IF NOT EXISTS user_reel_rewards (
      user_id TEXT NOT NULL,
      reel_id INTEGER NOT NULL,
      created_at REAL NOT NULL,
      PRIMARY KEY (user_id, reel_id)
    )`,
    // Chunked admin uploads: session state lives in the DB (not on local disk),
    // so any server instance can receive any chunk.
    `CREATE TABLE IF NOT EXISTS upload_sessions (
      session_id TEXT PRIMARY KEY,
      file_name TEXT NOT NULL,
      folder_type TEXT NOT NULL,
      target_name TEXT NOT NULL,
      b2_file_name TEXT NOT NULL,
      b2_file_id TEXT,
      mime_type TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      total_chunks INTEGER NOT NULL,
      chunk_size INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'uploading',
      created_at REAL NOT NULL
    )`,
    // ---- v14: B2 names keep the original file name (claimed per upload); drama owners & folders
    `CREATE INDEX IF NOT EXISTS idx_upload_sessions_name ON upload_sessions (b2_file_name)`,
    `ALTER TABLE dramas ADD COLUMN created_by_id TEXT`,
    `ALTER TABLE dramas ADD COLUMN created_by_name TEXT`,
    // This drama's own folder in the bucket ("<id>-<title-slug>"), fixed once set.
    `ALTER TABLE dramas ADD COLUMN storage_folder TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_dramas_owner ON dramas (created_by_id, drama_id DESC)`,
    `CREATE TABLE IF NOT EXISTS upload_session_parts (
      session_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      sha1 TEXT NOT NULL,
      PRIMARY KEY (session_id, chunk_index)
    )`,
    `CREATE TABLE IF NOT EXISTS user_episode_rewards (
      user_id TEXT NOT NULL,
      drama_id INTEGER NOT NULL,
      ep INTEGER NOT NULL,
      created_at REAL NOT NULL,
      PRIMARY KEY (user_id, drama_id, ep)
    )`,
    // v16: one like per user per reel (so likes can't be repeated and the app can show "liked").
    `CREATE TABLE IF NOT EXISTS user_reel_likes (
      user_id TEXT NOT NULL,
      reel_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, reel_id)
    ) WITHOUT ROWID`,
    // v16: fixed-window counters shared by every server instance (e.g. new accounts per IP).
    `CREATE TABLE IF NOT EXISTS rate_limits (
      bucket TEXT NOT NULL,
      window_start INTEGER NOT NULL,
      hits INTEGER NOT NULL,
      PRIMARY KEY (bucket, window_start)
    ) WITHOUT ROWID`,
    // v17: account deletion requested by the user; deleted for good after deletion_due_at.
    `ALTER TABLE users ADD COLUMN deletion_requested_at INTEGER`,
    `ALTER TABLE users ADD COLUMN deletion_due_at INTEGER`,
    `CREATE INDEX IF NOT EXISTS idx_users_deletion_due ON users (deletion_due_at) WHERE deletion_due_at IS NOT NULL`,
    // v18: tag lookup for GET /api/dramas?tag=. dramas.tags_json stays the source of truth;
    // drama_tags is an index of it (lower-cased, trimmed), kept in sync by the triggers below
    // so every write path (create, edit, delete, migrations) updates it.
    `CREATE TABLE IF NOT EXISTS drama_tags (
      tag TEXT NOT NULL,
      drama_id INTEGER NOT NULL,
      PRIMARY KEY (tag, drama_id)
    ) WITHOUT ROWID`,
    `CREATE TRIGGER IF NOT EXISTS trg_dramas_tags_insert AFTER INSERT ON dramas BEGIN
        INSERT OR IGNORE INTO drama_tags (tag, drama_id)
        SELECT lower(trim(CAST(j.value AS TEXT))), NEW.drama_id FROM json_each(CASE WHEN json_valid(NEW.tags_json) AND json_type(NEW.tags_json) = 'array' THEN NEW.tags_json ELSE '[]' END) AS j
        WHERE j.value IS NOT NULL AND trim(CAST(j.value AS TEXT)) <> '';
      END`,
    `CREATE TRIGGER IF NOT EXISTS trg_dramas_tags_update AFTER UPDATE OF tags_json ON dramas BEGIN
        DELETE FROM drama_tags WHERE drama_id = OLD.drama_id;
        INSERT OR IGNORE INTO drama_tags (tag, drama_id)
        SELECT lower(trim(CAST(j.value AS TEXT))), NEW.drama_id FROM json_each(CASE WHEN json_valid(NEW.tags_json) AND json_type(NEW.tags_json) = 'array' THEN NEW.tags_json ELSE '[]' END) AS j
        WHERE j.value IS NOT NULL AND trim(CAST(j.value AS TEXT)) <> '';
      END`,
    `CREATE TRIGGER IF NOT EXISTS trg_dramas_tags_delete AFTER DELETE ON dramas BEGIN
        DELETE FROM drama_tags WHERE drama_id = OLD.drama_id;
      END`,
    // Fill it for dramas that already exist.
    `INSERT OR IGNORE INTO drama_tags (tag, drama_id)
        SELECT lower(trim(CAST(j.value AS TEXT))), d.drama_id FROM dramas AS d, json_each(CASE WHEN json_valid(d.tags_json) AND json_type(d.tags_json) = 'array' THEN d.tags_json ELSE '[]' END) AS j
        WHERE j.value IS NOT NULL AND trim(CAST(j.value AS TEXT)) <> ''`,
    // v19: track uploader on episodes for moderator upload stats.
    `ALTER TABLE episodes ADD COLUMN created_by_id TEXT`,
    `ALTER TABLE episodes ADD COLUMN created_by_name TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_episodes_owner ON episodes (created_by_id, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_reels_created_at ON reels (created_at)`,
    // v20: drama & episode view/like counters and per-user like tracking.
    `ALTER TABLE episodes ADD COLUMN view_count INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE episodes ADD COLUMN like_count INTEGER NOT NULL DEFAULT 0`,
    `CREATE TABLE IF NOT EXISTS user_drama_likes (
      user_id TEXT NOT NULL,
      drama_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, drama_id)
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS user_episode_likes (
      user_id TEXT NOT NULL,
      drama_id INTEGER NOT NULL,
      ep INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, drama_id, ep)
    ) WITHOUT ROWID`,
    // v21: normalize any existing decimal duration_seconds to integer seconds.
    `UPDATE reels SET duration_seconds = CAST(ROUND(duration_seconds) AS INTEGER) WHERE duration_seconds IS NOT NULL AND duration_seconds != CAST(ROUND(duration_seconds) AS INTEGER)`,
    `UPDATE episodes SET duration_seconds = CAST(ROUND(duration_seconds) AS INTEGER) WHERE duration_seconds IS NOT NULL AND duration_seconds != CAST(ROUND(duration_seconds) AS INTEGER)`,
    // v22: separate referral qualification from the new user's per-referral payout.
    `ALTER TABLE referrals ADD COLUMN qualified_at REAL`,
    `CREATE TABLE IF NOT EXISTS referral_milestone_awards (
      user_id TEXT NOT NULL,
      milestone_id TEXT NOT NULL,
      referral_count INTEGER NOT NULL,
      coins INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('awarded', 'historical')),
      qualified_referral_count INTEGER NOT NULL,
      awarded_at REAL,
      granted_by TEXT,
      note TEXT,
      created_at REAL NOT NULL,
      PRIMARY KEY (user_id, milestone_id)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS idx_referral_milestone_awards_status ON referral_milestone_awards (status, created_at)`,
    `UPDATE referrals SET qualified_at = rewarded_at WHERE status = 'rewarded' AND qualified_at IS NULL`,
    `INSERT OR IGNORE INTO referral_milestone_awards
      (user_id, milestone_id, referral_count, coins, status, qualified_referral_count, created_at)
      SELECT user_id, 'referrals-100', 100, 0, 'historical', referral_count, CAST(strftime('%s','now') AS INTEGER) * 1000
      FROM users WHERE referral_count >= 100`,
    `INSERT OR IGNORE INTO referral_milestone_awards
      (user_id, milestone_id, referral_count, coins, status, qualified_referral_count, created_at)
      SELECT user_id, 'referrals-200', 200, 0, 'historical', referral_count, CAST(strftime('%s','now') AS INTEGER) * 1000
      FROM users WHERE referral_count >= 200`,
    // v23: one counted view per viewer per item per window (see countViewOnce). viewer_key is a hash.
    `CREATE TABLE IF NOT EXISTS view_dedupe (
      viewer_key TEXT NOT NULL,
      item TEXT NOT NULL,
      last_counted_at INTEGER NOT NULL,
      PRIMARY KEY (viewer_key, item)
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS idx_view_dedupe_time ON view_dedupe (last_counted_at)`,
    // v24: community video uploads (see lib/userUploads.ts). Creators opt in; admins review every upload.
    `CREATE TABLE IF NOT EXISTS creator_profiles (
      user_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      opted_in INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'banned')),
      suspended_until INTEGER,
      strikes INTEGER NOT NULL DEFAULT 0,
      age_confirmed_at INTEGER NOT NULL,
      guidelines_version TEXT NOT NULL,
      guidelines_accepted_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS user_uploads (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL CHECK (status IN ('uploading', 'pending_review', 'approved', 'rejected', 'removed', 'withdrawn')),
      video_file TEXT NOT NULL,
      thumb_file TEXT,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      mime_type TEXT NOT NULL,
      reel_id INTEGER,
      reason TEXT,
      note TEXT,
      reviewed_by TEXT,
      reviewed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS idx_user_uploads_status ON user_uploads (status, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_user_uploads_user ON user_uploads (user_id, created_at)`,
    `CREATE TABLE IF NOT EXISTS content_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reporter_id TEXT NOT NULL,
      reel_id INTEGER NOT NULL,
      uploader_user_id TEXT,
      reason TEXT NOT NULL,
      note TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'actioned')),
      handled_by TEXT,
      handled_at INTEGER,
      created_at INTEGER NOT NULL,
      UNIQUE (reporter_id, reel_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_content_reports_status ON content_reports (status, reel_id)`,
    `CREATE TABLE IF NOT EXISTS user_blocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      blocker_id TEXT NOT NULL,
      blocked_user_id TEXT NOT NULL,
      blocked_name TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (blocker_id, blocked_user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS user_hidden_reels (
      user_id TEXT NOT NULL,
      reel_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, reel_id)
    ) WITHOUT ROWID`,
    `ALTER TABLE reels ADD COLUMN uploader_user_id TEXT`,
    `ALTER TABLE reels ADD COLUMN user_upload_id TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_reels_uploader ON reels (uploader_user_id)`,
    // v25: creator rewards, paid once when a community upload is published (see payCreatorUploadReward).
    `ALTER TABLE user_uploads ADD COLUMN reward_coins INTEGER`,
    `ALTER TABLE user_uploads ADD COLUMN reward_seconds INTEGER`,
    `ALTER TABLE user_uploads ADD COLUMN reward_day TEXT`,
    `ALTER TABLE user_uploads ADD COLUMN rewarded_at INTEGER`,
    `ALTER TABLE user_uploads ADD COLUMN reward_note TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_user_uploads_rewarded ON user_uploads (rewarded_at)`,
    `CREATE INDEX IF NOT EXISTS idx_user_uploads_reward_day ON user_uploads (user_id, reward_day)`,
    // v26: the thumbnail's declared size, signed into its upload link (see lib/userUploadStorage.ts).
    `ALTER TABLE user_uploads ADD COLUMN thumb_size_bytes INTEGER`,
    `CREATE INDEX IF NOT EXISTS idx_redemptions_account_number ON redemption_requests (account_number)`,
  ];

  for (const sql of statements) {
    try {
      await db.run(sql);
    } catch (err) {
      // Indexes/tables/columns may already exist; ignore duplicate errors but surface others.
      const message = err instanceof Error ? err.message : String(err);
      if (!/already exists|duplicate/i.test(message)) {
        throw err;
      }
    }
  }

  await migrateDramaTablesV15(db);

  await db.run(
    `INSERT INTO schema_meta (key, value) VALUES ('version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [String(SCHEMA_VERSION)]
  );
}

/** Milliseconds since 1970 for a date stored as text ("2026-05-01 10:00:00") or a number; now when unknown. */
const TO_MS = (col: string) =>
  `CASE WHEN typeof(${col}) IN ('integer','real') THEN CAST(${col} AS INTEGER)
        WHEN typeof(${col}) = 'text' AND ${col} GLOB '[0-9]*' AND ${col} NOT GLOB '*[^0-9.]*' THEN CAST(${col} AS INTEGER)
        WHEN typeof(${col}) = 'text' AND strftime('%s', ${col}) IS NOT NULL THEN CAST(strftime('%s', ${col}) AS INTEGER) * 1000
        ELSE (CAST(strftime('%s','now') AS INTEGER) * 1000) END`;

async function tableColumns(db: QueryApi, table: string): Promise<Set<string>> {
  const rows = (await db.all(`SELECT name FROM pragma_table_info('${table}')`)) as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

/**
 * v15, once per existing database: dramas and episodes hold only your own
 * content (uploaded from the console), no scraped data.
 * - dramas is cleaned up IN PLACE (reels reference it by foreign key, so it is
 *   never renamed or dropped): rows with no creator (scraped) are copied to
 *   dramas_scraped and removed, the scraping columns are dropped, dates become
 *   milliseconds. Its ID sequence carries on, so new IDs never reuse old ones
 *   (episode rewards and coin history refer to drama IDs).
 * - episodes is rebuilt: the old table is kept as episodes_scraped (nothing
 *   references it), the new one is keyed on (drama_id, ep) and gets title,
 *   thumbnail and duration. Episodes of the dramas that remain are moved across.
 * - reels whose drama no longer exists are unlinked (the reels stay).
 * Everything runs in one all-or-nothing batch.
 */
async function migrateDramaTablesV15(db: DbApi): Promise<void> {
  await switchToOwnDramaTables(db);
  // Two dramas never share a bucket folder (fresh and upgraded databases alike).
  try {
    await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_dramas_folder ON dramas (storage_folder) WHERE storage_folder IS NOT NULL`);
  } catch (err) {
    console.error("Schema v15: couldn't add the unique folder index (two dramas share a folder?):", err);
  }
}

async function switchToOwnDramaTables(db: DbApi): Promise<void> {
  const epCols = await tableColumns(db, "episodes");
  if (!epCols.has("id") && !epCols.has("source")) return; // already new (or a fresh database)
  const dramaCols = await tableColumns(db, "dramas");
  const now = Date.now();

  const steps: { sql: string; args?: InValue[] }[] = [
    // Scraped dramas (no creator) → archive, then out of the app's way.
    { sql: `CREATE TABLE IF NOT EXISTS dramas_scraped AS SELECT * FROM dramas WHERE 0` },
    { sql: `INSERT INTO dramas_scraped SELECT * FROM dramas WHERE created_by_id IS NULL` },
    // Highest drama ID ever used (rows, rewards, the ID sequence): new dramas start above it.
    {
      sql: `INSERT INTO admin_config (key, value, updated_at)
            SELECT 'drama_id_floor', CAST(MAX(
              COALESCE((SELECT MAX(drama_id) FROM dramas), 0),
              COALESCE((SELECT MAX(drama_id) FROM user_episode_rewards), 0),
              COALESCE((SELECT MAX(drama_id) FROM episodes), 0),
              COALESCE((SELECT MAX(drama_id) FROM reels), 0),
              COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'dramas'), 0)
            ) AS TEXT), ?
            WHERE 1
            ON CONFLICT(key) DO UPDATE SET value = CAST(MAX(CAST(admin_config.value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)`,
      args: [now],
    },
    {
      sql: `UPDATE reels SET drama_id = NULL, episode_number = NULL
            WHERE drama_id IS NOT NULL
              AND drama_id NOT IN (SELECT drama_id FROM dramas WHERE created_by_id IS NOT NULL)`,
    },
    { sql: `DELETE FROM dramas WHERE created_by_id IS NULL` },
  ];
  for (const col of ["raw_json", "fetched_at"]) {
    if (dramaCols.has(col)) steps.push({ sql: `ALTER TABLE dramas DROP COLUMN ${col}` });
  }
  steps.push(
    { sql: `UPDATE dramas SET created_at = ${TO_MS("created_at")}, updated_at = ${TO_MS("updated_at")}` },
    { sql: `UPDATE dramas SET title = 'Untitled' WHERE title IS NULL OR trim(title) = ''` },
    // Episodes: keep the old table as an archive, build the new one.
    { sql: `ALTER TABLE episodes RENAME TO episodes_scraped` },
    { sql: `DROP INDEX IF EXISTS idx_episodes_published` },
    { sql: `CREATE TABLE episodes (
      drama_id INTEGER NOT NULL,
      ep INTEGER NOT NULL,
      title TEXT,
      url TEXT NOT NULL,
      url_b2 TEXT,
      thumbnail_url TEXT,
      duration_seconds INTEGER,
      is_published INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
      updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
      PRIMARY KEY (drama_id, ep)
    ) WITHOUT ROWID` },
    {
      sql: `INSERT INTO episodes (drama_id, ep, url, url_b2, is_published, created_at, updated_at)
            SELECT e.drama_id, e.ep, e.url, ${epCols.has("url_b2") ? "e.url_b2" : "NULL"}, COALESCE(e.is_published, 1), ?, ?
            FROM episodes_scraped e
            WHERE e.drama_id IN (SELECT drama_id FROM dramas) AND e.url IS NOT NULL AND e.url <> ''
            ON CONFLICT(drama_id, ep) DO NOTHING`,
      args: [now, now],
    },
    {
      sql: `UPDATE dramas SET
              episode_count = (SELECT COUNT(*) FROM episodes e WHERE e.drama_id = dramas.drama_id),
              latest_episode_label = (SELECT 'EP ' || MAX(ep) FROM episodes e WHERE e.drama_id = dramas.drama_id)`,
    }
  );

  try {
    await db.batch(steps, "write");
    console.log("Schema v15: dramas cleaned up, episodes rebuilt (old rows kept in dramas_scraped / episodes_scraped).");
  } catch (err) {
    // Another server instance may have just done it: fine if the new table is there now.
    const after = await tableColumns(db, "episodes");
    if (after.has("id") || after.has("source")) throw err;
  }
}

function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? (parsed as unknown[]).map((item) => String(item).trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function mapDramaCard(row: DramaListRow): DramaCard {
  return {
    dramaId: row.drama_id,
    slug: row.slug,
    title: row.title,
    cover: row.cover,
    playCount: row.play_count ?? 0,
    episodeCount: row.episode_count ?? 0,
    latestEpisodeLabel: row.latest_episode_label,
    isPublished: Boolean(row.is_published),
    createdById: row.created_by_id ?? null,
    createdByName: row.created_by_name ?? null,
    // Same parsing as the detail endpoint. Always an array when the query selected tags_json.
    ...(row.tags_json !== undefined ? { tags: parseTags(row.tags_json) } : {}),
  };
}

function mapReelItem(row: ReelRow): ReelItem {
  return {
    reelId: row.reel_id,
    title: row.title,
    synopsis: row.synopsis,
    videoUrl: row.video_url,
    thumbnailUrl: row.thumbnail_url,
    durationSeconds: row.duration_seconds ? Math.round(row.duration_seconds) : 0,
    dramaId: row.drama_id,
    dramaTitle: row.drama_title || null,
    episodeNumber: row.episode_number,
    tags: parseTags(row.tags_json),
    viewCount: row.view_count || 0,
    likeCount: row.like_count || 0,
    isPublished: Boolean(row.is_published),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.part_group
      ? { part: { group: row.part_group, number: row.part_number ?? 1, count: row.part_count ?? 1 } }
      : {}),
    ...(row.community_uploader_id
      ? {
          creator: {
            name: row.community_creator_name || "Creator",
            community: true as const,
            // Stable per creator, never the user id: lets the app drop a blocked creator's videos at once.
            key: crypto.createHash("sha256").update(`creator:${row.community_uploader_id}`).digest("base64url").slice(0, 16),
          },
        }
      : {}),
  };
}

function parseReelChanges(raw: string | null | undefined): ReelChanges | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? (v as ReelChanges) : null;
  } catch {
    return null;
  }
}

function mapAdminReelItem(row: ReelRow): AdminReelItem {
  const status = row.review_status;
  return {
    ...mapReelItem(row),
    createdById: row.created_by_id ?? null,
    createdByName: row.created_by_name ?? null,
    updatedByName: row.updated_by_name ?? null,
    reviewStatus: status === "draft" || status === "pending" || status === "rejected" ? status : null,
    reviewNote: row.review_note ?? null,
    firstPublishedAt: row.first_published_at ?? null,
    pendingChanges: parseReelChanges(row.pending_changes_json),
    pendingByName: row.pending_by_name ?? null,
    pendingAt: row.pending_at ?? null,
  };
}

function mapRedemptionRequest(row: RedemptionRow): RedemptionRequest {
  return {
    id: row.id,
    userId: row.user_id,
    coinsAmount: row.coins_amount,
    exchangeRate: row.exchange_rate,
    pkrAmount: row.pkr_amount,
    paymentMethod: row.payment_method,
    accountTitle: row.account_title,
    accountNumber: row.account_number,
    bankName: row.bank_name,
    status: row.status as RedemptionStatus,
    transactionRef: row.transaction_ref,
    receiptUrl: row.receipt_url,
    adminNotes: row.admin_notes,
    createdAt: row.created_at,
    processedAt: row.processed_at,
  };
}

// ==========================================
// SYSTEM SETTINGS
// ==========================================

// Settings are read on almost every request; cache them briefly per process.
const SETTINGS_TTL_MS = 30_000;
let settingsCache: { value: SystemSettings; expiresAt: number } | null = null;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export async function getSystemSettings(): Promise<SystemSettings> {
  if (settingsCache && settingsCache.expiresAt > Date.now()) {
    return settingsCache.value;
  }
  const value = await loadSystemSettings();
  settingsCache = { value, expiresAt: Date.now() + SETTINGS_TTL_MS };
  return value;
}

function parseUrlList(raw: string | undefined): string[] {
  try {
    const list = JSON.parse(raw || "[]");
    return Array.isArray(list) ? list.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

async function loadSystemSettings(): Promise<SystemSettings> {
  const db = await getDb();
  const rows = await db.all(
    "SELECT key, value FROM system_settings"
  ) as { key: string; value: string }[];
  const map = new Map<string, string>();
  for (const r of rows) {
    map.set(r.key, r.value);
  }

  return {
    coinToPkrRate: parseFloat(map.get("coin_to_pkr_rate") || "0.10"),
    minRedeemCoins: parseInt(map.get("min_redeem_coins") || "500", 10),
    maxAdRewardsPerDay: parsePositiveInt(map.get("max_ad_rewards_per_day"), 10),
    adRewardCooldownSeconds: parsePositiveInt(map.get("ad_reward_cooldown_seconds"), 30),
    maxReelRewardsPerDay: parsePositiveInt(map.get("max_reel_rewards_per_day"), 20),
    s3Endpoint: map.get("s3_endpoint") || "",
    s3Bucket: map.get("s3_bucket") || "",
    s3AccessKey: map.get("s3_access_key") || "",
    s3SecretKey: map.get("s3_secret_key") || "",
    s3PublicUrl: map.get("s3_public_url") || "",

    // Multi-account B2 config (per-folder overrides)
    b2DramasKeyId: map.get("b2_dramas_key_id") || undefined,
    b2DramasAppKey: map.get("b2_dramas_app_key") || undefined,
    b2DramasBucketId: map.get("b2_dramas_bucket_id") || undefined,
    b2DramasPublicUrl: map.get("b2_dramas_public_url") || undefined,
    b2ReelsKeyId: map.get("b2_reels_key_id") || undefined,
    b2ReelsAppKey: map.get("b2_reels_app_key") || undefined,
    b2ReelsBucketId: map.get("b2_reels_bucket_id") || undefined,
    b2ReelsPublicUrl: map.get("b2_reels_public_url") || undefined,
    b2PayoutsKeyId: map.get("b2_payouts_key_id") || undefined,
    b2PayoutsAppKey: map.get("b2_payouts_app_key") || undefined,
    b2PayoutsBucketId: map.get("b2_payouts_bucket_id") || undefined,
    b2PayoutsPublicUrl: map.get("b2_payouts_public_url") || undefined,
    pastPublicUrls: parseUrlList(map.get("past_public_urls")),
  };
}

// ------------------------------------------------------------------
// Reward amounts (admin → Rewards). One JSON document in admin_config,
// cached per process like the settings, so rewards cost no extra reads.

const REWARD_CONFIG_KEY = "reward_config";
let rewardConfigCache: { value: RewardConfig; expiresAt: number } | null = null;

export async function getRewardConfig(): Promise<RewardConfig> {
  if (rewardConfigCache && rewardConfigCache.expiresAt > Date.now()) return rewardConfigCache.value;
  const value = await loadRewardConfig();
  rewardConfigCache = { value, expiresAt: Date.now() + SETTINGS_TTL_MS };
  return value;
}

/** The last loaded config (or the defaults), without waiting. For code inside transactions. */
function currentRewardConfig(): RewardConfig {
  return rewardConfigCache?.value ?? DEFAULT_REWARD_CONFIG;
}

async function loadRewardConfig(): Promise<RewardConfig> {
  const stored = await getAdminConfig(REWARD_CONFIG_KEY);
  if (stored) {
    try {
      const parsed = parseRewardConfig(JSON.parse(stored));
      if (parsed.ok) return parsed.config;
      console.error("Stored reward config is invalid; using defaults:", parsed.errors);
    } catch (err) {
      console.error("Stored reward config is unreadable; using defaults:", err);
    }
    return DEFAULT_REWARD_CONFIG;
  }
  // Not edited yet: today's amounts, with the daily limits from the older settings.
  const s = await getSystemSettings();
  return {
    ...DEFAULT_REWARD_CONFIG,
    ad: { ...DEFAULT_REWARD_CONFIG.ad, maxPerDay: s.maxAdRewardsPerDay, cooldownSeconds: s.adRewardCooldownSeconds },
    reel: { ...DEFAULT_REWARD_CONFIG.reel, maxPerDay: s.maxReelRewardsPerDay },
  };
}

// ------------------------------------------------------------------
// Creator rewards and upload limits (admin → Creator Rewards). Own JSON
// document, so saving the user reward settings never touches it.

const CREATOR_REWARD_CONFIG_KEY = "creator_reward_config";
let creatorRewardConfigCache: { value: CreatorRewardConfig; expiresAt: number } | null = null;

export async function getCreatorRewardConfig(): Promise<CreatorRewardConfig> {
  if (creatorRewardConfigCache && creatorRewardConfigCache.expiresAt > Date.now()) return creatorRewardConfigCache.value;
  let value = DEFAULT_CREATOR_REWARD_CONFIG;
  const stored = await getAdminConfig(CREATOR_REWARD_CONFIG_KEY);
  if (stored) {
    try {
      const parsed = parseCreatorRewardConfig(JSON.parse(stored));
      if (parsed.ok) value = parsed.config;
      else console.error("Stored creator reward config is invalid; using defaults:", parsed.errors);
    } catch (err) {
      console.error("Stored creator reward config is unreadable; using defaults:", err);
    }
  }
  creatorRewardConfigCache = { value, expiresAt: Date.now() + SETTINGS_TTL_MS };
  return value;
}

/** Saves a validated config; returns the previous one (for the activity log). */
export async function saveCreatorRewardConfig(config: CreatorRewardConfig): Promise<CreatorRewardConfig> {
  creatorRewardConfigCache = null;
  const previous = await getCreatorRewardConfig().catch(() => DEFAULT_CREATOR_REWARD_CONFIG);
  await setAdminConfig(CREATOR_REWARD_CONFIG_KEY, JSON.stringify(config));
  creatorRewardConfigCache = { value: config, expiresAt: Date.now() + SETTINGS_TTL_MS };
  return previous;
}

/**
 * Pays a creator for a published upload, once (a second call returns null).
 * `coins` is the tier amount; the per-creator daily limit (0 = none) can lower
 * it, down to 0. The payment is recorded on the upload either way.
 */
export async function payCreatorUploadReward(input: {
  uploadId: string;
  userId: string;
  title: string;
  seconds: number;
  coins: number;
  maxCoinsPerDay: number;
  lengthVerified: boolean;
}): Promise<{ coins: number; note: string | null } | null> {
  const db = await getDb();
  const now = Date.now();
  const today = getTodayIso();
  return db.tx(async (tx) => {
    let pay = Math.max(0, input.coins);
    const notes: string[] = [];
    if (pay > 0 && input.maxCoinsPerDay > 0) {
      const sum = (await tx.get(
        "SELECT COALESCE(SUM(reward_coins), 0) AS n FROM user_uploads WHERE user_id = ? AND reward_day = ?",
        [input.userId, today]
      )) as { n: number };
      const left = Math.max(0, input.maxCoinsPerDay - Number(sum.n));
      if (left < pay) {
        pay = left;
        notes.push("daily limit reached");
      }
    }
    if (!input.lengthVerified) notes.push("length from the app (file not measured)");
    const note = notes.length ? notes.join("; ") : null;

    const marked = await tx.run(
      `UPDATE user_uploads SET reward_coins = ?, reward_seconds = ?, reward_day = ?, rewarded_at = ?, reward_note = ?
       WHERE id = ? AND user_id = ? AND rewarded_at IS NULL`,
      [pay, input.seconds, today, now, note, input.uploadId, input.userId]
    );
    if (marked.changes !== 1) return null;
    if (pay > 0) {
      await creditCoins(
        tx,
        input.userId,
        pay,
        "CREATOR_UPLOAD",
        `Creator reward: your video "${input.title}" was published (${input.seconds}s)`,
        now
      );
    }
    return { coins: pay, note };
  });
}

export type CreatorRewardPayment = {
  uploadId: string;
  userId: string;
  creatorName: string | null;
  title: string;
  seconds: number;
  coins: number;
  note: string | null;
  reelId: number | null;
  paidAt: number;
};

/** Admin → Creator Rewards: recent payments and totals (today / this month, app timezone). */
export async function listCreatorRewardPayments(limit = 50): Promise<{
  items: CreatorRewardPayment[];
  today: { coins: number; videos: number };
  month: { coins: number; videos: number };
}> {
  const db = await getDb();
  const today = getTodayIso();
  const [rows, totals] = await db.batch(
    [
      {
        sql: `SELECT u.id, u.user_id, p.display_name, u.title, u.reward_seconds, u.reward_coins, u.reward_note, u.reel_id, u.rewarded_at
              FROM user_uploads u LEFT JOIN creator_profiles p ON p.user_id = u.user_id
              WHERE u.rewarded_at IS NOT NULL ORDER BY u.rewarded_at DESC LIMIT ?`,
        args: [Math.min(Math.max(1, limit), 200)],
      },
      {
        sql: `SELECT
                COALESCE(SUM(CASE WHEN reward_day = ? THEN reward_coins END), 0) AS today_coins,
                COALESCE(SUM(CASE WHEN reward_day = ? THEN 1 END), 0) AS today_videos,
                COALESCE(SUM(reward_coins), 0) AS month_coins,
                COUNT(*) AS month_videos
              FROM user_uploads WHERE reward_day >= ? AND reward_day <= ?`,
        args: [today, today, `${today.slice(0, 7)}-01`, today],
      },
    ],
    "read"
  );
  const t = totals[0] as { today_coins: number; today_videos: number; month_coins: number; month_videos: number };
  return {
    items: (rows as Record<string, unknown>[]).map((r) => ({
      uploadId: String(r.id),
      userId: String(r.user_id),
      creatorName: (r.display_name as string | null) ?? null,
      title: String(r.title),
      seconds: Number(r.reward_seconds ?? 0),
      coins: Number(r.reward_coins ?? 0),
      note: (r.reward_note as string | null) ?? null,
      reelId: r.reel_id === null || r.reel_id === undefined ? null : Number(r.reel_id),
      paidAt: Number(r.rewarded_at),
    })),
    today: { coins: Number(t.today_coins), videos: Number(t.today_videos) },
    month: { coins: Number(t.month_coins), videos: Number(t.month_videos) },
  };
}

export async function saveRewardConfig(config: RewardConfig): Promise<RewardConfig> {
  const db = await getDb();
  const now = Date.now();
  await db.tx(async (tx) => {
    const stored = (await tx.get("SELECT value FROM admin_config WHERE key = ?", [REWARD_CONFIG_KEY])) as
      | { value: string }
      | undefined;
    let previous = DEFAULT_REWARD_CONFIG;
    if (stored) {
      try {
        const parsed = parseRewardConfig(JSON.parse(stored.value));
        if (parsed.ok) previous = parsed.config;
      } catch {
        previous = DEFAULT_REWARD_CONFIG;
      }
    }

    const previousById = new Map(previous.referral.milestones.map((milestone) => [milestone.id, milestone]));
    for (const milestone of config.referral.milestones) {
      const old = previousById.get(milestone.id);
      if (old && old.referralCount !== milestone.referralCount) {
        const existing = await tx.get(
          "SELECT 1 AS found FROM referral_milestone_awards WHERE milestone_id = ? LIMIT 1",
          [milestone.id]
        );
        if (existing) throw new ReferralMilestoneThresholdLockedError();
      }

      if (!old || old.referralCount !== milestone.referralCount) {
        await tx.run(
          `INSERT OR IGNORE INTO referral_milestone_awards
            (user_id, milestone_id, referral_count, coins, status, qualified_referral_count, created_at)
           SELECT user_id, ?, ?, 0, 'historical', referral_count, ?
           FROM users
           WHERE referral_count >= ?`,
          [milestone.id, milestone.referralCount, now, milestone.referralCount]
        );
      }
    }

    await tx.run(
      `INSERT INTO admin_config (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [REWARD_CONFIG_KEY, JSON.stringify(config), now]
    );
  });
  rewardConfigCache = null;
  return getRewardConfig();
}

export class ReferralMilestoneThresholdLockedError extends Error {
  constructor() {
    super("A milestone threshold cannot be changed after it has an award or historical record. Remove it and add a new milestone instead.");
  }
}

export async function updateSystemSettings(updates: Partial<SystemSettings>): Promise<SystemSettings> {
  const db = await getDb();
  const now = Date.now();

  const fieldMap: Record<string, string | number | undefined> = {
    coin_to_pkr_rate: updates.coinToPkrRate !== undefined ? String(updates.coinToPkrRate) : undefined,
    min_redeem_coins: updates.minRedeemCoins !== undefined ? String(updates.minRedeemCoins) : undefined,
    max_ad_rewards_per_day:
      updates.maxAdRewardsPerDay !== undefined && Number.isFinite(updates.maxAdRewardsPerDay)
        ? String(Math.max(0, Math.floor(updates.maxAdRewardsPerDay)))
        : undefined,
    ad_reward_cooldown_seconds:
      updates.adRewardCooldownSeconds !== undefined && Number.isFinite(updates.adRewardCooldownSeconds)
        ? String(Math.max(0, Math.floor(updates.adRewardCooldownSeconds)))
        : undefined,
    max_reel_rewards_per_day:
      updates.maxReelRewardsPerDay !== undefined && Number.isFinite(updates.maxReelRewardsPerDay)
        ? String(Math.max(0, Math.floor(updates.maxReelRewardsPerDay)))
        : undefined,
    s3_endpoint: updates.s3Endpoint !== undefined ? updates.s3Endpoint.trim() : undefined,
    s3_bucket: updates.s3Bucket !== undefined ? updates.s3Bucket.trim() : undefined,
    s3_access_key: updates.s3AccessKey !== undefined ? updates.s3AccessKey.trim() : undefined,
    s3_secret_key: updates.s3SecretKey !== undefined ? updates.s3SecretKey.trim() : undefined,
    s3_public_url: updates.s3PublicUrl !== undefined ? updates.s3PublicUrl.trim() : undefined,

    b2_dramas_key_id: updates.b2DramasKeyId !== undefined ? updates.b2DramasKeyId.trim() : undefined,
    b2_dramas_app_key: updates.b2DramasAppKey !== undefined ? updates.b2DramasAppKey.trim() : undefined,
    b2_dramas_bucket_id: updates.b2DramasBucketId !== undefined ? updates.b2DramasBucketId.trim() : undefined,
    b2_dramas_public_url: updates.b2DramasPublicUrl !== undefined ? updates.b2DramasPublicUrl.trim() : undefined,
    b2_reels_key_id: updates.b2ReelsKeyId !== undefined ? updates.b2ReelsKeyId.trim() : undefined,
    b2_reels_app_key: updates.b2ReelsAppKey !== undefined ? updates.b2ReelsAppKey.trim() : undefined,
    b2_reels_bucket_id: updates.b2ReelsBucketId !== undefined ? updates.b2ReelsBucketId.trim() : undefined,
    b2_reels_public_url: updates.b2ReelsPublicUrl !== undefined ? updates.b2ReelsPublicUrl.trim() : undefined,
    b2_payouts_key_id: updates.b2PayoutsKeyId !== undefined ? updates.b2PayoutsKeyId.trim() : undefined,
    b2_payouts_app_key: updates.b2PayoutsAppKey !== undefined ? updates.b2PayoutsAppKey.trim() : undefined,
    b2_payouts_bucket_id: updates.b2PayoutsBucketId !== undefined ? updates.b2PayoutsBucketId.trim() : undefined,
    b2_payouts_public_url: updates.b2PayoutsPublicUrl !== undefined ? updates.b2PayoutsPublicUrl.trim() : undefined,
  };

  // Remember a CDN address that is being replaced: links saved with it must stay recognisable.
  const before = await loadSystemSettings();
  const past = new Set(before.pastPublicUrls);
  for (const [old, next] of [
    [before.s3PublicUrl, updates.s3PublicUrl],
    [before.b2DramasPublicUrl, updates.b2DramasPublicUrl],
    [before.b2ReelsPublicUrl, updates.b2ReelsPublicUrl],
    [before.b2PayoutsPublicUrl, updates.b2PayoutsPublicUrl],
  ]) {
    if (old && next !== undefined && next.trim() !== old) past.add(old);
  }
  if (past.size > (before.pastPublicUrls?.length ?? 0)) fieldMap.past_public_urls = JSON.stringify([...past]);

  for (const [key, val] of Object.entries(fieldMap)) {
    if (val !== undefined) {
      await db.run(
        `
        INSERT INTO system_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `,
        [key, String(val), now]
      );
    }
  }

  settingsCache = null;
  rewardConfigCache = null; // limits fall back to these settings until the reward config is saved
  return getSystemSettings();
}

// ==========================================
// PUBLIC DRAMA APIS (Strictly Published Only)
// ==========================================

export async function listDramas(options?: { cursor?: number; limit?: number; query?: string; tag?: string, }) {
  const db = await getDb();
  const limit = Math.max(1, Math.min(options?.limit ?? 24, 60));
  const cursor = options?.cursor;
  const query = options?.query?.trim();
  const tag = options?.tag?.trim();

  const columns = `d.drama_id, d.slug, d.title, d.cover, d.play_count, CASE WHEN d.episode_count > 0 THEN d.episode_count ELSE (SELECT COUNT(*) FROM reels r WHERE r.drama_id = d.drama_id AND r.is_published = 1) END AS episode_count, d.latest_episode_label,
    d.is_published, d.tags_json`;
  // With ?tag=, walk the drama_tags index (tag, drama_id) newest-first; otherwise the dramas table.
  let sql = tag
    ? `SELECT ${columns} FROM drama_tags t JOIN dramas d ON d.drama_id = t.drama_id
       WHERE t.tag = lower(?) AND d.is_published = 1`
    : `SELECT ${columns} FROM dramas d WHERE d.is_published = 1`;
    
  const params: unknown[] = tag ? [tag] : [];
  const idCol = tag ? "t.drama_id" : "d.drama_id";

  if (query) {
    sql += ` AND (d.title LIKE ? OR d.synopsis LIKE ?)`;
    params.push(`%${query}%`, `%${query}%`);
  }

  if (cursor !== undefined) {
    sql += ` AND ${idCol} < ?`;
    params.push(cursor);
  }

  sql += ` ORDER BY ${idCol} DESC LIMIT ?`;
  params.push(limit + 1);

  const rows = (await db.all(sql, params as InValue[])) as DramaListRow[];
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? String(items[items.length - 1].drama_id) : null;

  return {
    limit,
    nextCursor,
    items: items.map(mapDramaCard),
  };
}

export async function getDrama(dramaId: number, includeUnpublished = false): Promise<DramaDetail | null> {
  const db = await getDb();
  let sql = `
    SELECT drama_id, slug, title, cover, synopsis, tags_json, play_count, like_count, CASE WHEN ? = 1 THEN episode_count WHEN episode_count > 0 THEN episode_count ELSE (SELECT COUNT(*) FROM reels r WHERE r.drama_id = dramas.drama_id AND r.is_published = 1) END AS episode_count, latest_episode_label, is_published
    FROM dramas
    WHERE drama_id = ?
  `;
  if (!includeUnpublished) {
    sql += ` AND is_published = 1`;
  }

  const row = await db.get(sql, [includeUnpublished ? 1 : 0, dramaId]) as DramaDetailRow | undefined;
  if (!row) return null;

  return {
    dramaId: row.drama_id,
    slug: row.slug,
    title: row.title,
    cover: row.cover,
    synopsis: row.synopsis,
    tags: parseTags(row.tags_json),
    playCount: row.play_count ?? 0,
    likeCount: row.like_count ?? 0,
    episodeCount: row.episode_count ?? 0,
    latestEpisodeLabel: row.latest_episode_label,
    isPublished: Boolean(row.is_published),
  };
}

export async function listEpisodes(dramaId: number, includeUnpublished = false): Promise<EpisodeItem[]> {
  const db = await getDb();
  let sql = `
    SELECT ep, title, url, thumbnail_url, duration_seconds, view_count, like_count, is_published
    FROM episodes
    WHERE drama_id = ?
  `;
  if (!includeUnpublished) {
    sql += ` AND is_published = 1`;
  }
  sql += ` ORDER BY ep ASC`;

  const rows = await db.all(sql, [dramaId]) as EpisodeRow[];
  if (rows.length === 0 && !includeUnpublished) {
    return (await listFallbackReelEpisodes(dramaId)).map((r) => r.item);
  }
  return rows.map((row) => ({
    ep: row.ep,
    title: row.title ?? null,
    playUrl: row.url,
    thumbnailUrl: row.thumbnail_url ?? null,
    durationSeconds: row.duration_seconds !== null && row.duration_seconds !== undefined ? Math.round(row.duration_seconds) : null,
    viewCount: row.view_count ?? 0,
    likeCount: row.like_count ?? 0,
    isPublished: Boolean(row.is_published),
  }));
}

// ==========================================
// PUBLIC REELS APIS (Strictly Published Only)
// ==========================================

const REEL_COLUMNS = `
    r.reel_id, r.title, r.synopsis, r.video_url, r.thumbnail_url, r.duration_seconds,
    r.drama_id, d.title as drama_title, r.episode_number, r.tags_json, r.view_count,
    r.like_count, r.is_published, r.created_at, r.updated_at,
    r.part_group, r.part_number, r.part_count,
    CASE WHEN r.uploader_user_id IS NOT NULL THEN r.created_by_name END AS community_creator_name,
    r.uploader_user_id AS community_uploader_id`;

/**
 * Signed-in feeds leave out reels the user hid and every reel from creators
 * they blocked. Two `?` placeholders, both the viewer's user id.
 */
const NOT_HIDDEN_FOR_USER = `(r.uploader_user_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM user_blocks b WHERE b.blocker_id = ? AND b.blocked_user_id = r.uploader_user_id))
    AND NOT EXISTS (SELECT 1 FROM user_hidden_reels h WHERE h.user_id = ? AND h.reel_id = r.reel_id)`;

/** REEL_COLUMNS plus ownership/review fields; admin console only (never the public API). */
const REEL_ADMIN_COLUMNS = `${REEL_COLUMNS},
    r.created_by_id, r.created_by_name, r.updated_by_name, r.review_status, r.review_note,
    r.first_published_at, r.pending_changes_json, r.pending_by_name, r.pending_at`;

/**
 * Public reel feed.
 * - newest:   keyset on reel_id; cursor = last reel_id.
 * - trending: keyset on (trending_score, reel_id); cursor = "<score>_<reelId>".
 * - random:   jumps to a random point in the id range and reads forward along the
 *             index (no ORDER BY RANDOM() full scan); the cursor is ignored.
 */
export async function listReels(options?: {
  cursor?: string | number;
  limit?: number;
  dramaId?: number;
  sort?: "newest" | "trending" | "random";
  /** Signed-in user: reels they haven't earned coins for come first. */
  userId?: string;
}): Promise<{ limit: number; nextCursor: string | null; items: (ReelItem & { rewardClaimed?: boolean })[] }> {
  if (options?.userId) return listReelsForUser({ ...options, userId: options.userId });
  const db = await getDb();
  const limit = Math.max(1, Math.min(options?.limit ?? 10, 50));
  const dramaId = options?.dramaId;
  const sort = options?.sort || "newest";
  const cursor = options?.cursor !== undefined ? String(options.cursor) : undefined;

  const where: string[] = ["r.is_published = 1"];
  const params: InValue[] = [];
  if (dramaId) {
    where.push("r.drama_id = ?");
    params.push(dramaId);
  }

  if (sort === "random") {
    const range = (await db.get(
      `SELECT MIN(r.reel_id) AS lo, MAX(r.reel_id) AS hi FROM reels r WHERE ${where.join(" AND ")}`,
      params
    )) as { lo: number | null; hi: number | null } | undefined;
    if (!range || range.lo === null || range.hi === null) {
      return { limit, nextCursor: null, items: [] };
    }
    const pivot = range.lo + Math.floor(Math.random() * (range.hi - range.lo + 1));
    const base = `SELECT ${REEL_COLUMNS} FROM reels r LEFT JOIN dramas d ON r.drama_id = d.drama_id WHERE ${where.join(" AND ")}`;
    const after = (await db.all(`${base} AND r.reel_id >= ? ORDER BY r.reel_id ASC LIMIT ?`, [
      ...params,
      pivot,
      limit,
    ])) as ReelRow[];
    let rows = after;
    if (after.length < limit) {
      const before = (await db.all(`${base} AND r.reel_id < ? ORDER BY r.reel_id ASC LIMIT ?`, [
        ...params,
        pivot,
        limit - after.length,
      ])) as ReelRow[];
      rows = after.concat(before);
    }
    // Shuffle so consecutive ids don't always appear in order.
    for (let i = rows.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
    const hasMore = rows.length >= limit;

    return { limit, nextCursor: hasMore ? "random" : null, items: rows.map(mapReelItem) };
  }

  let orderBy: string;
  if (sort === "trending") {
    if (cursor) {
      const [scoreStr, idStr] = cursor.split("_");
      const score = Number(scoreStr);
      const id = Number(idStr);
      if (Number.isFinite(score) && Number.isFinite(id)) {
        where.push("(r.trending_score < ? OR (r.trending_score = ? AND r.reel_id < ?))");
        params.push(score, score, id);
      }
    }
    orderBy = "r.trending_score DESC, r.reel_id DESC";
  } else {
    const id = cursor !== undefined ? Number(cursor) : NaN;
    if (Number.isFinite(id)) {
      where.push("r.reel_id < ?");
      params.push(id);
    }
    orderBy = "r.reel_id DESC";
  }

  const sql = `
    SELECT ${REEL_COLUMNS}, r.trending_score
    FROM reels r
    LEFT JOIN dramas d ON r.drama_id = d.drama_id
    WHERE ${where.join(" AND ")}
    ORDER BY ${orderBy}
    LIMIT ?
  `;
  params.push(limit + 1);

  const rows = (await db.all(sql, params)) as (ReelRow & { trending_score: number })[];
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  const nextCursor = hasMore
    ? sort === "trending"
      ? `${last.trending_score}_${last.reel_id}`
      : String(last.reel_id)
    : null;

  return { limit, nextCursor, items: items.map(mapReelItem) };
}

/**
 * Personal feed: every published reel, but the ones the user hasn't earned
 * coins for yet come first (in the chosen sort), then the ones they have
 * (most recent reels first).
 *
 * Cost: phase 1 is the normal indexed feed query plus one primary-key probe
 * into user_reel_rewards per reel scanned (NOT EXISTS), so it only gets
 * slower by the number of already-claimed reels it skips. Phase 2 walks the
 * user's own rows in user_reel_rewards by primary key. A second query runs
 * only on the one page where phase 1 runs out. No per-user state is stored.
 *
 * Cursor: "n:<feed cursor>" while in new reels, "s:<reel_id>" in seen reels.
 * A cursor from the non-personal feed (no prefix) continues phase 1.
 */
async function listReelsForUser(options: {
  cursor?: string | number;
  limit?: number;
  dramaId?: number;
  sort?: "newest" | "trending" | "random";
  userId: string;
}): Promise<{ limit: number; nextCursor: string | null; items: (ReelItem & { rewardClaimed: boolean })[] }> {
  const db = await getDb();
  const limit = Math.max(1, Math.min(options.limit ?? 10, 50));
  const { userId, dramaId } = options;
  const sort = options.sort || "newest";
  const rawCursor = options.cursor !== undefined ? String(options.cursor) : "";
  const NOT_CLAIMED = "NOT EXISTS (SELECT 1 FROM user_reel_rewards x WHERE x.user_id = ? AND x.reel_id = r.reel_id)";

  const tag = (rows: ReelRow[], claimed: boolean) => rows.map((r) => ({ ...mapReelItem(r), rewardClaimed: claimed }));

  /** Reels the user already earned coins for, newest reel first. */
  const seenPage = async (beforeReelId: number | null, take: number) => {
    const where = ["x.user_id = ?", "r.is_published = 1", NOT_HIDDEN_FOR_USER];
    const params: InValue[] = [userId, userId, userId];
    if (dramaId) {
      where.push("r.drama_id = ?");
      params.push(dramaId);
    }
    if (beforeReelId !== null) {
      where.push("x.reel_id < ?");
      params.push(beforeReelId);
    }
    return (await db.all(
      `SELECT ${REEL_COLUMNS}
       FROM user_reel_rewards x
       JOIN reels r ON r.reel_id = x.reel_id
       LEFT JOIN dramas d ON r.drama_id = d.drama_id
       WHERE ${where.join(" AND ")}
       ORDER BY x.reel_id DESC
       LIMIT ?`,
      [...params, take]
    )) as ReelRow[];
  };

  const baseWhere = ["r.is_published = 1", NOT_HIDDEN_FOR_USER];
  const baseParams: InValue[] = [userId, userId];
  if (dramaId) {
    baseWhere.push("r.drama_id = ?");
    baseParams.push(dramaId);
  }

  if (sort === "random") {
    // New reels around a random point; topped up with seen ones when few are left.
    const range = (await db.get(
      `SELECT MIN(r.reel_id) AS lo, MAX(r.reel_id) AS hi FROM reels r WHERE ${baseWhere.join(" AND ")}`,
      baseParams
    )) as { lo: number | null; hi: number | null } | undefined;
    if (!range || range.lo === null || range.hi === null) return { limit, nextCursor: null, items: [] };
    const pivot = range.lo + Math.floor(Math.random() * (range.hi - range.lo + 1));
    const base = `SELECT ${REEL_COLUMNS} FROM reels r LEFT JOIN dramas d ON r.drama_id = d.drama_id
                  WHERE ${baseWhere.join(" AND ")} AND ${NOT_CLAIMED}`;
    let fresh = (await db.all(`${base} AND r.reel_id >= ? ORDER BY r.reel_id ASC LIMIT ?`, [
      ...baseParams,
      userId,
      pivot,
      limit,
    ])) as ReelRow[];
    if (fresh.length < limit) {
      fresh = fresh.concat(
        (await db.all(`${base} AND r.reel_id < ? ORDER BY r.reel_id ASC LIMIT ?`, [
          ...baseParams,
          userId,
          pivot,
          limit - fresh.length,
        ])) as ReelRow[]
      );
    }
    for (let i = fresh.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [fresh[i], fresh[j]] = [fresh[j], fresh[i]];
    }
    const items = tag(fresh, false);
    if (items.length < limit) items.push(...tag(await seenPage(null, limit - items.length), true));
    return { limit, nextCursor: items.length >= limit ? "random" : null, items };
  }

  // Phase 2: already-claimed reels.
  if (rawCursor.startsWith("s:")) {
    const raw = rawCursor.slice(2);
    const before = raw ? Number(raw) : NaN;
    const rows = await seenPage(Number.isFinite(before) ? before : null, limit + 1);
    const page = rows.slice(0, limit);
    return {
      limit,
      nextCursor: rows.length > limit ? `s:${page[page.length - 1].reel_id}` : null,
      items: tag(page, true),
    };
  }

  // Phase 1: reels without a reward yet, in the chosen order.
  const inner = rawCursor.startsWith("n:") ? rawCursor.slice(2) : rawCursor;
  const where = [...baseWhere, NOT_CLAIMED];
  const params: InValue[] = [...baseParams, userId];
  let orderBy: string;
  if (sort === "trending") {
    if (inner) {
      const [scoreStr, idStr] = inner.split("_");
      const score = Number(scoreStr);
      const id = Number(idStr);
      if (Number.isFinite(score) && Number.isFinite(id)) {
        where.push("(r.trending_score < ? OR (r.trending_score = ? AND r.reel_id < ?))");
        params.push(score, score, id);
      }
    }
    orderBy = "r.trending_score DESC, r.reel_id DESC";
  } else {
    const id = inner ? Number(inner) : NaN;
    if (Number.isFinite(id)) {
      where.push("r.reel_id < ?");
      params.push(id);
    }
    orderBy = "r.reel_id DESC";
  }
  const fresh = (await db.all(
    `SELECT ${REEL_COLUMNS}, r.trending_score
     FROM reels r
     LEFT JOIN dramas d ON r.drama_id = d.drama_id
     WHERE ${where.join(" AND ")}
     ORDER BY ${orderBy}
     LIMIT ?`,
    [...params, limit + 1]
  )) as (ReelRow & { trending_score: number })[];

  if (fresh.length > limit) {
    const page = fresh.slice(0, limit);
    const last = page[page.length - 1];
    const next = sort === "trending" ? `${last.trending_score}_${last.reel_id}` : String(last.reel_id);
    return { limit, nextCursor: `n:${next}`, items: tag(page, false) };
  }

  // New reels run out on this page: fill the rest with seen reels.
  const need = limit - fresh.length;
  const seen = await seenPage(null, need + 1);
  const seenItems = seen.slice(0, need);
  return {
    limit,
    nextCursor: seen.length > need ? `s:${seenItems.length ? seenItems[seenItems.length - 1].reel_id : ""}` : null,
    items: [...tag(fresh, false), ...tag(seenItems, true)],
  };
}

/**
 * Reel search: published reels whose title, description or (community uploads)
 * creator name contains [query], newest first; cursor = last reel_id.
 * [communityOnly] keeps only community uploads. Signed in: leaves out reels
 * the user hid and creators they blocked, and marks `rewardClaimed`.
 */
export async function searchReels(options: {
  query: string;
  communityOnly?: boolean;
  cursor?: string | number;
  limit?: number;
  userId?: string;
}): Promise<{ limit: number; nextCursor: string | null; items: (ReelItem & { rewardClaimed?: boolean })[] }> {
  const db = await getDb();
  const limit = Math.max(1, Math.min(options.limit ?? 20, 50));
  const words = options.query
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 0)
    .slice(0, 5);
  const where: string[] = ["r.is_published = 1"];
  const params: InValue[] = [];
  for (const word of words) {
    // Each word must appear somewhere (LIKE wildcards in the input are escaped).
    const like = `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(
      `(LOWER(r.title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(r.synopsis, '')) LIKE ? ESCAPE '\\'
        OR (r.uploader_user_id IS NOT NULL AND LOWER(COALESCE(r.created_by_name, '')) LIKE ? ESCAPE '\\'))`
    );
    params.push(like, like, like);
  }
  if (options.communityOnly) where.push("r.uploader_user_id IS NOT NULL");
  if (options.userId) {
    where.push(NOT_HIDDEN_FOR_USER);
    params.push(options.userId, options.userId);
  }
  const before = options.cursor !== undefined ? Number(options.cursor) : NaN;
  if (Number.isFinite(before)) {
    where.push("r.reel_id < ?");
    params.push(before);
  }
  const rows = (await db.all(
    `SELECT ${REEL_COLUMNS} FROM reels r LEFT JOIN dramas d ON r.drama_id = d.drama_id
     WHERE ${where.join(" AND ")}
     ORDER BY r.reel_id DESC
     LIMIT ?`,
    [...params, limit + 1]
  )) as ReelRow[];
  const page = rows.slice(0, limit);
  const items = page.map(mapReelItem);
  const claimed = options.userId ? await claimedReelIds(options.userId, items.map((r) => r.reelId)) : null;
  return {
    limit,
    nextCursor: rows.length > limit && page.length ? String(page[page.length - 1].reel_id) : null,
    items: claimed ? items.map((r) => ({ ...r, rewardClaimed: claimed.has(r.reelId) })) : items,
  };
}

/** All published parts of a video that was split into several reels, in order. */
export async function listReelParts(group: string): Promise<ReelItem[]> {
  const db = await getDb();
  const rows = (await db.all(
    `SELECT ${REEL_COLUMNS} FROM reels r LEFT JOIN dramas d ON r.drama_id = d.drama_id
     WHERE r.part_group = ? AND r.is_published = 1 ORDER BY r.part_number ASC LIMIT 50`,
    [group]
  )) as ReelRow[];
  return rows.map(mapReelItem);
}

export async function getReel(reelId: number, includeUnpublished = false): Promise<ReelItem | null> {
  const db = await getDb();
  let sql = `
    SELECT r.reel_id, r.title, r.synopsis, r.video_url, r.thumbnail_url, r.duration_seconds,
           r.drama_id, d.title as drama_title, r.episode_number, r.tags_json, r.view_count,
           r.like_count, r.is_published, r.created_at, r.updated_at,
           r.part_group, r.part_number, r.part_count,
           CASE WHEN r.uploader_user_id IS NOT NULL THEN r.created_by_name END AS community_creator_name,
           r.uploader_user_id AS community_uploader_id
    FROM reels r
    LEFT JOIN dramas d ON r.drama_id = d.drama_id
    WHERE r.reel_id = ?
  `;
  if (!includeUnpublished) {
    sql += ` AND r.is_published = 1`;
  }

  const row = await db.get(sql, [reelId]) as ReelRow | undefined;
  if (!row) return null;
  return mapReelItem(row);
}

export async function incrementReelViews(reelId: number): Promise<number | null> {
  const db = await getDb();
  const row = (await db.get(
    `UPDATE reels SET view_count = COALESCE(view_count, 0) + 1
     WHERE reel_id = ? AND is_published = 1
     RETURNING view_count`,
    [reelId]
  )) as { view_count: number } | undefined;
  return row ? Number(row.view_count) : null;
}

/**
 * Adds many buffered view counts in one round trip (one atomic batch).
 * Used by lib/viewCounter.ts so a popular reel isn't written on every view.
 */
export async function addReelViews(counts: Map<number, number>): Promise<void> {
  if (counts.size === 0) return;
  const db = await getDb();
  await db.batch(
    [...counts].map(([reelId, n]) => ({
      sql: "UPDATE reels SET view_count = view_count + ? WHERE reel_id = ?",
      args: [n, reelId],
    })),
    "write"
  );
}

export async function incrementReelLikes(reelId: number): Promise<void> {
  const db = await getDb();
  await db.run("UPDATE reels SET like_count = like_count + 1 WHERE reel_id = ?", [reelId]);
}

/** Undo a like (never below zero). */
export async function decrementReelLikes(reelId: number): Promise<void> {
  const db = await getDb();
  await db.run("UPDATE reels SET like_count = MAX(0, like_count - 1) WHERE reel_id = ?", [reelId]);
}

/**
 * Signed-in like/unlike: counted once per user. Liking twice (or unliking a reel
 * that isn't liked) changes nothing. Returns the user's like state and the new
 * count, or null when the reel doesn't exist / isn't published.
 */
export async function setUserReelLike(
  userId: string,
  reelId: number,
  like: boolean
): Promise<{ liked: boolean; likeCount: number } | null> {
  const db = await getDb();
  return db.tx(async (tx) => {
    const reel = (await tx.get("SELECT like_count FROM reels WHERE reel_id = ? AND is_published = 1", [reelId])) as
      | { like_count: number | null }
      | undefined;
    if (!reel) return null;
    const changed = like
      ? await tx.run(
          "INSERT INTO user_reel_likes (user_id, reel_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
          [userId, reelId, Date.now()]
        )
      : await tx.run("DELETE FROM user_reel_likes WHERE user_id = ? AND reel_id = ?", [userId, reelId]);
    let likeCount = reel.like_count || 0;
    if (changed.changes > 0) {
      const row = (await tx.get(
        like
          ? "UPDATE reels SET like_count = like_count + 1 WHERE reel_id = ? RETURNING like_count"
          : "UPDATE reels SET like_count = MAX(0, like_count - 1) WHERE reel_id = ? RETURNING like_count",
        [reelId]
      )) as { like_count: number } | undefined;
      likeCount = row?.like_count ?? likeCount;
    }
    return { liked: like, likeCount };
  });
}

/** Which of these reels the user has liked (one indexed lookup per page). */
export async function likedReelIds(userId: string, reelIds: number[]): Promise<Set<number>> {
  const ids = [...new Set(reelIds.filter((n) => Number.isInteger(n)))];
  if (ids.length === 0) return new Set();
  const db = await getDb();
  const rows = (await db.all(
    `SELECT reel_id FROM user_reel_likes WHERE user_id = ? AND reel_id IN (${ids.map(() => "?").join(",")})`,
    [userId, ...ids]
  )) as { reel_id: number }[];
  return new Set(rows.map((r) => Number(r.reel_id)));
}

/** Which episodes of a drama the user has already been paid for. */
export async function claimedEpisodeNumbers(userId: string, dramaId: number): Promise<Set<number>> {
  const db = await getDb();
  const rows = (await db.all("SELECT ep FROM user_episode_rewards WHERE user_id = ? AND drama_id = ?", [
    userId,
    dramaId,
  ])) as { ep: number }[];
  return new Set(rows.map((r) => Number(r.ep)));
}

/** Whether the user has been paid for this reel. */
export async function hasClaimedReel(userId: string, reelId: number): Promise<boolean> {
  const db = await getDb();
  return Boolean(await db.get("SELECT 1 AS hit FROM user_reel_rewards WHERE user_id = ? AND reel_id = ?", [userId, reelId]));
}

/** Which of these reels the user has already been paid for. */
export async function claimedReelIds(userId: string, reelIds: number[]): Promise<Set<number>> {
  const ids = [...new Set(reelIds.filter((n) => Number.isInteger(n)))];
  if (ids.length === 0) return new Set();
  const db = await getDb();
  const rows = (await db.all(
    `SELECT reel_id FROM user_reel_rewards WHERE user_id = ? AND reel_id IN (${ids.map(() => "?").join(",")})`,
    [userId, ...ids]
  )) as { reel_id: number }[];
  return new Set(rows.map((r) => Number(r.reel_id)));
}

// ==========================================
// USER & ECONOMY QUERIES
// ==========================================
//
// Every coin balance change happens inside a single write transaction, and
// balances are changed relatively (`coins = coins + ?`) rather than by writing
// back a value read earlier. That way concurrent requests cannot double-spend,
// double-claim, or overwrite each other's updates.

// The reward "day" is decided by the server, in the app's timezone, never by the
// client. Asia/Karachi has no DST, so days roll over at local midnight.
const APP_TIMEZONE = process.env.APP_TIMEZONE || "Asia/Karachi";
const dayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: APP_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function getTodayIso(): string {
  return dayFormatter.format(new Date()); // en-CA formats as YYYY-MM-DD
}

/** The calendar day before `isoDay` (YYYY-MM-DD). */
function previousDayIso(isoDay: string): string {
  const [y, m, d] = isoDay.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

/**
 * A streak only continues if the last check-in was today or yesterday.
 * After a missed day it counts as 0, so the next check-in is day 1 again.
 */
function effectiveStreak(streakDay: number, lastCheckInDate: string | null, todayIso: string): number {
  if (!lastCheckInDate) return 0;
  if (lastCheckInDate === todayIso || lastCheckInDate === previousDayIso(todayIso)) return streakDay;
  return 0;
}

/**
 * Creates the user (with signup bonus) if missing. Safe to call concurrently.
 * Callers load the reward config before their transaction (getRewardConfig()).
 */
async function ensureUser(tx: QueryApi, userId: string, now: number): Promise<boolean> {
  const SIGNUP_BONUS_COINS = currentRewardConfig().signupBonus;
  const inserted = await tx.run(
    `
    INSERT INTO users (user_id, coins, streak_day, last_check_in_date, created_at, updated_at)
    VALUES (?, ?, 0, NULL, ?, ?)
    ON CONFLICT(user_id) DO NOTHING
  `,
    [userId, SIGNUP_BONUS_COINS, now, now]
  );

  if (inserted.changes === 1) {
    await tx.run(
      `
      INSERT INTO coin_transactions (user_id, type, amount, description, created_at)
      VALUES (?, 'SIGNUP_BONUS', ?, 'Welcome bonus coins!', ?)
    `,
      [userId, SIGNUP_BONUS_COINS, now]
    );
    return true;
  }
  return false;
}

export type RewardOptions = {
  /**
   * false = return the profile without the 30 most recent transactions, which
   * saves a query on every reward. The app can load history separately via
   * GET /api/user/transactions. Defaults to true for older app builds.
   */
  includeTransactions?: boolean;
};

/**
 * Counts one hit for `bucket` in the current fixed window and says whether it is
 * still within `max`. Stored in the database so every serverless instance shares it.
 */
export async function takeRateLimit(
  bucket: string,
  max: number,
  windowMs: number
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const now = Date.now();
  const windowStart = now - (now % windowMs);
  const db = await getDb();
  const row = (await db.get(
    `INSERT INTO rate_limits (bucket, window_start, hits) VALUES (?, ?, 1)
     ON CONFLICT(bucket, window_start) DO UPDATE SET hits = hits + 1
     RETURNING hits`,
    [bucket, windowStart]
  )) as { hits: number } | undefined;
  // Old windows are useless; clear them now and then.
  if (Math.random() < 0.02) {
    db.run("DELETE FROM rate_limits WHERE window_start < ?", [now - 2 * 86_400_000]).catch(() => {});
  }
  const hits = Number(row?.hits ?? 1);
  return { allowed: hits <= max, retryAfterSeconds: Math.ceil((windowStart + windowMs - now) / 1000) };
}

/** Profile without the recent transactions (one indexed read); creates the account if missing. */
export async function getUserProfileLite(userId: string): Promise<UserProfile> {
  const db = await getDb();
  const row = (await db.get("SELECT * FROM users WHERE user_id = ?", [userId])) as UserRow | undefined;
  if (!row) return getOrCreateUser(userId);
  return buildUserProfile(row, [], getTodayIso());
}

/**
 * Builds the profile returned after a write. When the write already returned
 * the user row (UPDATE … RETURNING *), no extra read of the user is needed.
 */
async function profileAfterWrite(
  userId: string,
  row: UserRow | undefined,
  options: RewardOptions
): Promise<UserProfile> {
  const includeTransactions = options.includeTransactions !== false;
  if (!row) {
    if (includeTransactions) return getOrCreateUser(userId);
    const db = await getDb();
    row = (await db.get("SELECT * FROM users WHERE user_id = ?", [userId])) as UserRow | undefined;
    if (!row) return getOrCreateUser(userId);
    return buildUserProfile(row, [], getTodayIso());
  }
  if (!includeTransactions) return buildUserProfile(row, [], getTodayIso());
  const db = await getDb();
  const txRows = await db.all(PROFILE_TX_SQL, [userId]);
  return buildUserProfile(row, txRows, getTodayIso());
}

/** Adds `amount` coins and records the ledger row. Must be called inside a transaction. Returns the updated user. */
async function creditCoins(
  tx: QueryApi,
  userId: string,
  amount: number,
  type: CoinTransaction["type"],
  description: string,
  now: number
): Promise<UserRow> {
  const credit = () =>
    tx.get("UPDATE users SET coins = coins + ?, updated_at = ? WHERE user_id = ? RETURNING *", [
      amount,
      now,
      userId,
    ]) as Promise<UserRow | undefined>;

  // Users normally exist already (they synced first), so only create on a miss.
  let row = await credit();
  if (!row) {
    await ensureUser(tx, userId, now);
    row = await credit();
  }
  await tx.run(
    `
    INSERT INTO coin_transactions (user_id, type, amount, description, created_at)
    VALUES (?, ?, ?, ?, ?)
  `,
    [userId, type, amount, description, now]
  );
  return row!;
}

export async function getOrCreateUser(userId: string): Promise<UserProfile> {
  const db = await getDb();
  await getRewardConfig(); // signup bonus for a new account
  const todayIso = getTodayIso();

  // User row + recent transactions in a single round trip.
  const load = () =>
    db.batch(
      [
        { sql: "SELECT * FROM users WHERE user_id = ?", args: [userId] },
        { sql: PROFILE_TX_SQL, args: [userId] },
      ],
      "read"
    );

  let [userRows, txRows] = await load();
  if (userRows.length === 0) {
    await db.tx((tx) => ensureUser(tx, userId, Date.now()));
    [userRows, txRows] = await load();
  }

  return buildUserProfile(userRows[0] as UserRow, txRows, todayIso);
}

/** True if the user exists and a server-signed auth token has been issued for them. */
export async function isUserClaimed(userId: string): Promise<boolean> {
  const db = await getDb();
  const row = (await db.get("SELECT auth_claimed_at FROM users WHERE user_id = ?", [userId])) as
    | { auth_claimed_at: number | null }
    | undefined;
  return Boolean(row?.auth_claimed_at);
}

/**
 * Creates the user if needed and marks it as claimed by a token holder.
 * Returns false if the account was already claimed (someone else holds its token).
 */
export async function claimUser(userId: string): Promise<boolean> {
  const db = await getDb();
  await getRewardConfig(); // signup bonus for a new account
  const now = Date.now();
  return db.tx(async (tx) => {
    await ensureUser(tx, userId, now);
    const res = await tx.run(
      "UPDATE users SET auth_claimed_at = ? WHERE user_id = ? AND auth_claimed_at IS NULL",
      [now, userId]
    );
    return res.changes === 1;
  });
}

const PROFILE_TX_LIMIT = 30;
const PROFILE_TX_SQL = `
    SELECT id, user_id, type, amount, description, created_at
    FROM coin_transactions
    WHERE user_id = ?
    ORDER BY created_at DESC
    LIMIT ${PROFILE_TX_LIMIT}
  `;

function mapProfileTransactions(txRows: unknown[]): CoinTransaction[] {
    return txRows.map(
      (row: unknown) => {
        if (typeof row !== "object" || row === null) {
          throw new Error("Invalid coin transaction row");
        }

        const t = row as Record<string, unknown>;

        if (
          typeof t.id !== "number" ||
          typeof t.user_id !== "string" ||
          typeof t.amount !== "number" ||
          typeof t.description !== "string" ||
          typeof t.created_at !== "number" ||
          typeof t.type !== "string"
        ) {
          throw new Error("Invalid coin transaction fields");
        }

        const validTypes: CoinTransaction["type"][] = [
          "REFERRAL_REFERRER",
          "REFERRAL_REFEREE",
          "CREATOR_UPLOAD",
          "DAILY_CHECKIN",
          "EPISODE_WATCHED",
          "REWARD_AD",
          "REEL_WATCHED",
          "SIGNUP_BONUS",
          "SPEND",
          "ADMIN_ADJUSTMENT",
        ];

        if (!validTypes.includes(t.type as CoinTransaction["type"])) {
          throw new Error("Invalid coin transaction type");
        }

        return {
          id: t.id,
          userId: t.user_id,
          type: t.type as CoinTransaction["type"],
          amount: t.amount,
          description: t.description,
          createdAt: t.created_at,
        };
      }
    );

}

/** Builds the profile from rows already loaded (no queries). */
function buildUserProfile(userRow: UserRow, txRows: unknown[], todayIso: string): UserProfile {
  const canCheckInToday = userRow.last_check_in_date !== todayIso;
  const streak = currentRewardConfig().checkIn.streak;
  const cycle = streak.length;
  const currentStreak = Math.min(effectiveStreak(userRow.streak_day, userRow.last_check_in_date, todayIso), cycle);
  const nextDay = currentStreak >= cycle ? 1 : currentStreak + 1;
  const nextReward = streak[nextDay - 1] ?? 0;

  const streakSchedule: StreakDayInfo[] = streak.map((coins, i) => {
    const day = i + 1;
    let status: "claimed" | "available" | "locked" = "locked";
    if (day <= currentStreak) {
      status = "claimed";
    } else if (day === nextDay && canCheckInToday) {
      status = "available";
    }
    return { day, coins, status };
  });

  return {
    userId: userRow.user_id,
    coins: userRow.coins,
    streakDay: currentStreak,
    lastCheckInDate: userRow.last_check_in_date,
    googleLinked: Boolean(userRow.google_sub),
    googleEmail: userRow.google_email ?? null,
    canCheckInToday,
    nextCheckInReward: nextReward,
    streakSchedule,
    transactions: mapProfileTransactions(txRows),
    deletionDueAt: userRow.deletion_due_at ?? null,
  };
}

// ------------------------------------------------------------------
// Claim protection
//
// Every claim is refused on the server if it was already granted, whatever
// device it comes from:
//  - check-in:   once per user per day
//  - episode:    once per user per (drama, episode)
//  - reel:       once per user per reel
//  - ad:         once per user per claim ID (one ID per ad view)
//
// Clients send a claim ID (Idempotency-Key header or `claimId`) that they
// generate once per claim attempt and reuse on retries. Replaying the same ID
// returns the original outcome (`replayed: true`) instead of an error, so a
// network retry of a claim that already succeeded doesn't look like a failure.
// ------------------------------------------------------------------

export type ClaimOptions = RewardOptions & {
  /** Unique per claim attempt; reuse it when retrying the same claim. */
  claimId?: string;
};

export type ClaimCode =
  | "ALREADY_CLAIMED"
  | "DAILY_LIMIT"
  | "COOLDOWN"
  | "CLAIM_ID_REUSED"
  | "REEL_NOT_FOUND"
  | "TOO_EARLY"
  | "INVALID_WATCH_TOKEN"
  | "WATCH_TOKEN_REQUIRED";

const CLAIM_ID_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;
export function isValidClaimId(id: unknown): id is string {
  return typeof id === "string" && CLAIM_ID_PATTERN.test(id);
}

/** Thrown inside a claim to roll back its writes while still answering with `result`. */
class ClaimRejected<T> extends Error {
  constructor(public result: T) {
    super("claim rejected");
  }
}

type ClaimBodyResult<R> =
  | { granted: true; row: UserRow; result: Omit<R, "user"> }
  | { granted: false; result: Omit<R, "user"> };

/**
 * Runs one claim in a write transaction, with claim-ID replay protection.
 * `fingerprint` identifies what is being claimed, so a claim ID can't be
 * reused for something else.
 */
async function runClaim<R extends { success: boolean; user: UserProfile }>(args: {
  userId: string;
  kind: string;
  fingerprint: string;
  options: ClaimOptions;
  body: (tx: QueryApi, now: number) => Promise<ClaimBodyResult<R>>;
  mismatch: () => Omit<R, "user">;
}): Promise<R> {
  const { userId, kind, fingerprint, options } = args;
  const claimId = options.claimId;
  const db = await getDb();
  const cfg = await getRewardConfig();
  const now = Date.now();

  type Outcome =
    | { type: "replay"; result: Omit<R, "user"> }
    | { type: "mismatch" }
    | { type: "done"; body: ClaimBodyResult<R> };

  const outcome: Outcome = await db
    .tx(async (tx): Promise<Outcome> => {
      if (claimId) {
        const prior = (await tx.get(
          "SELECT kind, fingerprint, result_json FROM reward_claim_keys WHERE user_id = ? AND claim_id = ?",
          [userId, claimId]
        )) as { kind: string; fingerprint: string; result_json: string } | undefined;
        if (prior) {
          if (prior.kind !== kind || prior.fingerprint !== fingerprint) return { type: "mismatch" };
          return { type: "replay", result: JSON.parse(prior.result_json) };
        }
      }

      const body = await args.body(tx, now);

      // A referred user who now meets the referral rules gets their bonus and
      // the inviter's milestone is checked in this same transaction.
      if (body.granted && body.row.referral_status === "pending") {
        const paid = await qualifyReferralInTx(tx, userId, now, cfg);
        if (paid) {
          body.row = paid.row;
          if (paid.refereeCoins > 0) {
            const r = body.result as Record<string, unknown>;
            r.newCoinsBalance = paid.row.coins;
            r.referralBonus = paid.refereeCoins;
            r.message = `${String(r.message ?? "")} Referral bonus: +${paid.refereeCoins} coins!`.trim();
          }
        }
      }

      // Remember the outcome for this claim ID, so retries get the same answer.
      if (claimId) {
        await tx.run(
          `INSERT INTO reward_claim_keys (user_id, claim_id, kind, fingerprint, result_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [userId, claimId, kind, fingerprint, JSON.stringify(body.result), now]
        );
      }
      return { type: "done", body };
    })
    .catch((err): Outcome => {
      if (err instanceof ClaimRejected) {
        return { type: "done", body: { granted: false, result: err.result as Omit<R, "user"> } };
      }
      throw err;
    });

  if (outcome.type === "mismatch") {
    const user = await profileAfterWrite(userId, undefined, options);
    return { ...args.mismatch(), user } as R;
  }
  if (outcome.type === "replay") {
    const user = await profileAfterWrite(userId, undefined, options);
    // Report the live balance; everything else is the original answer.
    return { ...outcome.result, newCoinsBalance: user.coins, replayed: true, user } as unknown as R;
  }
  const user = await profileAfterWrite(userId, outcome.body.granted ? outcome.body.row : undefined, options);
  const result = { ...outcome.body.result, user } as R;
  if (!outcome.body.granted && "newCoinsBalance" in result) {
    (result as { newCoinsBalance: number }).newCoinsBalance = user.coins;
  }
  return result;
}

const claimIdReused = (what: string) => ({
  success: false,
  code: "CLAIM_ID_REUSED" as const,
  message: `This claim ID was already used for a different ${what}. Generate a new one per claim.`,
  coinsEarned: 0,
  newCoinsBalance: 0,
});

export async function performDailyCheckIn(userId: string, options: ClaimOptions = {}): Promise<CheckInResult> {
  const today = getTodayIso();
  return runClaim<CheckInResult>({
    userId,
    kind: "checkin",
    fingerprint: today,
    options,
    mismatch: () => ({ ...claimIdReused("claim"), streakDay: 0, isCycleReset: false }),
    body: async (tx, now) => {
      const readUser = () =>
        tx.get("SELECT coins, streak_day, last_check_in_date FROM users WHERE user_id = ?", [userId]) as Promise<
          { coins: number; streak_day: number; last_check_in_date: string | null } | undefined
        >;
      let row = await readUser();
      if (!row) {
        await ensureUser(tx, userId, now);
        row = (await readUser())!;
      }

      const already = {
        granted: false as const,
        result: {
          success: false,
          code: "ALREADY_CLAIMED" as const,
          alreadyClaimed: true,
          message: "You have already claimed today's check-in bonus!",
          coinsEarned: 0,
          newCoinsBalance: row.coins,
          streakDay: effectiveStreak(row.streak_day, row.last_check_in_date, today),
          isCycleReset: false,
        },
      };
      if (row.last_check_in_date === today) return already;

      const streak = currentRewardConfig().checkIn.streak;
      const cycle = streak.length;
      let newStreak = effectiveStreak(row.streak_day, row.last_check_in_date, today) + 1;
      let isCycleReset = false;
      if (newStreak > cycle) {
        newStreak = 1;
        isCycleReset = true;
      }
      const rewardCoins = streak[newStreak - 1] ?? 0;

      // The date guard makes the update itself refuse a second claim, on top of
      // the write transaction serializing concurrent check-ins.
      const updated = (await tx.get(
        `UPDATE users
         SET coins = coins + ?, streak_day = ?, last_check_in_date = ?, updated_at = ?
         WHERE user_id = ? AND (last_check_in_date IS NULL OR last_check_in_date <> ?)
         RETURNING *`,
        [rewardCoins, newStreak, today, now, userId, today]
      )) as UserRow | undefined;
      if (!updated) return already;

      const desc = isCycleReset
        ? `Completed ${cycle}-day cycle! Day 1 Bonus: +${rewardCoins} coins`
        : `Day ${newStreak} Daily Check-in: +${rewardCoins} coins`;
      await tx.run(
        `INSERT INTO coin_transactions (user_id, type, amount, description, created_at)
         VALUES (?, 'DAILY_CHECKIN', ?, ?, ?)`,
        [userId, rewardCoins, desc, now]
      );

      return {
        granted: true,
        row: updated,
        result: {
          success: true,
          message: isCycleReset
            ? `Congratulations! ${cycle}-day cycle completed. You earned ${rewardCoins} coins and streak has reset!`
            : `Day ${newStreak} check-in claimed! +${rewardCoins} coins added.`,
          coinsEarned: rewardCoins,
          newCoinsBalance: updated.coins,
          streakDay: newStreak,
          isCycleReset,
        },
      };
    },
  });
}

type DailyRewardKind = "AD" | "REEL" | "REFERRAL";

/**
 * Atomically counts one more reward of `kind` for today, if the user is under
 * `maxPerDay` and (optionally) past the cooldown since their last one.
 * Must be called inside a transaction.
 */
async function takeDailyRewardSlot(
  tx: QueryApi,
  userId: string,
  kind: DailyRewardKind,
  day: string,
  now: number,
  maxPerDay: number,
  cooldownSeconds = 0
): Promise<{ ok: true } | { ok: false; reason: "LIMIT" | "COOLDOWN"; retryAfterSeconds?: number }> {
  const row = (await tx.get(
    "SELECT count, last_at FROM user_daily_reward_counts WHERE user_id = ? AND day = ? AND kind = ?",
    [userId, day, kind]
  )) as { count: number; last_at: number } | undefined;

  if (maxPerDay <= 0 || (row && row.count >= maxPerDay)) {
    return { ok: false, reason: "LIMIT" };
  }
  // if (row && cooldownSeconds > 0) {
  //   const elapsed = (now - row.last_at) / 1000;
  //   if (elapsed < cooldownSeconds) {
  //     return { ok: false, reason: "COOLDOWN", retryAfterSeconds: Math.ceil(cooldownSeconds - elapsed) };
  //   }
  // }

  await tx.run(
    `INSERT INTO user_daily_reward_counts (user_id, day, kind, count, last_at)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT(user_id, day, kind) DO UPDATE SET count = count + 1, last_at = excluded.last_at`,
    [userId, day, kind, now]
  );
  return { ok: true };
}

/**
 * Ad rewards are refused per claim ID: each ad view gets one ID, and a second
 * claim with that ID (from any device) never pays again. Without a claim ID
 * only the daily cap and cooldown apply (old app builds), unless
 * REQUIRE_AD_CLAIM_ID=true, in which case the route rejects the request.
 */
export async function awardRewardedAd(
  userId: string,
  adType: string = "REWARDED_VIDEO",
  options: ClaimOptions = {}
): Promise<RewardResult> {
  const today = getTodayIso();
  const { ad } = await getRewardConfig();
  return runClaim<RewardResult>({
    userId,
    kind: "ad",
    fingerprint: adType,
    options,
    mismatch: () => claimIdReused("ad reward"),
    body: async (tx, now) => {
      const slot = await takeDailyRewardSlot(
        tx,
        userId,
        "AD",
        today,
        now,
        ad.maxPerDay,
        ad.cooldownSeconds
      );
      if (!slot.ok) {
        // Not remembered under the claim ID: nothing was granted.
        throw new ClaimRejected({
          success: false,
          code: slot.reason === "LIMIT" ? ("DAILY_LIMIT" as const) : ("COOLDOWN" as const),
          message:
            slot.reason === "LIMIT"
              ? `Daily ad reward limit reached (${ad.maxPerDay} per day). Come back tomorrow!`
              : `Please wait ${slot.retryAfterSeconds}s before claiming another ad reward.`,
          coinsEarned: 0,
          newCoinsBalance: 0,
          limitReason: slot.reason,
          retryAfterSeconds: slot.retryAfterSeconds,
        });
      }
      const row = await creditCoins(tx, userId, ad.coins, "REWARD_AD", `Watched Sponsored Video Ad (${adType})`, now);
      return {
        granted: true,
        row,
        result: {
          success: true,
          message: `Watched reward ad successfully! +${ad.coins} coins added.`,
          coinsEarned: ad.coins,
          newCoinsBalance: row.coins,
        },
      };
    },
  });
}

export async function awardEpisodeWatched(
  userId: string,
  dramaId: number,
  ep: number,
  options: ClaimOptions = {}
): Promise<RewardResult> {
  const description = `Watched episode ${ep} of drama #${dramaId}`;
  const episodeCoins = (await getRewardConfig()).episode.coins;
  return runClaim<RewardResult>({
    userId,
    kind: "episode",
    fingerprint: `${dramaId}:${ep}`,
    options,
    mismatch: () => claimIdReused("episode"),
    body: async (tx, now) => {
      // Rewards granted before user_episode_rewards existed are only in the ledger.
      const legacy = await tx.get(
        `SELECT id FROM coin_transactions
         WHERE user_id = ? AND type = 'EPISODE_WATCHED' AND description = ? LIMIT 1`,
        [userId, description]
      );
      // The primary key on (user_id, drama_id, ep) refuses a second claim from any device.
      const claim = await tx.run(
        `INSERT INTO user_episode_rewards (user_id, drama_id, ep, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, drama_id, ep) DO NOTHING`,
        [userId, dramaId, ep, now]
      );
      if (legacy || claim.changes !== 1) {
        return {
          granted: false,
          result: {
            success: false,
            code: "ALREADY_CLAIMED" as const,
            alreadyClaimed: true,
            message: "Episode reward already claimed.",
            coinsEarned: 0,
            newCoinsBalance: 0,
          },
        };
      }
      const row = await creditCoins(tx, userId, episodeCoins, "EPISODE_WATCHED", description, now);
      return {
        granted: true,
        row,
        result: {
          success: true,
          message: `Finished episode ${ep}! +${episodeCoins} coins added.`,
          coinsEarned: episodeCoins,
          newCoinsBalance: row.coins,
        },
      };
    },
  });
}

export type ReelClaimOptions = ClaimOptions & {
  /** From POST /api/user/reward/reel/start (see reward config → reel.watchTokenMode). */
  watchToken?: string;
};

/** Length and coins of a published reel, for the app and for claims. Null if not found/unpublished. */
export async function getReelRewardInfo(
  userId: string,
  reelId: number
): Promise<{ durationSeconds: number; coins: number; minWatchSeconds: number; alreadyClaimed: boolean } | null> {
  const db = await getDb();
  const cfg = await getRewardConfig();
  const [reelRows, claimedRows] = await db.batch(
    [
      { sql: "SELECT duration_seconds FROM reels WHERE reel_id = ? AND is_published = 1", args: [reelId] },
      { sql: "SELECT 1 AS hit FROM user_reel_rewards WHERE user_id = ? AND reel_id = ?", args: [userId, reelId] },
    ],
    "read"
  );
  const reel = reelRows[0] as { duration_seconds: number | null } | undefined;
  if (!reel) return null;
  const durationSeconds = reel.duration_seconds ? Math.round(reel.duration_seconds) : 0;
  return {
    durationSeconds,
    coins: reelCoinsForDuration(cfg.reel, durationSeconds),
    minWatchSeconds: cfg.reel.watchTokenMode === "off" ? 0 : minWatchSeconds(cfg.reel, durationSeconds),
    alreadyClaimed: claimedRows.length > 0,
  };
}

/**
 * Pays for a reel by its length (admin-set tiers). With a watch token the
 * claim must come after the minimum watch time; see RewardConfig.reel.
 */
export async function awardReelWatched(
  userId: string,
  reelId: number,
  options: ReelClaimOptions = {}
): Promise<RewardResult> {
  const today = getTodayIso();
  const { reel: cfg } = await getRewardConfig();
  const db = await getDb();
  const reelRow = (await db.get("SELECT duration_seconds FROM reels WHERE reel_id = ? AND is_published = 1", [reelId])) as
    | { duration_seconds: number | null }
    | undefined;
  if (!reelRow) {
    const user = await profileAfterWrite(userId, undefined, options);
    return {
      success: false,
      code: "REEL_NOT_FOUND",
      message: "This reel isn't available.",
      coinsEarned: 0,
      newCoinsBalance: user.coins,
      user,
    };
  }
  const durationSeconds = reelRow.duration_seconds ? Math.round(reelRow.duration_seconds) : 0;

  const refuse = (code: ClaimCode, message: string, extra: { retryAfterSeconds?: number; limitReason?: "LIMIT" } = {}) => {
    throw new ClaimRejected({ success: false, code, message, coinsEarned: 0, newCoinsBalance: 0, ...extra });
  };

  return runClaim<RewardResult>({
    userId,
    kind: "reel",
    fingerprint: String(reelId),
    options,
    mismatch: () => claimIdReused("reel"),
    body: async (tx, now) => {
      // Work out what this claim pays (checked before anything is written).
      let coins = reelCoinsForDuration(cfg, durationSeconds);
      let paidBy = "length";
      if (cfg.watchTokenMode !== "off") {
        if (options.watchToken) {
          const check = readWatchToken(options.watchToken, userId, reelId, now);
          if (!check.ok) {
            refuse("INVALID_WATCH_TOKEN", "This watch session isn't valid for this reel. Start the reel again.");
          } else {
            const need = minWatchSeconds(cfg, durationSeconds);
            const elapsed = (now - check.startedAt) / 1000;
            if (elapsed < need) {
              refuse("TOO_EARLY", `Keep watching: the reward unlocks after ${need} seconds.`, {
                retryAfterSeconds: Math.max(1, Math.ceil(need - elapsed)),
              });
            }
          }
        } else if (cfg.watchTokenMode === "required") {
          refuse("WATCH_TOKEN_REQUIRED", "Please update the app to earn reel rewards.");
        } else {
          coins = cfg.noTokenCoins;
          paidBy = "no-token";
        }
      }

      // The primary key on (user_id, reel_id) refuses a second claim from any device.
      const claim = await tx.run(
        `INSERT INTO user_reel_rewards (user_id, reel_id, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id, reel_id) DO NOTHING`,
        [userId, reelId, now]
      );
      if (claim.changes !== 1) {
        return {
          granted: false,
          result: {
            success: false,
            code: "ALREADY_CLAIMED" as const,
            alreadyClaimed: true,
            message: "Reel reward already claimed.",
            coinsEarned: 0,
            newCoinsBalance: 0,
          },
        };
      }

      const slot = await takeDailyRewardSlot(tx, userId, "REEL", today, now, cfg.maxPerDay);
      if (!slot.ok) {
        // Roll back the reel claim so this reel can still be rewarded tomorrow.
        refuse("DAILY_LIMIT", `Daily reel reward limit reached (${cfg.maxPerDay} per day). Come back tomorrow!`, {
          limitReason: "LIMIT",
        });
      }

      const lengthLabel = durationSeconds ? ` (${durationSeconds}s)` : "";
      const row = await creditCoins(tx, userId, coins, "REEL_WATCHED", `Watched Short Reel #${reelId}${lengthLabel}`, now);
      return {
        granted: true,
        row,
        result: {
          success: true,
          message: `Watched short reel! +${coins} coins added.`,
          coinsEarned: coins,
          newCoinsBalance: row.coins,
          reelSeconds: durationSeconds,
          paidBy,
        },
      };
    },
  });
}


// ==========================================
// REDEMPTIONS & PAYMENT SYSTEM
// ==========================================

export async function createRedemptionRequest(data: {
  userId: string;
  coinsAmount: number;
  paymentMethod: string;
  accountTitle: string;
  accountNumber: string;
  bankName?: string;
}, options: RewardOptions = {}): Promise<{ success: boolean; message: string; redemption?: RedemptionRequest; user?: UserProfile }> {
  invalidateCounts("redemptions");
  const db = await getDb();
  const now = Date.now();
  const settings = await getSystemSettings();
  await getRewardConfig(); // signup bonus if the account is new

  if (!Number.isInteger(data.coinsAmount) || data.coinsAmount < settings.minRedeemCoins) {
    return {
      success: false,
      message: `Minimum redemption threshold is ${settings.minRedeemCoins} coins (${(settings.minRedeemCoins * settings.coinToPkrRate).toFixed(2)} PKR).`,
      user: await profileAfterWrite(data.userId, undefined, options),
    };
  }

  const exchangeRate = settings.coinToPkrRate;
  const pkrAmount = Math.round(data.coinsAmount * exchangeRate * 100) / 100;

  const outcome = await db.tx(async (tx) => {
    await ensureUser(tx, data.userId, now);

    // Deduct only if the balance covers it, in one statement.
    const debit = await tx.run(
      "UPDATE users SET coins = coins - ?, updated_at = ? WHERE user_id = ? AND coins >= ?",
      [data.coinsAmount, now, data.userId, data.coinsAmount]
    );
    if (debit.changes !== 1) {
      const row = (await tx.get("SELECT coins FROM users WHERE user_id = ?", [data.userId])) as { coins: number };
      return { ok: false as const, balance: row.coins };
    }

    await tx.run(
      `
      INSERT INTO coin_transactions (user_id, type, amount, description, created_at)
      VALUES (?, 'SPEND', ?, ?, ?)
    `,
      [
        data.userId,
        -data.coinsAmount,
        `Redemption Request: ${data.coinsAmount} coins for ${pkrAmount} PKR via ${data.paymentMethod}`,
        now,
      ]
    );

    const row = (await tx.get(
      `
        INSERT INTO redemption_requests (
          user_id, coins_amount, exchange_rate, pkr_amount,
          payment_method, account_title, account_number, bank_name,
          status, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
        RETURNING *
      `,
      [
        data.userId,
        data.coinsAmount,
        exchangeRate,
        pkrAmount,
        data.paymentMethod.trim(),
        data.accountTitle.trim(),
        data.accountNumber.trim(),
        data.bankName?.trim() || null,
        now,
      ]
    )) as RedemptionRow;

    return { ok: true as const, row };
  });

  const updatedUser = await profileAfterWrite(data.userId, undefined, options);

  if (!outcome.ok) {
    return {
      success: false,
      message: `Insufficient coin balance. You have ${outcome.balance} coins, but requested ${data.coinsAmount}.`,
      user: updatedUser,
    };
  }

  return {
    success: true,
    message: `Redemption request submitted successfully for ${pkrAmount} PKR. An admin will review and process your payout.`,
    redemption: mapRedemptionRequest(outcome.row),
    user: updatedUser,
  };
}

export async function listUserRedemptions(userId: string): Promise<RedemptionRequest[]> {
  const db = await getDb();
  const rows = await db.all(
    `
    SELECT * FROM redemption_requests
    WHERE user_id = ?
    ORDER BY created_at DESC
  `,
    [userId]
  ) as RedemptionRow[];

  return rows.map(mapRedemptionRequest);
}

// ==========================================
// ADMIN LIST PAGING (keyset + cached totals)
// ==========================================
// Admin lists page with a cursor (the last row's sort key) instead of OFFSET,
// so page 500 is as fast as page 1. Totals come from COUNT(*), cached for 60 s
// per filter so paging doesn't re-count the table on every click.

const COUNT_TTL_MS = 60_000;
const countCache = new Map<string, { n: number; at: number }>();

async function cachedCount(table: string, sql: string, params: InValue[]): Promise<number> {
  const key = `${table}|${sql}|${JSON.stringify(params)}`;
  const hit = countCache.get(key);
  if (hit && Date.now() - hit.at < COUNT_TTL_MS) return hit.n;
  const db = await getDb();
  const row = (await db.get(sql, params)) as { count: number };
  if (countCache.size > 500) countCache.clear();
  countCache.set(key, { n: row.count, at: Date.now() });
  return row.count;
}

/** Drop cached totals for a table after rows are added or removed. */
function invalidateCounts(table: string): void {
  for (const key of countCache.keys()) if (key.startsWith(`${table}|`)) countCache.delete(key);
}

export type AdminPage<T> = {
  total: number;
  limit: number;
  offset: number;
  items: T[];
  /** Pass back as `cursor` to get the next page; null on the last page. */
  nextCursor: string | null;
};

async function keysetPage<Row>(opts: {
  table: string;
  select: string; // "SELECT … FROM … [JOIN …]"
  from: string; // "FROM … [JOIN …]" (for the count)
  where: string[];
  params: InValue[];
  orderCols: string[]; // all sorted DESC; the last one must be unique
  rowKey: (row: Row) => (string | number)[];
  limit: number;
  offset: number;
  cursor?: string | null;
}): Promise<{ total: number; rows: Row[]; nextCursor: string | null }> {
  const db = await getDb();
  const baseWhere = opts.where.length ? `WHERE ${opts.where.join(" AND ")}` : "";
  const total = await cachedCount(opts.table, `SELECT COUNT(*) as count ${opts.from} ${baseWhere}`, opts.params);

  const where = [...opts.where];
  const params = [...opts.params];
  const after = decodeCursor(opts.cursor, opts.orderCols.length);
  if (after) {
    if (opts.orderCols.length === 1) {
      where.push(`${opts.orderCols[0]} < ?`);
      params.push(after[0]);
    } else {
      const [c1, c2] = opts.orderCols;
      where.push(`(${c1} < ? OR (${c1} = ? AND ${c2} < ?))`);
      params.push(after[0], after[0], after[1]);
    }
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const order = opts.orderCols.map((c) => `${c} DESC`).join(", ");
  let sql = `${opts.select} ${whereSql} ORDER BY ${order} LIMIT ?`;
  params.push(opts.limit + 1);
  if (!after && opts.offset > 0) {
    // Old offset paging still works for existing callers.
    sql += " OFFSET ?";
    params.push(opts.offset);
  }

  const rows = (await db.all(sql, params)) as Row[];
  const page = rows.slice(0, opts.limit);
  const last = page[page.length - 1];
  return {
    total,
    rows: page,
    nextCursor: rows.length > opts.limit && last ? encodeCursor(opts.rowKey(last)) : null,
  };
}

export async function listRedemptionsAdmin(options: {
  status?: string;
  userId?: string;
  limit?: number;
  offset?: number;
  cursor?: string | null;
}): Promise<AdminPage<RedemptionRequest>> {
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const offset = Math.max(0, options.offset ?? 0);
  const where: string[] = [];
  const params: InValue[] = [];
  if (options.status && options.status !== "all") {
    where.push("status = ?");
    params.push(options.status.toUpperCase());
  }
  if (options.userId?.trim()) {
    where.push("user_id LIKE ?");
    params.push(`%${options.userId.trim()}%`);
  }
  const { total, rows, nextCursor } = await keysetPage<RedemptionRow>({
    table: "redemptions",
    select: "SELECT * FROM redemption_requests",
    from: "FROM redemption_requests",
    where,
    params,
    orderCols: ["created_at", "id"],
    rowKey: (r) => [r.created_at, r.id],
    limit,
    offset,
    cursor: options.cursor,
  });
  const items = rows.map(mapRedemptionRequest);
  // Many accounts cashing out to one wallet is the usual sign of farmed accounts.
  const numbers = [...new Set(items.map((r) => r.accountNumber).filter(Boolean))];
  if (numbers.length) {
    const db = await getDb();
    const shared = (await db.all(
      `SELECT account_number, COUNT(DISTINCT user_id) AS users FROM redemption_requests
       WHERE account_number IN (${numbers.map(() => "?").join(",")}) GROUP BY account_number`,
      numbers
    )) as { account_number: string; users: number }[];
    const byNumber = new Map(shared.map((s) => [s.account_number, Number(s.users)]));
    for (const r of items) r.otherUsersWithAccount = Math.max(0, (byNumber.get(r.accountNumber) ?? 1) - 1);
  }
  return { total, limit, offset, nextCursor, items };
}

export async function processRedemptionAdmin(
  id: number,
  data: {
    action: "PAID" | "REJECTED";
    transactionRef?: string;
    receiptUrl?: string;
    adminNotes?: string;
  }
): Promise<{ success: boolean; message: string; redemption?: RedemptionRequest }> {
  invalidateCounts("redemptions");
  const db = await getDb();
  const now = Date.now();

  if (data.action === "PAID") {
    if (!data.transactionRef?.trim()) {
      return { success: false, message: "Transaction ID / Reference is mandatory when marking as PAID." };
    }
  }

  const outcome = await db.tx(async (tx) => {
    const existing = (await tx.get("SELECT * FROM redemption_requests WHERE id = ?", [id])) as
      | RedemptionRow
      | undefined;
    if (!existing) {
      return { ok: false as const, message: "Redemption request not found" };
    }

    // `AND status = 'PENDING'` makes the transition happen at most once,
    // so a request can never be both paid and refunded, or refunded twice.
    if (data.action === "PAID") {
      const res = await tx.run(
        `
        UPDATE redemption_requests
        SET status = 'PAID', transaction_ref = ?, receipt_url = ?, admin_notes = ?, processed_at = ?
        WHERE id = ? AND status = 'PENDING'
      `,
        [data.transactionRef!.trim(), data.receiptUrl?.trim() || null, data.adminNotes?.trim() || null, now, id]
      );
      if (res.changes !== 1) {
        return { ok: false as const, message: `Request is already ${existing.status}` };
      }
    } else {
      const res = await tx.run(
        `
        UPDATE redemption_requests
        SET status = 'REJECTED', admin_notes = ?, processed_at = ?
        WHERE id = ? AND status = 'PENDING'
      `,
        [data.adminNotes?.trim() || null, now, id]
      );
      if (res.changes !== 1) {
        return { ok: false as const, message: `Request is already ${existing.status}` };
      }

      // Refund coins back to user
      await ensureUser(tx, existing.user_id, now);
      await creditCoins(
        tx,
        existing.user_id,
        existing.coins_amount,
        "ADMIN_ADJUSTMENT",
        `Refund for Rejected Redemption #${id}: ${data.adminNotes || "Rejected by administrator"}`,
        now
      );
    }

    const updated = (await tx.get("SELECT * FROM redemption_requests WHERE id = ?", [id])) as RedemptionRow;
    return { ok: true as const, updated };
  });

  if (!outcome.ok) {
    return { success: false, message: outcome.message };
  }

  return {
    success: true,
    message: `Redemption #${id} marked as ${data.action} successfully`,
    redemption: mapRedemptionRequest(outcome.updated),
  };
}

// ==========================================
// ADMIN DASHBOARD & CRUD QUERIES
// ==========================================

// The dashboard aggregates whole tables; cache it briefly so repeated page loads
// and multiple admins don't re-scan users/transactions every time.
const STATS_TTL_MS = 60_000;
let statsCache: { value: AdminDashboardStats; expiresAt: number } | null = null;

export async function getAdminDashboardStats(): Promise<AdminDashboardStats> {
  if (statsCache && statsCache.expiresAt > Date.now()) return statsCache.value;
  const value = await computeAdminDashboardStats();
  statsCache = { value, expiresAt: Date.now() + STATS_TTL_MS };
  return value;
}

async function computeAdminDashboardStats(): Promise<AdminDashboardStats> {
  const db = await getDb();
  const today = getTodayIso();

  const dramasRow = (await db.get(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN is_published = 1 THEN 1 ELSE 0 END) as published,
      SUM(CASE WHEN is_published = 0 THEN 1 ELSE 0 END) as draft
    FROM dramas
  `)) as { total: number; published: number; draft: number };

  const epRow = (await db.get(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN is_published = 1 THEN 1 ELSE 0 END) as published
    FROM episodes
  `)) as { total: number; published: number };

  const reelsRow = (await db.get(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN is_published = 1 THEN 1 ELSE 0 END) as published,
      SUM(CASE WHEN is_published = 0 THEN 1 ELSE 0 END) as draft
    FROM reels
  `)) as { total: number; published: number; draft: number };

  const usersRow = (await db.get(`
    SELECT
      COUNT(*) as total,
      COALESCE(SUM(coins), 0) as totalCoins,
      SUM(CASE WHEN streak_day > 0 AND last_check_in_date >= ? THEN 1 ELSE 0 END) as activeStreaks
    FROM users
  `, [previousDayIso(today)])) as { total: number; totalCoins: number; activeStreaks: number };

  const txCountRow = (await db.get("SELECT COUNT(*) as count FROM coin_transactions")) as {
    count: number;
  };

  // Redemptions stats
  const redemptionsRow = (await db.get(`
    SELECT
      SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pendingCount,
      COALESCE(SUM(CASE WHEN status = 'PENDING' THEN pkr_amount ELSE 0 END), 0) as pendingPkr,
      COALESCE(SUM(CASE WHEN status = 'PAID' THEN pkr_amount ELSE 0 END), 0) as paidPkr
    FROM redemption_requests
  `)) as { pendingCount: number; pendingPkr: number; paidPkr: number };

  const recentTxRows = (await db.all(`
    SELECT id, user_id, type, amount, description, created_at
    FROM coin_transactions
    ORDER BY created_at DESC
    LIMIT 10
  `)) as TransactionRow[];

  const recentUserRows = (await db.all(`
    SELECT * FROM users
    ORDER BY updated_at DESC
    LIMIT 8
  `)) as UserRow[];

  return {
    totalDramas: dramasRow?.total || 0,
    publishedDramas: dramasRow?.published || 0,
    draftDramas: dramasRow?.draft || 0,
    totalEpisodes: epRow?.total || 0,
    publishedEpisodes: epRow?.published || 0,
    totalReels: reelsRow?.total || 0,
    publishedReels: reelsRow?.published || 0,
    draftReels: reelsRow?.draft || 0,
    totalUsers: usersRow?.total || 0,
    totalCoinsInCirculation: usersRow?.totalCoins || 0,
    totalTransactions: txCountRow?.count || 0,
    activeStreaksCount: usersRow?.activeStreaks || 0,
    pendingRedemptionsCount: redemptionsRow?.pendingCount || 0,
    pendingRedemptionsPkr: redemptionsRow?.pendingPkr || 0,
    totalPaidPkr: redemptionsRow?.paidPkr || 0,
    recentTransactions: recentTxRows.map((t) => ({
      id: t.id,
      userId: t.user_id,
      type: t.type as CoinTransaction["type"],
      amount: t.amount,
      description: t.description,
      createdAt: t.created_at,
    })),
    recentUsers: recentUserRows.map((u) => buildUserProfile(u, [], today)),
  };
}

export type DramaAdminFilter = {
  query?: string;
  status?: "all" | "published" | "draft";
  /** Only dramas created by this staff member ("admin" / "mod:<id>"). */
  createdById?: string;
};

/** WHERE clauses for the admin dramas list (no table alias). */
function dramaAdminFilter(options: DramaAdminFilter): { where: string[]; params: InValue[] } {
  const query = options.query?.trim();
  const status = options.status || "all";
  const where: string[] = [];
  const params: InValue[] = [];
  if (query) {
    where.push("(title LIKE ? OR synopsis LIKE ? OR slug LIKE ?)");
    params.push(`%${query}%`, `%${query}%`, `%${query}%`);
  }
  if (status === "published") where.push("is_published = 1");
  else if (status === "draft") where.push("is_published = 0");
  if (options.createdById) {
    where.push("created_by_id = ?");
    params.push(options.createdById);
  }
  return { where, params };
}

export async function listDramasAdmin(options: {
  query?: string;
  status?: "all" | "published" | "draft";
  createdById?: string;
  limit?: number;
  offset?: number;
  cursor?: string | null;
}): Promise<AdminPage<DramaCard>> {
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const offset = Math.max(0, options.offset ?? 0);
  const { where, params } = dramaAdminFilter(options);

  const { total, rows, nextCursor } = await keysetPage<DramaListRow>({
    table: "dramas",
    select:
      "SELECT drama_id, slug, title, cover, play_count, episode_count, latest_episode_label, is_published, created_by_id, created_by_name FROM dramas",
    from: "FROM dramas",
    where,
    params,
    orderCols: ["drama_id"],
    rowKey: (r) => [r.drama_id],
    limit,
    offset,
    cursor: options.cursor,
  });
  return { total, limit, offset, nextCursor, items: rows.map(mapDramaCard) };
}

export async function createDramaAdmin(data: {
  title: string;
  slug?: string;
  cover?: string;
  synopsis?: string;
  tags?: string[];
  playCount?: number;
  likeCount?: number;
  episodeCount?: number;
  latestEpisodeLabel?: string;
  isPublished?: boolean;
  /** Who created it (for moderator permissions). */
  createdBy?: { id: string; name: string } | null;
  /** Bucket folder already used for this drama's cover (from a cover upload before it existed). */
  storageFolder?: string | null;
}): Promise<DramaCard> {
  invalidateCounts("dramas");
  const db = await getDb();
  const slug =
    (data.slug?.trim() ||
      data.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")) +
    "-" +
    Date.now().toString().slice(-4);
  const tagsJson = JSON.stringify(data.tags ?? []);
  const now = Date.now();
  const isPublishedVal = data.isPublished ? 1 : 0;
  // New IDs always go above every ID used before (old dramas, rewards, reels),
  // so a new drama never inherits someone's old episode rewards.
  const floor = Number(await getAdminConfig("drama_id_floor").catch(() => null)) || 0;

  const insert = () => db.run(
    `
    INSERT INTO dramas (
      drama_id,
      slug, title, cover, synopsis, tags_json,
      play_count, like_count, episode_count, latest_episode_label,
      is_published, created_at, updated_at,
      created_by_id, created_by_name, storage_folder
    )
    VALUES (MAX(COALESCE((SELECT MAX(drama_id) FROM dramas), 0), ?) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
    [
      floor,
      slug,
      data.title.trim(),
      data.cover?.trim() || null,
      data.synopsis?.trim() || null,
      tagsJson,
      data.playCount ?? 0,
      data.likeCount ?? 0,
      data.episodeCount ?? 0,
      data.latestEpisodeLabel?.trim() || null,
      isPublishedVal,
      now,
      now,
      data.createdBy?.id ?? null,
      data.createdBy?.name ?? null,
      data.storageFolder ?? null,
    ]
  );
  // Two dramas created at the same moment can pick the same ID: retry.
  for (let attempt = 0; ; attempt++) {
    try {
      await insert();
      break;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (attempt >= 4 || !/UNIQUE constraint failed: dramas\.drama_id|PRIMARY KEY/i.test(message)) throw err;
    }
  }

  const row = (await db.get("SELECT * FROM dramas WHERE slug = ?", [slug])) as DramaDetailRow;
  return mapDramaCard(row);
}

export type DramaOwnerInfo = {
  dramaId: number;
  title: string | null;
  createdById: string | null;
  createdByName: string | null;
  storageFolder: string | null;
};

/** Who owns a drama and which bucket folder it uses (for permission checks and uploads). */
export async function getDramaOwnerInfo(dramaId: number): Promise<DramaOwnerInfo | null> {
  const db = await getDb();
  const row = (await db.get(
    "SELECT drama_id, title, created_by_id, created_by_name, storage_folder FROM dramas WHERE drama_id = ?",
    [dramaId]
  )) as
    | { drama_id: number; title: string | null; created_by_id: string | null; created_by_name: string | null; storage_folder: string | null }
    | undefined;
  return row
    ? {
        dramaId: row.drama_id,
        title: row.title,
        createdById: row.created_by_id,
        createdByName: row.created_by_name,
        storageFolder: row.storage_folder,
      }
    : null;
}

/** True if another drama already uses this bucket folder. */
export async function dramaStorageFolderInUse(folder: string): Promise<boolean> {
  const db = await getDb();
  return Boolean(await db.get("SELECT 1 FROM dramas WHERE storage_folder = ? LIMIT 1", [folder]));
}

/**
 * The drama's bucket folder, assigned on first use (`proposed`, normally
 * "<id>-<title-slug>") and then kept, even if the title changes later.
 */
export async function ensureDramaStorageFolder(dramaId: number, proposed: string): Promise<string | null> {
  const db = await getDb();
  await db.run("UPDATE dramas SET storage_folder = ? WHERE drama_id = ? AND storage_folder IS NULL", [proposed, dramaId]);
  const row = (await db.get("SELECT storage_folder FROM dramas WHERE drama_id = ?", [dramaId])) as
    | { storage_folder: string | null }
    | undefined;
  return row?.storage_folder ?? null;
}

export async function updateDramaAdmin(
  dramaId: number,
  data: {
    title?: string;
    cover?: string;
    synopsis?: string;
    tags?: string[];
    playCount?: number;
    likeCount?: number;
    episodeCount?: number;
    latestEpisodeLabel?: string;
    isPublished?: boolean;
  }
): Promise<DramaDetail | null> {
  invalidateCounts("dramas");
  const db = await getDb();
  const existing = await getDrama(dramaId, true);
  if (!existing) return null;

  const updates: string[] = ["updated_at = ?"];
  const params: unknown[] = [Date.now()];

  if (data.title !== undefined) {
    updates.push("title = ?");
    params.push(data.title.trim());
  }
  if (data.cover !== undefined) {
    updates.push("cover = ?");
    params.push(data.cover.trim() || null);
  }
  if (data.synopsis !== undefined) {
    updates.push("synopsis = ?");
    params.push(data.synopsis.trim() || null);
  }
  if (data.tags !== undefined) {
    updates.push("tags_json = ?");
    params.push(JSON.stringify(data.tags));
  }
  if (data.playCount !== undefined) {
    updates.push("play_count = ?");
    params.push(data.playCount);
  }
  if (data.likeCount !== undefined) {
    updates.push("like_count = ?");
    params.push(data.likeCount);
  }
  if (data.episodeCount !== undefined) {
    updates.push("episode_count = ?");
    params.push(data.episodeCount);
  }
  if (data.latestEpisodeLabel !== undefined) {
    updates.push("latest_episode_label = ?");
    params.push(data.latestEpisodeLabel.trim() || null);
  }
  if (data.isPublished !== undefined) {
    updates.push("is_published = ?");
    params.push(data.isPublished ? 1 : 0);
  }

  params.push(dramaId);
  await db.run(`UPDATE dramas SET ${updates.join(", ")} WHERE drama_id = ?`, params as InValue[]);

  if (data.cover !== undefined && (data.cover.trim() || null) !== (existing.cover ?? null)) {
    await enqueueFileDeletes(db, "dramas", [existing.cover]);
  }

  return getDrama(dramaId, true);
}

/**
 * Deletes a drama with its episodes and linked reels. `mayDeleteReel` (for
 * moderators) limits which linked reels are deleted: the others are only
 * unlinked from the drama and stay. `mayDeleteDrama` is checked inside the
 * transaction; returns false if the drama is missing or not allowed.
 */
export async function deleteDramaAdmin(
  dramaId: number,
  opts: { mayDeleteDrama?: (createdById: string | null) => boolean; mayDeleteReel?: (createdById: string | null) => boolean } = {}
): Promise<boolean> {
  invalidateCounts("dramas");
  invalidateCounts("reels");
  const db = await getDb();
  return db.tx(async (tx) => {
    const drama = (await tx.get("SELECT cover, created_by_id FROM dramas WHERE drama_id = ?", [dramaId])) as
      | { cover: string | null; created_by_id: string | null }
      | undefined;
    if (!drama) return false;
    if (opts.mayDeleteDrama && !opts.mayDeleteDrama(drama.created_by_id ?? null)) return false;
    const episodes = (await tx.all("SELECT url, thumbnail_url FROM episodes WHERE drama_id = ?", [dramaId])) as {
      url: string | null;
      thumbnail_url: string | null;
    }[];
    const allReels = (await tx.all("SELECT reel_id, video_url, thumbnail_url, created_by_id FROM reels WHERE drama_id = ?", [
      dramaId,
    ])) as { reel_id: number; video_url: string | null; thumbnail_url: string | null; created_by_id: string | null }[];
    const reels = opts.mayDeleteReel ? allReels.filter((r) => opts.mayDeleteReel!(r.created_by_id ?? null)) : allReels;
    const kept = allReels.filter((r) => !reels.includes(r));

    await tx.run("DELETE FROM episodes WHERE drama_id = ?", [dramaId]);
    if (reels.length) {
      await tx.run(`DELETE FROM reels WHERE reel_id IN (${reels.map(() => "?").join(",")})`, reels.map((r) => r.reel_id));
    }
    if (kept.length) {
      await tx.run(
        `UPDATE reels SET drama_id = NULL, episode_number = NULL WHERE reel_id IN (${kept.map(() => "?").join(",")})`,
        kept.map((r) => r.reel_id)
      );
    }
    await tx.run("DELETE FROM dramas WHERE drama_id = ?", [dramaId]);

    await enqueueFileDeletes(tx, "dramas", [drama.cover, ...episodes.flatMap((e) => [e.url, e.thumbnail_url])]);
    await enqueueFileDeletes(tx, "reels", reels.flatMap((r) => [r.video_url, r.thumbnail_url]));
    return true;
  });
}

/**
 * Admin: deletes many dramas (with their episodes and linked reels, like a
 * single delete). Pass ids, or a filter (+ ids to keep) to delete every drama
 * matching the admin list's search/status. Batches of 25 dramas, each one
 * write transaction; files go to the Backblaze delete queue.
 */
export async function bulkDeleteDramasAdmin(
  target: { dramaIds: number[] } | { filter: DramaAdminFilter; excludeIds?: number[] }
): Promise<number> {
  const BATCH = 25;
  const db = await getDb();
  let deleted = 0;

  const deleteIds = async (ids: number[]) => {
    if (!ids.length) return 0;
    const ph = ids.map(() => "?").join(",");
    return db.tx(async (tx) => {
      const covers = (await tx.all(`SELECT cover FROM dramas WHERE drama_id IN (${ph})`, ids)) as { cover: string | null }[];
      const eps = (await tx.all(`SELECT url, thumbnail_url FROM episodes WHERE drama_id IN (${ph})`, ids)) as {
        url: string | null;
        thumbnail_url: string | null;
      }[];
      const reels = (await tx.all(`SELECT video_url, thumbnail_url FROM reels WHERE drama_id IN (${ph})`, ids)) as {
        video_url: string | null;
        thumbnail_url: string | null;
      }[];
      await tx.run(`DELETE FROM episodes WHERE drama_id IN (${ph})`, ids);
      await tx.run(`DELETE FROM reels WHERE drama_id IN (${ph})`, ids);
      const res = await tx.run(`DELETE FROM dramas WHERE drama_id IN (${ph})`, ids);
      await enqueueFileDeletes(tx, "dramas", [...covers.map((c) => c.cover), ...eps.flatMap((e) => [e.url, e.thumbnail_url])]);
      await enqueueFileDeletes(tx, "reels", reels.flatMap((r) => [r.video_url, r.thumbnail_url]));
      return res.changes;
    });
  };

  if ("dramaIds" in target) {
    const ids = [...new Set(target.dramaIds.filter((n) => Number.isInteger(n) && n > 0))];
    for (let i = 0; i < ids.length; i += BATCH) deleted += await deleteIds(ids.slice(i, i + BATCH));
  } else {
    const { where, params } = dramaAdminFilter(target.filter);
    const keep = [...new Set((target.excludeIds ?? []).filter((n) => Number.isInteger(n) && n > 0))];
    if (keep.length) {
      where.push(`drama_id NOT IN (${keep.map(() => "?").join(",")})`);
      params.push(...keep);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    for (let guard = 0; guard < 100_000; guard++) {
      const rows = (await db.all(`SELECT drama_id FROM dramas ${whereSql} ORDER BY drama_id LIMIT ?`, [...params, BATCH])) as {
        drama_id: number;
      }[];
      if (!rows.length) break;
      deleted += await deleteIds(rows.map((r) => r.drama_id));
    }
  }
  invalidateCounts("dramas");
  invalidateCounts("reels");
  return deleted;
}

export async function bulkUpdateDramasPublish(
  dramaIds: number[],
  isPublished: boolean
): Promise<number> {
  if (!dramaIds || dramaIds.length === 0) return 0;
  invalidateCounts("dramas");
  const db = await getDb();
  const placeholders = dramaIds.map(() => "?").join(",");
  const pubVal = isPublished ? 1 : 0;
  // Dramas only: each episode keeps its own published / draft setting.
  await db.run(
    `UPDATE dramas SET is_published = ?, updated_at = ? WHERE drama_id IN (${placeholders})`,
    [pubVal, Date.now(), ...dramaIds] as InValue[]
  );
  return dramaIds.length;
}

export async function bulkUpdateAllDramasPublish(
  isPublished: boolean,
  onlyWithEpisodes = false
): Promise<number> {
  invalidateCounts("dramas");
  const db = await getDb();
  const pubVal = isPublished ? 1 : 0;
  // Dramas only: each episode keeps its own published / draft setting.
  let sql = `UPDATE dramas SET is_published = ?, updated_at = ?`;
  if (onlyWithEpisodes) {
    sql += ` WHERE drama_id IN (SELECT DISTINCT drama_id FROM episodes WHERE is_published = 1)`;
  }
  await db.run(sql, [pubVal, Date.now()] as InValue[]);
  return 1;
}

/** Keeps the drama's episode count and "EP n" label in step with its episodes. */
async function refreshDramaEpisodeStats(q: QueryApi, dramaId: number): Promise<void> {
  await q.run(
    `UPDATE dramas
     SET episode_count = (SELECT COUNT(*) FROM episodes WHERE drama_id = ?),
         latest_episode_label = (SELECT 'EP ' || MAX(ep) FROM episodes WHERE drama_id = ?),
         updated_at = ?
     WHERE drama_id = ?`,
    [dramaId, dramaId, Date.now(), dramaId]
  );
}

export type EpisodeInput = {
  url: string;
  title?: string | null;
  thumbnailUrl?: string | null;
  durationSeconds?: number | null;
  isPublished?: boolean;
};

/**
 * Adds an episode, or replaces the one with that number (its old video and
 * thumbnail files go to the B2 delete queue). On replace, a title / thumbnail /
 * length that isn't sent keeps its current value.
 */
export async function saveEpisodeAdmin(dramaId: number, ep: number, input: EpisodeInput & { createdBy?: { id: string; name: string } | null }): Promise<EpisodeItem[]> {
  const db = await getDb();
  const now = Date.now();
  const url = input.url.trim();
  const title = input.title === undefined ? undefined : input.title?.trim() || null;
  const thumb = input.thumbnailUrl === undefined ? undefined : input.thumbnailUrl?.trim() || null;
  const duration =
    input.durationSeconds === undefined
      ? undefined
      : input.durationSeconds !== null && Number.isFinite(input.durationSeconds) && input.durationSeconds > 0
      ? Math.round(input.durationSeconds)
      : null;

  await db.tx(async (tx) => {
    const old = (await tx.get(
      "SELECT url, title, thumbnail_url, duration_seconds, is_published FROM episodes WHERE drama_id = ? AND ep = ?",
      [dramaId, ep]
    )) as
      | { url: string | null; title: string | null; thumbnail_url: string | null; duration_seconds: number | null; is_published: number }
      | undefined;
    const next = {
      title: title === undefined ? old?.title ?? null : title,
      thumb: thumb === undefined ? old?.thumbnail_url ?? null : thumb,
      duration: duration === undefined ? (old?.duration_seconds !== null && old?.duration_seconds !== undefined ? Math.round(old.duration_seconds) : null) : duration,
      published: input.isPublished === undefined ? (old ? old.is_published : 1) : input.isPublished ? 1 : 0,
    };
    await tx.run(
      `INSERT INTO episodes (drama_id, ep, title, url, thumbnail_url, duration_seconds, is_published, created_by_id, created_by_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(drama_id, ep) DO UPDATE SET
         title = excluded.title, url = excluded.url, thumbnail_url = excluded.thumbnail_url,
         duration_seconds = excluded.duration_seconds, is_published = excluded.is_published, created_by_id = COALESCE(episodes.created_by_id, excluded.created_by_id), created_by_name = COALESCE(episodes.created_by_name, excluded.created_by_name),
         updated_at = excluded.updated_at`,
      [dramaId, ep, next.title, url, next.thumb, next.duration, next.published, input.createdBy?.id ?? null, input.createdBy?.name ?? null, now, now]
    );
    await refreshDramaEpisodeStats(tx, dramaId);
    const replaced: (string | null)[] = [];
    if (old?.url && old.url !== url) replaced.push(old.url);
    if (old?.thumbnail_url && old.thumbnail_url !== next.thumb) replaced.push(old.thumbnail_url);
    if (replaced.length) await enqueueFileDeletes(tx, "dramas", replaced);
  });

  return listEpisodes(dramaId, true);
}

/** Changes an episode's title and/or published state. Returns null if there's no such episode. */
export async function updateEpisodeAdmin(
  dramaId: number,
  ep: number,
  changes: { title?: string | null; isPublished?: boolean }
): Promise<EpisodeItem[] | null> {
  const db = await getDb();
  const sets: string[] = ["updated_at = ?"];
  const params: InValue[] = [Date.now()];
  if (changes.title !== undefined) {
    sets.push("title = ?");
    params.push(changes.title?.trim() || null);
  }
  if (changes.isPublished !== undefined) {
    sets.push("is_published = ?");
    params.push(changes.isPublished ? 1 : 0);
  }
  const res = await db.run(`UPDATE episodes SET ${sets.join(", ")} WHERE drama_id = ? AND ep = ?`, [...params, dramaId, ep]);
  if (res.changes !== 1) return null;
  return listEpisodes(dramaId, true);
}

export async function updateEpisodePublishAdmin(dramaId: number, ep: number, isPublished: boolean): Promise<EpisodeItem[]> {
  return (await updateEpisodeAdmin(dramaId, ep, { isPublished })) ?? listEpisodes(dramaId, true);
}

export async function deleteEpisodeAdmin(dramaId: number, ep: number): Promise<EpisodeItem[]> {
  const db = await getDb();
  await db.tx(async (tx) => {
    const row = (await tx.get("SELECT url, thumbnail_url FROM episodes WHERE drama_id = ? AND ep = ?", [dramaId, ep])) as
      | { url: string | null; thumbnail_url: string | null }
      | undefined;
    await tx.run("DELETE FROM episodes WHERE drama_id = ? AND ep = ?", [dramaId, ep]);
    await refreshDramaEpisodeStats(tx, dramaId);
    if (row) await enqueueFileDeletes(tx, "dramas", [row.url, row.thumbnail_url]);
  });

  return listEpisodes(dramaId, true);
}

// ==========================================
// REELS ADMIN CRUD
// ==========================================

export type ReelAdminFilter = {
  query?: string;
  status?: "all" | "published" | "draft" | "pending";
  dramaId?: number;
  createdById?: string;
};

/** WHERE clauses for the admin reels list (aliases: r = reels, d = dramas). */
function reelAdminFilter(options: ReelAdminFilter): { where: string[]; params: InValue[] } {
  const query = options.query?.trim();
  const status = options.status || "all";
  const where: string[] = [];
  const params: InValue[] = [];
  if (query) {
    where.push("(r.title LIKE ? OR r.synopsis LIKE ? OR d.title LIKE ?)");
    params.push(`%${query}%`, `%${query}%`, `%${query}%`);
  }
  if (status === "published") where.push("r.is_published = 1");
  else if (status === "draft") where.push("r.is_published = 0");
  else if (status === "pending") where.push("(r.review_status = 'pending' OR r.pending_changes_json IS NOT NULL)");
  if (options.dramaId) {
    where.push("r.drama_id = ?");
    params.push(options.dramaId);
  }
  if (options.createdById) {
    where.push("r.created_by_id = ?");
    params.push(options.createdById);
  }
  return { where, params };
}

export async function listReelsAdmin(options: {
  query?: string;
  /** "pending" = waiting for approval (new reels or pending changes). */
  status?: "all" | "published" | "draft" | "pending";
  dramaId?: number;
  /** Only reels created by this staff member (e.g. "mod:3"). */
  createdById?: string;
  limit?: number;
  offset?: number;
  cursor?: string | null;
}): Promise<AdminPage<AdminReelItem>> {
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const offset = Math.max(0, options.offset ?? 0);
  const { where, params } = reelAdminFilter(options);

  const { total, rows, nextCursor } = await keysetPage<ReelRow>({
    table: "reels",
    select: `SELECT ${REEL_ADMIN_COLUMNS} FROM reels r LEFT JOIN dramas d ON r.drama_id = d.drama_id`,
    from: "FROM reels r LEFT JOIN dramas d ON r.drama_id = d.drama_id",
    where,
    params,
    orderCols: ["r.reel_id"],
    rowKey: (r) => [r.reel_id],
    limit,
    offset,
    cursor: options.cursor,
  });
  return { total, limit, offset, nextCursor, items: rows.map(mapAdminReelItem) };
}

export async function getReelAdmin(reelId: number): Promise<AdminReelItem | null> {
  const db = await getDb();
  const row = (await db.get(
    `SELECT ${REEL_ADMIN_COLUMNS} FROM reels r LEFT JOIN dramas d ON r.drama_id = d.drama_id WHERE r.reel_id = ?`,
    [reelId]
  )) as ReelRow | undefined;
  return row ? mapAdminReelItem(row) : null;
}

/** Number of reels waiting for approval (new reels + pending changes). */
export async function countPendingReviews(): Promise<number> {
  const db = await getDb();
  const row = (await db.get(
    "SELECT COUNT(*) AS n FROM reels WHERE review_status = 'pending' OR pending_changes_json IS NOT NULL"
  )) as { n: number };
  return row.n;
}


export async function createReelAdmin(data: {
  title: string;
  synopsis?: string;
  videoUrl: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
  dramaId?: number | null;
  episodeNumber?: number | null;
  tags?: string[];
  isPublished?: boolean;
  /** Who created it (staff actor id + display name). */
  createdBy?: { id: string; name: string };
  /** Moderator reels start as 'draft' or 'pending' (never published directly). */
  reviewStatus?: ReelReviewStatus;
  /** One part of a longer video split into several reels. */
  part?: { group: string; number: number; count: number } | null;
}): Promise<ReelItem> {
  invalidateCounts("reels");
  const db = await getDb();
  const now = Date.now();
  const tagsJson = JSON.stringify(data.tags ?? []);
  const pubVal = data.isPublished ? 1 : 0;

  const inserted = await db.run(
    `
      INSERT INTO reels (
        title, synopsis, video_url, thumbnail_url, duration_seconds,
        drama_id, episode_number, tags_json, view_count, like_count,
        is_published, created_at, updated_at,
        created_by_id, created_by_name, updated_by_name, review_status, first_published_at,
        part_group, part_number, part_count
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [
      data.title.trim(),
      data.synopsis?.trim() || null,
      data.videoUrl.trim(),
      data.thumbnailUrl?.trim() || null,
      Math.max(0, Math.round(Number(data.durationSeconds) || 0)),
      data.dramaId ?? null,
      data.episodeNumber ?? null,
      tagsJson,
      pubVal,
      now,
      now,
      data.createdBy?.id ?? null,
      data.createdBy?.name ?? null,
      data.createdBy?.name ?? null,
      data.reviewStatus ?? null,
      pubVal ? now : null,
      data.part?.group ?? null,
      data.part?.number ?? null,
      data.part?.count ?? null,
    ]
  );

  const reel = await getReel(Number(inserted.lastInsertRowid), true);

  if (!reel) {
    throw new Error("Reel created, but could not load its details");
  }

  return reel;
}


export async function updateReelAdmin(
  reelId: number,
  data: {
    title?: string;
    synopsis?: string;
    videoUrl?: string;
    thumbnailUrl?: string;
    durationSeconds?: number;
    dramaId?: number | null;
    episodeNumber?: number | null;
    tags?: string[];
    isPublished?: boolean;
    viewCount?: number;
    likeCount?: number;
  },
  editor?: { name: string }
): Promise<ReelItem | null> {
  invalidateCounts("reels");
  const db = await getDb();
  const existing = await getReel(reelId, true);
  if (!existing) return null;

  const updates: string[] = ["updated_at = ?"];
  const params: unknown[] = [Date.now()];

  if (data.title !== undefined) {
    updates.push("title = ?");
    params.push(data.title.trim());
  }
  if (data.synopsis !== undefined) {
    updates.push("synopsis = ?");
    params.push(data.synopsis.trim() || null);
  }
  if (data.videoUrl !== undefined) {
    updates.push("video_url = ?");
    params.push(data.videoUrl.trim());
  }
  if (data.thumbnailUrl !== undefined) {
    updates.push("thumbnail_url = ?");
    params.push(data.thumbnailUrl.trim() || null);
  }
  if (data.durationSeconds !== undefined) {
    updates.push("duration_seconds = ?");
    params.push(Math.max(0, Math.round(Number(data.durationSeconds) || 0)));
  }
  if (data.dramaId !== undefined) {
    updates.push("drama_id = ?");
    params.push(data.dramaId || null);
  }
  if (data.episodeNumber !== undefined) {
    updates.push("episode_number = ?");
    params.push(data.episodeNumber || null);
  }
  if (data.tags !== undefined) {
    updates.push("tags_json = ?");
    params.push(JSON.stringify(data.tags));
  }
  if (data.isPublished !== undefined) {
    updates.push("is_published = ?");
    params.push(data.isPublished ? 1 : 0);
    if (data.isPublished) {
      // An admin publishing a reel also approves it.
      updates.push("first_published_at = COALESCE(first_published_at, ?)", "review_status = NULL", "review_note = NULL");
      params.push(Date.now());
    }
  }
  if (editor) {
    updates.push("updated_by_name = ?");
    params.push(editor.name);
  }
  if (data.viewCount !== undefined) {
    updates.push("view_count = ?");
    params.push(data.viewCount);
  }
  if (data.likeCount !== undefined) {
    updates.push("like_count = ?");
    params.push(data.likeCount);
  }

  params.push(reelId);
  await db.run(`UPDATE reels SET ${updates.join(", ")} WHERE reel_id = ?`, params as InValue[]);

  // A replaced video or thumbnail leaves the old file unused: queue it for deletion.
  const replaced: (string | null | undefined)[] = [];
  if (data.videoUrl !== undefined && data.videoUrl.trim() !== existing.videoUrl) replaced.push(existing.videoUrl);
  if (data.thumbnailUrl !== undefined && (data.thumbnailUrl.trim() || null) !== (existing.thumbnailUrl ?? null)) {
    replaced.push(existing.thumbnailUrl);
  }
  if (replaced.length) await enqueueFileDeletes(db, "reels", replaced);

  return getReel(reelId, true);
}

export async function deleteReelAdmin(reelId: number): Promise<boolean> {
  invalidateCounts("reels");
  const db = await getDb();
  await db.tx(async (tx) => {
    const row = (await tx.get("SELECT video_url, thumbnail_url FROM reels WHERE reel_id = ?", [reelId])) as
      | { video_url: string | null; thumbnail_url: string | null }
      | undefined;
    await tx.run("DELETE FROM reels WHERE reel_id = ?", [reelId]);
    if (row) await enqueueFileDeletes(tx, "reels", [row.video_url, row.thumbnail_url]);
  });
  return true;
}


/**
 * Admin: deletes many reels at once. Pass ids, or a filter (the admin list's
 * search/status) to delete every reel matching it. Works in batches of 200,
 * each batch one write transaction; files go to the Backblaze delete queue.
 * Returns how many reels were deleted.
 */
export async function bulkDeleteReelsAdmin(
  target: { reelIds: number[] } | { filter: ReelAdminFilter; excludeIds?: number[] }
): Promise<number> {
  const BATCH = 200;
  const db = await getDb();
  let deleted = 0;

  const deleteIds = async (ids: number[]) => {
    if (!ids.length) return 0;
    const ph = ids.map(() => "?").join(",");
    return db.tx(async (tx) => {
      const rows = (await tx.all(`SELECT video_url, thumbnail_url FROM reels WHERE reel_id IN (${ph})`, ids)) as {
        video_url: string | null;
        thumbnail_url: string | null;
      }[];
      const res = await tx.run(`DELETE FROM reels WHERE reel_id IN (${ph})`, ids);
      await enqueueFileDeletes(tx, "reels", rows.flatMap((r) => [r.video_url, r.thumbnail_url]));
      return res.changes;
    });
  };

  if ("reelIds" in target) {
    const ids = [...new Set(target.reelIds.filter((n) => Number.isInteger(n) && n > 0))];
    for (let i = 0; i < ids.length; i += BATCH) deleted += await deleteIds(ids.slice(i, i + BATCH));
  } else {
    const { where, params } = reelAdminFilter(target.filter);
    // Reels the admin chose to keep.
    const keep = [...new Set((target.excludeIds ?? []).filter((n) => Number.isInteger(n) && n > 0))];
    if (keep.length) {
      where.push(`r.reel_id NOT IN (${keep.map(() => "?").join(",")})`);
      params.push(...keep);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    // Keep taking the first batch of matches until none are left.
    for (let guard = 0; guard < 10_000; guard++) {
      const rows = (await db.all(
        `SELECT r.reel_id FROM reels r LEFT JOIN dramas d ON r.drama_id = d.drama_id ${whereSql} ORDER BY r.reel_id LIMIT ?`,
        [...params, BATCH]
      )) as { reel_id: number }[];
      if (!rows.length) break;
      deleted += await deleteIds(rows.map((r) => r.reel_id));
    }
  }
  invalidateCounts("reels");
  return deleted;
}

export async function bulkUpdateReelsPublish(
  reelIds: number[],
  isPublished: boolean
): Promise<number> {
  if (reelIds.length === 0) return 0;

  invalidateCounts("reels");
  const db = await getDb();
  const placeholders = reelIds.map(() => "?").join(",");
  const now = Date.now();
  await db.run(
    isPublished
      ? `UPDATE reels
         SET is_published = 1, updated_at = ?, first_published_at = COALESCE(first_published_at, ?),
             review_status = NULL, review_note = NULL
         WHERE reel_id IN (${placeholders})`
      : `UPDATE reels SET is_published = 0, updated_at = ? WHERE reel_id IN (${placeholders})`,
    isPublished ? [now, now, ...reelIds] : [now, ...reelIds]
  );

  return reelIds.length;
}


// ==========================================
// USER ADMIN QUERIES
// ==========================================

export async function listUsersAdmin(options: {
  query?: string;
  limit?: number;
  offset?: number;
  cursor?: string | null;
}): Promise<AdminPage<UserProfile>> {
  const today = getTodayIso();
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const offset = Math.max(0, options.offset ?? 0);
  const query = options.query?.trim();
  const where: string[] = [];
  const params: InValue[] = [];
  if (query) {
    where.push("(user_id LIKE ? OR google_email LIKE ?)");
    params.push(`%${query}%`, `%${query}%`);
  }

  const { total, rows, nextCursor } = await keysetPage<UserRow>({
    table: "users",
    select: "SELECT * FROM users",
    from: "FROM users",
    where,
    params,
    orderCols: ["updated_at", "user_id"],
    rowKey: (u) => [u.updated_at, u.user_id],
    limit,
    offset,
    cursor: options.cursor,
  });
  // Transactions are loaded per user on demand (/api/admin/transactions), not for the whole list.
  return { total, limit, offset, nextCursor, items: rows.map((u) => buildUserProfile(u, [], today)) };
}

export async function updateUserCoinsAdmin(
  userId: string,
  newCoins: number,
  streakDay?: number,
  description: string = "Admin Adjustment"
): Promise<UserProfile> {
  const db = await getDb();
  const now = Date.now();

  await db.tx(async (tx) => {
    await ensureUser(tx, userId, now);
    const row = (await tx.get("SELECT coins, streak_day FROM users WHERE user_id = ?", [userId])) as {
      coins: number;
      streak_day: number;
    };
    const diff = newCoins - row.coins;
    const sDay = streakDay !== undefined ? streakDay : row.streak_day;

    await tx.run("UPDATE users SET coins = ?, streak_day = ?, updated_at = ? WHERE user_id = ?", [
      newCoins,
      sDay,
      now,
      userId,
    ]);

    if (diff !== 0) {
      await tx.run(
        `
        INSERT INTO coin_transactions (user_id, type, amount, description, created_at)
        VALUES (?, 'ADMIN_ADJUSTMENT', ?, ?, ?)
      `,
        [userId, diff, description, now]
      );
    }
  });

  return getOrCreateUser(userId);
}

// ------------------------------------------------------------------
// Account deletion requested by the user (Google Play requirement)
// ------------------------------------------------------------------

/** Days between the request and the actual deletion; the user can cancel until then. */
export const ACCOUNT_DELETION_GRACE_DAYS = 7;

export type DeletionStatus = { deletionRequestedAt: number | null; deletionDueAt: number | null };

export async function getDeletionStatus(userId: string): Promise<DeletionStatus | null> {
  const db = await getDb();
  const row = (await db.get("SELECT deletion_requested_at, deletion_due_at FROM users WHERE user_id = ?", [userId])) as
    | { deletion_requested_at: number | null; deletion_due_at: number | null }
    | undefined;
  if (!row) return null;
  return { deletionRequestedAt: row.deletion_requested_at ?? null, deletionDueAt: row.deletion_due_at ?? null };
}

/**
 * Schedules the account for deletion. Refused while a payout is still waiting
 * (it has to be paid or rejected first). Signs the account out everywhere.
 * Asking again keeps the first date.
 */
export async function requestAccountDeletion(
  userId: string
): Promise<{ ok: true; status: DeletionStatus } | { ok: false; reason: "not_found" | "payout_pending" }> {
  const db = await getDb();
  const now = Date.now();
  const due = now + ACCOUNT_DELETION_GRACE_DAYS * 86_400_000;
  const result = await db.tx(async (tx) => {
    const user = await tx.get("SELECT user_id FROM users WHERE user_id = ?", [userId]);
    if (!user) return { ok: false as const, reason: "not_found" as const };
    const pending = await tx.get("SELECT 1 AS hit FROM redemption_requests WHERE user_id = ? AND status = 'PENDING' LIMIT 1", [userId]);
    if (pending) return { ok: false as const, reason: "payout_pending" as const };
    const row = (await tx.get(
      `UPDATE users SET deletion_requested_at = COALESCE(deletion_requested_at, ?),
         deletion_due_at = COALESCE(deletion_due_at, ?), updated_at = ?
       WHERE user_id = ? RETURNING deletion_requested_at, deletion_due_at`,
      [now, due, now, userId]
    )) as { deletion_requested_at: number; deletion_due_at: number };
    await tx.run("UPDATE user_refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", [now, userId]);
    return {
      ok: true as const,
      status: { deletionRequestedAt: row.deletion_requested_at, deletionDueAt: row.deletion_due_at },
    };
  });
  return result;
}

/** Keeps the account. Returns false if there was no such account. */
export async function cancelAccountDeletion(userId: string): Promise<boolean> {
  const db = await getDb();
  const res = await db.run(
    "UPDATE users SET deletion_requested_at = NULL, deletion_due_at = NULL, updated_at = ? WHERE user_id = ?",
    [Date.now(), userId]
  );
  return res.changes > 0;
}

/** The app account linked to this Google account, without creating one. */
export async function findUserIdByGoogleSub(googleSub: string): Promise<string | null> {
  const db = await getDb();
  const row = (await db.get("SELECT user_id FROM users WHERE google_sub = ?", [googleSub])) as { user_id: string } | undefined;
  return row?.user_id ?? null;
}

/**
 * Owner of paid payouts kept after their accounts were deleted. "#" can't be in
 * a real user id (see USER_ID_PATTERN), so no app can sign in as it.
 */
export const DELETED_ACCOUNTS_USER_ID = "#deleted";

/**
 * Deletes the account and its data. Paid payouts are kept for the accounts
 * (amount, date, receipt) with the bank/wallet details removed and moved to
 * DELETED_ACCOUNTS_USER_ID; everything else about the user is deleted.
 */
async function purgeUserData(userId: string): Promise<void> {
  invalidateCounts("users");
  const db = await getDb();
  await db.tx(async (tx) => {
    const now = Date.now();
    const paid = await tx.get("SELECT 1 AS hit FROM redemption_requests WHERE user_id = ? AND status = 'PAID' LIMIT 1", [userId]);
    if (paid) {
      await tx.run(
        `INSERT INTO users (user_id, coins, streak_day, last_check_in_date, created_at, updated_at)
         VALUES (?, 0, 0, NULL, ?, ?) ON CONFLICT(user_id) DO NOTHING`,
        [DELETED_ACCOUNTS_USER_ID, now, now]
      );
      await tx.run(
        `UPDATE redemption_requests
         SET user_id = ?, account_title = '[deleted]', account_number = '[deleted]', bank_name = NULL
         WHERE user_id = ? AND status = 'PAID'`,
        [DELETED_ACCOUNTS_USER_ID, userId]
      );
    }
    await tx.run("DELETE FROM coin_transactions WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM redemption_requests WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_episode_rewards WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_refresh_tokens WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM reward_claim_keys WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_reel_rewards WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_reel_likes WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_drama_likes WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_episode_likes WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_daily_reward_counts WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM referrals WHERE referee_user_id = ?", [userId]);
    await deleteCommunityData(tx, userId);
    await tx.run("DELETE FROM users WHERE user_id = ?", [userId]);
  });
}

/**
 * Account deletion: the user's community uploads (published reels and every
 * stored file), creator profile, blocks, hidden reels and the reports they
 * made. Reports about them are kept with the reel id only. Files go to the
 * Backblaze delete queue.
 */
async function deleteCommunityData(tx: QueryApi, userId: string): Promise<void> {
  const reels = (await tx.all("SELECT video_url, thumbnail_url FROM reels WHERE uploader_user_id = ?", [userId])) as {
    video_url: string | null;
    thumbnail_url: string | null;
  }[];
  if (reels.length) {
    await tx.run("DELETE FROM reels WHERE uploader_user_id = ?", [userId]);
    await enqueueFileDeletes(tx, "reels", reels.flatMap((r) => [r.video_url, r.thumbnail_url]));
  }
  const files = (await tx.all("SELECT video_file, thumb_file FROM user_uploads WHERE user_id = ?", [userId])) as {
    video_file: string;
    thumb_file: string | null;
  }[];
  const now = Date.now();
  for (const name of files.flatMap((f) => [f.video_file, f.thumb_file]).filter((n): n is string => Boolean(n))) {
    await tx.run(
      `INSERT INTO b2_delete_queue (folder_type, file_name, enqueued_at, next_attempt_at)
       VALUES ('reels', ?, ?, ?) ON CONFLICT DO NOTHING`,
      [name, now, now]
    );
  }
  await tx.run("DELETE FROM user_uploads WHERE user_id = ?", [userId]);
  await tx.run("DELETE FROM creator_profiles WHERE user_id = ?", [userId]);
  await tx.run("DELETE FROM user_blocks WHERE blocker_id = ? OR blocked_user_id = ?", [userId, userId]);
  await tx.run("DELETE FROM user_hidden_reels WHERE user_id = ?", [userId]);
  await tx.run("DELETE FROM content_reports WHERE reporter_id = ?", [userId]);
  await tx.run("UPDATE content_reports SET uploader_user_id = NULL WHERE uploader_user_id = ?", [userId]);
}

/**
 * Deletes accounts whose waiting period is over (run daily by the cron job).
 * Accounts with a payout still waiting are skipped until it's settled.
 */
export async function purgeDueAccountDeletions(limit = 100): Promise<{ deleted: string[]; waitingForPayout: string[] }> {
  const db = await getDb();
  const rows = (await db.all(
    `SELECT u.user_id,
       EXISTS (SELECT 1 FROM redemption_requests r WHERE r.user_id = u.user_id AND r.status = 'PENDING') AS pending
     FROM users u WHERE u.deletion_due_at IS NOT NULL AND u.deletion_due_at <= ?
     ORDER BY u.deletion_due_at LIMIT ?`,
    [Date.now(), limit]
  )) as { user_id: string; pending: number }[];
  // Abuse-prevention counters (keyed by IP) older than 2 days aren't needed any more.
  await db.run("DELETE FROM rate_limits WHERE window_start < ?", [Date.now() - 2 * 86_400_000]);
  const deleted: string[] = [];
  const waitingForPayout: string[] = [];
  for (const r of rows) {
    if (Number(r.pending)) {
      waitingForPayout.push(r.user_id);
      continue;
    }
    await purgeUserData(r.user_id);
    deleted.push(r.user_id);
  }
  return { deleted, waitingForPayout };
}

export async function deleteUserAdmin(userId: string): Promise<boolean> {
  invalidateCounts("users");
  const db = await getDb();
  await db.tx(async (tx) => {
    await tx.run("DELETE FROM coin_transactions WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM redemption_requests WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_episode_rewards WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_refresh_tokens WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM reward_claim_keys WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_reel_rewards WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_reel_likes WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_drama_likes WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_episode_likes WHERE user_id = ?", [userId]);
    await tx.run("DELETE FROM user_daily_reward_counts WHERE user_id = ?", [userId]);
    await deleteCommunityData(tx, userId);
    await tx.run("DELETE FROM users WHERE user_id = ?", [userId]);
  });
  return true;
}

export async function listTransactionsAdmin(options: {
  userId?: string;
  type?: string;
  limit?: number;
  offset?: number;
  cursor?: string | null;
}): Promise<AdminPage<CoinTransaction>> {
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const offset = Math.max(0, options.offset ?? 0);
  const where: string[] = [];
  const params: InValue[] = [];
  if (options.userId?.trim()) {
    where.push("user_id = ?");
    params.push(options.userId.trim());
  }
  if (options.type?.trim()) {
    where.push("type = ?");
    params.push(options.type.trim());
  }

  const { total, rows, nextCursor } = await keysetPage<TransactionRow>({
    table: "transactions",
    select: "SELECT id, user_id, type, amount, description, created_at FROM coin_transactions",
    from: "FROM coin_transactions",
    where,
    params,
    orderCols: ["created_at", "id"],
    rowKey: (t) => [t.created_at, t.id],
    limit,
    offset,
    cursor: options.cursor,
  });
  return {
    total,
    limit,
    offset,
    nextCursor,
    items: rows.map((t) => ({
      id: t.id,
      userId: t.user_id,
      type: t.type as CoinTransaction["type"],
      amount: t.amount,
      description: t.description,
      createdAt: t.created_at,
    })),
  };
}

// ==========================================
// COMPATIBILITY ALIASES
// ==========================================
export const checkInUser = performDailyCheckIn;
export const rewardAd = awardRewardedAd;
export const rewardReel = awardReelWatched;

// ==========================================
// CHUNKED UPLOAD SESSIONS
// ==========================================

export type UploadSession = {
  sessionId: string;
  fileName: string;
  folderType: string;
  targetName: string;
  b2FileName: string;
  b2FileId: string | null;
  mimeType: string;
  fileSize: number;
  totalChunks: number;
  chunkSize: number;
  status: "uploading" | "completing" | "done";
  createdAt: number;
};

interface UploadSessionRow {
  session_id: string;
  file_name: string;
  folder_type: string;
  target_name: string;
  b2_file_name: string;
  b2_file_id: string | null;
  mime_type: string;
  file_size: number;
  total_chunks: number;
  chunk_size: number;
  status: string;
  created_at: number;
}

function mapUploadSession(r: UploadSessionRow): UploadSession {
  return {
    sessionId: r.session_id,
    fileName: r.file_name,
    folderType: r.folder_type,
    targetName: r.target_name,
    b2FileName: r.b2_file_name,
    b2FileId: r.b2_file_id,
    mimeType: r.mime_type,
    fileSize: r.file_size,
    totalChunks: r.total_chunks,
    chunkSize: r.chunk_size,
    status: r.status as UploadSession["status"],
    createdAt: r.created_at,
  };
}

/** Upload sessions older than this no longer reserve their file name. */
const SESSION_NAME_HOLD_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Creates the upload session only if no other upload in progress already uses
 * the same B2 file name (one statement, so two uploads can't both get it).
 * Returns false if the name is taken.
 */
export async function claimUploadSession(session: Omit<UploadSession, "status" | "createdAt">): Promise<boolean> {
  const db = await getDb();
  const now = Date.now();
  const res = await db.run(
    `
    INSERT INTO upload_sessions (
      session_id, file_name, folder_type, target_name, b2_file_name, b2_file_id,
      mime_type, file_size, total_chunks, chunk_size, status, created_at
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading', ?
    WHERE NOT EXISTS (
      SELECT 1 FROM upload_sessions WHERE b2_file_name = ? AND folder_type = ? AND created_at > ?
    )
  `,
    [
      session.sessionId,
      session.fileName,
      session.folderType,
      session.targetName,
      session.b2FileName,
      session.b2FileId,
      session.mimeType,
      session.fileSize,
      session.totalChunks,
      session.chunkSize,
      now,
      session.b2FileName,
      session.folderType,
      now - SESSION_NAME_HOLD_MS,
    ]
  );
  return res.changes === 1;
}

/** Stores the B2 large-file id once it has been started (after the name was claimed). */
export async function setUploadSessionFileId(sessionId: string, b2FileId: string): Promise<void> {
  const db = await getDb();
  await db.run("UPDATE upload_sessions SET b2_file_id = ? WHERE session_id = ?", [b2FileId, sessionId]);
}

export async function createUploadSession(session: Omit<UploadSession, "status" | "createdAt">): Promise<void> {
  const db = await getDb();
  await db.run(
    `
    INSERT INTO upload_sessions (
      session_id, file_name, folder_type, target_name, b2_file_name, b2_file_id,
      mime_type, file_size, total_chunks, chunk_size, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading', ?)
  `,
    [
      session.sessionId,
      session.fileName,
      session.folderType,
      session.targetName,
      session.b2FileName,
      session.b2FileId,
      session.mimeType,
      session.fileSize,
      session.totalChunks,
      session.chunkSize,
      Date.now(),
    ]
  );
}

export async function getUploadSession(sessionId: string): Promise<UploadSession | null> {
  const db = await getDb();
  const row = (await db.get("SELECT * FROM upload_sessions WHERE session_id = ?", [sessionId])) as
    | UploadSessionRow
    | undefined;
  return row ? mapUploadSession(row) : null;
}

/** Records a finished part (re-uploads of the same chunk overwrite) and returns all uploaded chunk indexes. */
export async function recordUploadPart(sessionId: string, chunkIndex: number, sha1: string): Promise<number[]> {
  const db = await getDb();
  await db.run(
    `
    INSERT INTO upload_session_parts (session_id, chunk_index, sha1) VALUES (?, ?, ?)
    ON CONFLICT(session_id, chunk_index) DO UPDATE SET sha1 = excluded.sha1
  `,
    [sessionId, chunkIndex, sha1]
  );
  return listUploadedChunks(sessionId);
}

export async function deleteUploadPart(sessionId: string, chunkIndex: number): Promise<void> {
  const db = await getDb();
  await db.run("DELETE FROM upload_session_parts WHERE session_id = ? AND chunk_index = ?", [sessionId, chunkIndex]);
}

export async function listUploadedChunks(sessionId: string): Promise<number[]> {
  const db = await getDb();
  const rows = (await db.all(
    "SELECT chunk_index FROM upload_session_parts WHERE session_id = ? ORDER BY chunk_index",
    [sessionId]
  )) as { chunk_index: number }[];
  return rows.map((r) => r.chunk_index);
}

export async function getUploadPartSha1s(sessionId: string): Promise<{ chunkIndex: number; sha1: string }[]> {
  const db = await getDb();
  const rows = (await db.all(
    "SELECT chunk_index, sha1 FROM upload_session_parts WHERE session_id = ? ORDER BY chunk_index",
    [sessionId]
  )) as { chunk_index: number; sha1: string }[];
  return rows.map((r) => ({ chunkIndex: r.chunk_index, sha1: r.sha1 }));
}

/** Moves a session from `from` to `to`; returns false if it wasn't in `from` (e.g. already completing). */
export async function transitionUploadSession(
  sessionId: string,
  from: UploadSession["status"],
  to: UploadSession["status"]
): Promise<boolean> {
  const db = await getDb();
  const res = await db.run("UPDATE upload_sessions SET status = ? WHERE session_id = ? AND status = ?", [
    to,
    sessionId,
    from,
  ]);
  return res.changes === 1;
}

export async function deleteUploadSession(sessionId: string): Promise<void> {
  const db = await getDb();
  await db.tx(async (tx) => {
    await tx.run("DELETE FROM upload_session_parts WHERE session_id = ?", [sessionId]);
    await tx.run("DELETE FROM upload_sessions WHERE session_id = ?", [sessionId]);
  });
}

// ==========================================
// GOOGLE ACCOUNT LINKING & REFRESH TOKENS
// ==========================================

export async function isGoogleLinked(userId: string): Promise<boolean> {
  const db = await getDb();
  const row = (await db.get("SELECT google_sub FROM users WHERE user_id = ?", [userId])) as
    | { google_sub: string | null }
    | undefined;
  return Boolean(row?.google_sub);
}

export type LinkGoogleResult =
  | { status: "linked" }
  | { status: "already_linked" } // this account was already linked to this Google account
  | { status: "google_in_use" } // the Google account belongs to another app account
  | { status: "account_has_other_google" }; // this app account is linked to a different Google account

/** Links a Google account to an existing app account. Atomic; safe under concurrent calls. */
export async function linkGoogleAccount(userId: string, googleSub: string, email: string | null): Promise<LinkGoogleResult> {
  const db = await getDb();
  await getRewardConfig(); // signup bonus for a new account
  const now = Date.now();
  return db.tx(async (tx) => {
    await ensureUser(tx, userId, now);
    const owner = (await tx.get("SELECT user_id FROM users WHERE google_sub = ?", [googleSub])) as
      | { user_id: string }
      | undefined;
    if (owner && owner.user_id !== userId) return { status: "google_in_use" as const };
    if (owner) {
      await tx.run("UPDATE users SET google_email = ? WHERE user_id = ?", [email, userId]);
      return { status: "already_linked" as const };
    }

    const me = (await tx.get("SELECT google_sub FROM users WHERE user_id = ?", [userId])) as {
      google_sub: string | null;
    };
    if (me.google_sub) return { status: "account_has_other_google" as const };

    await tx.run(
      `UPDATE users
       SET google_sub = ?, google_email = ?, google_linked_at = ?, auth_claimed_at = COALESCE(auth_claimed_at, ?), updated_at = ?
       WHERE user_id = ?`,
      [googleSub, email, now, now, now, userId]
    );
    return { status: "linked" as const };
  });
}

/**
 * Finds the app account linked to a Google account, or creates a new one linked
 * to it. Returns the userId and whether it was just created.
 */
export async function findOrCreateUserForGoogle(
  googleSub: string,
  email: string | null,
  newUserId: string
): Promise<{ userId: string; created: boolean }> {
  const db = await getDb();
  await getRewardConfig(); // signup bonus for a new account
  const now = Date.now();
  return db.tx(async (tx) => {
    const owner = (await tx.get("SELECT user_id FROM users WHERE google_sub = ?", [googleSub])) as
      | { user_id: string }
      | undefined;
    if (owner) {
      await tx.run("UPDATE users SET google_email = ? WHERE user_id = ?", [email, owner.user_id]);
      return { userId: owner.user_id, created: false };
    }
    await ensureUser(tx, newUserId, now);
    await tx.run(
      `UPDATE users
       SET google_sub = ?, google_email = ?, google_linked_at = ?, auth_claimed_at = ?, updated_at = ?
       WHERE user_id = ?`,
      [googleSub, email, now, now, now, newUserId]
    );
    return { userId: newUserId, created: true };
  });
}

export type ResolveFirebaseUserResult =
  | { status: "ok"; userId: string; created: boolean; recovered?: FirebaseRecovery }
  /** legacyUserId already has a session or a Firebase user: recover it with Google instead. */
  | { status: "legacy_claimed" }
  /** Kept for the app's error handling; no longer returned now that the Google account decides. */
  | { status: "google_in_use" };

export type FirebaseRecovery = {
  /** Firebase UID the account had before (now replaced by the signed-in one). */
  previousFirebaseUid: string | null;
  /** Account that held the signed-in UID before and was left behind (e.g. a guest). */
  detachedUserId: string | null;
};

/**
 * Maps a *verified* Firebase identity to an app account. Atomic.
 *
 * Coins stay safe because accounts are keyed by the Firebase UID, which
 * Firebase keeps the same when a guest links Google. Nothing is ever merged.
 *
 * The Google account decides. In one Firebase project a Google account belongs
 * to exactly one Firebase user, and the token proving it is signed by Firebase.
 * So when this token carries a Google account that an app account already has,
 * that app account is this person's, and any other Firebase UID stored on it is
 * stale (the Firebase user was deleted/re-created, or the project changed).
 * The UID is moved to that account (`recovered` says what moved); a guest
 * account that held the UID is left as it is, with its own coins.
 *
 * 1. the account already linked to this Google account → bind the UID to it;
 * 2. else, an account already bound to this UID → that account (Google fields set);
 * 3. else, `legacyUserId` from a pre-auth app install that has never been
 *    claimed → bind the UID to it, once;
 * 4. else → create a new account whose user_id is the UID.
 */
/** True when signing in with this Firebase user (or Google account) would reach an existing account. */
export async function firebaseAccountExists(uid: string, googleSub: string | null): Promise<boolean> {
  const db = await getDb();
  const row = await db.get(
    `SELECT 1 AS hit FROM users WHERE firebase_uid = ? OR user_id = ?
       ${googleSub ? "OR google_sub = ?" : ""} LIMIT 1`,
    googleSub ? [uid, uid, googleSub] : [uid, uid]
  );
  return Boolean(row);
}

export async function resolveFirebaseUser(input: {
  uid: string;
  googleSub: string | null;
  googleEmail: string | null;
  legacyUserId?: string | null;
}): Promise<ResolveFirebaseUserResult> {
  const db = await getDb();
  await getRewardConfig(); // signup bonus for a new account
  const now = Date.now();
  const { uid, googleSub, googleEmail } = input;

  return db.tx(async (tx) => {
    // Sets the Google link on `userId` unless that Google account belongs to someone else.
    const applyGoogle = async (userId: string): Promise<boolean> => {
      if (!googleSub) return true;
      const owner = (await tx.get("SELECT user_id FROM users WHERE google_sub = ?", [googleSub])) as
        | { user_id: string }
        | undefined;
      if (owner && owner.user_id !== userId) return false;
      await tx.run(
        `UPDATE users
         SET google_sub = ?, google_email = COALESCE(?, google_email),
             google_linked_at = COALESCE(google_linked_at, ?), updated_at = ?
         WHERE user_id = ?`,
        [googleSub, googleEmail, now, now, userId]
      );
      return true;
    };

    const bound = (await tx.get("SELECT user_id FROM users WHERE firebase_uid = ?", [uid])) as
      | { user_id: string }
      | undefined;

    // 1. The account that has this Google account (see above: the Google account decides).
    if (googleSub) {
      const byGoogle = (await tx.get(
        "SELECT user_id, firebase_uid FROM users WHERE google_sub = ?",
        [googleSub]
      )) as { user_id: string; firebase_uid: string | null } | undefined;
      if (byGoogle) {
        let recovered: FirebaseRecovery | undefined;
        if (byGoogle.firebase_uid !== uid) {
          const detached = bound && bound.user_id !== byGoogle.user_id ? bound.user_id : null;
          // One UID per account (unique index): release it from the other account first.
          if (detached) {
            await tx.run("UPDATE users SET firebase_uid = NULL, updated_at = ? WHERE user_id = ?", [now, detached]);
          }
          if (detached || byGoogle.firebase_uid) {
            recovered = { previousFirebaseUid: byGoogle.firebase_uid, detachedUserId: detached };
          }
        }
        await tx.run(
          `UPDATE users SET firebase_uid = ?, google_email = COALESCE(?, google_email),
             auth_claimed_at = COALESCE(auth_claimed_at, ?), updated_at = ?
           WHERE user_id = ?`,
          [uid, googleEmail, now, now, byGoogle.user_id]
        );
        return { status: "ok" as const, userId: byGoogle.user_id, created: false, ...(recovered ? { recovered } : {}) };
      }
    }

    // 2. Already bound to this Firebase user (no account has the Google account yet).
    if (bound) {
      if (!(await applyGoogle(bound.user_id))) return { status: "google_in_use" as const };
      return { status: "ok" as const, userId: bound.user_id, created: false };
    }

    // 3. Pre-auth install keeping its account (works once, like /sync's userId).
    const legacyUserId = input.legacyUserId?.trim();
    if (legacyUserId && legacyUserId !== uid) {
      const legacy = (await tx.get(
        "SELECT user_id, firebase_uid, auth_claimed_at FROM users WHERE user_id = ?",
        [legacyUserId]
      )) as { user_id: string; firebase_uid: string | null; auth_claimed_at: number | null } | undefined;
      if (legacy) {
        if (legacy.firebase_uid || legacy.auth_claimed_at) return { status: "legacy_claimed" as const };
        await tx.run(
          "UPDATE users SET firebase_uid = ?, auth_claimed_at = ?, updated_at = ? WHERE user_id = ?",
          [uid, now, now, legacy.user_id]
        );
        if (!(await applyGoogle(legacy.user_id))) return { status: "google_in_use" as const };
        return { status: "ok" as const, userId: legacy.user_id, created: false };
      }
      // Unknown legacy id (never reached the server): just create a fresh account below.
    }

    // 4. New account, user_id = Firebase UID.
    const created = await ensureUser(tx, uid, now);
    const claimed = await tx.run(
      `UPDATE users SET firebase_uid = ?, auth_claimed_at = COALESCE(auth_claimed_at, ?), updated_at = ?
       WHERE user_id = ? AND (firebase_uid IS NULL OR firebase_uid = ?)`,
      [uid, now, now, uid, uid]
    );
    if (claimed.changes !== 1) return { status: "legacy_claimed" as const };
    if (!(await applyGoogle(uid))) return { status: "google_in_use" as const };
    return { status: "ok" as const, userId: uid, created };
  });
}

export async function createRefreshToken(input: {
  userId: string;
  tokenHash: string;
  familyId: string;
  ttlMs: number;
}): Promise<void> {
  const db = await getDb();
  const now = Date.now();
  await db.run(
    `INSERT INTO user_refresh_tokens (token_hash, user_id, family_id, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
    [input.tokenHash, input.userId, input.familyId, now, now + input.ttlMs]
  );
}

export type RotateResult =
  | { ok: true; userId: string }
  | { ok: false; reason: "invalid" | "expired" | "revoked" | "reused" };

/** A token reused within this window is treated as a client retry, not theft. */
const REFRESH_REUSE_GRACE_MS = 30_000;

/**
 * Exchanges a refresh token for a new one in the same session family.
 * Using an already-rotated token (outside the short grace window) means it was
 * copied: the whole session family is revoked, logging out both copies.
 */
export async function rotateRefreshToken(
  oldHash: string,
  newHash: string,
  ttlMs: number
): Promise<RotateResult> {
  const db = await getDb();
  const now = Date.now();
  return db.tx(async (tx) => {
    const row = (await tx.get("SELECT * FROM user_refresh_tokens WHERE token_hash = ?", [oldHash])) as
      | {
          user_id: string;
          family_id: string;
          expires_at: number;
          rotated_at: number | null;
          revoked_at: number | null;
        }
      | undefined;

    if (!row) return { ok: false as const, reason: "invalid" as const };
    if (row.revoked_at) return { ok: false as const, reason: "revoked" as const };
    if (row.expires_at < now) return { ok: false as const, reason: "expired" as const };
    if (row.rotated_at) {
      if (now - row.rotated_at > REFRESH_REUSE_GRACE_MS) {
        await tx.run("UPDATE user_refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL", [
          now,
          row.family_id,
        ]);
      }
      return { ok: false as const, reason: "reused" as const };
    }

    const user = await tx.get("SELECT user_id FROM users WHERE user_id = ?", [row.user_id]);
    if (!user) return { ok: false as const, reason: "revoked" as const }; // user was deleted

    await tx.run("UPDATE user_refresh_tokens SET rotated_at = ? WHERE token_hash = ?", [now, oldHash]);
    await tx.run(
      `INSERT INTO user_refresh_tokens (token_hash, user_id, family_id, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
      [newHash, row.user_id, row.family_id, now, now + ttlMs]
    );
    return { ok: true as const, userId: row.user_id };
  });
}

/** Logs out one session (the family the token belongs to). */
export async function revokeRefreshTokenFamily(tokenHash: string): Promise<void> {
  const db = await getDb();
  const row = (await db.get("SELECT family_id FROM user_refresh_tokens WHERE token_hash = ?", [tokenHash])) as
    | { family_id: string }
    | undefined;
  if (!row) return;
  await db.run("UPDATE user_refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL", [
    Date.now(),
    row.family_id,
  ]);
}

/** Logs a user out on every device (e.g. when banning). */
export async function revokeAllUserSessions(userId: string): Promise<void> {
  const db = await getDb();
  await db.run("UPDATE user_refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", [
    Date.now(),
    userId,
  ]);
}

// ==========================================
// B2 FILE DELETION QUEUE
// ==========================================
// Rows are deleted immediately; their Backblaze files are queued here and removed
// in the background (lib/b2Cleanup.ts) with retries. Before deleting, the worker
// re-checks that no remaining reel/episode/drama still uses the file.
// Payout receipts are never queued.

export type MediaFolder = "reels" | "dramas";

async function enqueueFileDeletes(q: QueryApi, folder: MediaFolder, urls: (string | null | undefined)[]): Promise<void> {
  const now = Date.now();
  const unique = [...new Set(urls.map((u) => (u || "").trim()).filter((u) => /^https?:\/\//i.test(u)))];
  for (const url of unique) {
    await q.run(
      `INSERT INTO b2_delete_queue (folder_type, file_url, enqueued_at, next_attempt_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      [folder, url.split("?")[0], now, now]
    );
  }
}

/** Queues files found by the orphan scan (by B2 file name). */
export async function enqueueB2FileNames(folder: MediaFolder, fileNames: string[]): Promise<number> {
  const db = await getDb();
  const now = Date.now();
  let added = 0;
  for (const name of fileNames) {
    const res = await db.run(
      `INSERT INTO b2_delete_queue (folder_type, file_name, enqueued_at, next_attempt_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      [folder, name, now, now]
    );
    added += res.changes;
  }
  return added;
}

export type B2DeleteJob = {
  id: number;
  folderType: MediaFolder;
  fileUrl: string | null;
  fileName: string | null;
  attempts: number;
};

export async function getDueB2Deletes(limit: number): Promise<B2DeleteJob[]> {
  const db = await getDb();
  const rows = (await db.all(
    `SELECT id, folder_type, file_url, file_name, attempts FROM b2_delete_queue
     WHERE next_attempt_at <= ? ORDER BY id LIMIT ?`,
    [Date.now(), limit]
  )) as { id: number; folder_type: string; file_url: string | null; file_name: string | null; attempts: number }[];
  return rows.map((r) => ({
    id: r.id,
    folderType: r.folder_type as MediaFolder,
    fileUrl: r.file_url,
    fileName: r.file_name,
    attempts: r.attempts,
  }));
}

/**
 * True if any remaining reel, episode or drama still points at this file
 * (matched by exact URL or by the B2 file name at the end of the URL).
 */
export async function isMediaFileStillUsed(fileUrl: string | null, fileName: string | null): Promise<boolean> {
  const db = await getDb();
  const url = fileUrl || "";
  const suffix = fileName ? `/${fileName}` : "\u0000"; // never matches when there's no name
  const row = (await db.get(
    `SELECT 1 AS used FROM (
       SELECT video_url AS u FROM reels WHERE video_url = ?1 OR instr(video_url, ?2) > 0
       UNION ALL SELECT thumbnail_url FROM reels WHERE thumbnail_url = ?1 OR instr(thumbnail_url, ?2) > 0
       UNION ALL SELECT url FROM episodes WHERE url = ?1 OR instr(url, ?2) > 0
       UNION ALL SELECT thumbnail_url FROM episodes WHERE thumbnail_url = ?1 OR instr(thumbnail_url, ?2) > 0
       UNION ALL SELECT cover FROM dramas WHERE cover = ?1 OR instr(cover, ?2) > 0
     ) LIMIT 1`,
    [url, suffix]
  )) as { used: number } | undefined;
  return Boolean(row);
}

export async function completeB2Delete(id: number): Promise<void> {
  const db = await getDb();
  await db.run("DELETE FROM b2_delete_queue WHERE id = ?", [id]);
}

export async function failB2Delete(id: number, attempts: number, error: string): Promise<void> {
  const db = await getDb();
  // Back off 1 min, 2, 4 … up to 1 day between attempts.
  const delayMs = Math.min(24 * 60 * 60 * 1000, 60_000 * 2 ** Math.min(attempts, 11));
  await db.run(
    "UPDATE b2_delete_queue SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE id = ?",
    [Date.now() + delayMs, error.slice(0, 500), id]
  );
}

export async function getB2DeleteQueueStats(): Promise<{ pending: number; failing: number; lastError: string | null }> {
  const db = await getDb();
  const row = (await db.get(
    `SELECT COUNT(*) AS pending,
            SUM(CASE WHEN attempts > 0 THEN 1 ELSE 0 END) AS failing,
            (SELECT last_error FROM b2_delete_queue WHERE last_error IS NOT NULL ORDER BY id DESC LIMIT 1) AS last_error
     FROM b2_delete_queue`
  )) as { pending: number; failing: number | null; last_error: string | null };
  return { pending: row.pending, failing: row.failing ?? 0, lastError: row.last_error };
}

const STORED_MEDIA_COLUMNS = [
  { table: "reels", column: "video_url", folder: "reels" },
  { table: "reels", column: "thumbnail_url", folder: "reels" },
  { table: "episodes", column: "url", folder: "dramas" },
  { table: "episodes", column: "thumbnail_url", folder: "dramas" },
  { table: "dramas", column: "cover", folder: "dramas" },
  { table: "redemption_requests", column: "receipt_url", folder: "payouts" },
] as const;

export type StoredMediaColumn = (typeof STORED_MEDIA_COLUMNS)[number];

/** Every stored web link with the column it's in (for converting old pull zone links). */
export async function listStoredMediaUrls(): Promise<{ column: StoredMediaColumn; urls: string[] }[]> {
  const db = await getDb();
  const results = await db.batch(
    STORED_MEDIA_COLUMNS.map((c) => ({ sql: `SELECT ${c.column} AS u FROM ${c.table} WHERE ${c.column} LIKE 'http%'` })),
    "read"
  );
  return STORED_MEDIA_COLUMNS.map((column, i) => ({ column, urls: results[i].map((r) => String((r as { u: string }).u)) }));
}

/** Replaces the start of every link in a column. Changes nothing else about the rows. */
export async function replaceStoredUrlPrefix(c: StoredMediaColumn, from: string, to: string): Promise<number> {
  const db = await getDb();
  const res = await db.run(
    `UPDATE ${c.table} SET ${c.column} = ?1 || substr(${c.column}, length(?2) + 1)
     WHERE substr(${c.column}, 1, length(?2)) = ?2 AND instr(${c.column}, '?') = 0 AND instr(${c.column}, '%') = 0`,
    [to, from]
  );
  return res.changes;
}

/** Replaces one exact link in a column. */
export async function replaceStoredUrl(c: StoredMediaColumn, from: string, to: string): Promise<number> {
  const db = await getDb();
  return (await db.run(`UPDATE ${c.table} SET ${c.column} = ? WHERE ${c.column} = ?`, [to, from])).changes;
}

/** Every media URL still in use (for the orphan scan). One round trip. */
export async function listReferencedMediaUrls(): Promise<string[]> {
  const db = await getDb();
  const results = await db.batch(
    [
      { sql: "SELECT video_url AS u FROM reels UNION ALL SELECT thumbnail_url FROM reels WHERE thumbnail_url IS NOT NULL" },
      { sql: "SELECT url AS u FROM episodes WHERE url IS NOT NULL UNION ALL SELECT thumbnail_url FROM episodes WHERE thumbnail_url IS NOT NULL" },
      { sql: "SELECT cover AS u FROM dramas WHERE cover IS NOT NULL" },
    ],
    "read"
  );
  return results.flat().map((r) => String((r as { u: unknown }).u || "")).filter(Boolean);
}

// ==========================================
// USER TRANSACTION HISTORY (paged)
// ==========================================

/** Opaque keyset cursors: base64url(JSON array of the last row's sort values). */
export function encodeCursor(values: (string | number)[]): string {
  return Buffer.from(JSON.stringify(values)).toString("base64url");
}

export function decodeCursor(cursor: string | null | undefined, arity: number): (string | number)[] | null {
  if (!cursor) return null;
  try {
    const v = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    return Array.isArray(v) && v.length === arity && v.every((x) => typeof x === "string" || typeof x === "number")
      ? v
      : null;
  } catch {
    return null;
  }
}

/** A user's own coin history, newest first, keyset-paged (stays fast however long the history gets). */
export async function listUserTransactions(
  userId: string,
  options: { cursor?: string | null; limit?: number } = {}
): Promise<{ items: CoinTransaction[]; nextCursor: string | null }> {
  const db = await getDb();
  const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
  const after = decodeCursor(options.cursor, 2);
  const params: InValue[] = [userId];
  let where = "user_id = ?";
  if (after) {
    where += " AND (created_at < ? OR (created_at = ? AND id < ?))";
    params.push(after[0], after[0], after[1]);
  }
  params.push(limit + 1);
  const rows = (await db.all(
    `SELECT id, user_id, type, amount, description, created_at FROM coin_transactions
     WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
    params
  )) as TransactionRow[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((t) => ({
      id: t.id,
      userId: t.user_id,
      type: t.type as CoinTransaction["type"],
      amount: t.amount,
      description: t.description,
      createdAt: t.created_at,
    })),
    nextCursor: rows.length > limit && last ? encodeCursor([last.created_at, last.id]) : null,
  };
}

// ==========================================
// STAFF ACCOUNTS (moderators)
// ==========================================

export type StaffAccount = StaffAccountInfo & {
  role: "admin" | "moderator";
  passwordHash: string;
  sessionVersion: number;
};

interface AdminUserRow {
  id: number;
  username: string;
  display_name: string;
  role: string;
  password_hash: string;
  disabled: number;
  is_lead?: number | null;
  session_version: number;
  created_at: number;
  last_login_at: number | null;
}

function mapStaffAccount(r: AdminUserRow): StaffAccount {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    lead: r.role === "moderator" && Boolean(r.is_lead),
    disabled: Boolean(r.disabled),
    createdAt: r.created_at,
    lastLoginAt: r.last_login_at,
    role: r.role === "admin" ? "admin" : "moderator",
    passwordHash: r.password_hash,
    sessionVersion: r.session_version,
  };
}

export async function getStaffAccount(id: number): Promise<StaffAccount | null> {
  const db = await getDb();
  const row = (await db.get("SELECT * FROM admin_users WHERE id = ?", [id])) as AdminUserRow | undefined;
  return row ? mapStaffAccount(row) : null;
}

export async function getStaffAccountByUsername(username: string): Promise<StaffAccount | null> {
  const db = await getDb();
  const row = (await db.get("SELECT * FROM admin_users WHERE username = ? COLLATE NOCASE", [username])) as
    | AdminUserRow
    | undefined;
  return row ? mapStaffAccount(row) : null;
}

/** The main admin account (role 'admin'), or null if none has been set up yet. */
export async function getAdminAccount(): Promise<StaffAccount | null> {
  const db = await getDb();
  const row = (await db.get("SELECT * FROM admin_users WHERE role = 'admin' ORDER BY id LIMIT 1")) as
    | AdminUserRow
    | undefined;
  return row ? mapStaffAccount(row) : null;
}

/**
 * Creates the admin account, only if there is none yet (safe if several
 * server instances try at once). Returns false if an admin already exists or
 * the username belongs to a moderator.
 */
export async function createAdminAccountIfMissing(input: {
  username: string;
  displayName: string;
  passwordHash: string;
}): Promise<boolean> {
  const db = await getDb();
  const now = Date.now();
  const res = await db.run(
    `INSERT INTO admin_users (username, display_name, password_hash, role, created_at, updated_at)
     SELECT ?, ?, ?, 'admin', ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM admin_users WHERE role = 'admin')
     ON CONFLICT(username) DO NOTHING`,
    [input.username, input.displayName, input.passwordHash, now, now]
  );
  return res.changes === 1;
}

/**
 * Admin changes their own sign-in. A new password signs out their other sessions.
 */
export async function updateAdminCredentials(
  id: number,
  changes: { username?: string; displayName?: string; passwordHash?: string }
): Promise<{ ok: true } | { ok: false; reason: "taken" | "not_found" }> {
  const db = await getDb();
  const sets: string[] = ["updated_at = ?"];
  const params: InValue[] = [Date.now()];
  if (changes.username !== undefined) {
    sets.push("username = ?");
    params.push(changes.username);
  }
  if (changes.displayName !== undefined) {
    sets.push("display_name = ?");
    params.push(changes.displayName);
  }
  if (changes.passwordHash !== undefined) {
    sets.push("password_hash = ?", "session_version = session_version + 1");
    params.push(changes.passwordHash);
  }
  try {
    const res = await db.run(`UPDATE admin_users SET ${sets.join(", ")} WHERE id = ? AND role = 'admin'`, [...params, id]);
    return res.changes === 1 ? { ok: true } : { ok: false, reason: "not_found" };
  } catch (err) {
    if (/UNIQUE|constraint/i.test(err instanceof Error ? err.message : String(err))) return { ok: false, reason: "taken" };
    throw err;
  }
}

// Console settings stored in the database (admin_config), e.g. the session secret.
export async function getAdminConfig(key: string): Promise<string | null> {
  const db = await getDb();
  const row = (await db.get("SELECT value FROM admin_config WHERE key = ?", [key])) as { value: string } | undefined;
  return row?.value ?? null;
}

/** Sets the value only if the key doesn't exist yet; returns the stored value either way. */
export async function initAdminConfig(key: string, value: string): Promise<string> {
  const db = await getDb();
  await db.run(
    "INSERT INTO admin_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING",
    [key, value, Date.now()]
  );
  return (await getAdminConfig(key)) ?? value;
}

export async function setAdminConfig(key: string, value: string): Promise<void> {
  const db = await getDb();
  await db.run(
    `INSERT INTO admin_config (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, Date.now()]
  );
}

export async function recordStaffLogin(id: number): Promise<void> {
  const db = await getDb();
  await db.run("UPDATE admin_users SET last_login_at = ? WHERE id = ?", [Date.now(), id]);
}

/** Actor ids ("mod:<id>") of all lead moderators. */
export async function listLeadModeratorActorIds(): Promise<string[]> {
  const db = await getDb();
  const rows = (await db.all("SELECT id FROM admin_users WHERE role = 'moderator' AND is_lead = 1")) as { id: number }[];
  return rows.map((r) => `mod:${r.id}`);
}

export async function listStaffAccounts(): Promise<StaffAccountInfo[]> {
  const db = await getDb();
  const rows = (await db.all(
    "SELECT * FROM admin_users WHERE role = 'moderator' ORDER BY is_lead DESC, disabled ASC, username COLLATE NOCASE ASC"
  )) as AdminUserRow[];
  return rows.map((r) => {
    const { passwordHash: _hash, sessionVersion: _ver, role: _role, ...info } = mapStaffAccount(r);
    void _hash;
    void _ver;
    void _role;
    return info;
  });
}

export async function createStaffAccount(input: {
  username: string;
  displayName: string;
  passwordHash: string;
  lead?: boolean;
}): Promise<{ ok: true; id: number } | { ok: false; reason: "taken" }> {
  const db = await getDb();
  const now = Date.now();
  const res = await db.run(
    `INSERT INTO admin_users (username, display_name, password_hash, role, is_lead, created_at, updated_at)
     VALUES (?, ?, ?, 'moderator', ?, ?, ?)
     ON CONFLICT(username) DO NOTHING`,
    [input.username, input.displayName, input.passwordHash, input.lead ? 1 : 0, now, now]
  );
  if (res.changes !== 1) return { ok: false, reason: "taken" };
  return { ok: true, id: Number(res.lastInsertRowid) };
}

/** Changing the password or disabling signs the moderator out everywhere (session_version + 1). */
export async function updateStaffAccount(
  id: number,
  changes: { displayName?: string; passwordHash?: string; disabled?: boolean; lead?: boolean },
  opts: { onlyIfNotLead?: boolean } = {}
): Promise<boolean> {
  const db = await getDb();
  const sets: string[] = ["updated_at = ?"];
  const params: InValue[] = [Date.now()];
  if (changes.displayName !== undefined) {
    sets.push("display_name = ?");
    params.push(changes.displayName);
  }
  if (changes.lead !== undefined) {
    sets.push("is_lead = ?");
    params.push(changes.lead ? 1 : 0);
  }
  if (changes.passwordHash !== undefined) {
    sets.push("password_hash = ?");
    params.push(changes.passwordHash);
  }
  if (changes.disabled !== undefined) {
    sets.push("disabled = ?");
    params.push(changes.disabled ? 1 : 0);
  }
  if (changes.passwordHash !== undefined || changes.disabled === true) {
    sets.push("session_version = session_version + 1");
  }
  params.push(id);
  // Team-page changes only ever touch moderator accounts; a lead moderator's
  // changes (onlyIfNotLead) only touch plain moderators.
  const res = await db.run(
    `UPDATE admin_users SET ${sets.join(", ")} WHERE id = ? AND role = 'moderator'${opts.onlyIfNotLead ? " AND is_lead = 0" : ""}`,
    params
  );
  return res.changes === 1;
}

/** Removes the login. Their reels stay, still showing who uploaded them. */
export async function deleteStaffAccount(id: number, opts: { onlyIfNotLead?: boolean } = {}): Promise<boolean> {
  const db = await getDb();
  const res = await db.run(
    `DELETE FROM admin_users WHERE id = ? AND role = 'moderator'${opts.onlyIfNotLead ? " AND is_lead = 0" : ""}`,
    [id]
  );
  return res.changes === 1;
}

// ==========================================
// ACTIVITY LOG
// ==========================================

export type ActivityActor = { actorId: string; displayName: string; role: string };

export async function logActivity(
  actor: ActivityActor,
  entry: {
    action: string;
    entityType: string;
    entityId?: string | number | null;
    summary: string;
    details?: Record<string, unknown> | null;
  }
): Promise<void> {
  const db = await getDb();
  await db.run(
    `INSERT INTO admin_activity (actor_id, actor_name, actor_role, action, entity_type, entity_id, summary, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      actor.actorId,
      actor.displayName,
      actor.role,
      entry.action,
      entry.entityType,
      entry.entityId === undefined || entry.entityId === null ? null : String(entry.entityId),
      entry.summary,
      entry.details ? JSON.stringify(entry.details) : null,
      Date.now(),
    ]
  );
}

export async function listActivity(options: {
  cursor?: string | null;
  limit?: number;
  actorId?: string;
  entityType?: string;
  entityId?: string;
}): Promise<{ items: ActivityEntry[]; nextCursor: string | null }> {
  const db = await getDb();
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  const where: string[] = [];
  const params: InValue[] = [];
  if (options.actorId) {
    where.push("actor_id = ?");
    params.push(options.actorId);
  }
  if (options.entityType) {
    where.push("entity_type = ?");
    params.push(options.entityType);
  }
  if (options.entityId) {
    where.push("entity_id = ?");
    params.push(options.entityId);
  }
  const after = decodeCursor(options.cursor, 2);
  if (after) {
    where.push("(created_at < ? OR (created_at = ? AND id < ?))");
    params.push(after[0], after[0], after[1]);
  }
  params.push(limit + 1);
  const rows = (await db.all(
    `SELECT * FROM admin_activity ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY created_at DESC, id DESC LIMIT ?`,
    params
  )) as {
    id: number;
    actor_id: string;
    actor_name: string;
    actor_role: string;
    action: string;
    entity_type: string;
    entity_id: string | null;
    summary: string;
    details_json: string | null;
    created_at: number;
  }[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => {
      let details: Record<string, unknown> | null = null;
      try {
        details = r.details_json ? JSON.parse(r.details_json) : null;
      } catch {
        details = null;
      }
      return {
        id: r.id,
        actorId: r.actor_id,
        actorName: r.actor_name,
        actorRole: r.actor_role,
        action: r.action,
        entityType: r.entity_type,
        entityId: r.entity_id,
        summary: r.summary,
        details,
        createdAt: r.created_at,
      };
    }),
    nextCursor: rows.length > limit && last ? encodeCursor([last.created_at, last.id]) : null,
  };
}

// ==========================================
// REEL MODERATION
// ==========================================
// Moderators work only on reels they created (created_by_id). They never
// publish: new reels go 'draft' → 'pending' → (admin) published or 'rejected'.
// Edits to a live reel are stored as pending_changes_json and only reach the
// live row when an admin approves them.

/** Maps ReelChanges to SQL assignments on the reels table. */
function reelChangeAssignments(changes: ReelChanges): { sets: string[]; params: InValue[] } {
  const sets: string[] = [];
  const params: InValue[] = [];
  if (changes.title !== undefined) {
    sets.push("title = ?");
    params.push(changes.title.trim());
  }
  if (changes.synopsis !== undefined) {
    sets.push("synopsis = ?");
    params.push(changes.synopsis?.trim() || null);
  }
  if (changes.tags !== undefined) {
    sets.push("tags_json = ?");
    params.push(JSON.stringify(changes.tags));
  }
  if (changes.videoUrl !== undefined) {
    sets.push("video_url = ?");
    params.push(changes.videoUrl.trim());
  }
  if (changes.thumbnailUrl !== undefined) {
    sets.push("thumbnail_url = ?");
    params.push(changes.thumbnailUrl?.trim() || null);
  }
  if (changes.durationSeconds !== undefined) {
    sets.push("duration_seconds = ?");
    params.push(Math.max(0, Math.round(Number(changes.durationSeconds) || 0)));
  }
  if (changes.dramaId !== undefined) {
    sets.push("drama_id = ?");
    params.push(changes.dramaId || null);
  }
  if (changes.episodeNumber !== undefined) {
    sets.push("episode_number = ?");
    params.push(changes.episodeNumber || null);
  }
  return { sets, params };
}

/** Files that stop being used when `changes` replace the reel's current video/thumbnail. */
function filesReplacedBy(row: { video_url: string; thumbnail_url: string | null }, changes: ReelChanges): string[] {
  const out: string[] = [];
  if (changes.videoUrl !== undefined && changes.videoUrl.trim() !== row.video_url) out.push(row.video_url);
  if (changes.thumbnailUrl !== undefined && (changes.thumbnailUrl?.trim() || null) !== (row.thumbnail_url ?? null)) {
    if (row.thumbnail_url) out.push(row.thumbnail_url);
  }
  return out;
}

export type ModeratorEditResult =
  | { ok: true; mode: "applied" | "pending-changes"; reel: AdminReelItem }
  | { ok: false; reason: "not_found" | "not_owner" };

/**
 * A moderator edits one of their own reels.
 * - Not live: changes apply directly. `submit` sends it for approval
 *   (a rejected reel goes back to draft until submitted again).
 * - Live: changes are stored as pending (merged with any earlier pending
 *   changes); the live version is untouched until an admin approves.
 * - `unpublish` hides a live reel: it becomes a draft (pending changes are
 *   folded in), and needs approval to go live again.
 */
export async function moderatorEditReel(
  reelId: number,
  actor: { actorId: string; displayName: string },
  changes: ReelChanges,
  opts: { submit?: boolean; unpublish?: boolean } = {}
): Promise<ModeratorEditResult> {
  invalidateCounts("reels");
  const db = await getDb();
  const now = Date.now();

  const outcome = await db.tx(async (tx) => {
    const row = (await tx.get(
      `SELECT reel_id, title, synopsis, tags_json, video_url, thumbnail_url, duration_seconds, drama_id, episode_number,
              is_published, created_by_id, review_status, pending_changes_json
       FROM reels WHERE reel_id = ?`,
      [reelId]
    )) as
      | {
          reel_id: number;
          title: string;
          synopsis: string | null;
          tags_json: string | null;
          video_url: string;
          thumbnail_url: string | null;
          duration_seconds: number | null;
  view_count?: number | null;
  like_count?: number | null;
          drama_id: number | null;
          episode_number: number | null;
          is_published: number;
          created_by_id: string | null;
          review_status: string | null;
          pending_changes_json: string | null;
        }
      | undefined;
    if (!row) return { ok: false as const, reason: "not_found" as const };
    if (row.created_by_id !== actor.actorId) return { ok: false as const, reason: "not_owner" as const };

    const hasChanges = Object.keys(changes).length > 0;

    if (row.is_published && !opts.unpublish) {
      if (!hasChanges) return { ok: true as const, mode: "applied" as const, replaced: [] as string[] };
      const before = parseReelChanges(row.pending_changes_json) ?? {};
      const merged: ReelChanges = { ...before, ...changes };
      // Keep only what actually differs from the live version (the edit form
      // sends every field; a field changed back to its live value drops out).
      const live: Required<ReelChanges> = {
        title: row.title,
        synopsis: row.synopsis ?? null,
        tags: row.tags_json ? (JSON.parse(row.tags_json) as string[]) : [],
        videoUrl: row.video_url,
        thumbnailUrl: row.thumbnail_url ?? null,
        durationSeconds: row.duration_seconds ? Math.round(row.duration_seconds) : 0,
        dramaId: row.drama_id ?? null,
        episodeNumber: row.episode_number ?? null,
      };
      const norm = (k: keyof ReelChanges, v: unknown) =>
        JSON.stringify(typeof v === "string" ? v.trim() || (k === "synopsis" || k === "thumbnailUrl" ? null : "") : v ?? null);
      for (const k of Object.keys(merged) as (keyof ReelChanges)[]) {
        if (norm(k, merged[k]) === norm(k, live[k])) delete merged[k];
      }
      // An earlier proposed upload that is now replaced (or dropped) is unused.
      const unused: string[] = [];
      for (const k of ["videoUrl", "thumbnailUrl"] as const) {
        const old = before[k];
        if (old && old !== merged[k] && old !== live[k]) unused.push(old);
      }
      const hasPending = Object.keys(merged).length > 0;
      await tx.run(
        `UPDATE reels SET pending_changes_json = ?, pending_by_name = ?, pending_at = ?, review_note = NULL WHERE reel_id = ?`,
        hasPending ? [JSON.stringify(merged), actor.displayName, now, reelId] : [null, null, null, reelId]
      );
      return {
        ok: true as const,
        mode: hasPending ? ("pending-changes" as const) : ("applied" as const),
        replaced: unused,
      };
    }

    // Not live (or being unpublished now): apply directly, folding in any pending changes.
    const all: ReelChanges = { ...(parseReelChanges(row.pending_changes_json) ?? {}), ...changes };
    const { sets, params } = reelChangeAssignments(all);
    let status = row.review_status;
    if (opts.unpublish && row.is_published) status = "draft";
    if (opts.submit) status = "pending";
    else if (status === "rejected" && hasChanges) status = "draft";
    else if (!status) status = "draft";
    sets.push(
      "is_published = 0",
      "review_status = ?",
      "updated_by_name = ?",
      "updated_at = ?",
      "pending_changes_json = NULL",
      "pending_by_name = NULL",
      "pending_at = NULL"
    );
    params.push(status, actor.displayName, now);
    if (opts.submit) sets.push("review_note = NULL");
    await tx.run(`UPDATE reels SET ${sets.join(", ")} WHERE reel_id = ?`, [...params, reelId]);
    return { ok: true as const, mode: "applied" as const, replaced: filesReplacedBy(row, all) };
  });

  if (!outcome.ok) return outcome;
  if (outcome.replaced.length) await enqueueFileDeletes(db, "reels", outcome.replaced);
  const reel = await getReelAdmin(reelId);
  return { ok: true, mode: outcome.mode, reel: reel! };
}

/**
 * A moderator deletes a reel they may manage (published or not): their own,
 * or, for a lead moderator, a plain moderator's. `mayDelete` gets the reel's
 * created_by_id and is checked inside the transaction.
 */
export async function moderatorDeleteReel(
  reelId: number,
  mayDelete: (createdById: string | null) => boolean
): Promise<{ ok: true } | { ok: false; reason: "not_found" | "not_owner" }> {
  invalidateCounts("reels");
  const db = await getDb();
  // Ownership check and delete in one transaction.
  return db.tx(async (tx) => {
    const row = (await tx.get("SELECT created_by_id, video_url, thumbnail_url FROM reels WHERE reel_id = ?", [reelId])) as
      | { created_by_id: string | null; video_url: string | null; thumbnail_url: string | null }
      | undefined;
    if (!row) return { ok: false as const, reason: "not_found" as const };
    if (!row.created_by_id || !mayDelete(row.created_by_id)) return { ok: false as const, reason: "not_owner" as const };
    // Previous rule: published reels couldn't be deleted by moderators.
    // if (row.is_published || row.first_published_at) return { ok: false, reason: "was_published" };
    await tx.run("DELETE FROM reels WHERE reel_id = ? AND created_by_id = ?", [reelId, row.created_by_id]);
    await enqueueFileDeletes(tx, "reels", [row.video_url, row.thumbnail_url]);
    return { ok: true as const };
  });
}

export type ReviewResult =
  | { ok: true; kind: "new-reel" | "changes"; decision: "approved" | "rejected"; reel: AdminReelItem }
  | { ok: false; reason: "not_found" | "nothing_to_review" };

/**
 * Admin approves or rejects a reel waiting for review:
 * - a new/unpublished reel (review_status 'pending'): approve publishes it;
 *   reject marks it 'rejected' with the note.
 * - pending changes to a live reel: approve applies them (replaced files are
 *   queued for deletion); reject discards them (newly uploaded files queued
 *   for deletion) and leaves the note for the moderator.
 */
export async function reviewReel(
  reelId: number,
  admin: { displayName: string },
  decision: "approve" | "reject",
  note?: string
): Promise<ReviewResult> {
  invalidateCounts("reels");
  const db = await getDb();
  const now = Date.now();
  const cleanNote = note?.trim() || null;

  const outcome = await db.tx(async (tx) => {
    const row = (await tx.get(
      "SELECT reel_id, video_url, thumbnail_url, is_published, review_status, pending_changes_json FROM reels WHERE reel_id = ?",
      [reelId]
    )) as
      | {
          reel_id: number;
          video_url: string;
          thumbnail_url: string | null;
          is_published: number;
          review_status: string | null;
          pending_changes_json: string | null;
        }
      | undefined;
    if (!row) return { ok: false as const, reason: "not_found" as const };

    const pending = parseReelChanges(row.pending_changes_json);
    if (pending) {
      if (decision === "approve") {
        const { sets, params } = reelChangeAssignments(pending);
        sets.push(
          "pending_changes_json = NULL",
          "pending_by_name = NULL",
          "pending_at = NULL",
          "review_note = NULL",
          "updated_at = ?"
        );
        params.push(now);
        await tx.run(`UPDATE reels SET ${sets.join(", ")} WHERE reel_id = ?`, [...params, reelId]);
        return { ok: true as const, kind: "changes" as const, toDelete: filesReplacedBy(row, pending) };
      }
      // Rejected: discard; any newly uploaded files in the pending change are now unused.
      const unused: string[] = [];
      if (pending.videoUrl && pending.videoUrl !== row.video_url) unused.push(pending.videoUrl);
      if (pending.thumbnailUrl && pending.thumbnailUrl !== row.thumbnail_url) unused.push(pending.thumbnailUrl);
      await tx.run(
        `UPDATE reels SET pending_changes_json = NULL, pending_by_name = NULL, pending_at = NULL, review_note = ? WHERE reel_id = ?`,
        [cleanNote ? `Changes not approved: ${cleanNote}` : "Changes not approved.", reelId]
      );
      return { ok: true as const, kind: "changes" as const, toDelete: unused };
    }

    if (row.review_status === "pending") {
      if (decision === "approve") {
        await tx.run(
          `UPDATE reels SET is_published = 1, review_status = NULL, review_note = NULL,
             first_published_at = COALESCE(first_published_at, ?), updated_at = ?
           WHERE reel_id = ?`,
          [now, now, reelId]
        );
      } else {
        await tx.run(`UPDATE reels SET review_status = 'rejected', review_note = ?, updated_at = ? WHERE reel_id = ?`, [
          cleanNote,
          now,
          reelId,
        ]);
      }
      return { ok: true as const, kind: "new-reel" as const, toDelete: [] as string[] };
    }

    return { ok: false as const, reason: "nothing_to_review" as const };
  });

  if (!outcome.ok) return outcome;
  if (outcome.toDelete.length) await enqueueFileDeletes(db, "reels", outcome.toDelete);
  void admin;
  const reel = await getReelAdmin(reelId);
  return {
    ok: true,
    kind: outcome.kind,
    decision: decision === "approve" ? "approved" : "rejected",
    reel: reel!,
  };
}

// ==========================================
// REFERRALS
// ==========================================
// A user shares their code; a new user enters it within N days of creating
// their account. Once the new user qualifies, both are paid the per-referral
// reward (inviter: referrerCoins, new user: refereeCoins), within the per-inviter
// daily/lifetime limits. On top of that the inviter gets a one-time bonus at each
// configured valid-referral milestone. Counts and awards are server owned and
// milestone credits are guarded by a unique award record.

const REFERRAL_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
const REFERRAL_CODE_LENGTH = 7;

export function normalizeReferralCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.toUpperCase().replace(/[\s-]/g, "");
  return code.length === REFERRAL_CODE_LENGTH && [...code].every((c) => REFERRAL_ALPHABET.includes(c)) ? code : null;
}

function newReferralCode(): string {
  const bytes = crypto.randomBytes(REFERRAL_CODE_LENGTH);
  return Array.from(bytes, (b) => REFERRAL_ALPHABET[b % REFERRAL_ALPHABET.length]).join("");
}

/** The user's referral code, created on first use. */
async function ensureReferralCode(userId: string): Promise<string> {
  const db = await getDb();
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = (await db.get("SELECT referral_code FROM users WHERE user_id = ?", [userId])) as
      | { referral_code: string | null }
      | undefined;
    if (row?.referral_code) return row.referral_code;
    try {
      await db.run("UPDATE users SET referral_code = ? WHERE user_id = ? AND referral_code IS NULL", [newReferralCode(), userId]);
    } catch (err) {
      // Code already taken by someone else: try another.
      if (!/UNIQUE|constraint/i.test(err instanceof Error ? err.message : String(err))) throw err;
    }
  }
  throw new Error("Couldn't create a referral code");
}

type ReferralPayout = { row: UserRow; refereeCoins: number; referrerCoins: number; refereeRewarded: boolean };

type ReferralMilestoneAwardRow = {
  milestone_id: string;
  status: "awarded" | "historical";
  coins: number;
  awarded_at: number | null;
  qualified_referral_count: number;
};

async function reconcileReferralMilestonesInTx(
  tx: QueryApi,
  userId: string,
  validReferralCount: number,
  milestones: ReferralMilestone[],
  now: number
): Promise<void> {
  for (const milestone of milestones) {
    if (milestone.referralCount > validReferralCount) continue;

    if (milestone.coins <= 0) {
      await tx.run(
        `INSERT OR IGNORE INTO referral_milestone_awards
          (user_id, milestone_id, referral_count, coins, status, qualified_referral_count, created_at)
         VALUES (?, ?, ?, 0, 'historical', ?, ?)`,
        [userId, milestone.id, milestone.referralCount, validReferralCount, now]
      );
      continue;
    }

    const inserted = await tx.run(
      `INSERT OR IGNORE INTO referral_milestone_awards
        (user_id, milestone_id, referral_count, coins, status, qualified_referral_count, awarded_at, created_at)
       VALUES (?, ?, ?, ?, 'awarded', ?, ?, ?)`,
      [userId, milestone.id, milestone.referralCount, milestone.coins, validReferralCount, now, now]
    );
    if (inserted.changes !== 1) continue;

    await creditCoins(
      tx,
      userId,
      milestone.coins,
      "REFERRAL_REFERRER",
      `Referral milestone reward: ${milestone.referralCount} valid referrals`,
      now
    );
    await tx.run("UPDATE users SET referral_coins = referral_coins + ? WHERE user_id = ?", [milestone.coins, userId]);
  }
}

/**
 * Records a valid referral once, checks inviter milestones, and pays the
 * per-referral rewards (new user and inviter) when the per-inviter caps allow.
 * Must run inside a write transaction.
 */
async function qualifyReferralInTx(
  tx: QueryApi,
  refereeId: string,
  now: number,
  cfg: RewardConfig,
  opts: { force?: boolean } = {}
): Promise<ReferralPayout | null> {
  const r = cfg.referral;
  if (!r.enabled && !opts.force) return null;
  const ref = (await tx.get(
    "SELECT referrer_user_id, qualified_at FROM referrals WHERE referee_user_id = ? AND status = 'pending'",
    [refereeId]
  )) as { referrer_user_id: string; qualified_at: number | null } | undefined;
  if (!ref) return null;

  const firstQualification = ref.qualified_at === null;
  if (firstQualification && !opts.force) {
    if (r.qualify.requireGoogleLink) {
      const me = (await tx.get("SELECT google_sub FROM users WHERE user_id = ?", [refereeId])) as
        | { google_sub: string | null }
        | undefined;
      if (!me?.google_sub) return null;
    }
    if (r.qualify.minReelsWatched > 0) {
      const seen = (await tx.get(
        "SELECT COUNT(*) AS n FROM (SELECT 1 FROM user_reel_rewards WHERE user_id = ? LIMIT ?)",
        [refereeId, r.qualify.minReelsWatched]
      )) as { n: number };
      if (seen.n < r.qualify.minReelsWatched) return null;
    }
  }

  const referrer = (await tx.get("SELECT referral_count FROM users WHERE user_id = ?", [ref.referrer_user_id])) as
    | { referral_count: number | null }
    | undefined;
  if (!referrer) return null;

  let validReferralCount = referrer.referral_count ?? 0;
  let referralCountBefore = validReferralCount;
  if (firstQualification) {
    const markedQualified = await tx.run(
      "UPDATE referrals SET qualified_at = ? WHERE referee_user_id = ? AND status = 'pending' AND qualified_at IS NULL",
      [now, refereeId]
    );
    if (markedQualified.changes === 1) {
      await tx.run("UPDATE users SET referral_count = referral_count + 1 WHERE user_id = ?", [ref.referrer_user_id]);
      validReferralCount += 1;
    } else {
      const current = (await tx.get("SELECT referral_count FROM users WHERE user_id = ?", [ref.referrer_user_id])) as {
        referral_count: number | null;
      };
      validReferralCount = current.referral_count ?? 0;
      referralCountBefore = Math.max(0, validReferralCount - 1);
    }
  } else {
    referralCountBefore = Math.max(0, validReferralCount - 1);
  }

  await reconcileReferralMilestonesInTx(tx, ref.referrer_user_id, validReferralCount, r.milestones, now);

  if (!opts.force) {
    // Per-inviter limits apply to the per-referral rewards (both sides); milestones count regardless.
    if (r.maxRewardsPerReferrer > 0 && referralCountBefore >= r.maxRewardsPerReferrer) {
      const row = (await tx.get("SELECT * FROM users WHERE user_id = ?", [refereeId])) as UserRow;
      return { row, refereeCoins: 0, referrerCoins: 0, refereeRewarded: false };
    }
    const slot = await takeDailyRewardSlot(
      tx,
      ref.referrer_user_id,
      "REFERRAL",
      getTodayIso(),
      now,
      r.maxRewardsPerReferrerPerDay
    );
    if (!slot.ok) {
      const row = (await tx.get("SELECT * FROM users WHERE user_id = ?", [refereeId])) as UserRow;
      return { row, refereeCoins: 0, referrerCoins: 0, refereeRewarded: false };
    }
  }

  const markedRewarded = await tx.run(
    `UPDATE referrals SET status = 'rewarded', rewarded_at = ?, referrer_coins = ?, referee_coins = ?
     WHERE referee_user_id = ? AND status = 'pending' AND qualified_at IS NOT NULL`,
    [now, r.referrerCoins, r.refereeCoins, refereeId]
  );
  if (markedRewarded.changes !== 1) return null;

  if (r.refereeCoins > 0) {
    await creditCoins(tx, refereeId, r.refereeCoins, "REFERRAL_REFEREE", "Referral bonus for joining with a friend's code", now);
  }
  const row = (await tx.get("UPDATE users SET referral_status = 'rewarded' WHERE user_id = ? RETURNING *", [refereeId])) as UserRow;
  if (r.referrerCoins > 0) {
    await creditCoins(tx, ref.referrer_user_id, r.referrerCoins, "REFERRAL_REFERRER", "Referral bonus: a friend you invited joined", now);
    await tx.run("UPDATE users SET referral_coins = referral_coins + ? WHERE user_id = ?", [r.referrerCoins, ref.referrer_user_id]);
  }
  invalidateCounts("referrals");
  return { row, refereeCoins: r.refereeCoins, referrerCoins: r.referrerCoins, refereeRewarded: true };
}

/** Checks a pending referral outside a claim (e.g. right after linking Google). */
export async function checkReferralQualification(userId: string): Promise<{ paid: boolean; refereeCoins: number }> {
  const db = await getDb();
  const status = (await db.get("SELECT referral_status FROM users WHERE user_id = ?", [userId])) as
    | { referral_status: string | null }
    | undefined;
  if (status?.referral_status !== "pending") return { paid: false, refereeCoins: 0 };
  const cfg = await getRewardConfig();
  const result = await db.tx((tx) => qualifyReferralInTx(tx, userId, Date.now(), cfg));
  return { paid: Boolean(result?.refereeRewarded), refereeCoins: result?.refereeCoins ?? 0 };
}

export type ApplyReferralResult =
  | { ok: true; status: "pending" | "rewarded"; refereeCoins: number }
  | {
      ok: false;
      code: "REFERRALS_DISABLED" | "INVALID_CODE" | "SELF_REFERRAL" | "ALREADY_REFERRED" | "TOO_LATE" | "CIRCULAR";
      message: string;
    };

/** A new user enters a friend's code. Pays at once if they already qualify. */
export async function applyReferralCode(userId: string, rawCode: unknown): Promise<ApplyReferralResult> {
  const cfg = await getRewardConfig();
  if (!cfg.referral.enabled) {
    return { ok: false, code: "REFERRALS_DISABLED", message: "Referral codes aren't available right now." };
  }
  const code = normalizeReferralCode(rawCode);
  if (!code) return { ok: false, code: "INVALID_CODE", message: "That code isn't valid. Check it and try again." };

  const db = await getDb();
  const now = Date.now();
  return db.tx(async (tx): Promise<ApplyReferralResult> => {
    await ensureUser(tx, userId, now);
    const me = (await tx.get("SELECT created_at, referred_by FROM users WHERE user_id = ?", [userId])) as {
      created_at: number;
      referred_by: string | null;
    };
    if (me.referred_by) return { ok: false, code: "ALREADY_REFERRED", message: "You've already used a referral code." };
    const days = cfg.referral.applyWithinDays;
    if (days > 0 && now - me.created_at > days * 86_400_000) {
      return { ok: false, code: "TOO_LATE", message: `Referral codes can only be used in the first ${days} days.` };
    }
    const referrer = (await tx.get("SELECT user_id, referred_by FROM users WHERE referral_code = ?", [code])) as
      | { user_id: string; referred_by: string | null }
      | undefined;
    if (!referrer) return { ok: false, code: "INVALID_CODE", message: "That code isn't valid. Check it and try again." };
    if (referrer.user_id === userId) return { ok: false, code: "SELF_REFERRAL", message: "You can't use your own code." };
    if (referrer.referred_by === userId) {
      return { ok: false, code: "CIRCULAR", message: "You can't use the code of someone you invited." };
    }

    const set = await tx.run(
      "UPDATE users SET referred_by = ?, referral_status = 'pending', updated_at = ? WHERE user_id = ? AND referred_by IS NULL",
      [referrer.user_id, now, userId]
    );
    if (set.changes !== 1) return { ok: false, code: "ALREADY_REFERRED", message: "You've already used a referral code." };
    await tx.run(
      "INSERT INTO referrals (referee_user_id, referrer_user_id, code, status, created_at) VALUES (?, ?, ?, 'pending', ?)",
      [userId, referrer.user_id, code, now]
    );
    invalidateCounts("referrals");

    const result = await qualifyReferralInTx(tx, userId, now, cfg);
    return {
      ok: true,
      status: result?.refereeRewarded ? "rewarded" : "pending",
      refereeCoins: result?.refereeCoins ?? 0,
    };
  });
}

export type ReferralMilestoneStatus = "upcoming" | "unconfigured" | "awarded" | "historical";

export type ReferralSummary = {
  code: string;
  shareLink: string | null;
  enabled: boolean;
  /** Coins the inviter gets for each valid referral (milestone bonuses come on top). */
  referrerCoins: number;
  refereeCoins: number;
  validReferralCount: number;
  nextMilestone: {
    id: string;
    referralCount: number;
    coins: number;
    remaining: number;
    status: "upcoming" | "unconfigured";
  } | null;
  milestones: {
    id: string;
    referralCount: number;
    coins: number;
    remaining: number;
    status: ReferralMilestoneStatus;
    awardedAt: number | null;
  }[];
  /** People who used my code. */
  invited: { total: number; pending: number; rewarded: number; rejected: number };
  coinsEarned: number;
  /** My own referral (if I used someone's code). */
  myReferral: {
    status: "none" | "pending" | "rewarded" | "rejected";
    canApply: boolean;
    applyUntil: number | null;
    requirements: { googleLinked: boolean | null; reelsWatched: number; reelsNeeded: number };
  };
};

export async function getReferralSummary(userId: string): Promise<ReferralSummary> {
  await getOrCreateUser(userId);
  const code = await ensureReferralCode(userId);
  const cfg = await getRewardConfig();
  const r = cfg.referral;
  const db = await getDb();
  await db.tx(async (tx) => {
    const user = (await tx.get("SELECT referral_count FROM users WHERE user_id = ?", [userId])) as
      | { referral_count: number | null }
      | undefined;
    if (user) {
      await reconcileReferralMilestonesInTx(tx, userId, user.referral_count ?? 0, r.milestones, Date.now());
    }
  });
  const [counts, meRows, reelRows, milestoneRows] = await db.batch(
    [
      { sql: "SELECT status, COUNT(*) AS n FROM referrals WHERE referrer_user_id = ? GROUP BY status", args: [userId] },
      {
        sql: "SELECT created_at, referred_by, referral_status, referral_count, referral_coins, google_sub FROM users WHERE user_id = ?",
        args: [userId],
      },
      {
        sql: "SELECT COUNT(*) AS n FROM (SELECT 1 FROM user_reel_rewards WHERE user_id = ? LIMIT ?)",
        args: [userId, Math.max(1, r.qualify.minReelsWatched)],
      },
      {
        sql: "SELECT milestone_id, status, coins, awarded_at, qualified_referral_count FROM referral_milestone_awards WHERE user_id = ?",
        args: [userId],
      },
    ],
    "read"
  );
  const by = new Map((counts as { status: string; n: number }[]).map((c) => [c.status, Number(c.n)]));
  const me = meRows[0] as {
    created_at: number;
    referred_by: string | null;
    referral_status: string | null;
    referral_count: number | null;
    referral_coins: number | null;
    google_sub: string | null;
  };
  const validReferralCount = me.referral_count ?? 0;
  const awardById = new Map(
    (milestoneRows as ReferralMilestoneAwardRow[]).map((award) => [award.milestone_id, award])
  );
  const milestones = r.milestones.map((milestone) => {
    const award = awardById.get(milestone.id);
    const status: ReferralMilestoneStatus =
      award?.status ??
      (validReferralCount >= milestone.referralCount
        ? "historical"
        : milestone.coins > 0
          ? "upcoming"
          : "unconfigured");
    return {
      id: milestone.id,
      referralCount: milestone.referralCount,
      coins: milestone.coins,
      remaining: Math.max(0, milestone.referralCount - validReferralCount),
      status,
      awardedAt: award?.awarded_at ?? null,
    };
  });
  const next = milestones.find((milestone) => milestone.status === "upcoming" || milestone.status === "unconfigured");
  const nextMilestone = next
    ? {
        id: next.id,
        referralCount: next.referralCount,
        coins: next.coins,
        remaining: next.remaining,
        status: next.status as "upcoming" | "unconfigured",
      }
    : null;
  const applyUntil = r.applyWithinDays > 0 ? me.created_at + r.applyWithinDays * 86_400_000 : null;
  const status = (me.referral_status as ReferralSummary["myReferral"]["status"] | null) ?? "none";
  return {
    code,
    shareLink: r.shareLinkTemplate ? r.shareLinkTemplate.replaceAll("{code}", code) : null,
    enabled: r.enabled,
    referrerCoins: r.referrerCoins,
    refereeCoins: r.refereeCoins,
    validReferralCount,
    nextMilestone,
    milestones,
    invited: {
      total: [...by.values()].reduce((a, b) => a + b, 0),
      pending: by.get("pending") ?? 0,
      rewarded: by.get("rewarded") ?? 0,
      rejected: by.get("rejected") ?? 0,
    },
    coinsEarned: me.referral_coins ?? 0,
    myReferral: {
      status,
      canApply: r.enabled && !me.referred_by && (applyUntil === null || Date.now() <= applyUntil),
      applyUntil,
      requirements: {
        googleLinked: r.qualify.requireGoogleLink ? Boolean(me.google_sub) : null,
        reelsWatched: Number((reelRows[0] as { n: number }).n),
        reelsNeeded: r.qualify.minReelsWatched,
      },
    },
  };
}

// ---- Admin

export type ReferralAdminItem = {
  refereeUserId: string;
  refereeEmail: string | null;
  referrerUserId: string;
  referrerEmail: string | null;
  code: string;
  status: "pending" | "rewarded" | "rejected";
  createdAt: number;
  qualifiedAt: number | null;
  rewardedAt: number | null;
  referrerCoins: number;
  refereeCoins: number;
  note: string | null;
};

type ReferralAdminRow = {
  referee_user_id: string;
  referee_email: string | null;
  referrer_user_id: string;
  referrer_email: string | null;
  code: string;
  status: string;
  created_at: number;
  qualified_at: number | null;
  rewarded_at: number | null;
  referrer_coins: number;
  referee_coins: number;
  note: string | null;
};

export async function listReferralsAdmin(options: {
  status?: string;
  userId?: string;
  limit?: number;
  cursor?: string | null;
}): Promise<AdminPage<ReferralAdminItem>> {
  const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
  const where: string[] = [];
  const params: InValue[] = [];
  if (options.status && ["pending", "rewarded", "rejected"].includes(options.status)) {
    where.push("r.status = ?");
    params.push(options.status);
  }
  if (options.userId?.trim()) {
    where.push("(r.referrer_user_id = ? OR r.referee_user_id = ?)");
    params.push(options.userId.trim(), options.userId.trim());
  }
  const { total, rows, nextCursor } = await keysetPage<ReferralAdminRow>({
    table: "referrals",
    select: `SELECT r.*, ee.google_email AS referee_email, er.google_email AS referrer_email
             FROM referrals r
             LEFT JOIN users ee ON ee.user_id = r.referee_user_id
             LEFT JOIN users er ON er.user_id = r.referrer_user_id`,
    from: "FROM referrals r",
    where,
    params,
    orderCols: ["r.created_at", "r.referee_user_id"],
    rowKey: (x) => [x.created_at, x.referee_user_id],
    limit,
    offset: 0,
    cursor: options.cursor,
  });
  return {
    total,
    limit,
    offset: 0,
    nextCursor,
    items: rows.map((x) => ({
      refereeUserId: x.referee_user_id,
      refereeEmail: x.referee_email,
      referrerUserId: x.referrer_user_id,
      referrerEmail: x.referrer_email,
      code: x.code,
      status: x.status as ReferralAdminItem["status"],
      createdAt: x.created_at,
      qualifiedAt: x.qualified_at,
      rewardedAt: x.rewarded_at,
      referrerCoins: x.referrer_coins,
      refereeCoins: x.referee_coins,
      note: x.note,
    })),
  };
}

export async function getReferralStatsAdmin(): Promise<{
  pending: number;
  rewarded: number;
  rejected: number;
  coinsPaid: number;
  topReferrers: {
    userId: string;
    email: string | null;
    count: number;
    coins: number;
    milestones: {
      id: string;
      referralCount: number;
      coins: number;
      status: ReferralMilestoneStatus;
      awardedAt: number | null;
    }[];
  }[];
}> {
  const db = await getDb();
  const config = await getRewardConfig();
  const [byStatus, paid, milestonePaid, top] = await db.batch(
    [
      { sql: "SELECT status, COUNT(*) AS n FROM referrals GROUP BY status", args: [] },
      { sql: "SELECT COALESCE(SUM(referrer_coins + referee_coins), 0) AS coins FROM referrals WHERE status = 'rewarded'", args: [] },
      { sql: "SELECT COALESCE(SUM(coins), 0) AS coins FROM referral_milestone_awards WHERE status = 'awarded'", args: [] },
      {
        sql: `SELECT user_id, google_email, referral_count, referral_coins FROM users
              WHERE referral_count > 0 ORDER BY referral_count DESC LIMIT 10`,
        args: [],
      },
    ],
    "read"
  );
  const topRows = top as { user_id: string; google_email: string | null; referral_count: number; referral_coins: number }[];
  const milestoneAwards = topRows.length
    ? ((await db.all(
        `SELECT user_id, milestone_id, status, coins, awarded_at
         FROM referral_milestone_awards
         WHERE user_id IN (${topRows.map(() => "?").join(",")})`,
        topRows.map((row) => row.user_id)
      )) as {
        user_id: string;
        milestone_id: string;
        status: "awarded" | "historical";
        coins: number;
        awarded_at: number | null;
      }[])
    : [];
  const awardByUser = new Map<string, Map<string, (typeof milestoneAwards)[number]>>();
  for (const award of milestoneAwards) {
    const userAwards = awardByUser.get(award.user_id) ?? new Map();
    userAwards.set(award.milestone_id, award);
    awardByUser.set(award.user_id, userAwards);
  }
  const m = new Map((byStatus as { status: string; n: number }[]).map((x) => [x.status, Number(x.n)]));
  return {
    pending: m.get("pending") ?? 0,
    rewarded: m.get("rewarded") ?? 0,
    rejected: m.get("rejected") ?? 0,
    coinsPaid: Number((paid[0] as { coins: number }).coins) + Number((milestonePaid[0] as { coins: number }).coins),
    topReferrers: topRows.map((t) => ({
      userId: t.user_id,
      email: t.google_email,
      count: t.referral_count,
      coins: t.referral_coins,
      milestones: config.referral.milestones.map((milestone) => {
        const award = awardByUser.get(t.user_id)?.get(milestone.id);
        return {
          id: milestone.id,
          referralCount: milestone.referralCount,
          coins: milestone.coins,
          status:
            award?.status ??
            (t.referral_count >= milestone.referralCount
              ? "historical"
              : milestone.coins > 0
                ? "upcoming"
                : "unconfigured"),
          awardedAt: award?.awarded_at ?? null,
        };
      }),
    })),
  };
}

export type GrantReferralMilestoneResult =
  | { ok: true; coins: number; referralCount: number }
  | { ok: false; code: "MILESTONE_NOT_FOUND" | "USER_NOT_FOUND" | "NOT_REACHED" | "NOT_CONFIGURED" | "ALREADY_AWARDED" };

/** Admin: explicitly grants an already-reached milestone that is historical or not yet recorded. */
export async function grantReferralMilestone(
  userId: string,
  milestoneId: string,
  grantedBy: string,
  note?: string
): Promise<GrantReferralMilestoneResult> {
  const db = await getDb();
  const cfg = await getRewardConfig();
  const milestone = cfg.referral.milestones.find((item) => item.id === milestoneId);
  if (!milestone) return { ok: false, code: "MILESTONE_NOT_FOUND" };
  if (milestone.coins <= 0) return { ok: false, code: "NOT_CONFIGURED" };

  const now = Date.now();
  return db.tx(async (tx): Promise<GrantReferralMilestoneResult> => {
    const user = (await tx.get("SELECT referral_count FROM users WHERE user_id = ?", [userId])) as
      | { referral_count: number | null }
      | undefined;
    if (!user) return { ok: false, code: "USER_NOT_FOUND" };
    const referralCount = user.referral_count ?? 0;
    if (referralCount < milestone.referralCount) return { ok: false, code: "NOT_REACHED" };

    const inserted = await tx.run(
      `INSERT INTO referral_milestone_awards
        (user_id, milestone_id, referral_count, coins, status, qualified_referral_count, awarded_at, granted_by, note, created_at)
       VALUES (?, ?, ?, ?, 'awarded', ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, milestone_id) DO UPDATE SET
         coins = excluded.coins,
         status = 'awarded',
         qualified_referral_count = excluded.qualified_referral_count,
         awarded_at = excluded.awarded_at,
         granted_by = excluded.granted_by,
         note = excluded.note
       WHERE referral_milestone_awards.status = 'historical'`,
      [userId, milestone.id, milestone.referralCount, milestone.coins, referralCount, now, grantedBy, note || null, now]
    );
    if (inserted.changes !== 1) return { ok: false, code: "ALREADY_AWARDED" };

    await creditCoins(
      tx,
      userId,
      milestone.coins,
      "REFERRAL_REFERRER",
      `Admin-granted referral milestone: ${milestone.referralCount} valid referrals`,
      now
    );
    await tx.run("UPDATE users SET referral_coins = referral_coins + ? WHERE user_id = ?", [milestone.coins, userId]);
    return { ok: true, coins: milestone.coins, referralCount };
  });
}

/** Admin: reject an unqualified referral, or force its qualification and new-user payout. */
export async function reviewReferralAdmin(
  refereeId: string,
  action: "reject" | "pay",
  note?: string
): Promise<{ ok: true } | { ok: false; reason: "not_pending" }> {
  const db = await getDb();
  const cfg = await getRewardConfig();
  const now = Date.now();
  return db.tx(async (tx) => {
    if (action === "pay") {
      const paid = await qualifyReferralInTx(tx, refereeId, now, cfg, { force: true });
      if (!paid) return { ok: false as const, reason: "not_pending" as const };
      if (note) await tx.run("UPDATE referrals SET note = ? WHERE referee_user_id = ?", [note, refereeId]);
      return { ok: true as const };
    }
    const res = await tx.run(
      "UPDATE referrals SET status = 'rejected', note = ? WHERE referee_user_id = ? AND status = 'pending' AND qualified_at IS NULL",
      [note || null, refereeId]
    );
    if (res.changes !== 1) return { ok: false as const, reason: "not_pending" as const };
    await tx.run("UPDATE users SET referral_status = 'rejected' WHERE user_id = ?", [refereeId]);
    invalidateCounts("referrals");
    return { ok: true as const };
  });
}


export type ModeratorUploadStat = {
  moderatorId: number;
  actorId: string;
  username: string;
  displayName: string;
  lead: boolean;
  disabled: boolean;
  reelsCount: number;
  reelsDraftCount: number;
  dramaVideosCount: number;
  dramaVideosDraftCount: number;
  dramasCount: number;
  dramasDraftCount: number;
  totalVideos: number;
  totalDraftVideos: number;
  reelsDurationSeconds: number;
  dramaDurationSeconds: number;
  totalDurationSeconds: number;
};

export type ModeratorUploadedVideo = {
  type: "reel" | "drama";
  id: string;
  title: string;
  dramaId: number | null;
  dramaTitle: string | null;
  ep: number | null;
  durationSeconds: number;
  isPublished: boolean;
  uploadedAt: number;
  actorId: string;
  moderatorName: string;
  moderatorUsername: string;
};

export type ModeratorUploadStatsResult = {
  summary: {
    moderatorCount: number;
    totalReels: number;
    totalReelsDraft: number;
    totalDramaVideos: number;
    totalDramaVideosDraft: number;
    totalDramas: number;
    totalDramasDraft: number;
    totalVideos: number;
    totalDraftVideos: number;
    totalReelsDurationSeconds: number;
    totalDramaDurationSeconds: number;
    totalDurationSeconds: number;
  };
  items: ModeratorUploadStat[];
  videos?: ModeratorUploadedVideo[];
  videoPagination?: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
};

/**
 * Per-moderator video upload counts (reels + drama episodes, including drafts),
 * filterable by moderator name/username and upload date range.
 */
export async function getModeratorUploadStats(options: {
  query?: string;
  fromMs?: number;
  toMs?: number;
  videoPage?: number;
  videoPageSize?: number;
} = {}): Promise<ModeratorUploadStatsResult> {
  const db = await getDb();
  const q = options.query?.trim().toLowerCase() || "";

  const mods = (await db.all(
    "SELECT id, username, display_name, is_lead, disabled FROM admin_users WHERE role = 'moderator' ORDER BY is_lead DESC, disabled ASC, display_name COLLATE NOCASE ASC"
  )) as {
    id: number;
    username: string;
    display_name: string | null;
    is_lead: number;
    disabled: number;
  }[];

  const filteredMods = q
    ? mods.filter((m) => {
        const display = (m.display_name || m.username).toLowerCase();
        return display.includes(q) || m.username.toLowerCase().includes(q);
      })
    : mods;

  const dateConds = (col: string): { sql: string; params: InValue[] } => {
    const parts: string[] = [];
    const params: InValue[] = [];
    if (options.fromMs !== undefined) {
      parts.push(`${col} >= ?`);
      params.push(options.fromMs);
    }
    if (options.toMs !== undefined) {
      parts.push(`${col} <= ?`);
      params.push(options.toMs);
    }
    return { sql: parts.length ? ` AND ${parts.join(" AND ")}` : "", params };
  };

  const reelsDate = dateConds("created_at");
  const episodesDate = dateConds("e.created_at");
  const dramasDate = dateConds("created_at");

  const [reelRows, episodeRows, dramaRows] = await Promise.all([
    db.all(
      `SELECT created_by_id AS actor_id,
              COUNT(*) AS total_count,
              SUM(CASE WHEN is_published = 0 THEN 1 ELSE 0 END) AS draft_count,
              SUM(COALESCE(duration_seconds, 0)) AS total_duration
       FROM reels
       WHERE created_by_id LIKE 'mod:%'${reelsDate.sql}
       GROUP BY created_by_id`,
      reelsDate.params
    ) as Promise<{ actor_id: string; total_count: number; draft_count: number | null; total_duration: number | null }[]>,
    db.all(
      `SELECT COALESCE(e.created_by_id, d.created_by_id) AS actor_id,
              COUNT(*) AS total_count,
              SUM(CASE WHEN e.is_published = 0 OR COALESCE(d.is_published, 0) = 0 THEN 1 ELSE 0 END) AS draft_count,
              SUM(COALESCE(e.duration_seconds, 0)) AS total_duration
       FROM episodes e
       LEFT JOIN dramas d ON d.drama_id = e.drama_id
       WHERE COALESCE(e.created_by_id, d.created_by_id) LIKE 'mod:%'${episodesDate.sql}
       GROUP BY COALESCE(e.created_by_id, d.created_by_id)`,
      episodesDate.params
    ) as Promise<{ actor_id: string; total_count: number; draft_count: number | null; total_duration: number | null }[]>,
    db.all(
      `SELECT created_by_id AS actor_id,
              COUNT(*) AS total_count,
              SUM(CASE WHEN is_published = 0 THEN 1 ELSE 0 END) AS draft_count
       FROM dramas
       WHERE created_by_id LIKE 'mod:%'${dramasDate.sql}
       GROUP BY created_by_id`,
      dramasDate.params
    ) as Promise<{ actor_id: string; total_count: number; draft_count: number | null }[]>,
  ]);

  const toMap = (rows: { actor_id: string; total_count: number; draft_count: number | null; total_duration?: number | null }[]) => {
    const map = new Map<string, { total: number; draft: number; duration: number }>();
    for (const r of rows) {
      map.set(r.actor_id, {
        total: Number(r.total_count) || 0,
        draft: Number(r.draft_count) || 0,
        duration: Math.round(Number(r.total_duration) || 0),
      });
    }
    return map;
  };

  const reelMap = toMap(reelRows);
  const episodeMap = toMap(episodeRows);
  const dramaMap = toMap(dramaRows);

  const items: ModeratorUploadStat[] = filteredMods.map((m) => {
    const actorId = `mod:${m.id}`;
    const reels = reelMap.get(actorId) ?? { total: 0, draft: 0, duration: 0 };
    const episodes = episodeMap.get(actorId) ?? { total: 0, draft: 0, duration: 0 };
    const dramas = dramaMap.get(actorId) ?? { total: 0, draft: 0, duration: 0 };
    return {
      moderatorId: m.id,
      actorId,
      username: m.username,
      displayName: m.display_name || m.username,
      lead: m.is_lead === 1,
      disabled: m.disabled === 1,
      reelsCount: reels.total,
      reelsDraftCount: reels.draft,
      dramaVideosCount: episodes.total,
      dramaVideosDraftCount: episodes.draft,
      dramasCount: dramas.total,
      dramasDraftCount: dramas.draft,
      totalVideos: reels.total + episodes.total,
      totalDraftVideos: reels.draft + episodes.draft,
      reelsDurationSeconds: reels.duration,
      dramaDurationSeconds: episodes.duration,
      totalDurationSeconds: reels.duration + episodes.duration,
    };
  });

  items.sort((a, b) => b.totalVideos - a.totalVideos || a.displayName.localeCompare(b.displayName));

  const summary = items.reduce(
    (acc, item) => ({
      moderatorCount: acc.moderatorCount + 1,
      totalReels: acc.totalReels + item.reelsCount,
      totalReelsDraft: acc.totalReelsDraft + item.reelsDraftCount,
      totalDramaVideos: acc.totalDramaVideos + item.dramaVideosCount,
      totalDramaVideosDraft: acc.totalDramaVideosDraft + item.dramaVideosDraftCount,
      totalDramas: acc.totalDramas + item.dramasCount,
      totalDramasDraft: acc.totalDramasDraft + item.dramasDraftCount,
      totalVideos: acc.totalVideos + item.totalVideos,
      totalDraftVideos: acc.totalDraftVideos + item.totalDraftVideos,
      totalReelsDurationSeconds: acc.totalReelsDurationSeconds + item.reelsDurationSeconds,
      totalDramaDurationSeconds: acc.totalDramaDurationSeconds + item.dramaDurationSeconds,
      totalDurationSeconds: acc.totalDurationSeconds + item.totalDurationSeconds,
    }),
    {
      moderatorCount: 0,
      totalReels: 0,
      totalReelsDraft: 0,
      totalDramaVideos: 0,
      totalDramaVideosDraft: 0,
      totalDramas: 0,
      totalDramasDraft: 0,
      totalVideos: 0,
      totalDraftVideos: 0,
      totalReelsDurationSeconds: 0,
      totalDramaDurationSeconds: 0,
      totalDurationSeconds: 0,
    }
  );

  let videos: ModeratorUploadedVideo[] | undefined;
  let videoPagination: ModeratorUploadStatsResult["videoPagination"];

  if (q) {
    const pageSize = Math.min(200, Math.max(10, Math.trunc(options.videoPageSize || 50)));
    const total = summary.totalVideos;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(totalPages, Math.max(1, Math.trunc(options.videoPage || 1)));
    const offset = (page - 1) * pageSize;
    videoPagination = { page, pageSize, total, totalPages };

    if (items.length === 0 || total === 0) {
      videos = [];
    } else {
      const modByActor = new Map(items.map((m) => [m.actorId, m]));
      const actorIds = items.map((m) => m.actorId);
      const placeholders = actorIds.map(() => "?").join(",");

      const rows = (await db.all(
        `SELECT * FROM (
           SELECT 'reel' AS type,
                  ('reel:' || reel_id) AS id,
                  title,
                  NULL AS drama_id,
                  NULL AS drama_title,
                  NULL AS ep,
                  COALESCE(duration_seconds, 0) AS duration_seconds,
                  CASE WHEN is_published = 1 THEN 1 ELSE 0 END AS is_published,
                  created_at AS uploaded_at,
                  created_by_id AS actor_id
           FROM reels
           WHERE created_by_id IN (${placeholders})${reelsDate.sql}
           UNION ALL
           SELECT 'drama' AS type,
                  ('ep:' || e.drama_id || ':' || e.ep) AS id,
                  CASE
                    WHEN e.title IS NOT NULL AND e.title != '' THEN COALESCE(d.title, 'Drama #' || e.drama_id) || ' · Ep ' || e.ep || ' — ' || e.title
                    ELSE COALESCE(d.title, 'Drama #' || e.drama_id) || ' · Ep ' || e.ep
                  END AS title,
                  e.drama_id AS drama_id,
                  COALESCE(d.title, 'Drama #' || e.drama_id) AS drama_title,
                  e.ep AS ep,
                  COALESCE(e.duration_seconds, 0) AS duration_seconds,
                  CASE WHEN e.is_published = 1 AND COALESCE(d.is_published, 0) = 1 THEN 1 ELSE 0 END AS is_published,
                  e.created_at AS uploaded_at,
                  COALESCE(e.created_by_id, d.created_by_id) AS actor_id
           FROM episodes e
           LEFT JOIN dramas d ON d.drama_id = e.drama_id
           WHERE COALESCE(e.created_by_id, d.created_by_id) IN (${placeholders})${episodesDate.sql}
         )
         ORDER BY uploaded_at DESC
         LIMIT ? OFFSET ?`,
        [...actorIds, ...reelsDate.params, ...actorIds, ...episodesDate.params, pageSize, offset]
      )) as {
        type: "reel" | "drama";
        id: string;
        title: string;
        drama_id: number | null;
        drama_title: string | null;
        ep: number | null;
        duration_seconds: number;
        is_published: number;
        uploaded_at: number;
        actor_id: string;
      }[];

      videos = rows.map((r) => {
        const mod = modByActor.get(r.actor_id);
        return {
          type: r.type,
          id: r.id,
          title: r.title,
          dramaId: r.drama_id,
          dramaTitle: r.drama_title,
          ep: r.ep,
          durationSeconds: r.duration_seconds ? Math.round(r.duration_seconds) : 0,
          isPublished: r.is_published === 1,
          uploadedAt: Number(r.uploaded_at) || 0,
          actorId: r.actor_id,
          moderatorName: mod?.displayName ?? r.actor_id,
          moderatorUsername: mod?.username ?? "",
        };
      });
    }
  }

  return { summary, items, ...(videos !== undefined ? { videos, videoPagination } : {}) };
}


// ==========================================
// DRAMA & EPISODE VIEWS / LIKES
// ==========================================

/**
 * Claims a counted view for this viewer and item ("d:<dramaId>", "e:<dramaId>:<ep>").
 * True when no view was counted for them within `windowMs`; the claim is one atomic
 * upsert, so concurrent requests from the same viewer count at most once.
 */
export async function claimViewSlot(viewerKey: string, item: string, windowMs: number): Promise<boolean> {
  const db = await getDb();
  const now = Date.now();
  const result = await db.run(
    `INSERT INTO view_dedupe (viewer_key, item, last_counted_at) VALUES (?, ?, ?)
     ON CONFLICT (viewer_key, item) DO UPDATE SET last_counted_at = excluded.last_counted_at
     WHERE view_dedupe.last_counted_at <= ?`,
    [viewerKey, item, now, now - windowMs]
  );
  return result.changes > 0;
}

/** Deletes view de-duplication rows older than `olderThanMs` (run by the daily cron). */
export async function purgeOldViewDedupe(olderThanMs: number): Promise<number> {
  const db = await getDb();
  const result = await db.run("DELETE FROM view_dedupe WHERE last_counted_at < ?", [Date.now() - olderThanMs]);
  return result.changes;
}

/** Current view count of a published episode, or null when it doesn't exist. */
export async function getEpisodeViewCount(dramaId: number, ep: number): Promise<number | null> {
  const db = await getDb();
  const row = (await db.get(
    "SELECT view_count FROM episodes WHERE drama_id = ? AND ep = ? AND is_published = 1",
    [dramaId, ep]
  )) as { view_count: number | null } | undefined;
  return row ? Number(row.view_count ?? 0) : null;
}

/** Atomically increments a published drama's play_count and returns the persisted value. */
export async function incrementDramaViews(dramaId: number): Promise<number | null> {
  const db = await getDb();
  const row = (await db.get(
    `UPDATE dramas SET play_count = play_count + 1
     WHERE drama_id = ? AND is_published = 1
     RETURNING play_count`,
    [dramaId]
  )) as { play_count: number } | undefined;
  return row ? Number(row.play_count) : null;
}

export async function incrementDramaLikes(dramaId: number): Promise<number | null> {
  const db = await getDb();
  const row = (await db.get(
    "UPDATE dramas SET like_count = like_count + 1 WHERE drama_id = ? AND is_published = 1 RETURNING like_count",
    [dramaId]
  )) as { like_count: number } | undefined;
  return row ? Number(row.like_count) : null;
}

export async function decrementDramaLikes(dramaId: number): Promise<number | null> {
  const db = await getDb();
  const row = (await db.get(
    "UPDATE dramas SET like_count = MAX(0, like_count - 1) WHERE drama_id = ? AND is_published = 1 RETURNING like_count",
    [dramaId]
  )) as { like_count: number } | undefined;
  return row ? Number(row.like_count) : null;
}

/**
 * Signed-in drama like/unlike: counted once per user.
 * Returns null when the drama doesn't exist or isn't published.
 */
export async function setUserDramaLike(
  userId: string,
  dramaId: number,
  like: boolean
): Promise<{ liked: boolean; likeCount: number } | null> {
  const db = await getDb();
  return db.tx(async (tx) => {
    const drama = (await tx.get("SELECT like_count FROM dramas WHERE drama_id = ? AND is_published = 1", [dramaId])) as
      | { like_count: number | null }
      | undefined;
    if (!drama) return null;
    const changed = like
      ? await tx.run(
          "INSERT INTO user_drama_likes (user_id, drama_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
          [userId, dramaId, Date.now()]
        )
      : await tx.run("DELETE FROM user_drama_likes WHERE user_id = ? AND drama_id = ?", [userId, dramaId]);
    let likeCount = drama.like_count || 0;
    if (changed.changes > 0) {
      const row = (await tx.get(
        like
          ? "UPDATE dramas SET like_count = like_count + 1 WHERE drama_id = ? RETURNING like_count"
          : "UPDATE dramas SET like_count = MAX(0, like_count - 1) WHERE drama_id = ? RETURNING like_count",
        [dramaId]
      )) as { like_count: number } | undefined;
      likeCount = row?.like_count ?? likeCount;
    }
    return { liked: like, likeCount };
  });
}

export async function hasUserLikedDrama(userId: string, dramaId: number): Promise<boolean> {
  const db = await getDb();
  const row = await db.get("SELECT 1 FROM user_drama_likes WHERE user_id = ? AND drama_id = ?", [userId, dramaId]);
  return Boolean(row);
}

/** Atomically increments a published episode's view_count and returns the persisted value. */
export async function incrementEpisodeViews(dramaId: number, ep: number): Promise<number | null> {
  const db = await getDb();
  const row = (await db.get(
    `UPDATE episodes SET view_count = COALESCE(view_count, 0) + 1
     WHERE drama_id = ? AND ep = ? AND is_published = 1
       AND EXISTS (SELECT 1 FROM dramas d WHERE d.drama_id = episodes.drama_id AND d.is_published = 1)
     RETURNING view_count`,
    [dramaId, ep]
  )) as { view_count: number } | undefined;
  return row ? Number(row.view_count) : null;
}

export async function incrementEpisodeLikes(dramaId: number, ep: number): Promise<number | null> {
  const db = await getDb();
  const row = (await db.get(
    `UPDATE episodes SET like_count = like_count + 1
     WHERE drama_id = ? AND ep = ? AND is_published = 1
       AND EXISTS (SELECT 1 FROM dramas d WHERE d.drama_id = episodes.drama_id AND d.is_published = 1)
     RETURNING like_count`,
    [dramaId, ep]
  )) as { like_count: number } | undefined;
  return row ? Number(row.like_count) : null;
}

export async function decrementEpisodeLikes(dramaId: number, ep: number): Promise<number | null> {
  const db = await getDb();
  const row = (await db.get(
    `UPDATE episodes SET like_count = MAX(0, like_count - 1)
     WHERE drama_id = ? AND ep = ? AND is_published = 1
       AND EXISTS (SELECT 1 FROM dramas d WHERE d.drama_id = episodes.drama_id AND d.is_published = 1)
     RETURNING like_count`,
    [dramaId, ep]
  )) as { like_count: number } | undefined;
  return row ? Number(row.like_count) : null;
}

/**
 * Signed-in episode like/unlike: counted once per user.
 * Returns null when the drama/episode doesn't exist or isn't published.
 */
export async function setUserEpisodeLike(
  userId: string,
  dramaId: number,
  ep: number,
  like: boolean
): Promise<{ liked: boolean; likeCount: number } | null> {
  const db = await getDb();
  return db.tx(async (tx) => {
    const row = (await tx.get(
      `SELECT e.like_count
       FROM episodes e
       JOIN dramas d ON d.drama_id = e.drama_id
       WHERE e.drama_id = ? AND e.ep = ? AND e.is_published = 1 AND d.is_published = 1`,
      [dramaId, ep]
    )) as { like_count: number | null } | undefined;
    if (!row) return null;
    const changed = like
      ? await tx.run(
          "INSERT INTO user_episode_likes (user_id, drama_id, ep, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
          [userId, dramaId, ep, Date.now()]
        )
      : await tx.run("DELETE FROM user_episode_likes WHERE user_id = ? AND drama_id = ? AND ep = ?", [userId, dramaId, ep]);
    let likeCount = row.like_count || 0;
    if (changed.changes > 0) {
      const updated = (await tx.get(
        like
          ? "UPDATE episodes SET like_count = like_count + 1 WHERE drama_id = ? AND ep = ? RETURNING like_count"
          : "UPDATE episodes SET like_count = MAX(0, like_count - 1) WHERE drama_id = ? AND ep = ? RETURNING like_count",
        [dramaId, ep]
      )) as { like_count: number } | undefined;
      likeCount = updated?.like_count ?? likeCount;
    }
    return { liked: like, likeCount };
  });
}

async function listFallbackReelEpisodes(
  dramaId: number
): Promise<{ ep: number; reelId: number; item: EpisodeItem }[]> {
  const db = await getDb();
  const rows = (await db.all(
    `SELECT reel_id, title, video_url, thumbnail_url, duration_seconds, episode_number, view_count, like_count
     FROM reels
     WHERE drama_id = ? AND is_published = 1
     ORDER BY CASE WHEN episode_number IS NULL THEN 1 ELSE 0 END ASC, episode_number ASC, reel_id ASC`,
    [dramaId]
  )) as {
    reel_id: number;
    title: string;
    video_url: string;
    thumbnail_url: string | null;
    duration_seconds: number | null;
    episode_number: number | null;
    view_count: number | null;
    like_count: number | null;
  }[];

  const usedEps = new Set<number>();
  let nextEp = 1;
  return rows.map((row) => {
    const candidate = row.episode_number;
    let ep: number;
    if (candidate !== null && Number.isInteger(candidate) && candidate > 0 && !usedEps.has(candidate)) {
      ep = candidate;
    } else {
      while (usedEps.has(nextEp)) nextEp++;
      ep = nextEp++;
    }
    usedEps.add(ep);
    return {
      ep,
      reelId: row.reel_id,
      item: {
        ep,
        reelId: row.reel_id,
        title: row.title ?? null,
        playUrl: row.video_url,
        thumbnailUrl: row.thumbnail_url ?? null,
        durationSeconds: row.duration_seconds !== null && row.duration_seconds !== undefined ? Math.round(row.duration_seconds) : null,
        viewCount: row.view_count ?? 0,
        likeCount: row.like_count ?? 0,
        isPublished: true,
      },
    };
  });
}

/** Resolves a fallback reel ID for a drama with 0 published episodes, or null if real episodes exist / not found. */
export async function resolveFallbackReelId(dramaId: number, ep: number): Promise<number | null> {
  const db = await getDb();
  const hasReal = await db.get("SELECT 1 FROM episodes WHERE drama_id = ? AND is_published = 1 LIMIT 1", [dramaId]);
  if (hasReal) return null;
  const fallback = await listFallbackReelEpisodes(dramaId);
  return fallback.find((r) => r.ep === ep)?.reelId ?? null;
}

export async function likedEpisodeNumbers(userId: string, dramaId: number): Promise<Set<number>> {
  const db = await getDb();
  const hasReal = await db.get("SELECT 1 FROM episodes WHERE drama_id = ? AND is_published = 1 LIMIT 1", [dramaId]);
  if (!hasReal) {
    const fallback = await listFallbackReelEpisodes(dramaId);
    if (fallback.length === 0) return new Set();
    const reelIds = fallback.map((f) => f.reelId);
    const likedReels = (await db.all(
      `SELECT reel_id FROM user_reel_likes WHERE user_id = ? AND reel_id IN (${reelIds.map(() => "?").join(",")})`,
      [userId, ...reelIds]
    )) as { reel_id: number }[];
    const likedSet = new Set(likedReels.map((r) => Number(r.reel_id)));
    return new Set(fallback.filter((f) => likedSet.has(f.reelId)).map((f) => f.ep));
  }
  const rows = (await db.all("SELECT ep FROM user_episode_likes WHERE user_id = ? AND drama_id = ?", [
    userId,
    dramaId,
  ])) as { ep: number }[];
  return new Set(rows.map((r) => Number(r.ep)));
}
