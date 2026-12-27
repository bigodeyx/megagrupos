// Which store the running site uses: memory, or a disposable PostgreSQL database when
// ADULT_TEST_DATABASE_URL points to one that was prepared.
import { createHmac, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { clientAddress } from "./client-address.ts";
import { ADULT_DEMO } from "./demo.ts";
import type { ReportStore } from "./reports.ts";
import { createMemoryStore } from "./store-memory.ts";
import { assertTestDatabase, createPgStore } from "./store-pg.ts";

export const adultRecordExists = (slug: string) => ADULT_DEMO.some((c) => c.slug === slug);

function create(): ReportStore {
  const url = process.env.ADULT_TEST_DATABASE_URL;
  if (!url) return createMemoryStore(adultRecordExists);
  assertTestDatabase(url);
  return createPgStore(new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 5000 }));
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
