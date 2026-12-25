/**
 * Client of the Cloudflare Worker sync backend.
 *
 * Auth model: no account binding. The browser stores a random root secret in
 * localStorage; auth token, namespace id and data key are derived from it (see
 * `sync-crypto.ts`). Content is encrypted before upload and decrypted after
 * download in here, so callers only ever see the plain snapshot JSON. Devices
 * share a namespace by transferring the root via pairing code (`pair-crypto.ts`).
 *
 * The first version sent its secret to the server and stored the snapshot in
 * plain text. `*Legacy*` below is what `migrate-legacy.ts` needs to move such a
 * namespace to an encrypted one. Nothing uploads a plain snapshot any more.
 */

import {
  type ClaimedPayload,
  derivePairingTicket,
  generatePairingCode,
  normalizePairingCode,
  PAIRING_CODE_LENGTH,
  unwrapSecretFromPairing,
  wrapSecretForPairing,
} from "./pair-crypto";
import {
  decryptContent,
  deriveSyncId,
  deriveSyncKeys,
  encryptContent,
  generateRoot,
  type SyncKeys,
} from "./sync-crypto";

const LS_ROOT = "hv-sync-root";
/** Root of the new namespace while the move from the legacy one is running. */
const LS_PENDING_ROOT = "hv-sync-root-pending";
const LS_LEGACY_SECRET = "hv-sync-secret";
const LS_ID = "hv-sync-id";

const API_BASE = (import.meta.env.VITE_SYNC_API_URL ?? "/api").replace(/\/$/, "");

export interface RemoteFile {
  content: string;
  etag: string;
}

export class EtagConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EtagConflictError";
  }
}

export function isEnabled(): boolean {
  return Boolean(localStorage.getItem(LS_ROOT)) || hasLegacySecret();
}

export function hasLegacySecret(): boolean {
  return Boolean(localStorage.getItem(LS_LEGACY_SECRET));
}

export function getSyncId(): string | null {
  return localStorage.getItem(LS_ID);
}

function getRoot(): string {
  const root = localStorage.getItem(LS_ROOT);
  if (root) return root;
  throw new Error(
    hasLegacySecret()
      ? "Der Sync wird noch auf Verschlüsselung umgestellt. Bitte zuerst synchronisieren."
      : "Sync nicht aktiv.",
  );
}

async function enableWithRoot(
  root: string,
  stillWanted: () => boolean = () => true,
): Promise<{ id: string }> {
  const { id } = await deriveSyncKeys(root);
  // The user may have reset the sync while the keys were derived.
  if (!stillWanted()) throw new Error("Sync nicht aktiv.");
  localStorage.setItem(LS_ROOT, root);
  localStorage.setItem(LS_ID, id);
  localStorage.removeItem(LS_LEGACY_SECRET);
  localStorage.removeItem(LS_PENDING_ROOT);
  return { id };
}

export async function enableAsOwner(): Promise<{ id: string }> {
  // Schutz vor versehentlichem Überschreiben eines bestehenden Secrets —
  // sonst wäre der bisherige Remote-Datenbestand unter altem Namespace
  // unwiederbringlich verwaist.
  if (isEnabled()) {
    throw new Error("Sync ist bereits aktiv. Bitte zuerst zurücksetzen.");
  }
  return enableWithRoot(generateRoot());
}

export function disable(): void {
  for (const key of [LS_ROOT, LS_PENDING_ROOT, LS_LEGACY_SECRET, LS_ID]) {
    localStorage.removeItem(key);
  }
}

export interface PairingTicket {
  code: string;
  expiresAt: number;
}

export async function createPairing(): Promise<PairingTicket> {
  const code = generatePairingCode();
  const wrapped = await wrapSecretForPairing(getRoot(), code);
  const res = await fetch(`${API_BASE}/pair/create`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(wrapped),
  });
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "Verknüpfung fehlgeschlagen"));
  }
  const { expiresAt } = (await res.json()) as { expiresAt: number };
  return { code, expiresAt };
}

