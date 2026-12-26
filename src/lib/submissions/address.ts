import { createHmac } from "node:crypto";
import { isIP } from "node:net";

/**
 * The visitor address as seen by the outermost trusted proxy. Entries further left were written
 * by the visitor and are never used. Returns null when the header does not have what is expected.
 */
export function clientAddress(forwardedFor: string | null, proxyHops: number): string | null {
  const entries = forwardedFor?.split(",").map((entry) => entry.trim()) ?? [];
  const address = entries.at(-proxyHops) ?? "";
  return entries.length >= proxyHops && isIP(address) ? address : null;
}

/** One visitor usually holds a whole IPv6 /64, so the limit applies to the network. */
export function rateBucket(address: string): string {
  if (isIP(address) !== 6) return address;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return mapped;
  const [head = "", tail] = address.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const gap = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<string>(gap).fill("0"), ...right];
  return groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":");
}

/** The address itself is never stored: only this keyed hash. */
export const hashAddress = (secret: string, address: string): Buffer =>
  createHmac("sha256", secret).update(rateBucket(address)).digest();
