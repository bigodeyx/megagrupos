// Which store the running site uses: PostgreSQL when ADULT_DATABASE_URL is set, memory otherwise.
import { createHmac, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { clientAddress } from "./client-address.ts";
import { adultRecordExists } from "./records.ts";
import type { ReportStore } from "./reports.ts";
import { createMemoryStore } from "./store-memory.ts";
import { assertSafeDatabaseUrl, createPgStore } from "./store-pg.ts";

function create(): ReportStore {
  const url = process.env.ADULT_DATABASE_URL;
  if (!url) return createMemoryStore(adultRecordExists);
  assertSafeDatabaseUrl(url);
  const pool = new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 5000 });
  return createPgStore(pool, adultRecordExists);
}

// On globalThis so that pages and server actions see the same store.
export const reportStore = (): ReportStore =>
  ((globalThis as { adultReportStore?: ReportStore }).adultReportStore ??= create());

const secret = randomBytes(32);

/**
 * Keyed hash of the visitor's address, or null when the address cannot be trusted. The address
 * itself is never kept.
 */
export function reporterKey(header: (name: string) => string | null): string | null {
  const address = clientAddress(header);
  if (!address) return null;
  return createHmac("sha256", process.env.ADULT_GATE_SECRET || secret)
    .update(address)
    .digest("base64url");
}
