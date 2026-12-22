import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";

/**
 * Independent verifier of the global hash chain of moderation_events (S4, phase 0009). The
 * canonical encoding and the hash are implemented HERE, not by calling the SQL functions, so a SQL
 * function altered by whoever controls the database cannot make a tampered chain look valid. The
 * test suite checks this implementation against the SQL one with fixed vectors.
 *
 * What this checks (db:verify-integrity): positions 1..n without gaps or repeats, every prev_hash
 * equal to the previous row_hash, every row_hash recomputed, the head equal to the last event, the
 * authorship of every human event, the legacy rows, and the trigger order. What it CANNOT detect:
 * a complete rewrite of chain and head, a truncated tail with an adjusted head, or an old backup
 * restored: those are the job of db:verify-anchors (external, signed anchors).
 */
type Queryable = Pool | PoolClient;

/**
 * Resource kinds that moderation_open_authorization supports TODAY (migrations 0009, 0010 and
 * 0011), under the contract in docs/DATABASE.md ("Contrato de extensao 0010/0011"). Tests fail if
 * this list, the SQL CHECK or the function body drift apart, so no code can treat another resource
 * as supported by accident.
 */
export const SUPPORTED_AUTHORIZATION_TARGETS = ["community", "submission", "report"] as const;
export const DEFERRED_AUTHORIZATION_TARGETS = [] as const;

/** Version written by the database today. Versions 1 and 2 stay verifiable; see v2_from and v3_from. */
export const CHAIN_VERSION = 3;
export const GENESIS_HASH = createHash("sha256")
  .update(Buffer.from("megagrupos.moderation-chain.v1", "utf8"))
  .digest();

/** Triggers BEFORE INSERT of moderation_events, in firing order (alphabetical by name). */
export const EXPECTED_EVENT_TRIGGERS = [
  "moderation_events_consume_change",
  "moderation_events_z1_authorization",
  "moderation_events_z2_chain",
] as const;

const TYPE_TEXT = 1;
const TYPE_INTEGER = 2;
const TYPE_TIMESTAMP = 3;

/** One canonical field: 0x00 for NULL, otherwise type byte + 8-byte big-endian length + UTF-8 bytes. */
function field(type: number, value: string | null): Buffer {
  if (value === null) return Buffer.from([0]);
  const bytes = Buffer.from(value, "utf8");
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(bytes.length));
  return Buffer.concat([Buffer.from([type]), length, bytes]);
}

/** The values of one event as text; created_us is the creation time in UTC microseconds. */
export interface ChainEvent {
  chainSeq: string;
  chainVersion: number;
  id: string;
  communityId: string | null;
  categoryId: string | null;
  action: string;
  fromValue: string | null;
  toValue: string | null;
  reasonCode: string | null;
  actorKind: string;
  actorId: string | null;
  actorRole: string | null;
  permission: string | null;
  secondActorId: string | null;
  authorizationId: string | null;
  createdUs: string;
  /** Version 2 and later (appended after the version 1 bytes). */
  submissionId?: string | null;
  /** Version 3 only (appended after submissionId). */
  reportId?: string | null;
}

export function canonicalEvent(event: ChainEvent): Buffer {
  const v1 = canonicalEventV1(event);
  if (event.chainVersion === 1) return v1;
  const v2 = Buffer.concat([v1, field(TYPE_INTEGER, event.submissionId ?? null)]);
  if (event.chainVersion === 2) return v2;
  return Buffer.concat([v2, field(TYPE_INTEGER, event.reportId ?? null)]);
}

function canonicalEventV1(event: ChainEvent): Buffer {
  return Buffer.concat([
    Buffer.from([event.chainVersion]),
    field(TYPE_INTEGER, event.chainSeq),
    field(TYPE_INTEGER, event.id),
    field(TYPE_INTEGER, event.communityId),
    field(TYPE_INTEGER, event.categoryId),
    field(TYPE_TEXT, event.action),
    field(TYPE_TEXT, event.fromValue),
    field(TYPE_TEXT, event.toValue),
    field(TYPE_TEXT, event.reasonCode),
    field(TYPE_TEXT, event.actorKind),
    field(TYPE_INTEGER, event.actorId),
    field(TYPE_TEXT, event.actorRole),
    field(TYPE_TEXT, event.permission),
    field(TYPE_INTEGER, event.secondActorId),
    field(TYPE_INTEGER, event.authorizationId),
    field(TYPE_TIMESTAMP, event.createdUs),
  ]);
}

