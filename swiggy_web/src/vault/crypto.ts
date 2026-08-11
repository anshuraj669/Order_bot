import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Session blobs are logged-in credentials in all but name: whoever holds one
 * can order food on the user's account. They are encrypted at rest with
 * AES-256-GCM under a key that lives only in the environment, never in the
 * database, so a dump of Postgres alone is not enough to place orders.
 */

const KEY = (() => {
  const raw = process.env.VAULT_KEY;
  if (!raw) throw new Error('VAULT_KEY is not set (expect 32 bytes, base64)');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error(`VAULT_KEY must decode to 32 bytes, got ${key.length}`);
  return key;
})();

/** Layout: [12-byte IV][16-byte auth tag][ciphertext] */
export function seal(plaintext: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function open(sealed: Buffer): string {
  const iv = sealed.subarray(0, 12);
  const tag = sealed.subarray(12, 28);
  const decipher = createDecipheriv('aes-256-gcm', KEY, iv);
  decipher.setAuthTag(tag);
  return decipher.update(sealed.subarray(28)).toString('utf8') + decipher.final('utf8');
}

/** Generate a key for .env: `node -e "..."` — see README. */
export const generateKey = () => randomBytes(32).toString('base64');
