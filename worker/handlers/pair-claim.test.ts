import { reset, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

const SLOT = {
  ticket: "0123456789abcdefghjkmnpqrs",
  wrappedSecret: btoa("w".repeat(48)),
  iv: btoa("i".repeat(12)),
  salt: btoa("s".repeat(16)),
  nonce: btoa("n".repeat(8)),
};

afterEach(() => reset());

async function createSlot(ticket = SLOT.ticket): Promise<void> {
  const res = await SELF.fetch("https://test.local/api/pair/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...SLOT, ticket }),
  });
  if (res.status !== 200) {
    throw new Error(`Setup createSlot failed: ${res.status}`);
  }
}

function postClaim(ticket: string): Promise<Response> {
  return SELF.fetch("https://test.local/api/pair/claim", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket }),
  });
}

describe("POST /api/pair/claim", () => {
  it("returns the wrapped payload for a valid ticket", async () => {
    await createSlot();
    const res = await postClaim(SLOT.ticket);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      wrappedSecret: string;
      iv: string;
      salt: string;
      nonce: string;
    };
    expect(body.wrappedSecret).toBe(SLOT.wrappedSecret);
    expect(body.iv).toBe(SLOT.iv);
    expect(body.salt).toBe(SLOT.salt);
    expect(body.nonce).toBe(SLOT.nonce);
  });

  it("deletes the slot after first claim — second claim returns 404", async () => {
    await createSlot();
    const first = await postClaim(SLOT.ticket);
    expect(first.status).toBe(200);
    const second = await postClaim(SLOT.ticket);
    expect(second.status).toBe(404);
    const body = (await second.json()) as { error: string };
    expect(body.error).toBe("expired_or_unknown");
  });

  it("returns 404 for an unknown ticket", async () => {
    const res = await postClaim("0".repeat(26));
    expect(res.status).toBe(404);
  });

  it("returns 400 for a malformed ticket", async () => {
    const res = await postClaim("123456");
    expect(res.status).toBe(400);
  });

  it("returns 400 for invalid JSON body", async () => {
    const res = await SELF.fetch("https://test.local/api/pair/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    expect(res.status).toBe(400);
  });

  it("returns 405 for non-POST methods", async () => {
    const res = await SELF.fetch("https://test.local/api/pair/claim", {
      method: "GET",
    });
    expect(res.status).toBe(405);
  });

  it("rate-limits after 10 requests in the same window", async () => {
    // Unknown tickets (404) count against the limit too — the rate limit runs
    // before any KV lookup, so brute-forcing tickets is what gets throttled.
    for (let i = 0; i < 10; i++) {
      const res = await postClaim(String(i).padStart(26, "0"));
      expect(res.status, `request ${i + 1} must not be limited`).toBe(404);
    }
    const eleventh = await postClaim("1".repeat(26));
    expect(eleventh.status).toBe(429);
  });
});
