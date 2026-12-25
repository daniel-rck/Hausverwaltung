import { describe, expect, it } from "vitest";
import {
  derivePairingTicket,
  formatPairingCode,
  generatePairingCode,
  normalizePairingCode,
  PAIRING_CODE_LENGTH,
  unwrapSecretFromPairing,
  wrapSecretForPairing,
} from "./pair-crypto";

describe("pair-crypto", () => {
  it("roundtrips: unwrap with same code returns the original secret", async () => {
    const secret = "0123456789abcdefghjkmnpqrstvwxyz0123456789abcdef";
    const code = "0123456789abcdef";
    const wrapped = await wrapSecretForPairing(secret, code);
    const unwrapped = await unwrapSecretFromPairing(code, wrapped);
    expect(unwrapped).toBe(secret);
  });

  it("rejects unwrap with the wrong code (AEAD failure)", async () => {
    const secret = "some-32-byte-base32-secret-string";
    const wrapped = await wrapSecretForPairing(secret, "1111111111111111");
    await expect(unwrapSecretFromPairing("2222222222222222", wrapped)).rejects.toMatchObject({
      name: "OperationError",
    });
  });

  it("rejects unwrap when the ciphertext was tampered with", async () => {
    const secret = "tamper-test-secret";
    const code = "fedcba9876543210";
    const wrapped = await wrapSecretForPairing(secret, code);
    // flip one bit in the ciphertext
    const decoded = atob(wrapped.wrappedSecret);
    const flipped =
      decoded.slice(0, 0) + String.fromCharCode(decoded.charCodeAt(0) ^ 0x01) + decoded.slice(1);
    const tampered = { ...wrapped, wrappedSecret: btoa(flipped) };
    await expect(unwrapSecretFromPairing(code, tampered)).rejects.toMatchObject({
      name: "OperationError",
    });
  });

  it("rejects unwrap when the AAD nonce was changed", async () => {
    const secret = "aad-test-secret";
    const code = "zyxwvtsrqpnmkjhg";
    const wrapped = await wrapSecretForPairing(secret, code);
    // corrupt the nonce → AEAD verification must fail
    const corruptedNonce = btoa("xxxxxxxx");
    await expect(
      unwrapSecretFromPairing(code, { ...wrapped, nonce: corruptedNonce }),
    ).rejects.toMatchObject({ name: "OperationError" });
  });

  it("produces different ciphertext for the same secret on repeated calls", async () => {
    const secret = "iv-uniqueness-secret";
    const a = await wrapSecretForPairing(secret, "0000000000000000");
    const b = await wrapSecretForPairing(secret, "0000000000000000");
    // IV is random per call, so wrappedSecret + iv must differ
    expect(a.wrappedSecret).not.toBe(b.wrappedSecret);
    expect(a.iv).not.toBe(b.iv);
  });
});

describe("pairing code", () => {
  it("survives display, sloppy typing and normalizing", () => {
    const code = generatePairingCode();
    expect(code).toHaveLength(PAIRING_CODE_LENGTH);
    expect(normalizePairingCode(` ${formatPairingCode(code)} `)).toBe(code);
    expect(normalizePairingCode("O1lI-abcd")).toBe("0111abcd");
    expect(formatPairingCode("0123456789abcdef")).toBe("0123-4567-89AB-CDEF");
  });

  it("gives the server a stable ticket that does not contain the code", async () => {
    const code = "0123456789abcdef";
    const wrapped = await wrapSecretForPairing("secret", code);
    expect(wrapped.ticket).toMatch(/^[0-9a-hjkmnp-tv-z]{26}$/);
    expect(await derivePairingTicket(code)).toBe(wrapped.ticket);
    expect(JSON.stringify(wrapped)).not.toContain(code);
  });
});
