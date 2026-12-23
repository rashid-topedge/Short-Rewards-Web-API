import { NextRequest, NextResponse } from "next/server";
import { authenticateStaff, loginBlockedFor, setAdminCookie } from "@/lib/auth";
import { logActivity } from "@/lib/db";
import { MINUTE, clientIp, limitRequest } from "@/lib/requestGuard";

/**
 * POST /api/admin/login  { username, password }
 * Signs in the admin (.env) or a moderator. Returns `redirectTo`: moderators
 * land on Reels, the only section they can use.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const username = typeof body?.username === "string" ? body.username.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";

    if (!username || !password) {
      return NextResponse.json({ error: "Username and password are required" }, { status: 400 });
    }

    const ip = clientIp(req);
    // Counted in the database, so the limits hold across every server instance
    // (the per-instance failure count below reacts faster on the same one).
    const limited = await limitRequest(
      [
        { key: `admin-login:${ip}`, max: 20, windowMs: 15 * MINUTE },
        { key: `admin-login-user:${username.toLowerCase().slice(0, 64)}|${ip}`, max: 8, windowMs: 15 * MINUTE },
      ],
      "Too many sign-in attempts. Try again in a few minutes."
    );
    if (limited) return limited;
    const wait = loginBlockedFor(username, ip);
    if (wait > 0) {
      return NextResponse.json(
        { error: `Too many failed attempts. Try again in ${Math.ceil(wait / 60)} minute(s).` },
        { status: 429, headers: { "Retry-After": String(wait) } }
      );
    }

    const result = await authenticateStaff(username, password, ip);
    if (!result.ok && result.reason === "no_admin") {
      // No admin account in the database yet: say so plainly instead of a
      // confusing "wrong password". Moderators can still sign in.
      return NextResponse.json(
        {
          error:
            "No admin account has been set up yet. Set ADMIN_USERNAME and ADMIN_PASSWORD once in the server environment and restart: they're saved to the database on the first sign-in, and you can remove them afterwards.",
          code: "ADMIN_NOT_CONFIGURED",
        },
        { status: 503 }
      );
    }
    if (!result.ok) {
      return NextResponse.json(
        {
          error:
            result.reason === "disabled"
              ? "This account has been disabled. Ask the admin to re-enable it."
              : "Invalid username or password",
        },
        { status: result.reason === "disabled" ? 403 : 401 }
      );
    }

    const { session } = result;
    if (session.role === "moderator") {
      await logActivity(
        { actorId: session.actorId, displayName: session.displayName, role: session.role },
        { action: "staff.login", entityType: "staff", entityId: session.moderatorId, summary: "Signed in" }
      ).catch(() => {});
    }

    const response = NextResponse.json({
      success: true,
      message: "Logged in successfully",
      role: session.role,
      redirectTo: session.role === "moderator" ? "/admin/reels" : "/admin",
    });
    setAdminCookie(response, result.token);
    return response;
  } catch (err) {
    console.error("Admin sign-in failed:", err);
    // libSQL reports an unreachable database as fetch's "fetch failed" (the reason is in err.cause).
    if (err instanceof Error && /fetch failed/i.test(err.message)) {
      return NextResponse.json(
        { error: "The server can't reach the database right now. Check its internet connection and try again.", code: "DATABASE_UNREACHABLE" },
        { status: 503 }
      );
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
