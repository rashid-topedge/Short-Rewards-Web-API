import { NextRequest, NextResponse } from "next/server";
import { HOUR, limitRequest } from "@/lib/requestGuard";
import { requireUser } from "@/lib/userAuth";
import { getCreatorState, optInCreator, optOutCreator } from "@/lib/userUploads";
import { uploadError } from "@/lib/userUploadHttp";

function guidelinesUrl(req: NextRequest): string {
  return new URL("/community-guidelines", req.url).toString();
}

/**
 * GET /api/user/creator
 * Whether this user may upload videos, and why not: feature switched on,
 * Google linked, opted in, creator status, guidelines version, limits.
 */
export async function GET(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  try {
    const state = await getCreatorState(auth.userId);
    return NextResponse.json({ ...state, guidelinesUrl: guidelinesUrl(req) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    console.error("Failed to load creator state:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/user/creator
 * Opt in:  { "optIn": true, "displayName": "…", "ageConfirmed": true, "guidelinesVersion": "<from GET>" }
 * Opt out: { "optIn": false } (published videos stay; the upload button goes away)
 */
export async function POST(req: NextRequest) {
  const auth = await requireUser(req);
  if (!auth.ok) return auth.response;
  const limited = await limitRequest([{ key: `creator-optin:${auth.userId}`, max: 10, windowMs: HOUR }]);
  if (limited) return limited;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    if (body.optIn === false) {
      await optOutCreator(auth.userId);
    } else if (body.optIn === true) {
      const result = await optInCreator(auth.userId, {
        displayName: body.displayName,
        ageConfirmed: body.ageConfirmed,
        guidelinesVersion: body.guidelinesVersion,
      });
      if (!result.ok) return uploadError(result.code);
    } else {
      return NextResponse.json({ error: "optIn must be true or false", code: "INVALID_REQUEST" }, { status: 400 });
    }
    const state = await getCreatorState(auth.userId);
    return NextResponse.json({ ...state, guidelinesUrl: guidelinesUrl(req) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    console.error("Failed to update creator opt-in:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
