import { createHash } from "node:crypto";
import hashes from "../../../data/blocked.json" with { type: "json" };

/**
 * Addresses that must not be listed, in any environment. Only hashes are committed, and no reason:
 * the repository is public and a listing is not an accusation. See docs/LAUNCH.md.
 */
export const BLOCKED_HASHES: ReadonlySet<string> = new Set(hashes);

export const usernameHash = (username: string) =>
  createHash("sha256").update(username.toLowerCase()).digest("hex");

export const isBlockedUsername = (username: string, blocked = BLOCKED_HASHES) =>
  blocked.has(usernameHash(username));
