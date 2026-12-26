import type { NextConfig } from "next";
// Explicit ".ts" extensions: on hosts without the native compiler this file is loaded as an ES module
// by Node itself, which does not guess extensions. The same holds for everything it imports.
import { securityHeaders } from "./src/lib/security-headers.ts";
import { readSubmissionConfig } from "./src/lib/submissions/config.ts";
import { getSiteUrl, isIndexingEnabled, siteConfig } from "./src/lib/site.ts";

const indexingEnabled = isIndexingEnabled();

const headers = securityHeaders({
  indexing: indexingEnabled,
  https: getSiteUrl().startsWith("https://"),
  development: process.env.NODE_ENV === "development",
  turnstile: readSubmissionConfig() !== null,
});

const nextConfig: NextConfig = {
  // Overridden only by the E2E runner to keep several builds side by side.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  poweredByHeader: false,
  reactStrictMode: true,
  // The only server action is the public form: nothing legitimate is larger than this.
  experimental: { serverActions: { bodySizeLimit: "32kb" } },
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
    return [{ source: "/:path*", headers }];
  },
};

export default nextConfig;
