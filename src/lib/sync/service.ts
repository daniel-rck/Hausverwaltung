import { db, onLocalWrite, withoutWriteEvents } from "../db";
import { dropSeedSettings, dropUnusedSeedTypes } from "../db/seed";
import {
  claimPairing,
  createPairing,
  disable,
  downloadSyncFile,
  EtagConflictError,
  enableAsOwner,
  getSyncId,
  hasLegacySecret,
  isEnabled,
  type PairingTicket,
  uploadSyncFile,
} from "./cf-client";
import { mergeSnapshots, snapshotSignature } from "./merge";
import { migrateLegacy } from "./migrate-legacy";
import { applySnapshot, buildLocalSnapshot, parseSnapshot, type SyncSnapshot } from "./snapshot";

export type SyncStatus = "disconnected" | "connecting" | "syncing" | "idle" | "error" | "offline";

export interface SyncState {
  status: SyncStatus;
  syncId: string | null;
  lastSyncedAt: number | null;
  lastError: string | null;
  autoSync: boolean;
  /**
   * Another device moved the sync to an encrypted namespace; this one only gets
   * in again with a pairing code. Local data is kept and merged on pairing.
   */
  needsPairing: boolean;
}

type Listener = (state: SyncState) => void;

const DEBOUNCE_WRITE_MS = 2_000;
const MAX_RETRY_MS = 5 * 60_000;
const LS_ETAG_KEY = "hv-sync-etag";
const LS_LAST_SYNC_KEY = "hv-sync-last";
const LS_SIGNATURE_KEY = "hv-sync-sig";
const LS_AUTO_KEY = "hv-sync-auto";
const LS_NEEDS_PAIRING_KEY = "hv-sync-needs-pairing";
// Tombstones, die älter als das TTL sind, werden nach erfolgreichem Push
// gelöscht — sie haben ihren Zweck erfüllt und blähen sonst den Snapshot.
const TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 Tage

class SyncService {
  private state: SyncState = {
    status: "disconnected",
    syncId: null,
    lastSyncedAt: null,
    lastError: null,
    autoSync: true,
    needsPairing: false,
  };
  private listeners = new Set<Listener>();
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private isRunning = false;
  private dirty = false;
  /** Fehlgeschlagene Runden in Folge; streckt den Abstand der Wiederholungen. */
  private failures = 0;
  private applying: Promise<void> | null = null;
  private initialized = false;
  // Monoton steigender Counter; wird in `disconnect()` inkrementiert.
  // Ein laufender `runSync()` snapshot-t den Wert beim Start und checkt
  // ihn vor jedem setState/Schedule, um Tail-Updates nach einem Disconnect
  // zu unterdrücken (sonst überschreiben sie den 'disconnected'-State).
  private runEpoch = 0;

  getState(): SyncState {
    return this.state;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  /**
   * Wird beim App-Start einmal aufgerufen. Lädt den Sync-Zustand aus
   * localStorage, prüft auf bestehende Sync-Aktivierung und löst die
   * initiale Sync-Runde aus (Pull + Merge + ggf. Push).
   */
  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    const storedAuto = localStorage.getItem(LS_AUTO_KEY);
    this.state.autoSync = storedAuto !== "false";
    const storedLast = Number(localStorage.getItem(LS_LAST_SYNC_KEY) ?? 0);
    this.state.lastSyncedAt = Number.isFinite(storedLast) && storedLast > 0 ? storedLast : null;

    if (!isEnabled()) {
      this.setState({
        status: "disconnected",
        needsPairing: localStorage.getItem(LS_NEEDS_PAIRING_KEY) === "true",
      });
      return;
    }

    this.setState({
      status: "idle",
      syncId: getSyncId(),
    });
    this.hookDbWrites();
    // Initiale Sync-Runde nach App-Start: Remote-Stand einholen.
    void this.runSync();
  }

