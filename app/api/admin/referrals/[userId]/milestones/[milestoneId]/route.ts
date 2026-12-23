import { NextRequest, NextResponse } from "next/server";
import { getStaffSession } from "@/lib/auth";
import { grantReferralMilestone, logActivity } from "@/lib/db";
import { actorOf } from "@/lib/reelPermissions";

const STATUS: Record<string, number> = {
  MILESTONE_NOT_FOUND: 404,
  USER_NOT_FOUND: 404,
  NOT_REACHED: 409,
  NOT_CONFIGURED: 409,
  ALREADY_AWARDED: 409,
};

/** POST /api/admin/referrals/:userId/milestones/:milestoneId { note? }; :userId is the inviter (referrer). */
export async function POST(
  req: NextRequest,
  ctx: { params: Promise<{ userId: string; milestoneId: string }> }
) {
  const session = await getStaffSession(req);
  if (session?.role !== "admin") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { userId: referrerId, milestoneId } = await ctx.params;
  const body = await req.json().catch(() => ({}));
  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 500) : "";
  const actor = actorOf(session);
  const result = await grantReferralMilestone(
    decodeURIComponent(referrerId),
    decodeURIComponent(milestoneId),
    actor.actorId,
    note
  );
  if (!result.ok) {
    return NextResponse.json(
      { error: result.code, code: result.code },
      { status: STATUS[result.code] ?? 400 }
    );
  }

  await logActivity(actor, {
    action: "referral.milestone_granted",
    entityType: "referral",
    entityId: `${referrerId}:${milestoneId}`,
    summary: `Granted ${result.coins} coins for the ${result.referralCount}-referral milestone to ${referrerId}${note ? ` — ${note}` : ""}`,
  });
  return NextResponse.json({ success: true, ...result, milestoneId });
}
