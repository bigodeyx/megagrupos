import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // Second layer behind tests/unit/architecture.test.ts: routes, middleware and server
    // entry points must not import internal code (docs/STAGE-2-DELIVERY-3-PLAN.md, 14.2).
    files: [
      "src/app/**/*.{ts,tsx,js,jsx}",
      "src/middleware.*",
      "src/proxy.*",
      "src/instrumentation.*",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "**/domain",
                "**/domain/**",
                "**/services",
                "**/services/**",
                "**/db",
                "**/db/**",
                "@/domain",
                "@/domain/**",
                "@/services",
                "@/services/**",
                "@/db",
                "@/db/**",
              ],
              message:
                "Internal domain, services and database code must not be reachable from routes or server entry points.",
            },
          ],
        },
      ],
    },
  },
  globalIgnores([
    ".next/**",
    ".next-e2e-*/**",
    "coverage/**",
    "playwright-report/**",
    "test-results/**",
    "next-env.d.ts",
  ]),
]);