export function computeRowHash(prevHash: Buffer, event: ChainEvent): Buffer {
  return createHash("sha256").update(prevHash).update(canonicalEvent(event)).digest();
}

interface EventRow {
  chain_seq: string;
  chain_version: number;
  id: string;
  community_id: string | null;
  category_id: string | null;
  action: string;
  from_value: string | null;
  to_value: string | null;
  reason_code: string | null;
  actor_kind: string;
  actor_id: string | null;
  actor_role: string | null;
  permission: string | null;
  second_actor_id: string | null;
  authorization_id: string | null;
  created_us: string;
  submission_id: string | null;
  report_id: string | null;
  prev_hash: Buffer;
  row_hash: Buffer;
}

function toEvent(row: EventRow): ChainEvent {
  return {
    chainSeq: row.chain_seq,
    chainVersion: row.chain_version,
    id: row.id,
    communityId: row.community_id,
    categoryId: row.category_id,
    action: row.action,
    fromValue: row.from_value,
    toValue: row.to_value,
    reasonCode: row.reason_code,
    actorKind: row.actor_kind,
    actorId: row.actor_id,
    actorRole: row.actor_role,
    permission: row.permission,
    secondActorId: row.second_actor_id,
    authorizationId: row.authorization_id,
    createdUs: row.created_us,
    submissionId: row.submission_id,
    reportId: row.report_id,
  };
}

const PAGE = 5000;

/** A page of chained events after a position, with their stored hashes (read-only). */
export async function readEventPage(
  pool: Queryable,
  afterSeq: string,
  limit = PAGE,
): Promise<{ event: ChainEvent; prevHash: Buffer; rowHash: Buffer }[]> {
  const page = await pool.query<EventRow>(
    `SELECT chain_seq::text, chain_version::int AS chain_version, id::text, community_id::text,
            category_id::text, action, from_value, to_value, reason_code, actor_kind,
            actor_id::text, actor_role, permission, second_actor_id::text, authorization_id::text,
            ((extract(epoch FROM created_at) * 1000000)::numeric)::bigint::text AS created_us,
            submission_id::text, report_id::text, prev_hash, row_hash
       FROM moderation_events
      WHERE chain_seq > $1::bigint
      ORDER BY moderation_events.chain_seq
      LIMIT ${limit}`,
    [afterSeq],
  );
  return page.rows.map((row) => ({
    event: toEvent(row),
    prevHash: row.prev_hash,
    rowHash: row.row_hash,
  }));
}

