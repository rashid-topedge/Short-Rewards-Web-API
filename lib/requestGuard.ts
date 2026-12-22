import { NextRequest, NextResponse } from "next/server";
import { takeRateLimit } from "@/lib/db";

/**
 * Small helpers for abuse protection, shared by the API routes.
 *
 * Rate limits are counted in the database (lib/db.ts `takeRateLimit`), so they
 * hold across every serverless instance. Mobile networks put many people behind
 * one IP, so per-IP limits are generous; per-user limits are the tight ones.
 */

/** The caller's IP as Vercel reports it ("" when unknown, e.g. local dev). */
export function clientIp(req: NextRequest): string {
  const ip =
    req.headers.get("x-real-ip") ||
    req.headers.get("x-vercel-forwarded-for")?.split(",")[0] ||
    req.headers.get("x-forwarded-for")?.split(",")[0] ||
    "";
  return ip.trim().slice(0, 64);
}

/** A 429 response in the shape the app understands (`code: RATE_LIMITED`, Retry-After). */
export function tooMany(retryAfterSeconds: number, message = "Too many requests. Please try again later."): NextResponse {
  return NextResponse.json(
    { error: message, code: "RATE_LIMITED" },
    { status: 429, headers: { "Retry-After": String(Math.max(1, retryAfterSeconds)) } }
  );
}

export type Limit = { key: string; max: number; windowMs: number };

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

/**
 * Takes one hit from each limit; returns a 429 response when any is used up,
 * else null. Keys without a value (e.g. no IP in local dev) are skipped. If the
 * rate-limit table can't be reached the request is allowed (fail open) so an
 * outage there doesn't take the app down; the reward and payout rules in the
 * database still apply.
 */
export async function limitRequest(limits: Limit[], message?: string): Promise<NextResponse | null> {
  for (const l of limits) {
    if (!l.key || l.key.endsWith(":")) continue;
    try {
      const r = await takeRateLimit(l.key, l.max, l.windowMs);
      if (!r.allowed) return tooMany(r.retryAfterSeconds, message);
    } catch (err) {
      console.error(`Rate limit check failed (${l.key.split(":")[0]}):`, err);
    }
  }
  return null;
}

/**
 * Likes without a signed-in user (old app builds) aren't tied to anyone, so
 * they could be repeated to inflate or zero a count. Refused unless legacy
 * sign-in is on, and then limited per network. Returns a response to send, or
 * null to go ahead.
 */
export async function anonymousLikeGuard(req: NextRequest): Promise<NextResponse | null> {
  if (process.env.USER_AUTH_ALLOW_LEGACY !== "true") {
    return NextResponse.json({ error: "Sign in to like videos.", code: "AUTH_REQUIRED" }, { status: 401 });
  }
  return limitRequest([{ key: `anon-like:${clientIp(req)}`, max: 60, windowMs: HOUR }]);
}

/**
 * New anonymous accounts get a signup bonus, so one network may only create so
 * many per hour: SIGNUP_LIMIT_PER_HOUR (default 30; 0 = off). Shared by every
 * way an account can be created (/sync, /firebase-session, /login-google).
 */
export async function signupLimit(req: NextRequest): Promise<NextResponse | null> {
  const max = Number(process.env.SIGNUP_LIMIT_PER_HOUR ?? "30");
  if (!(max > 0)) return null;
  const ip = clientIp(req);
  if (!ip) return null;
  const r = await takeRateLimit(`signup:${ip}`, max, HOUR).catch(() => ({ allowed: true, retryAfterSeconds: 0 }));
  if (r.allowed) return null;
  return NextResponse.json(
    { error: "Too many new accounts from this network. Try again later.", code: "TOO_MANY_ACCOUNTS" },
    { status: 429, headers: { "Retry-After": String(r.retryAfterSeconds) } }
  );
}

/** Trims a text field and refuses it when longer than [max] (null = missing/invalid). */
export function textField(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s || s.length > max) return null;
  // No control characters (they break admin views and CSV exports).
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(s)) return null;
  return s;
}
