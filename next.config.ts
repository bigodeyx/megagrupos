import type { NextConfig } from "next";
// Explicit ".ts" extensions: on hosts without the native compiler this file is loaded as an ES module
// by Node itself, which does not guess extensions. The same holds for everything it imports.
import { securityHeaders } from "./src/lib/security-headers.ts";
import { getSiteUrl, isIndexingEnabled } from "./src/lib/site.ts";

const indexingEnabled = isIndexingEnabled();

const headers = securityHeaders({
  indexing: indexingEnabled,
  https: getSiteUrl().startsWith("https://"),
  development: process.env.NODE_ENV === "development",
});

const nextConfig: NextConfig = {
  // Overridden only by the E2E runner to keep several builds side by side.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
  poweredByHeader: false,
  reactStrictMode: true,
  async headers() {
    return [{ source: "/:path*", headers }];
  },
};

export default nextConfig;