/** Problems found in the chain (empty when it is intact). Read-only. */
export async function verifyChain(pool: Queryable): Promise<string[]> {
  const problems: string[] = [];
  const headRows = await pool.query<{
    length: string;
    last_hash: Buffer;
    legacy_event_id: string;
    v2_from: string;
    v3_from: string;
  }>(
    "SELECT length, last_hash, legacy_event_id, v2_from, v3_from FROM moderation_chain_head WHERE id = 1",
  );
  const head = headRows.rows[0];
  if (!head) return ["chain: the head row is missing"];

  let expectedSeq = 1n;
  let previous: Buffer = GENESIS_HASH;
  let cursor = "0";
  for (;;) {
    const page = await readEventPage(pool, cursor);
    for (const { event, prevHash, rowHash } of page) {
      const seq = BigInt(event.chainSeq);
      if (seq !== expectedSeq) {
        problems.push(`chain: position ${expectedSeq} is missing (found ${seq})`);
        expectedSeq = seq;
      }
      if (!prevHash.equals(previous)) {
        problems.push(`chain: prev_hash of position ${seq} does not match the previous row_hash`);
      }
      // Version 1 before the first position of version 2, version 2 before the first of version 3, then
      // version 3 (both positions are recorded once, in the head).
      const wanted = seq < BigInt(head.v2_from) ? 1 : seq < BigInt(head.v3_from) ? 2 : 3;
      if (event.chainVersion !== wanted) {
        problems.push(
          `chain: position ${seq} has version ${event.chainVersion}, expected ${wanted}`,
        );
      }
      if (!computeRowHash(prevHash, event).equals(rowHash)) {
        problems.push(`chain: row_hash of position ${seq} is not the hash of its content`);
      }
      previous = rowHash;
      expectedSeq = seq + 1n;
      cursor = event.chainSeq;
    }
    if (page.length < PAGE) break;
  }
  const length = expectedSeq - 1n;
  if (BigInt(head.length) !== length) {
    problems.push(`chain: the head says ${head.length} events, the chain has ${length}`);
  }
  if (!head.last_hash.equals(previous)) {
    problems.push("chain: the head hash is not the hash of the last event");
  }

  const legacy = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM moderation_events
      WHERE chain_seq IS NULL AND (id > $1::bigint OR actor_kind <> 'structural')`,
    [head.legacy_event_id],
  );
  if (legacy.rows[0] && legacy.rows[0].n !== "0") {
    problems.push(
      `chain: ${legacy.rows[0].n} event(s) without a position that are not legacy structural rows`,
    );
  }

  const authorship = await pool.query<{ id: string; why: string }>(
    `SELECT e.id::text, 'its authorization is missing, spent elsewhere or about another person, permission or target' AS why
       FROM moderation_events e
       LEFT JOIN moderation_authorizations a ON a.id = e.authorization_id
      WHERE e.actor_kind = 'human'
        AND (a.id IS NULL OR NOT a.consumed OR a.event_table <> 'moderation_events'
             OR a.user_id IS DISTINCT FROM e.actor_id OR a.role IS DISTINCT FROM e.actor_role
             OR a.permission IS DISTINCT FROM e.permission
             OR a.second_actor_id IS DISTINCT FROM e.second_actor_id
             OR a.action <> e.action
             OR a.target_kind IS DISTINCT FROM (CASE WHEN e.report_id IS NOT NULL THEN 'report' WHEN e.submission_id IS NOT NULL THEN 'submission' ELSE 'community' END)
             OR a.target_id IS DISTINCT FROM coalesce(e.report_id, e.submission_id, e.community_id))
      LIMIT 20`,
  );
  for (const row of authorship.rows) {
    problems.push(`authorship: human event ${row.id}: ${row.why}`);
  }
  // Phase 0012: an event of two people (age confirmation, legal hold release, dismissal of a serious
  // sensitive report) names, as second actor, exactly the person who opened its completed request, and
  // its authorization is the one that completed it; nobody completes their own request.
  const twoPeople = await pool.query<{ id: string }>(
    `SELECT e.id::text
       FROM moderation_events e
       LEFT JOIN moderation_authorizations a ON a.id = e.authorization_id
       LEFT JOIN moderation_approval_requests q ON q.id = a.approval_request_id
      WHERE e.actor_kind = 'human'
        AND e.action IN ('confirm_age_rating', 'legal_hold_release', 'report_grave_dismiss_2p')
        AND (q.id IS NULL OR q.status <> 'completed' OR q.completed_authorization_id IS DISTINCT FROM a.id
             OR q.opened_by IS DISTINCT FROM e.second_actor_id OR e.second_actor_id IS NULL
             OR e.actor_id = e.second_actor_id OR q.permission IS DISTINCT FROM e.permission
             OR q.action <> e.action
             OR q.target_id IS DISTINCT FROM coalesce(e.report_id, e.community_id))
      LIMIT 20`,
  );
  for (const row of twoPeople.rows) {
    problems.push(`authorship: two-person event ${row.id} does not match its completed request`);
  }
  const unspent = await pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM moderation_authorizations a
      WHERE NOT a.consumed
         OR NOT EXISTS (SELECT 1 FROM moderation_events e WHERE e.authorization_id = a.id AND a.event_table = 'moderation_events')
            AND NOT EXISTS (SELECT 1 FROM verification_logs v WHERE v.authorization_id = a.id AND a.event_table = 'verification_logs')`,
  );
  if (unspent.rows[0] && unspent.rows[0].n !== "0") {
    problems.push(`authorship: ${unspent.rows[0].n} authorization(s) without exactly one event`);
  }

  const triggers = await pool.query<{ name: string; enabled: string }>(
    `SELECT t.tgname AS name, t.tgenabled::text AS enabled
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relname = 'moderation_events' AND NOT t.tgisinternal
        AND (t.tgtype & 2) = 2 AND (t.tgtype & 4) = 4 AND (t.tgtype & 1) = 1
      ORDER BY t.tgname`,
  );
  const names = triggers.rows.map((row) => row.name);
  if (JSON.stringify(names) !== JSON.stringify(EXPECTED_EVENT_TRIGGERS)) {
    problems.push(
      `triggers: BEFORE INSERT triggers of moderation_events are [${names.join(", ")}], expected [${EXPECTED_EVENT_TRIGGERS.join(", ")}]`,
    );
  }
  for (const row of triggers.rows) {
    if (row.enabled !== "O") problems.push(`triggers: ${row.name} is not enabled (${row.enabled})`);
  }
  return problems;
}
