import { NextRequest, NextResponse } from "next/server";
import { getStaffSession, isAuthenticatedAdmin } from "@/lib/auth";
import { describeB2Error } from "@/lib/b2";
import { logActivity } from "@/lib/db";
import { actorOf } from "@/lib/reelPermissions";
import { convertStoredLinks, getStoredLinksReport } from "@/lib/storedLinks";

export const maxDuration = 60;

/**
 * Media links in the database (admin only).
 * GET  → the pull zones in use and how many stored links still name a pull zone
 * POST → rewrites those as Backblaze links; safe to repeat
 */
export async function GET(req: NextRequest) {
  if (!(await isAuthenticatedAdmin(req))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    return NextResponse.json(await getStoredLinksReport());
  } catch (err) {
    console.error("Failed to check stored links:", err);
    return NextResponse.json({ error: `Couldn't check the links: ${describeB2Error(err)}` }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const session = await getStaffSession(req);
  if (session?.role !== "admin") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const result = await convertStoredLinks();
    if (result.converted) {
      await logActivity(actorOf(session), {
        action: "storage.links_converted",
        entityType: "settings",
        entityId: "stored_links",
        summary: `Converted ${result.converted} stored media links to Backblaze links`,
      }).catch((err) => console.error("Activity log failed:", err));
    }
    return NextResponse.json(result);
  } catch (err) {
    console.error("Failed to convert stored links:", err);
    return NextResponse.json({ error: `Couldn't convert the links: ${describeB2Error(err)}` }, { status: 500 });
  }
}
