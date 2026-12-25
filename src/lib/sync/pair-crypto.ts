/**
 * Pairing crypto: hands the sync root secret to another device without the
 * server being able to read it.
 *
 * The user carries a 16-character code (80 random bits) from device A to
 * device B. Two values are derived from it with HKDF-SHA256: the ticket, under
 * which the Worker stores the wrapped secret for 5 minutes, and the AES-GCM
 * key that wraps it. The code itself is never sent. 80 bits keep the ticket
 * from being turned back into the code by trying all codes, which the 6-digit
 * code of the first version allowed.
 */

import { crockfordBase32, randomBytes, utf8Bytes } from "./sync-crypto";

export const PAIRING_CODE_LENGTH = 16;

export interface ClaimedPayload {
  wrappedSecret: string; // base64
  iv: string; // base64
  salt: string; // base64
  nonce: string; // base64
}

export interface WrappedPayload extends ClaimedPayload {
  ticket: string;
}

export function generatePairingCode(): string {
  return crockfordBase32(randomBytes(PAIRING_CODE_LENGTH * (5 / 8)));
}

/** Accepts any spacing and case, and the letters Crockford base32 leaves out. */
export function normalizePairingCode(input: string): string {
  return input
    .toLowerCase()
    .replace(/o/g, "0")
    .replace(/[il]/g, "1")
    .replace(/[^0-9a-hjkmnp-tv-z]/g, "")
    .slice(0, PAIRING_CODE_LENGTH);
}

export function formatPairingCode(code: string): string {
  return (code.toUpperCase().match(/.{1,4}/g) ?? []).join("-");
}

async function importCode(code: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", utf8Bytes(code), "HKDF", false, [
    "deriveBits",
    "deriveKey",
  ]);
}

export async function derivePairingTicket(code: string): Promise<string> {
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      // Device B knows only the code when it asks for the ticket, so no salt.
      salt: new Uint8Array(0),
      info: utf8Bytes("hv-pair-v2:ticket"),
    },
    await importCode(code),
    128,
  );
  return crockfordBase32(new Uint8Array(bits));
}

async function deriveKey(code: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: utf8Bytes("hv-pair-v2:key") },
    await importCode(code),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function wrapSecretForPairing(secret: string, code: string): Promise<WrappedPayload> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const nonce = randomBytes(8);
  const key = await deriveKey(code, salt);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: nonce },
    key,
    utf8Bytes(secret),
  );
  return {
    ticket: await derivePairingTicket(code),
    wrappedSecret: base64Encode(new Uint8Array(ciphertext)),
    iv: base64Encode(iv),
    salt: base64Encode(salt),
    nonce: base64Encode(nonce),
  };
}

export async function unwrapSecretFromPairing(
  code: string,
  payload: ClaimedPayload,
): Promise<string> {
  const key = await deriveKey(code, base64Decode(payload.salt));
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: base64Decode(payload.iv),
      additionalData: base64Decode(payload.nonce),
    },
    key,
    base64Decode(payload.wrappedSecret),
  );
  return new TextDecoder().decode(plaintext);
}

function base64Encode(bytes: Uint8Array): string {
  let s = "";
  for (const byte of bytes) s += String.fromCharCode(byte);
  return btoa(s);
}

function base64Decode(s: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
