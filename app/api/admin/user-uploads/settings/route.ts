import { NextRequest, NextResponse } from "next/server";
import { requireAdminOrLeadSession } from "@/lib/adminCommunity";
import { logActivity } from "@/lib/db";
import { actorOf } from "@/lib/reelPermissions";
import { setUploadsFeatureEnabled } from "@/lib/userUploads";

/** POST /api/admin/user-uploads/settings { enabled: boolean } → turns community uploads on/off in the app. */
export async function POST(req: NextRequest) {
  const auth = await requireAdminOrLeadSession(req);
  if (!auth.ok) return auth.response;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body.enabled !== "boolean") return NextResponse.json({ error: "enabled must be true or false" }, { status: 400 });
  await setUploadsFeatureEnabled(body.enabled);
  await logActivity(actorOf(auth.session), {
    action: body.enabled ? "community_uploads.enabled" : "community_uploads.disabled",
    entityType: "settings",
    summary: body.enabled ? "Turned community video uploads on" : "Turned community video uploads off",
  });
  return NextResponse.json({ enabled: body.enabled });
}