  async connect(): Promise<void> {
    this.setState({ status: "connecting", lastError: null });
    try {
      const { id } = await enableAsOwner();
      localStorage.removeItem(LS_NEEDS_PAIRING_KEY);
      this.setState({
        needsPairing: false,
        status: "idle",
        syncId: id,
        lastError: null,
      });
      await dropSeedSettings();
      this.hookDbWrites();
      await this.runSync();
    } catch (err) {
      this.setState({
        status: "error",
        lastError: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    // Epoch erhöhen, damit ein evtl. laufender `runSync()` seine
    // Tail-setState-Calls überspringt und den 'disconnected'-State
    // nicht überschreibt.
    this.runEpoch++;
    this.clearTimers();
    if (this.writeUnsubscribe) {
      this.writeUnsubscribe();
      this.writeUnsubscribe = null;
    }
    this.dirty = false;
    this.failures = 0;
    disable();
    localStorage.removeItem(LS_ETAG_KEY);
    localStorage.removeItem(LS_SIGNATURE_KEY);
    localStorage.removeItem(LS_LAST_SYNC_KEY);
    localStorage.removeItem(LS_NEEDS_PAIRING_KEY);
    this.setState({
      status: "disconnected",
      needsPairing: false,
      syncId: null,
      lastSyncedAt: null,
      lastError: null,
    });
    // Ein Import folgt direkt auf das Trennen: Schreibt gerade noch eine
    // Sync-Runde in die DB, muss sie vorher fertig sein.
    await this.applying?.catch(() => {});
  }

  async createPairing(): Promise<PairingTicket> {
    return createPairing();
  }

  async claimPairing(code: string): Promise<void> {
    this.setState({ status: "connecting", lastError: null });
    try {
      const { id } = await claimPairing(code);
      // Bestehender ETag/Signature/lastSyncedAt gehört zu einem anderen
      // Namespace — verwerfen, damit das erste Sync den Remote-Stand korrekt
      // einholt und die UI keinen veralteten Sync-Zeitstempel anzeigt.
      localStorage.removeItem(LS_ETAG_KEY);
      localStorage.removeItem(LS_SIGNATURE_KEY);
      localStorage.removeItem(LS_LAST_SYNC_KEY);
      localStorage.removeItem(LS_NEEDS_PAIRING_KEY);
      this.setState({
        status: "idle",
        needsPairing: false,
        syncId: id,
        lastSyncedAt: null,
        lastError: null,
      });
      await dropSeedSettings();
      await dropUnusedSeedTypes();
      this.hookDbWrites();
      await this.runSync();
    } catch (err) {
      this.setState({
        status: "error",
        lastError: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  setAutoSync(enabled: boolean): void {
    this.setState({ autoSync: enabled });
    localStorage.setItem(LS_AUTO_KEY, String(enabled));
    if (!enabled) {
      this.clearTimers();
    }
  }

  /**
   * Manuell ausgelöster Sync (z.B. "Jetzt synchronisieren"-Button).
   */
  async syncNow(): Promise<void> {
    await this.runSync();
  }

  /**
   * Hauptalgorithmus: Download → Merge → Apply → Upload (wenn nötig).
   * Idempotent und serialisiert (parallele Aufrufe warten).
   */
  private async runSync(): Promise<void> {
    if (this.isRunning) return;
    if (this.state.status === "disconnected") return;
    if (!navigator.onLine) {
      this.setState({ status: "offline" });
      return;
    }

    this.isRunning = true;
    const myEpoch = this.runEpoch;
    // wasDirty fängt Writes vor dem Sync-Start auf — sonst würden sie
    // verloren gehen, wenn snapshotSignature() sich rein zufällig nicht
    // ändert (z.B. Write im selben ms wie das bisherige max(updatedAt)).
    // Dirty-Flag selbst zurücksetzen, damit Writes WÄHREND des Syncs es
    // wieder auf true setzen und im finally eine Folge-Runde geschedult
    // wird.
    const wasDirty = this.dirty;
    this.dirty = false;
    this.setState({ status: "syncing", lastError: null });

    const isStale = (): boolean => myEpoch !== this.runEpoch;

    try {
      if (hasLegacySecret()) {
        const migrated = await this.migrate(isStale);
        if (!migrated) return;
      }
      await this.syncOnce(wasDirty, isStale);
      if (isStale()) return;
      this.failures = 0;
      this.setState({
        status: "idle",
        lastSyncedAt: Date.now(),
      });
      localStorage.setItem(LS_LAST_SYNC_KEY, String(this.state.lastSyncedAt));
    } catch (err) {
      if (isStale()) return;
      if (err instanceof EtagConflictError && !hasLegacySecret()) {
        // Noch einen Versuch: Remote hat sich geändert
        try {
          await this.syncOnce(wasDirty, isStale);
          if (isStale()) return;
          this.failures = 0;
          this.setState({
            status: "idle",
            lastSyncedAt: Date.now(),
          });
          localStorage.setItem(LS_LAST_SYNC_KEY, String(this.state.lastSyncedAt));
        } catch (retryErr) {
          if (isStale()) return;
          this.dirty = true;
          this.failures++;
          this.setState({
            status: "error",
            lastError: retryErr instanceof Error ? retryErr.message : String(retryErr),
          });
        }
      } else {
        this.dirty = true;
        this.failures++;
        const isNetwork = err instanceof TypeError && /fetch|network/i.test(err.message);
        this.setState({
          status: isNetwork ? "offline" : "error",
          lastError: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      this.isRunning = false;
      // Wenn während des Syncs lokal geschrieben wurde, setzt der Hook
      // dirty wieder auf true — dann brauchen wir noch eine Runde.
      // Nach Disconnect (epoch mismatch) nichts mehr scheduln.
      if (!isStale() && this.dirty && this.state.autoSync && this.state.syncId !== null) {
        // Ein dauerhafter Fehler (Datei zu groß, Zugriff verweigert) darf nicht
        // im 2-Sekunden-Takt gegen den Worker laufen.
        this.scheduleDebouncedPush(Math.min(DEBOUNCE_WRITE_MS * 2 ** this.failures, MAX_RETRY_MS));
      }
    }
  }

  /** Returns false when the sync round must not go on with this device. */
  private async migrate(isStale: () => boolean): Promise<boolean> {
    const result = await migrateLegacy(isStale);
    if (result.status === "aborted" || isStale()) return false;
    if (result.status === "moved-elsewhere") {
      await this.disconnect();
      localStorage.setItem(LS_NEEDS_PAIRING_KEY, "true");
      this.setState({ needsPairing: true });
      return false;
    }
    // ETag and signature belonged to the legacy namespace.
    if (result.etag && result.signature) {
      localStorage.setItem(LS_ETAG_KEY, result.etag);
      localStorage.setItem(LS_SIGNATURE_KEY, result.signature);
    } else {
      localStorage.removeItem(LS_ETAG_KEY);
      localStorage.removeItem(LS_SIGNATURE_KEY);
    }
    this.setState({ syncId: result.id });
    return true;
  }

  private async syncOnce(wasDirty: boolean, isStale: () => boolean): Promise<void> {
    const prevEtag = localStorage.getItem(LS_ETAG_KEY) ?? undefined;
    const remote = await downloadSyncFile(prevEtag);
    if (isStale()) return;

    const localSnapshot = await buildLocalSnapshot();

    let mergedFromRemote = false;
    let merged: SyncSnapshot = localSnapshot;
    let remoteEtag = prevEtag;

    if (remote === null) {
      // Keine Remote-Datei — nur pushen, keine Merge nötig. Ein alter ETag passt
      // auf kein Objekt mehr; mit If-Match endete jeder Upload in 412.
      remoteEtag = undefined;
    } else if (remote === "not-modified") {
      // Remote unverändert — nur lokalen Dirty-Zustand pushen, wenn nötig
    } else {
      remoteEtag = remote.etag;
      const remoteSnap = parseSnapshot(remote.content);
      if (isStale()) return;
      merged = mergeSnapshots(localSnapshot, remoteSnap);
      mergedFromRemote = true;
    }

    if (mergedFromRemote) {
      this.applying = withoutWriteEvents(() => applySnapshot(merged));
      try {
        await this.applying;
      } finally {
        this.applying = null;
      }
      if (isStale()) return;
    }

    // Nach Apply neu bauen, damit lokale IDs konsistent sind
    const finalSnap = mergedFromRemote ? await buildLocalSnapshot() : localSnapshot;
    if (isStale()) return;
    finalSnap.exportedAt = Date.now();

    const newSig = snapshotSignature(finalSnap);
    const prevSig = localStorage.getItem(LS_SIGNATURE_KEY);
    const needsPush =
      wasDirty || this.dirty || mergedFromRemote || remote === null || newSig !== prevSig;

    if (needsPush) {
      const newEtag = await uploadSyncFile(JSON.stringify(finalSnap), remoteEtag);
      // Während des Uploads getrennt: ETag und Bestand gehören nicht mehr dazu.
      if (isStale()) return;
      localStorage.setItem(LS_ETAG_KEY, newEtag);
      localStorage.setItem(LS_SIGNATURE_KEY, newSig);
      await this.cleanupOldTombstones();
    } else if (remote && remote !== "not-modified") {
      localStorage.setItem(LS_ETAG_KEY, remote.etag);
    }
  }

  private async cleanupOldTombstones(): Promise<void> {
    const cutoff = Date.now() - TOMBSTONE_TTL_MS;
    try {
      await withoutWriteEvents(async () => {
        await db.tombstones.where("deletedAt").below(cutoff).delete();
      });
    } catch {
      // Cleanup ist best-effort, bei Fehler nicht stören
    }
  }

  private writeUnsubscribe: (() => void) | null = null;

  /**
   * Registriert sich auf Dexie-Writes, damit lokale Änderungen ein verzögertes
   * Push auslösen, ohne jeden Tastendruck sofort hochzuladen.
   */
  private hookDbWrites(): void {
    if (this.writeUnsubscribe) return;
    this.writeUnsubscribe = onLocalWrite(() => {
      this.dirty = true;
      this.scheduleDebouncedPush();
    });
  }

  private scheduleDebouncedPush(delay = DEBOUNCE_WRITE_MS): void {
    if (!this.state.autoSync) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      void this.runSync();
    }, delay);
  }

  private clearTimers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  private setState(patch: Partial<SyncState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }
}

export const syncService = new SyncService();

// Online-Event als zusätzlicher Trigger: pending Pushes nach einer
// Offline-Phase nachholen, sobald die Verbindung wieder steht.
if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    if (syncService.getState().status !== "disconnected") {
      void syncService.syncNow();
    }
  });
}
