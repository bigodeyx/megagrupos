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
                "**/admin",
                "**/admin/**",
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
    // The administrative app is a separate process (docs/STAGE-5-S5-PROPOSAL.md, 3.3): outside admin/lib/data
    // it must not reach the database, the services or the authentication code.
    files: ["admin/**/*.{ts,tsx,js,jsx}"],
    ignores: ["admin/lib/data/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [{ name: "pg", message: "Database access goes through admin/lib/data only." }],
          patterns: [
            {
              group: ["**/src/**", "@/*"],
              message: "Code under src/ is reachable only from admin/lib/data.",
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
    "admin/.next-*/**",
    "coverage/**",
    "playwright-report/**",
    "test-results/**",
    "next-env.d.ts",
  ]),
]);
