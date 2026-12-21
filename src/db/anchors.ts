import {
  createHash,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";

/**
 * External anchors of the moderation chain (S4, phase 0009; proposal section 3.5). An anchor is a
 * signed record of the head of the chain, written to a store separate from the database and the
 * application, so that a complete rewrite, a lost tail or an old backup restored are DETECTABLE by
 * db:verify-anchors even though db:verify-integrity (inside the database) cannot see them.
 *
 * Signatures are Ed25519 through node:crypto: no dependency. The private key never lives in the
 * repository or on the database host; the public keys are versioned. This module holds the format,
 * the exporter and the verifier; the real storage (immutable, with a second independent witness) is
 * an activation condition, so only a local directory store is implemented, for tests and
 * synthetic data.
 */
type Queryable = Pool | PoolClient;

export const ANCHOR_VERSION = 1;
export const ANCHOR_GENESIS_HASH = "0".repeat(64);
/** An anchor is due at least once a day, and within an hour of any change of the chain. */
export const HEARTBEAT_MS = 24 * 3_600_000;
export const CHANGE_INTERVAL_MS = 3_600_000;
/** A gap longer than the daily heartbeat plus a tolerance means an expected anchor is missing. */
export const MAX_ANCHOR_GAP_MS = 26 * 3_600_000;
/** An event this old and not covered by the last anchor means an hourly anchor is missing. */
export const MAX_UNANCHORED_MS = 2 * 3_600_000;

export interface AnchorBody {
  version: number;
  epoch: number;
  anchorNo: number;
  /** Position of the last event covered (0 = empty chain), decimal. */
  seq: string;
  /** Hex of the hash of that event (the genesis hash for 0). */
  headHash: string;
  chainId: string;
  /** ISO 8601, UTC, millisecond precision. */
  createdAt: string;
  /** Hex of the previous anchor's hash (zeros for the first). */
  prevAnchorHash: string;
  keyId: string;
}
export interface Anchor extends AnchorBody {
  /** Base64 Ed25519 signature of anchorMessage(body). */
  signature: string;
}

export function anchorMessage(body: AnchorBody): Buffer {
  return Buffer.from(
    [
      "megagrupos.anchor.v1",
      `version=${body.version}`,
      `epoch=${body.epoch}`,
      `anchor_no=${body.anchorNo}`,
      `seq=${body.seq}`,
      `head_hash=${body.headHash}`,
      `chain_id=${body.chainId}`,
      `created_at=${body.createdAt}`,
      `prev_anchor_hash=${body.prevAnchorHash}`,
      `key_id=${body.keyId}`,
      "",
    ].join("\n"),
    "utf8",
  );
}

/** The identity of an anchor: the hash of its signed message. The next anchor commits to it. */
export function anchorHash(body: AnchorBody): string {
  return createHash("sha256").update(anchorMessage(body)).digest("hex");
}

export function signAnchor(body: AnchorBody, privateKey: KeyObject): Anchor {
  return {
    ...body,
    signature: cryptoSign(null, anchorMessage(body), privateKey).toString("base64"),
  };
}

export function anchorSignatureValid(anchor: Anchor, publicKey: KeyObject): boolean {
  try {
    return cryptoVerify(
      null,
      anchorMessage(anchor),
      publicKey,
      Buffer.from(anchor.signature, "base64"),
    );
  } catch {
    return false;
  }
}

export function loadPublicKeys(json: string): Record<string, KeyObject> {
  const raw = JSON.parse(json) as Record<string, string>;
  const keys: Record<string, KeyObject> = {};
  for (const [id, pem] of Object.entries(raw)) keys[id] = createPublicKey(pem);
  return keys;
}

// ---- stores ---------------------------------------------------------------------------------------

export interface AnchorListing {
  anchors: Anchor[];
  /** Files that could not be read or understood. */
  problems: string[];
}
export interface AnchorSink {
  readonly label: string;
  list(): Promise<AnchorListing>;
  /** Creates a NEW record; it never overwrites. */
  append(anchor: Anchor): Promise<void>;
}

/** A directory of anchor-000001.json files. Local and synthetic only (tests and rehearsals). */
export class DirectorySink implements AnchorSink {
  readonly label: string;
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    this.label = `directory ${dir}`;
  }
  async list(): Promise<AnchorListing> {
    const anchors: Anchor[] = [];
    const problems: string[] = [];
    let names: string[];
    try {
      names = (await readdir(this.dir)).filter((name) => /^anchor-\d{6}\.json$/.test(name)).sort();
    } catch (error) {
      // A store that does not exist yet is empty; anything else cannot be trusted.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { anchors, problems };
      return { anchors, problems: [`${this.label}: cannot be read`] };
    }
    for (const name of names) {
      try {
        const parsed = JSON.parse(await readFile(join(this.dir, name), "utf8")) as Anchor;
        anchors.push(parsed);
      } catch {
        problems.push(`${this.label}: ${name} is not valid JSON`);
      }
    }
    return { anchors, problems };
  }
  async append(anchor: Anchor): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const name = `anchor-${String(anchor.anchorNo).padStart(6, "0")}.json`;
    // "wx": fails if the file exists, so a record is never replaced.
    await writeFile(join(this.dir, name), JSON.stringify(anchor, null, 2) + "\n", { flag: "wx" });
  }
}

