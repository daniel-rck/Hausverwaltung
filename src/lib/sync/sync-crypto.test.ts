import { describe, expect, it } from "vitest";
import { decryptContent, deriveSyncKeys, encryptContent, generateRoot } from "./sync-crypto";

const ROOT = "0123456789abcdefghjkmnpqrstvwxyz0123456789abcdefghjk";

describe("sync-crypto", () => {
  it("derives the same keys on every device, and never the root itself", async () => {
    const a = await deriveSyncKeys(ROOT);
    const b = await deriveSyncKeys(ROOT);
    expect(b.id).toBe(a.id);
    expect(b.authToken).toBe(a.authToken);
    expect(a.authToken).not.toBe(ROOT);
    expect(await decryptContent(b, await encryptContent(a, "Müller, 3. OG"))).toBe("Müller, 3. OG");
  });

  // A change of the derivation or the format locks every user out of their data.
  it("keeps the key derivation and the stored format", async () => {
    const keys = await deriveSyncKeys(ROOT);
    expect({ id: keys.id, authToken: keys.authToken }).toMatchInlineSnapshot(`
      {
        "authToken": "n498a3rgj9n1hymj57cmbt6t9t3gpvr1kesgdapmx528vb47ywpg",
        "id": "a0a01mxytmgepzzxwdhrtnj1nc",
      }
    `);
    const stored = await encryptContent(keys, "x");
    expect(new TextDecoder().decode(stored.slice(0, 4))).toBe("HVE2");
    expect(stored).toHaveLength(4 + 12 + 1 + 16);
  });

  it("uses a fresh IV for every upload", async () => {
    const keys = await deriveSyncKeys(ROOT);
    expect(await encryptContent(keys, "x")).not.toEqual(await encryptContent(keys, "x"));
  });

  it("rejects plain, tampered and foreign objects", async () => {
    const keys = await deriveSyncKeys(ROOT);
    await expect(
      decryptContent(keys, new Uint8Array(new TextEncoder().encode('{"version":1}'))),
    ).rejects.toThrow(/nicht verschlüsselt/);

    const tampered = await encryptContent(keys, "content");
    tampered[20] = (tampered[20] ?? 0) ^ 1;
    await expect(decryptContent(keys, tampered)).rejects.toThrow(/nicht entschlüsseln/);

    const other = await deriveSyncKeys(generateRoot());
    await expect(decryptContent(other, await encryptContent(keys, "content"))).rejects.toThrow(
      /nicht entschlüsseln/,
    );
    // Same key, but the object claims to be of another namespace.
    await expect(
      decryptContent({ ...keys, id: other.id }, await encryptContent(keys, "content")),
    ).rejects.toThrow(/nicht entschlüsseln/);
  });
});
