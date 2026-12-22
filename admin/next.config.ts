import type { NextConfig } from "next";
import { STATIC_HEADERS } from "./lib/headers";

const nextConfig: NextConfig = {
  // Overridden only by the E2E runner to keep several builds side by side.
  distDir: process.env.NEXT_DIST_DIR ?? ".next-admin",
  poweredByHeader: false,
  reactStrictMode: true,
  // Static baseline for responses the proxy does not touch (the CSP, which needs a nonce, is the proxy's).
  async headers() {
    return [
      {
        source: "/:path*",
        headers: STATIC_HEADERS.map(([key, value]) => ({ key, value })),
      },
    ];
  },
};

export default nextConfig;
