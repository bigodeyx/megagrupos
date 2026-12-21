import type { Pool, PoolClient } from "pg";
import type { Actor } from "./actor-type.ts";
import { isPermission, type Permission, type Scope } from "./permissions.ts";
import { hashToken, isTokenShape } from "./tokens.ts";

type Queryable = Pool | PoolClient;

/**
 * Every Actor is created HERE and only here, from a positive answer of the database
 * (`auth_check_permission`, which resolves the session, the live assignment, the catalog and the
 * scope). Nothing the caller supplies (role, scope, user, permission status) is trusted.
 *
 * The constructor is not exported. Each issued actor is also recorded in a private WeakSet, so an
 * object forged with a cast fails `isActor` at run time, not only at compile time. The session hash
 * is a true private field, not enumerable and never serialized: the S4 functions repeat the check in
 * the database with it.
 */
const issued = new WeakSet<object>();

class IssuedActor {
  readonly userId: number;
  readonly role: string;
  readonly scope: "general" | "global";
  readonly permission: Permission;
  readonly #sessionHash: Buffer;

  constructor(
    userId: number,
    role: string,
    scope: "general" | "global",
    permission: Permission,
    sessionHash: Buffer,
  ) {
    this.userId = userId;
    this.role = role;
    this.scope = scope;
    this.permission = permission;
    this.#sessionHash = Buffer.from(sessionHash);
    Object.freeze(this);
    issued.add(this);
  }

  sessionHash(): Buffer {
    return Buffer.from(this.#sessionHash);
  }
  toJSON(): { kind: "actor" } {
    return { kind: "actor" };
  }
  toString(): string {
    return "[Actor]";
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[Actor]";
  }
}

export function isActor(value: unknown): value is Actor {
  return typeof value === "object" && value !== null && issued.has(value);
}

/** The session hash an actor was issued with, for the S4 database functions. Only a real Actor. */
export function actorSessionHash(actor: Actor): Buffer {
  if (!isActor(actor)) throw new TypeError("not an authorized actor");
  return (actor as unknown as IssuedActor).sessionHash();
}

/**
 * Asks the database whether the holder of this session may exercise `permission` in `scope` now.
 * Returns an Actor only on a positive answer; otherwise null (unknown token, expired, revoked,
 * disabled user, no live assignment, reserved permission, adult scope, wrong scope...), without saying why.
 * In S3 every permission is reserved, so this returns null for everyone.
 */
export async function authorizeSession(
  db: Queryable,
  sessionToken: unknown,
  permission: unknown,
  scope: unknown,
): Promise<Actor | null> {
  if (!isTokenShape(sessionToken) || !isPermission(permission)) return null;
  if (scope !== "general" && scope !== "global") return null;
  const hash = hashToken(sessionToken);
  const result = await db.query<{
    out_user_id: string | null;
    out_role: string | null;
    out_scope: string | null;
    out_permission: string | null;
  }>("SELECT * FROM auth_check_permission($1, $2, $3, 0)", [hash, permission, scope]);
  const row = result.rows[0];
  if (
    !row ||
    row.out_user_id === null ||
    row.out_role === null ||
    row.out_permission !== permission ||
    row.out_scope !== scope
  ) {
    return null;
  }
  return new IssuedActor(
    Number(row.out_user_id),
    row.out_role,
    scope,
    permission,
    hash,
  ) as unknown as Actor;
}

export type AuthorizationResult = { ok: true } | { ok: false; code: "forbidden" | "not_found" };

/**
 * Fast, in-process re-check before a service runs. It is a convenience: the barrier is the database
 * function that repeats the check in the same transaction (S4). An adult resource is `not_found`
 * for everyone in S3 (existence is never confirmed); anything else that does not match is `forbidden`.
 */
export function authorize(
  actor: unknown,
  permission: Permission,
  resource: { scope: Scope },
): AuthorizationResult {
  if (resource.scope === "adult") return { ok: false, code: "not_found" };
  if (!isActor(actor)) return { ok: false, code: "forbidden" };
  if (actor.permission !== permission) return { ok: false, code: "forbidden" };
  if (resource.scope !== actor.scope) return { ok: false, code: "forbidden" };
  return { ok: true };
}
