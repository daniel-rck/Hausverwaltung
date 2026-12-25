/**
 * End-to-end encryption of the sync snapshot.
 *
 * Every device of a sync group shares one random root secret. It never leaves
 * the devices unencrypted; two independent values are derived from it with
 * HKDF-SHA256:
 *
 * - the auth token, sent as Bearer token. The Worker checks that its hash is
 *   the namespace id, so it learns nothing about the root or the data key;
 * - the data key (AES-256-GCM), which the server never sees.
 *
 * Stored object: magic "HVE2" | 12-byte random IV | ciphertext + tag. The
 * namespace id is authenticated as additional data, so an object can't be
 * passed off as the one of another namespace.
 */

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";
const MAGIC = utf8Bytes("HVE2");
const IV_LENGTH = 12;

export interface SyncKeys {
  id: string;
  authToken: string;
  dataKey: CryptoKey;
}

export function utf8Bytes(s: string): Uint8Array<ArrayBuffer> {
  // Copy into a plain ArrayBuffer, which the WebCrypto types ask for.
  return new Uint8Array(new TextEncoder().encode(s));
}

export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function crockfordBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 0x1f];
  return out;
}

/** Mirrors `deriveSyncId` in worker/lib/crypto.ts. */
export async function deriveSyncId(token: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8Bytes(token)));
  return crockfordBase32(hash.subarray(0, 16));
}

export function generateRoot(): string {
  return crockfordBase32(randomBytes(32));
}

export async function deriveSyncKeys(root: string): Promise<SyncKeys> {
  const ikm = await crypto.subtle.importKey("raw", utf8Bytes(root), "HKDF", false, [
    "deriveBits",
    "deriveKey",
  ]);
  const params = (info: string) => ({
    name: "HKDF",
    hash: "SHA-256",
    // The root is uniformly random, so HKDF needs no salt.
    salt: new Uint8Array(0),
    info: utf8Bytes(info),
  });
  const authBits = await crypto.subtle.deriveBits(params("hv-sync-v2:auth"), ikm, 256);
  const authToken = crockfordBase32(new Uint8Array(authBits));
  const dataKey = await crypto.subtle.deriveKey(
    params("hv-sync-v2:data"),
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  return { id: await deriveSyncId(authToken), authToken, dataKey };
}

function gcmParams(iv: Uint8Array<ArrayBuffer>, id: string) {
  return { name: "AES-GCM", iv, additionalData: utf8Bytes(`hv-sync-v2:${id}`) };
}

export async function encryptContent(
  keys: SyncKeys,
  content: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = randomBytes(IV_LENGTH);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(gcmParams(iv, keys.id), keys.dataKey, utf8Bytes(content)),
  );
  const out = new Uint8Array(MAGIC.length + iv.length + ciphertext.length);
  out.set(MAGIC, 0);
  out.set(iv, MAGIC.length);
  out.set(ciphertext, MAGIC.length + iv.length);
  return out;
}

export async function decryptContent(
  keys: SyncKeys,
  data: Uint8Array<ArrayBuffer>,
): Promise<string> {
  if (!MAGIC.every((byte, i) => data[i] === byte)) {
    // Never fall back to reading plaintext: the server could inject it.
    throw new Error("Sync-Daten auf dem Server sind nicht verschlüsselt.");
  }
  const ivEnd = MAGIC.length + IV_LENGTH;
  try {
    const plaintext = await crypto.subtle.decrypt(
      gcmParams(data.slice(MAGIC.length, ivEnd), keys.id),
      keys.dataKey,
      data.slice(ivEnd),
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    throw new Error("Sync-Daten auf dem Server lassen sich nicht entschlüsseln.");
  }
}
