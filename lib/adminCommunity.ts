import { NextRequest, NextResponse } from "next/server";
import { isAdminOrLead, requireStaff, type StaffSession } from "@/lib/auth";

/**
 * Community uploads (review, reports, creator bans, the on/off switch): the
 * admin and lead moderators, with the same rights. Not plain moderators.
 */
export async function requireAdminOrLeadSession(
  req: NextRequest
): Promise<{ ok: true; session: StaffSession } | { ok: false; response: NextResponse }> {
  const auth = await requireStaff(req);
  if (!auth.ok) return auth;
  if (!isAdminOrLead(auth.session)) {
    return { ok: false, response: NextResponse.json({ error: "Only the admin and lead moderators can manage community uploads." }, { status: 403 }) };
  }
  return auth;
}
