import { NextRequest, NextResponse } from "next/server";
import { COOKIE_NAME, readStaffToken } from "@/lib/adminToken";
import { getSessionSecret } from "@/lib/adminSecret";
import { getStaffSession, isAdminOrLead } from "@/lib/auth";
import { isCrossSiteRequest } from "@/lib/csrf";

/**
 * Admin console page routing (every API checks the session itself), plus a
 * cross-site (CSRF) check on admin API changes.
 * - No valid session → /admin/login
 * - Moderators → only Reels and Dramas; lead moderators also Community Uploads, Rewards, Creator Rewards, Team and Payouts. Anything
 *   else sends them to Reels.
 *
 * This checks the token signature (secret from the database, cached). Disabled
 * moderators and changed passwords are caught by the console layout and the
 * APIs, which also check the account.
 */
/** Console pages moderators may open. */
const MODERATOR_PAGES = ["/admin/reels", "/admin/dramas"];
/** Extra pages for lead moderators. */
const LEAD_PAGES = ["/admin/community", "/admin/rewards", "/admin/creator-rewards", "/admin/team", "/admin/payouts", "/admin/upload-stats"];

const under = (pathname: string, pages: string[]) => pages.some((p) => pathname === p || pathname.startsWith(`${p}/`));

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Admin APIs: each route checks the session itself. Here we only refuse
  // changes sent from another website with the admin's cookie (CSRF).
  if (pathname.startsWith("/api/admin/")) {
    const safe = request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS";
    if (!safe && isCrossSiteRequest(request)) {
      return NextResponse.json({ error: "Cross-site request refused" }, { status: 403 });
    }
    return NextResponse.next();
  }

  if (pathname === "/admin/login" || pathname.startsWith("/admin/login/")) {
    return NextResponse.next();
  }

  let session = null;
  try {
    session = readStaffToken(request.cookies.get(COOKIE_NAME)?.value, await getSessionSecret());
  } catch (err) {
    console.error("Admin proxy: couldn't load the session secret", err);
  }
  if (!session) {
    return NextResponse.redirect(new URL("/admin/login", request.url));
  }
  if (session.role === "moderator" && !under(pathname, MODERATOR_PAGES)) {
    // Lead status lives in the database (not the token), so check the account
    // for the lead-only pages (cached for a few seconds).
    const allowed = under(pathname, LEAD_PAGES) && isAdminOrLead(await getStaffSession(request).catch(() => null));
    if (!allowed) return NextResponse.redirect(new URL("/admin/reels", request.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/admin", "/admin/:path*", "/api/admin/:path*"],
};
