import { NextRequest, NextResponse } from "next/server";
import { isAdminOrLead, requireStaff } from "@/lib/auth";
import { getCreatorRewardConfig, listCreatorRewardPayments, logActivity, saveCreatorRewardConfig } from "@/lib/db";
import { DEFAULT_CREATOR_REWARD_CONFIG, parseCreatorRewardConfig } from "@/lib/creatorRewardConfig";
import { actorOf } from "@/lib/reelPermissions";

export const dynamic = "force-dynamic";

const NOT_ALLOWED = () =>
  NextResponse.json({ error: "Only the admin and lead moderators can see creator rewards.", code: "NOT_ALLOWED" }, { status: 403 });

/** Lists what changed, e.g. ["tiers: … → …", "uploads.perDay: 3 → 5"]. */
function describeChanges(before: unknown, after: unknown, path = ""): string[] {
  const isObj = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObj(before) || !isObj(after)) {
    return JSON.stringify(before) === JSON.stringify(after) ? [] : [`${path}: ${JSON.stringify(before)} → ${JSON.stringify(after)}`];
  }
  const a = before as Record<string, unknown>;
  const b = after as Record<string, unknown>;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => describeChanges(a[k], b[k], path ? `${path}.${k}` : k));
}

/**
 * GET /api/admin/creator-rewards → { config, defaults, payments: { items, today, month } }
 * Admin and lead moderators.
 */
export async function GET(req: NextRequest) {
  const auth = await requireStaff(req);
  if (!auth.ok) return auth.response;
  if (!isAdminOrLead(auth.session)) return NOT_ALLOWED();
  const [config, payments] = await Promise.all([getCreatorRewardConfig(), listCreatorRewardPayments(50)]);
  return NextResponse.json(
    { config, defaults: DEFAULT_CREATOR_REWARD_CONFIG, payments },
    { headers: { "Cache-Control": "private, no-store" } }
  );
}

/**
 * PUT /api/admin/creator-rewards { config }: replaces creator rewards and upload
 * limits (admin and lead moderators). Live on every server within 30 s; logged.
 */
export async function PUT(req: NextRequest) {
  const auth = await requireStaff(req);
  if (!auth.ok) return auth.response;
  if (!isAdminOrLead(auth.session)) return NOT_ALLOWED();

  const body = await req.json().catch(() => ({}));
  const before = await getCreatorRewardConfig();
  const parsed = parseCreatorRewardConfig(body?.config, before);
  if (!parsed.ok) return NextResponse.json({ error: parsed.errors.join(". "), errors: parsed.errors }, { status: 400 });

  const changes = describeChanges(before, parsed.config);
  if (!changes.length) return NextResponse.json({ success: true, changed: false, config: before });

  await saveCreatorRewardConfig(parsed.config);
  await logActivity(actorOf(auth.session), {
    action: "creator_rewards.updated",
    entityType: "settings",
    entityId: "creator_rewards",
    summary: `Changed creator rewards: ${changes.slice(0, 6).join("; ")}${changes.length > 6 ? ` (+${changes.length - 6} more)` : ""}`,
    details: { changes },
  });
  return NextResponse.json({ success: true, changed: true, config: parsed.config });
}
