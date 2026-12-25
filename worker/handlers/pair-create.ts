import { jsonError } from "../lib/auth";
import { isTicket } from "../lib/crypto";
import { clientIp, rateLimit, rateLimited } from "../lib/ratelimit";
import type { Env, PairCreateRequest, PairCreateResponse } from "../lib/types";

const TTL_SEC = 300;

export async function handlePairCreate(request: Request, env: Env): Promise<Response> {
  const ip = clientIp(request);
  const rl = await rateLimit(env, `pair-create:${ip}`, 5, 60);
  if (!rl.allowed) return rateLimited(rl.retryAfter);

  let body: PairCreateRequest;
  try {
    body = (await request.json()) as PairCreateRequest;
  } catch {
    return jsonError(400, "invalid_json");
  }

  if (!isTicket(body.ticket) || !body.wrappedSecret || !body.iv || !body.salt || !body.nonce) {
    return jsonError(400, "invalid_payload");
  }

  // Reject ciphertext that's larger than expected (defensive — wrappedSecret
  // is 68 bytes in base64: the 52-character root secret + 16-byte AES-GCM tag).
  if (
    body.wrappedSecret.length > 256 ||
    body.iv.length > 64 ||
    body.salt.length > 64 ||
    body.nonce.length > 64
  ) {
    return jsonError(400, "payload_too_large");
  }

  const kvKey = `pair:${body.ticket}`;
  const existing = await env.PAIR_KV.get(kvKey);
  if (existing) {
    return jsonError(409, "ticket_collision");
  }

  const expiresAt = Date.now() + TTL_SEC * 1000;
  const value = JSON.stringify({
    wrappedSecret: body.wrappedSecret,
    iv: body.iv,
    salt: body.salt,
    nonce: body.nonce,
  });
  await env.PAIR_KV.put(kvKey, value, { expirationTtl: TTL_SEC });

  const res: PairCreateResponse = { expiresAt };
  return new Response(JSON.stringify(res), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