export async function claimPairing(input: string): Promise<{ id: string }> {
  const code = normalizePairingCode(input);
  if (code.length !== PAIRING_CODE_LENGTH) {
    throw new Error(`Code muss ${PAIRING_CODE_LENGTH} Zeichen haben.`);
  }
  const res = await fetch(`${API_BASE}/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ticket: await derivePairingTicket(code) }),
  });
  if (res.status === 404) {
    throw new Error("Code ungültig oder abgelaufen.");
  }
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "Verknüpfung fehlgeschlagen"));
  }
  const payload = (await res.json()) as ClaimedPayload;
  let root: string;
  try {
    root = await unwrapSecretFromPairing(code, payload);
  } catch {
    throw new Error("Code ungültig oder abgelaufen.");
  }
  return enableWithRoot(root);
}

export async function downloadSyncFile(
  currentEtag?: string,
): Promise<RemoteFile | null | "not-modified"> {
  const keys = await deriveSyncKeys(getRoot());
  const res = await getObject(keys.id, keys.authToken, currentEtag);
  if (res === null || res === "not-modified") return res;
  const content = await decryptContent(keys, new Uint8Array(await res.arrayBuffer()));
  return { content, etag: res.headers.get("etag") ?? "" };
}

export async function uploadSyncFile(content: string, ifMatch?: string): Promise<string> {
  return uploadEncrypted(await deriveSyncKeys(getRoot()), content, ifMatch);
}

async function uploadEncrypted(keys: SyncKeys, content: string, ifMatch?: string) {
  return putObject(keys.id, keys.authToken, await encryptContent(keys, content), ifMatch);
}

// --- Move from the unencrypted first version -------------------------------

function getLegacySecret(): string {
  const secret = localStorage.getItem(LS_LEGACY_SECRET);
  if (!secret) throw new Error("Sync nicht aktiv.");
  return secret;
}

export async function downloadLegacyFile(): Promise<RemoteFile | null> {
  const secret = getLegacySecret();
  const res = await getObject(await deriveSyncId(secret), secret);
  if (res === null || res === "not-modified") return null;
  return { content: await res.text(), etag: res.headers.get("etag") ?? "" };
}

/** Overwrites the legacy object, the only way to get the plain data off the server. */
export async function replaceLegacyFile(content: string, ifMatch?: string): Promise<void> {
  const secret = getLegacySecret();
  await putObject(await deriveSyncId(secret), secret, content, ifMatch);
}

/** Namespace this device moves to; kept across restarts so a retry reuses it. */
export async function getPendingId(): Promise<string> {
  let root = localStorage.getItem(LS_PENDING_ROOT);
  if (!root) {
    root = generateRoot();
    localStorage.setItem(LS_PENDING_ROOT, root);
  }
  return (await deriveSyncKeys(root)).id;
}

export async function uploadPendingFile(content: string): Promise<string> {
  const root = localStorage.getItem(LS_PENDING_ROOT);
  if (!root) throw new Error("Sync nicht aktiv.");
  return uploadEncrypted(await deriveSyncKeys(root), content);
}

export async function activatePending(): Promise<{ id: string }> {
  const root = localStorage.getItem(LS_PENDING_ROOT);
  if (!root) throw new Error("Sync nicht aktiv.");
  return enableWithRoot(root, () => localStorage.getItem(LS_PENDING_ROOT) === root);
}

// --- HTTP -------------------------------------------------------------------

async function getObject(
  id: string,
  token: string,
  currentEtag?: string,
): Promise<Response | null | "not-modified"> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (currentEtag) headers["If-None-Match"] = currentEtag;

  const res = await fetch(`${API_BASE}/objects/${id}/data`, { headers });
  if (res.status === 404) return null;
  if (res.status === 304) return "not-modified";
  if (res.status === 403) {
    throw new Error("Sync-Authentifizierung fehlgeschlagen.");
  }
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "Sync-Download fehlgeschlagen"));
  }
  return res;
}

async function putObject(
  id: string,
  token: string,
  body: string | Uint8Array<ArrayBuffer>,
  ifMatch?: string,
): Promise<string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/octet-stream",
  };
  if (ifMatch) headers["If-Match"] = ifMatch;

  const res = await fetch(`${API_BASE}/objects/${id}/data`, { method: "PUT", headers, body });
  if (res.status === 412) {
    throw new EtagConflictError("Remote wurde parallel geändert.");
  }
  if (res.status === 413) {
    throw new Error("Sync-Datei zu groß.");
  }
  if (res.status === 403) {
    throw new Error("Sync-Authentifizierung fehlgeschlagen.");
  }
  if (!res.ok) {
    throw new Error(await readErrorMessage(res, "Sync-Upload fehlgeschlagen"));
  }
  const etag = res.headers.get("etag");
  if (etag) return etag;
  const json = (await res.json()) as { etag?: string };
  return json.etag ?? "";
}

async function readErrorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string };
    return data.error ? `${fallback}: ${data.error} (${res.status})` : `${fallback}: ${res.status}`;
  } catch {
    return `${fallback}: ${res.status}`;
  }
}
