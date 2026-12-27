import type { NextConfig } from "next";
// Explicit ".ts" extensions: on hosts without the native compiler this file is loaded as an ES module
// by Node itself, which does not guess extensions. The same holds for everything it imports.
import { isAdultSectionEnabled } from "./src/lib/adult/config.ts";
import { DIDIT_PAGE } from "./src/lib/adult/didit.ts";
import { securityHeaders } from "./src/lib/security-headers.ts";
import { getSiteUrl, isIndexingEnabled, siteConfig } from "./src/lib/site.ts";

const indexingEnabled = isIndexingEnabled();

const headers = securityHeaders({
  indexing: indexingEnabled,
  https: getSiteUrl().startsWith("https://"),
  development: process.env.NODE_ENV === "development",
});

// Fails the build on a combination that would publish the adult section.
isAdultSectionEnabled();

const nextConfig: NextConfig = {
  // Overridden only by the E2E runner to keep several builds side by side.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  // The development server must not rewrite the project instructions in AGENTS.md.
  agentRules: false,
  poweredByHeader: false,
  reactStrictMode: true,
  // One address per page: "www" moves permanently to the bare domain, keeping path and query.
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: `www.${siteConfig.domain}` }],
        destination: `https://${siteConfig.domain}/:path*`,
        permanent: true,
      },
    ];
  },
  async headers() {
    return [
      { source: "/:path*", headers },
      {
        source: "/adultos/:path*",
        headers: [
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          // Nothing leaves for other sites. "no-referrer" would also blank the Origin header of the
          // forms, and the server refuses those when JavaScript is off.
          { key: "Referrer-Policy", value: "same-origin" },
          // The age check button posts here and is redirected to the verification service.
          ...headers
            .filter((h) => h.key === "Content-Security-Policy")
            .map((h) => ({
              ...h,
              value: h.value.replace("form-action 'self'", `form-action 'self' ${DIDIT_PAGE}`),
            })),
        ],
      },
    ];
  },
};

export default nextConfig;