// ---- the chain, as the exporter role sees it --------------------------------------------------------

export interface ChainSnapshot {
  chainId: string;
  epoch: number;
  length: bigint;
  lastHash: string;
}
export interface ChainProof {
  /** Hex row hash at the position; null when there is no such event. */
  rowHash: string | null;
  /** Creation time of the first event after the position, or null. */
  firstAfter: Date | null;
}
export interface ChainSource {
  snapshot(): Promise<ChainSnapshot>;
  proof(seq: bigint): Promise<ChainProof>;
}

/** Reads the chain through the two read-only functions only (EXECUTE of megagrupos_chain_exporter). */
export function postgresChainSource(pool: Queryable): ChainSource {
  return {
    async snapshot() {
      const result = await pool.query<{
        out_chain_id: string;
        out_epoch: number;
        out_length: string;
        out_last_hash: Buffer;
      }>("SELECT * FROM moderation_chain_snapshot()");
      const row = result.rows[0];
      if (!row) throw new Error("the chain snapshot is unavailable");
      return {
        chainId: row.out_chain_id,
        epoch: row.out_epoch,
        length: BigInt(row.out_length),
        lastHash: row.out_last_hash.toString("hex"),
      };
    },
    async proof(seq) {
      const result = await pool.query<{
        out_row_hash: Buffer | null;
        out_first_after: Date | null;
      }>("SELECT * FROM moderation_chain_proof($1::bigint)", [seq.toString()]);
      const row = result.rows[0];
      return {
        rowHash: row?.out_row_hash ? row.out_row_hash.toString("hex") : null,
        firstAfter: row?.out_first_after ?? null,
      };
    },
  };
}

// ---- exporter -----------------------------------------------------------------------------------------

export interface Signer {
  keyId: string;
  privateKey: KeyObject;
}
export interface ExportResult {
  status: "written" | "skipped";
  anchor?: Anchor;
  reason?: string;
}

/**
 * Writes the next anchor when one is due (a change of the chain older than an hour, or the daily
 * heartbeat) or when forced (after the two-person operations). Written to the primary store first
 * and then to every witness; a witness failure is reported after the primary was written.
 */
export async function exportAnchor(options: {
  source: ChainSource;
  primary: AnchorSink;
  witnesses?: AnchorSink[];
  signer: Signer;
  now: Date;
  force?: boolean;
}): Promise<ExportResult> {
  const { source, primary, signer, now } = options;
  const listing = await primary.list();
  if (listing.problems.length > 0) {
    throw new Error(`refusing to extend a store with problems: ${listing.problems.join("; ")}`);
  }
  const last = listing.anchors.at(-1);
  const snapshot = await source.snapshot();
  if (last && !options.force) {
    const age = now.getTime() - Date.parse(last.createdAt);
    const changed = snapshot.length !== BigInt(last.seq) || snapshot.lastHash !== last.headHash;
    const due = (changed && age >= CHANGE_INTERVAL_MS) || age >= HEARTBEAT_MS;
    if (!due)
      return { status: "skipped", reason: changed ? "changed less than 1 h ago" : "no change" };
  }
  const body: AnchorBody = {
    version: ANCHOR_VERSION,
    epoch: snapshot.epoch,
    anchorNo: (last?.anchorNo ?? 0) + 1,
    seq: snapshot.length.toString(),
    headHash: snapshot.lastHash,
    chainId: snapshot.chainId,
    createdAt: now.toISOString(),
    prevAnchorHash: last ? anchorHash(last) : ANCHOR_GENESIS_HASH,
    keyId: signer.keyId,
  };
  const anchor = signAnchor(body, signer.privateKey);
  await primary.append(anchor);
  const failures: unknown[] = [];
  for (const witness of options.witnesses ?? []) {
    try {
      await witness.append(anchor);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      "the anchor was written to the primary store, not to every witness",
    );
  }
  return { status: "written", anchor };
}

// ---- verifier -----------------------------------------------------------------------------------------

/**
 * Exit codes of db:verify-anchors, by kind of failure:
 *  2 signature, format or continuity of the anchors themselves
 *  3 an expected anchor is missing, or the last one is stale
 *  4 the chain lost history, went back, was rewritten, or is another chain
 *  5 the stores disagree, are not independent, or hold less than the expected last record
 */
export type AnchorFailure = 2 | 3 | 4 | 5;
export interface AnchorProblem {
  code: AnchorFailure;
  message: string;
}

