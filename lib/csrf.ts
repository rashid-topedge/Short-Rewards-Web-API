import type { NextRequest } from "next/server";

/**
 * For cookie-authenticated (admin) requests that change something: refuses
 * requests sent from another site (CSRF). Browsers send Origin on POST/PUT/
 * PATCH/DELETE and Sec-Fetch-Site on all modern versions.
 */
export function isCrossSiteRequest(req: NextRequest): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return true;
  const origin = req.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).host !== (req.headers.get("x-forwarded-host") || req.headers.get("host") || req.nextUrl.host);
  } catch {
    return true;
  }
}
