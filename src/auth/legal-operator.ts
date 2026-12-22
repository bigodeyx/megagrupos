import type { Pool, PoolClient } from "pg";
import type { OperatorProof } from "./operator.ts";

/**
 * Operator-only registration of legal reviews and preservation orders (S4, phase 0012, D34). Like
 * role-operator.ts: owner connection plus the proof tokens of TWO different registered responsible
 * people; there is no function for any login role and no route. The database triggers enforce every
 * rule again (both proofs, two different people, the 30-day limit, the community lock of the
 * preservation protocol, single use and immutability), so a bug here cannot widen what is allowed.
 *
 * The document itself NEVER reaches the database, the repository or a log: the operator computes its
 * SHA-256 outside this process and passes only the 32 bytes. No name, case number or free text.
 */
export const MAX_REVIEW_DAYS = 30;
export const CUSTODY_SLOTS = ["counsel_vault", "owner_vault", "external_escrow"] as const;
export type CustodySlot = (typeof CUSTODY_SLOTS)[number];

const proofOf = (token: string): Buffer => Buffer.from(token, "utf8");

async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function checkDigest(digest: Buffer): void {
  if (!Buffer.isBuffer(digest) || digest.length !== 32) {
    throw new Error("the document digest is the 32 bytes of a SHA-256");
  }
}

function checkSlot(slot: string): asserts slot is CustodySlot {
  if (!(CUSTODY_SLOTS as readonly string[]).includes(slot)) {
    throw new Error("unknown custody slot");
  }
}

export interface LegalReviewInput {
  reportId: number;
  outcome: "release_approved" | "preserve_required";
  documentDigest: Buffer;
  custodySlot: CustodySlot;
  /** Validity in days, 1 to 30. A longer need is a new review. */
  days?: number;
}

/** Registers a review: the registrar and the countersigner must be two different responsible people. */
export async function registerLegalReview(
  pool: Pool,
  input: LegalReviewInput,
  registrar: OperatorProof,
  countersigner: OperatorProof,
): Promise<{ id: number; ref: string }> {
  const days = input.days ?? MAX_REVIEW_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_REVIEW_DAYS) {
    throw new Error("validity must be 1 to 30 days");
  }
  checkDigest(input.documentDigest);
  checkSlot(input.custodySlot);
  return inTransaction(pool, async (client) => {
    const result = await client.query<{ id: string; ref: string }>(
      `INSERT INTO legal_review_records
         (report_id, outcome, document_digest, custody_slot, valid_until,
          registered_by_operator, countersigned_by_operator, registrar_proof, countersigner_proof)
       VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(days => $5), $6, $7, $8, $9)
       RETURNING id, ref`,
      [
        input.reportId,
        input.outcome,
        input.documentDigest,
        input.custodySlot,
        days,
        registrar.id,
        countersigner.id,
        proofOf(registrar.token),
        proofOf(countersigner.token),
      ],
    );
    const row = result.rows[0]!;
    return { id: Number(row.id), ref: row.ref };
  });
}

export interface PreservationOrderInput {
  scope: "report" | "community";
  targetId: number;
  documentDigest: Buffer;
  custodySlot: CustodySlot;
}

/** Registers a preservation order. While it is in force, no legal hold it covers can be released. */
export async function registerPreservationOrder(
  pool: Pool,
  input: PreservationOrderInput,
  registrar: OperatorProof,
  countersigner: OperatorProof,
): Promise<{ id: number; ref: string }> {
  checkDigest(input.documentDigest);
  checkSlot(input.custodySlot);
  return inTransaction(pool, async (client) => {
    const result = await client.query<{ id: string; ref: string }>(
      `INSERT INTO legal_preservation_orders
         (scope, target_id, document_digest, custody_slot,
          registered_by_operator, countersigned_by_operator, registrar_proof, countersigner_proof)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, ref`,
      [
        input.scope,
        input.targetId,
        input.documentDigest,
        input.custodySlot,
        registrar.id,
        countersigner.id,
        proofOf(registrar.token),
        proofOf(countersigner.token),
      ],
    );
    const row = result.rows[0]!;
    return { id: Number(row.id), ref: row.ref };
  });
}

/**
 * Lifts an order with a countersigned release_approved review of the same report or community, newer than
 * the order. Two NEW proofs of two distinct responsible people are required, sent in the very statement
 * that lifts: the database verifies them, records only the two operator ids and discards the proofs.
 */
export async function liftPreservationOrder(
  pool: Pool,
  orderId: number,
  reviewId: number,
  lifter: OperatorProof,
  countersigner: OperatorProof,
): Promise<void> {
  await inTransaction(pool, async (client) => {
    const result = await client.query(
      `UPDATE legal_preservation_orders
          SET lifted_at = clock_timestamp(), lifted_review_id = $2,
              lifted_by_operator = $3, lift_countersigned_by_operator = $4,
              lift_registrar_proof = $5, lift_countersigner_proof = $6
        WHERE id = $1`,
      [
        orderId,
        reviewId,
        lifter.id,
        countersigner.id,
        proofOf(lifter.token),
        proofOf(countersigner.token),
      ],
    );
    // an unknown order id updates nothing: never report a lifting that did not happen
    if (result.rowCount !== 1) throw new Error("preservation order not found");
  });
}