export async function verifyAnchors(options: {
  source: ChainSource;
  primary: AnchorSink;
  witnesses?: AnchorSink[];
  publicKeys: Record<string, KeyObject>;
  now: Date;
  /** The last record the owner knows from an independent channel (never read from the stores). */
  expected?: { anchorNo: number; anchorHash: string };
  /** Tests and rehearsals only: accept a single store. */
  allowSingleStore?: boolean;
}): Promise<AnchorProblem[]> {
  const problems: AnchorProblem[] = [];
  const add = (code: AnchorFailure, message: string) => problems.push({ code, message });
  const stores = [options.primary, ...(options.witnesses ?? [])];
  if (stores.length < 2 && !options.allowSingleStore) {
    add(5, "no independent second store (witness) is configured");
  }

  // 1. Each store on its own: format, signatures, numbering, links, order, gaps.
  const verified: { sink: AnchorSink; anchors: Anchor[] }[] = [];
  for (const sink of stores) {
    const listing = await sink.list();
    for (const message of listing.problems) add(2, message);
    const anchors = listing.anchors;
    let previousHash = ANCHOR_GENESIS_HASH;
    anchors.forEach((anchor, index) => {
      const where = `${sink.label}, anchor ${index + 1}`;
      if (anchor.anchorNo !== index + 1) add(2, `${where}: numbered ${anchor.anchorNo}`);
      if (anchor.version !== ANCHOR_VERSION) add(2, `${where}: unknown version ${anchor.version}`);
      if (anchor.prevAnchorHash !== previousHash) {
        add(2, `${where}: does not commit to the previous anchor`);
      }
      const key = options.publicKeys[anchor.keyId];
      if (!key) add(2, `${where}: unknown signing key ${anchor.keyId}`);
      else if (!anchorSignatureValid(anchor, key)) add(2, `${where}: invalid signature`);
      const before = index > 0 ? anchors[index - 1] : undefined;
      if (before) {
        if (BigInt(anchor.seq) < BigInt(before.seq)) add(4, `${where}: the position went back`);
        if (anchor.chainId !== before.chainId) add(4, `${where}: the chain identity changed`);
        if (anchor.epoch < before.epoch) add(4, `${where}: the epoch went back`);
        const gap = Date.parse(anchor.createdAt) - Date.parse(before.createdAt);
        if (gap < 0) add(2, `${where}: dated before the previous anchor`);
        if (gap > MAX_ANCHOR_GAP_MS)
          add(
            3,
            `${where}: ${Math.round(gap / 3_600_000)} h after the previous anchor, an anchor is missing`,
          );
      }
      previousHash = anchorHash(anchor);
    });
    verified.push({ sink, anchors });
  }

  // 2. The stores must agree: one is a prefix of the other, with the same hashes.
  const longest = verified.reduce((a, b) => (b.anchors.length > a.anchors.length ? b : a));
  for (const store of verified) {
    store.anchors.forEach((anchor, index) => {
      const other = longest.anchors[index];
      if (!other || anchorHash(anchor) !== anchorHash(other)) {
        add(5, `${store.sink.label} disagrees with ${longest.sink.label} at anchor ${index + 1}`);
      }
    });
    if (store.anchors.length < longest.anchors.length) {
      add(
        5,
        `${store.sink.label} holds ${store.anchors.length} anchors, ${longest.sink.label} holds ${longest.anchors.length}`,
      );
    }
  }

  // 3. The last record the owner knows from an independent channel.
  if (options.expected) {
    const at = longest.anchors[options.expected.anchorNo - 1];
    if (!at) {
      add(
        5,
        `the stores hold ${longest.anchors.length} anchors, fewer than the expected ${options.expected.anchorNo}: records were lost`,
      );
    } else if (anchorHash(at) !== options.expected.anchorHash) {
      add(5, `anchor ${options.expected.anchorNo} is not the record the owner expects`);
    }
  }

  // 4. The anchors against the live chain.
  const snapshot = await options.source.snapshot();
  const anchors = longest.anchors;
  const last = anchors.at(-1);
  if (!last) {
    if (snapshot.length > 0n) add(3, "the chain has events and no anchor exists");
    return problems;
  }
  if (options.now.getTime() - Date.parse(last.createdAt) > MAX_ANCHOR_GAP_MS) {
    add(3, "the last anchor is stale: the daily anchor is missing");
  }
  if (snapshot.chainId !== last.chainId) {
    add(
      4,
      "the database holds another chain than the anchored one (replaced or restored elsewhere)",
    );
  }
  if (snapshot.epoch < last.epoch) add(4, "the database epoch is older than the anchored epoch");
  if (snapshot.length < BigInt(last.seq)) {
    add(
      4,
      `history lost or database reverted: ${snapshot.length} events, but position ${last.seq} was anchored`,
    );
  }
  for (const anchor of anchors) {
    if (BigInt(anchor.seq) > snapshot.length) continue;
    const proof = await options.source.proof(BigInt(anchor.seq));
    if (proof.rowHash !== anchor.headHash) {
      add(
        4,
        `the chain at position ${anchor.seq} no longer matches anchor ${anchor.anchorNo}: history was rewritten`,
      );
    }
  }
  if (BigInt(last.seq) <= snapshot.length) {
    const proof = await options.source.proof(BigInt(last.seq));
    if (
      proof.firstAfter &&
      options.now.getTime() - proof.firstAfter.getTime() > MAX_UNANCHORED_MS
    ) {
      add(3, "events older than 2 h are not covered by any anchor: the hourly anchor is missing");
    }
  }
  return problems;
}
