// Development server with the adult section switched on: fictitious data, this machine only.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const port = process.env.PORT ?? "3130";
const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
const child = spawn(process.execPath, [next, "dev", "--webpack", "-H", "localhost", "-p", port], {
  stdio: "inherit",
  env: {
    ...process.env,
    ADULT_SECTION_ENABLED: "true",
    ADULT_INDEXING_ENABLED: "false",
    // No proxy here: Next fills this header from the connection itself.
    ADULT_CLIENT_ADDRESS: "x-forwarded-for:1",
    SITE_INDEXING_ENABLED: "false",
    NEXT_PUBLIC_SITE_URL: `http://localhost:${port}`,
    NEXT_TELEMETRY_DISABLED: "1",
  },
});
child.on("exit", (code) => process.exit(code ?? 0));
