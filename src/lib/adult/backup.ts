// Backups of the reports hold personal data: they are encrypted before they touch the disk.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";

const MAGIC = Buffer.from("MGB1");

const keyOf = (passphrase: string, salt: Buffer) => {
  if (passphrase.length < 16) throw new Error("The backup passphrase needs 16 characters or more.");
  return scryptSync(passphrase, salt, 32);
};

export function seal(plain: Buffer, passphrase: string): Buffer {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyOf(passphrase, salt), iv);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

/** Throws on a wrong passphrase or a changed file. */
export function open(sealed: Buffer, passphrase: string): Buffer {
  if (!sealed.subarray(0, 4).equals(MAGIC)) throw new Error("Not a backup of this tool.");
  const salt = sealed.subarray(4, 20);
  const decipher = createDecipheriv(
    "aes-256-gcm",
    keyOf(passphrase, salt),
    sealed.subarray(20, 32),
  );
  decipher.setAuthTag(sealed.subarray(32, 48));
  return Buffer.concat([decipher.update(sealed.subarray(48)), decipher.final()]);
}

/** Connection settings for pg_dump through the environment, so no password is in the arguments. */
export function pgEnvironment(connection: string): Record<string, string> {
  const url = new URL(connection);
  const env: Record<string, string> = {
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
  };
  const mode = url.searchParams.get("sslmode");
  const root = url.searchParams.get("sslrootcert");
  if (mode) env.PGSSLMODE = mode;
  if (root) env.PGSSLROOTCERT = root;
  return env;
}
