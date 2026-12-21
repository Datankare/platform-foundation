import type { NextConfig } from "next";

/**
 * TASK-241 (ADR-063, DESIGN 56g v2 §3.1): the self-plant — a test-only route and page that send a
 * Secret down every path to a browser (app/api/e2e-secret-plant, app/e2e-secret-plant) — is
 * compiled only in a build made with E2E_SECRET_PLANT=1 (CI's Layer 2 build, for the E2E layer):
 * its files end in `.plant.ts(x)`, a route or page only with these extensions. Any other build
 * (Vercel, the container image) has no such route.
 */
const SECRET_PLANT = process.env.E2E_SECRET_PLANT === "1";

const nextConfig: NextConfig = {
  pageExtensions: [
    "tsx",
    "ts",
    "jsx",
    "js",
    ...(SECRET_PLANT ? ["plant.tsx", "plant.ts"] : []),
  ],
  // ADR-055 D1: the container image runs Next.js's standalone server (.next/standalone/server.js
  // with only the node_modules it traces). Vercel builds the same commit its own way and ignores
  // this. Tracing is rooted at this project, so the server sits at the top of the output even
  // when a lockfile exists in a directory above the checkout.
  output: "standalone",
  outputFileTracingRoot: __dirname,
  // OWASP A05: Security misconfiguration — HTTP security headers
  // See ADR-011 for rationale and tightening schedule
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(self), geolocation=(), payment=()",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          {
            // Deprecated — CSP replaces this. Set to 0 per OWASP guidance.
            key: "X-XSS-Protection",
            value: "0",
          },
          {
            // Isolate browsing context — prevent cross-origin window access
            key: "Cross-Origin-Opener-Policy",
            value: "same-origin",
          },
          {
            // Prevent cross-origin resource theft
            key: "Cross-Origin-Resource-Policy",
            value: "same-origin",
          },
          // The Content Security Policy is set per response by proxy.ts, with a fresh nonce
          // (platform/security/csp.ts, audit G-10) — a fixed header here could only allow
          // inline script.
        ],
      },
    ];
  },
};

export default nextConfig;
