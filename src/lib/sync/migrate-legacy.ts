import { withoutWriteEvents } from "../db";
import {
  activatePending,
  downloadLegacyFile,
  EtagConflictError,
  getPendingId,
  replaceLegacyFile,
  uploadPendingFile,
} from "./cf-client";
import { mergeSnapshots, snapshotSignature } from "./merge";
import { applySnapshot, buildLocalSnapshot, parseSnapshot } from "./snapshot";

/**
 * Moves a device from the unencrypted first version of the sync to an encrypted
 * namespace. The server has seen the old secret, so nothing may be derived from
 * it: the first device creates a new root, the others have to be paired again.
 *
 * Order matters. The merged data is uploaded encrypted first; only then is the
 * plain object replaced by a marker without data. `If-Match` makes sure that no
 * change another device pushed in between is lost, and the new id in the marker
 * lets an interrupted move finish instead of mistaking its own marker for the
 * one of another device.
 */

interface MovedMarker {
  app: "hausverwaltung";
  moved: true;
  to: string;
}

const MAX_ATTEMPTS = 3;

export type MigrationResult =
  | { status: "migrated"; id: string; etag: string | null; signature: string | null }
  | { status: "moved-elsewhere" }
  | { status: "aborted" };

function readMarker(content: string): MovedMarker | null {
  try {
    const parsed = JSON.parse(content) as Partial<MovedMarker> | null;
    return parsed?.moved === true ? (parsed as MovedMarker) : null;
  } catch {
    return null;
  }
}

export async function migrateLegacy(isStale: () => boolean): Promise<MigrationResult> {
  const pendingId = await getPendingId();

  for (let attempt = 1; ; attempt++) {
    const remote = await downloadLegacyFile();
    if (isStale()) return { status: "aborted" };

    const marker = remote && readMarker(remote.content);
    if (marker) {
      if (marker.to !== pendingId) return { status: "moved-elsewhere" };
      const { id } = await activatePending();
      return { status: "migrated", id, etag: null, signature: null };
    }

    if (remote) {
      const merged = mergeSnapshots(await buildLocalSnapshot(), parseSnapshot(remote.content));
      if (isStale()) return { status: "aborted" };
      await withoutWriteEvents(() => applySnapshot(merged));
    }

    const snapshot = await buildLocalSnapshot();
    const etag = await uploadPendingFile(JSON.stringify(snapshot));
    if (isStale()) return { status: "aborted" };

    const newMarker: MovedMarker = { app: "hausverwaltung", moved: true, to: pendingId };
    try {
      await replaceLegacyFile(JSON.stringify(newMarker), remote?.etag);
    } catch (err) {
      if (err instanceof EtagConflictError && attempt < MAX_ATTEMPTS) continue;
      throw err;
    }
    if (isStale()) return { status: "aborted" };

    const { id } = await activatePending();
    return { status: "migrated", id, etag, signature: snapshotSignature(snapshot) };
  }
}
