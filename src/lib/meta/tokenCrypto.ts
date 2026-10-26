import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * AES-256-GCM for Meta tokens kept in the database. app_setting is readable through the MCP's
 * query_table (and so through the tunnel), so a token stored there must be ciphertext; the key
 * lives only in the droplet's .env as META_TOKEN_ENCRYPTION_KEY (64 hex chars = 32 bytes).
 * Format: base64(iv).base64(authTag).base64(ciphertext).
 */
function getKey(): Buffer {
  const raw = process.env.META_TOKEN_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error("META_TOKEN_ENCRYPTION_KEY is not set — generate one with `openssl rand -hex 32` and add it to .env.");
  }
  const key = Buffer.from(raw, "hex");
  if (key.length !== 32) {
    throw new Error("META_TOKEN_ENCRYPTION_KEY must be 64 hex characters (32 bytes).");
  }
  return key;
}

export function encryptToken(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((b) => b.toString("base64")).join(".");
}

export function decryptToken(blob: string): string {
  const [iv, tag, ciphertext] = blob.split(".").map((part) => Buffer.from(part, "base64"));
  if (!iv || !tag || !ciphertext) throw new Error("malformed encrypted token");
  const decipher = createDecipheriv("aes-256-gcm", getKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}
