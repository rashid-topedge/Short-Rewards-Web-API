import { NextRequest, NextResponse } from "next/server";
import { requireAdminOrLeadSession } from "@/lib/adminCommunity";
import { logActivity } from "@/lib/db";
import { actorOf } from "@/lib/reelPermissions";
import { setCreatorStatusAdmin } from "@/lib/userUploads";

/**
 * POST /api/admin/creators/:userId { status: "active" | "suspended" | "banned", days? }
 * Admin and lead moderators. Suspends uploading for `days` (default 30), bans (also unpublishes
 * their videos), or restores (clears strikes).
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ userId: string }> }) {
  const auth = await requireAdminOrLeadSession(req);
  if (!auth.ok) return auth.response;
  const { userId } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const status = body.status;
  if (status !== "active" && status !== "suspended" && status !== "banned") {
    return NextResponse.json({ error: "status must be active, suspended or banned" }, { status: 400 });
  }
  const changed = await setCreatorStatusAdmin(userId, status, Number(body.days) || undefined);
  if (!changed) return NextResponse.json({ error: "This user hasn't opted in to uploads." }, { status: 404 });
  await logActivity(actorOf(auth.session), {
    action: `creator.${status}`,
    entityType: "user",
    entityId: userId,
    summary: `${status === "active" ? "Restored" : status === "suspended" ? "Suspended" : "Banned"} creator ${userId}`,
  });
  return NextResponse.json({ ok: true, status });
}
