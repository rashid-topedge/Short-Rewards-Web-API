import type { NextConfig } from "next";

/**
 * Security headers on every response. No full Content-Security-Policy: the
 * admin console loads media from the storage CDN and the delete-account page
 * uses Google sign-in, so only the parts that can't break them are set.
 */
const securityHeaders = [
  // HTTPS only for a year (not includeSubDomains: other subdomains may not be ours).
  { key: "Strict-Transport-Security", value: "max-age=31536000" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Nobody may show our pages in a frame (clickjacking on the admin console).
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
];

const nextConfig: NextConfig = {
  serverExternalPackages: ["@libsql/client"],
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // API answers are per user and must never be cached by shared caches unless a route says so.
      { source: "/api/admin/:path*", headers: [{ key: "Cache-Control", value: "private, no-store" }] },
    ];
  },
};

export default nextConfig;
