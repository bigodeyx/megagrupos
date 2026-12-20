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
                "**/auth",
                "**/auth/**",
                "**/auth-verifier",
                "**/auth-verifier/**",
                "@/auth",
                "@/auth/**",
                "@/auth-verifier",
                "@/auth-verifier/**",
              ],
              message:
                "Internal domain, services and database code must not be reachable from routes or server entry points.",
            },
          ],
        },
      ],
    },
  },
  {
    // Services take the (still always null) actor as a reserved parameter (pending item P2).
    files: ["src/services/**/*.ts"],
    rules: {
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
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
