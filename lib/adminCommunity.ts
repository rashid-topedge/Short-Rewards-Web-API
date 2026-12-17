import { NextRequest, NextResponse } from "next/server";
import { requireStaff, type StaffSession } from "@/lib/auth";

/** Community uploads are reviewed by the admin only (not moderators). */
export async function requireAdminSession(
  req: NextRequest
): Promise<{ ok: true; session: StaffSession } | { ok: false; response: NextResponse }> {
  const auth = await requireStaff(req);
  if (!auth.ok) return auth;
  if (auth.session.role !== "admin") {
    return { ok: false, response: NextResponse.json({ error: "Only the admin can review community uploads." }, { status: 403 }) };
  }
  return auth;
}
