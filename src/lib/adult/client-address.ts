// Which visitor sent a request, for the limits of the report form. A forwarding header can be
// written by anyone, so nothing is read until the deployment says which header its own proxy fills
// and how many trusted proxies append to it: ADULT_CLIENT_ADDRESS="x-forwarded-for:1". Only the
// entries added by those proxies count; what the visitor wrote sits to their left and is ignored.
import { isIP } from "node:net";

export function trustedSource(value = process.env.ADULT_CLIENT_ADDRESS) {
  if (!value) return null;
  const match = /^([a-z0-9-]+):([1-5])$/.exec(value);
  if (!match) throw new Error('ADULT_CLIENT_ADDRESS must look like "x-forwarded-for:1".');
  return { header: match[1]!, proxies: Number(match[2]) };
}

/** One IPv6 customer holds a whole /64, so that is what counts as one address. */
function network(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  if (mapped) return mapped;
  if (isIP(address) === 4) return address;
  const [head = "", tail] = address.toLowerCase().split("%")[0]!.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros =
    tail === undefined ? [] : Array(Math.max(0, 8 - left.length - right.length)).fill("0");
  const groups = [...left, ...zeros, ...right].slice(0, 4);
  return `${groups.map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/** Null when there is no configured source or the header does not hold a valid address there. */
export function clientAddress(
  header: (name: string) => string | null,
  source = trustedSource(),
): string | null {
  if (!source) return null;
  const entries = header(source.header)?.split(",") ?? [];
  const address = entries.at(-source.proxies)?.trim() ?? "";
  return isIP(address) ? network(address) : null;
}
