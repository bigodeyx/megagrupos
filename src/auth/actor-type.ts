import type { Permission, Scope } from "./permissions.ts";

/**
 * The TYPE of an authorized actor, and nothing else: no value is exported, so importing it (services
 * do) gives no way to build one. The only place that can create an Actor is `authorize.ts`, after the
 * database answered positively (see `authorizeSession`). `null` remains the explicit STRUCTURAL actor
 * of tests and synthetic data in S3 (decision D10); S4 makes the database refuse human decisions
 * without a validated actor.
 */
export declare const actorBrand: unique symbol;

export interface Actor {
  readonly [actorBrand]: true;
  readonly userId: number;
  readonly role: string;
  readonly scope: Exclude<Scope, "adult">;
  /** The only permission this actor was issued for. */
  readonly permission: Permission;
}
