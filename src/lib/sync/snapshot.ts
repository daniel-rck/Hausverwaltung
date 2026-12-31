import type { IDBPTransaction } from "idb";
import { db, SYNCABLE_TABLES } from "../db";
import { getDB } from "../db/db.ts";
import { fireWrite } from "../db/idb";
import type { Tombstone } from "../db/schema";
import { stampForWrite } from "../db/table";
import { FK_MAP, resolveDynamicFkTarget } from "./fk-map";

/**
 * Snapshot-Format für den Sync.
 *
 * Records werden NICHT mit ihren lokalen numerischen `id`s serialisiert —
 * stattdessen wird jeder Record durch seine `syncId` identifiziert, und
 * alle Fremdschlüssel (propertyId, unitId, ...) werden beim Export auf
 * die `syncId` des referenzierten Records umgeschrieben. Beim Import
 * laufen die Übersetzungen rückwärts.
 *
 * Damit kann jedes Gerät seine eigenen lokalen Auto-IDs vergeben,
 * ohne dass Sync kollidiert.
 */
export interface SyncSnapshot {
  version: 1;
  app: "hausverwaltung";
  exportedAt: number;
  /** Pro Tabelle: Records mit FKs in syncId-Form, ohne lokale `id`-Felder. */
  tables: Record<string, Record<string, unknown>[]>;
  tombstones: Tombstone[];
}

type AnyRecord = Record<string, unknown>;

/**
 * Parst und validiert einen Remote-Snapshot. Wirft bei fremdem/korruptem
 * Inhalt eine verständliche Fehlermeldung statt z.B. "x is not iterable"
 * tief im Merge.
 */
export function parseSnapshot(content: string): SyncSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error("Remote-Snapshot ist kein gültiges JSON.");
  }
  const snap = parsed as Partial<SyncSnapshot> | null;
  if (
    snap === null ||
    typeof snap !== "object" ||
    snap.version !== 1 ||
    typeof snap.tables !== "object" ||
    snap.tables === null ||
    Array.isArray(snap.tables) ||
    !Object.values(snap.tables).every((rows) => Array.isArray(rows)) ||
    !Array.isArray(snap.tombstones)
  ) {
    throw new Error("Remote-Snapshot hat ein unbekanntes Format.");
  }
  return snap as SyncSnapshot;
}

/**
 * Export: lokaler DB-Zustand → Snapshot mit syncId-basierten FKs.
 */
export async function buildLocalSnapshot(): Promise<SyncSnapshot> {
  const idToSyncId = await buildIdToSyncIdMap();

  const tables: Record<string, AnyRecord[]> = {};
  for (const tableName of SYNCABLE_TABLES) {
    const rows = (await db.table(tableName).toArray()) as AnyRecord[];
    tables[tableName] = rows.map((row) => translateRowToWire(tableName, row, idToSyncId));
  }

  const tombstones = (await db.tombstones.toArray()) as Tombstone[];

  return {
    version: 1,
    app: "hausverwaltung",
    exportedAt: Date.now(),
    tables,
    tombstones,
  };
}

type ApplyTx = IDBPTransaction<unknown, string[], "readwrite">;

/**
 * Wendet einen Snapshot auf die lokale DB an – löscht vorher NICHT,
 * sondern upserted per `syncId`. Bestehende Records ohne Entsprechung
 * im Snapshot bleiben erhalten (wichtig für Merge-Semantik).
 *
 * Diese Funktion wird ausschließlich vom Merge-Layer aufgerufen,
 * nachdem dort schon ent­schieden wurde, was bleibt.
 *
 * Läuft in EINER echten IndexedDB-Transaktion: Eine Eingabe des Nutzers landet
 * davor (dann sehen die Vergleiche sie) oder danach, nie zwischen Vergleich und
 * Schreiben. Innerhalb darf deshalb nur auf `tx` gewartet werden.
 */
export async function applySnapshot(snapshot: SyncSnapshot): Promise<void> {
  const tx = (await getDB()).transaction([...SYNCABLE_TABLES, "tombstones"], "readwrite");
  try {
    await applyInTx(tx, snapshot);
    await tx.done;
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // Die Transaktion ist schon durch den Fehler selbst beendet.
    }
    await tx.done.catch(() => {});
    throw err;
  }
  fireWrite();
}

async function applyInTx(tx: ApplyTx, snapshot: SyncSnapshot): Promise<void> {
  // Schritt 1: Tombstones anwenden (vor Records, damit wir nichts unnötig einfügen,
  // was gleich wieder gelöscht würde).
  for (const ts of snapshot.tombstones) await putTombstone(tx, ts);

  // Schritt 2: lokale Records gemäß Tombstones löschen.
  // mergeSnapshots filtert Records, die gegen ihren Tombstone verlieren, aus
  // `snapshot.tables` heraus — sie tauchen also in der records-Schleife nie auf.
  // Ohne diesen Schritt würden auf anderen Geräten gelöschte Records lokal
  // ewig bestehen bleiben. Resurrection (Record überlebt den Merge UND hat eine
  // Tombstone) wird übersprungen: derselbe syncId steht dann noch in
  // `snapshot.tables`, der Record gewinnt per LWW und soll erhalten bleiben.
  const survivingSyncIds = new Set<string>();
  for (const rows of Object.values(snapshot.tables)) {
    for (const r of rows) {
      const sid = r.syncId;
      if (typeof sid === "string") survivingSyncIds.add(sid);
    }
  }
  const syncableSet = new Set<string>(SYNCABLE_TABLES);
  for (const ts of snapshot.tombstones) {
    if (survivingSyncIds.has(ts.syncId)) continue;
    if (!syncableSet.has(ts.tableName)) continue;
    const table = tx.objectStore(ts.tableName);
    const existing = await findBySyncId(tx, ts.tableName, ts.syncId);
    if (!existing) continue;
    // Nach dem Merge lokal bearbeitet: der Edit gewinnt per LWW.
    if (updatedAtOf(existing) > ts.deletedAt) continue;
    await table.delete(existing[ts.tableName === "settings" ? "key" : "id"] as IDBValidKey);
  }

  // Schritt 3: pro Tabelle Records upserten + zwischengespeicherte syncId→localId-Map aufbauen
  // Reihenfolge muss respektieren, dass FK-Ziele vor Quellen verarbeitet werden.
  const order = topologicalOrder();
  const syncIdToLocalId = new Map<string, number>();

  // Seed: bereits vorhandene Records
  for (const tableName of SYNCABLE_TABLES) {
    const existing = (await tx.objectStore(tableName).getAll()) as AnyRecord[];
    for (const r of existing) {
      if (typeof r.syncId === "string" && typeof r.id === "number") {
        syncIdToLocalId.set(r.syncId, r.id);
      }
    }
  }

  for (const tableName of order) {
    const remoteRows = snapshot.tables[tableName] ?? [];
    // Settings teilen sich den Primary Key `key` über mehrere syncIds —
    // wenn zwei Geräte unabhängig dasselbe Setting setzen, landen beide
    // im Snapshot, aber put() überschreibt nach Iterationsreihenfolge.
    // ASC nach updatedAt sortieren stellt sicher, dass der höchste Wert
    // zuletzt geschrieben wird (= LWW gewinnt).
    const orderedRows =
      tableName === "settings"
        ? [...remoteRows].sort(
            (a, b) => ((a.updatedAt as number) ?? 0) - ((b.updatedAt as number) ?? 0),
          )
        : remoteRows;

    const table = tx.objectStore(tableName);
    for (const wire of orderedRows) {
      const syncId = wire.syncId as string;
      if (!syncId) continue;

      const localRecord = translateRowFromWire(tableName, wire, syncIdToLocalId);

      if (tableName === "settings") {
        // Settings haben `key` als Primärschlüssel (kein Auto-Inc).
        // `put` upserted nach `key`; falls lokal bereits ein Record mit
        // gleichem `key` existiert, gewinnt der Wert aus dem Snapshot —
        // der Merge-Layer hat den LWW-Sieger schon ermittelt. Ausnahme:
        // Der Nutzer hat seit dem Merge gespeichert.
        const current = (await table.get(localRecord.key as string)) as AnyRecord | undefined;
        if (current && updatedAtOf(current) > updatedAtOf(localRecord)) continue;
        await table.put(stampForWrite(tableName, localRecord));
        continue;
      }

      const existing = await findBySyncId(tx, tableName, syncId);

      if (existing?.id !== undefined) {
        const existingId = existing.id as number;
        // Während Merge und Apply darf weiter bearbeitet werden: ein seither
        // gespeicherter Stand ist neuer als der aus dem Snapshot.
        if (updatedAtOf(existing) > updatedAtOf(localRecord)) continue;
        // Ändert der Record seinen natürlichen Schlüssel auf einen, den lokal
        // schon ein anderer Record belegt, würfe das put am Unique-Index.
        const clash = await findUniqueClash(tx, tableName, localRecord, existingId);
        if (clash && !incomingWins(localRecord, clash)) {
          // Der lokale Record gewinnt: eingehende Version (und ihre lokale
          // Kopie unter existingId) verwerfen.
          await tombstoneLoser(tx, tableName, syncId, localRecord);
          await table.delete(existingId);
          syncIdToLocalId.set(syncId, clash.id as number);
          continue;
        }
        if (clash) {
          await tombstoneLoser(tx, tableName, clash.syncId, clash);
          await table.delete(clash.id as number);
        }
        // Update: lokale ID beibehalten
        (localRecord as { id?: number }).id = existingId;
        await table.put(stampForWrite(tableName, localRecord));
        syncIdToLocalId.set(syncId, existingId);
      } else {
        // Seit dem Merge lokal gelöscht — nicht wieder einfügen.
        const deleted = (await tx.objectStore("tombstones").get(syncId)) as Tombstone | undefined;
        if (deleted && deleted.deletedAt >= updatedAtOf(wire)) continue;
        // Zwei Geräte können offline denselben natürlichen Schlüssel anlegen
        // (z. B. Zahlung für Belegung+Monat). Ein blindes add() würfe dann
        // am Unique-Index — und jeder weitere Sync bräche genauso ab. Statt-
        // dessen LWW auf dem natürlichen Schlüssel, der Verlierer bekommt
        // eine Tombstone, damit er auch remote verschwindet.
        const clash = await findUniqueClash(tx, tableName, localRecord);
        if (clash) {
          if (incomingWins(localRecord, clash)) {
            await tombstoneLoser(tx, tableName, clash.syncId, clash);
            (localRecord as { id?: number }).id = clash.id as number;
            await table.put(stampForWrite(tableName, localRecord));
          } else {
            await tombstoneLoser(tx, tableName, syncId, localRecord);
          }
          syncIdToLocalId.set(syncId, clash.id as number);
          continue;
        }
        // Insert: lokale Auto-ID wird vergeben
        const newId = await table.add(stampForWrite(tableName, localRecord));
        if (typeof newId === "number") {
          syncIdToLocalId.set(syncId, newId);
        }
      }
    }
  }
}

/**
 * Baut eine Lookup-Map: pro Tabelle eine lokale id → syncId.
 * Genutzt, um beim Export FKs zu übersetzen.
 */
async function buildIdToSyncIdMap(): Promise<Record<string, Map<number, string>>> {
  const map: Record<string, Map<number, string>> = {};
  for (const tableName of SYNCABLE_TABLES) {
    const m = new Map<number, string>();
    const rows = (await db.table(tableName).toArray()) as AnyRecord[];
    for (const r of rows) {
      if (typeof r.id === "number" && typeof r.syncId === "string") {
        m.set(r.id, r.syncId);
      }
    }
    map[tableName] = m;
  }
  return map;
}

/**
 * Row → Wire-Format: entfernt `id`, übersetzt FK-Felder von numerischer ID auf syncId.
 */
function translateRowToWire(
  tableName: string,
  row: AnyRecord,
  idToSyncId: Record<string, Map<number, string>>,
): AnyRecord {
  const out: AnyRecord = { ...row };
  delete out.id;

  const fkFields = FK_MAP[tableName] ?? {};
  for (const [field, targetTable] of Object.entries(fkFields)) {
    const val = out[field];
    if (typeof val === "number") {
      const syncId = idToSyncId[targetTable]?.get(val);
      if (syncId) {
        out[`${field}__sync`] = syncId;
      }
      // Lokale numerische ID nie ins Wire-Format leaken — sie ist auf
      // anderen Geräten bedeutungslos und würde dort auf einen falschen
      // Record zeigen. Wenn das Ziel keine syncId hat, lieber FK leer lassen
      // und den nächsten Sync-Durchlauf reparieren.
      delete out[field];
    }
  }

  // Dynamische FKs (z.B. documents.entityId)
  const dynamicTarget = resolveDynamicFkTarget(tableName, row);
  if (dynamicTarget && typeof row.entityId === "number") {
    const syncId = idToSyncId[dynamicTarget]?.get(row.entityId);
    if (syncId) {
      out.entityId__sync = syncId;
    }
    delete out.entityId;
  }

  // Eingebettete FKs: handoverProtocols.meterReadings trägt lokale Meter-IDs
  // innerhalb eines Arrays — FK_MAP deckt nur Top-Level-Felder ab. Readings,
  // deren Zähler keine syncId (mehr) hat, werden verworfen — das entspricht
  // dem Render-Verhalten bei nicht auflösbaren meterIds (Vorschau skippt sie).
  if (tableName === "handoverProtocols" && Array.isArray(row.meterReadings)) {
    const wireReadings: AnyRecord[] = [];
    for (const mr of row.meterReadings as { meterId: number; value: number }[]) {
      const syncId = idToSyncId.meters?.get(mr.meterId);
      if (syncId) {
        wireReadings.push({ meterId__sync: syncId, value: mr.value });
      }
    }
    out.meterReadings = wireReadings;
  }

  return out;
}

/**
 * Wire → lokales Row-Format: übersetzt `__sync`-FK-Felder zurück in numerische IDs.
 * Wenn die referenzierte Quelle (noch) nicht lokal existiert, bleibt das FK-Feld leer
 * und der Record wird trotzdem eingefügt (referenzielle Integrität wird beim nächsten
 * Sync-Durchlauf repariert, sobald auch das Ziel da ist).
 */
function translateRowFromWire(
  tableName: string,
  wire: AnyRecord,
  syncIdToLocalId: Map<string, number>,
): AnyRecord {
  const out: AnyRecord = { ...wire };

  const fkFields = FK_MAP[tableName] ?? {};
  for (const field of Object.keys(fkFields)) {
    const syncKey = `${field}__sync`;
    const syncVal = out[syncKey];
    if (typeof syncVal === "string") {
      const localId = syncIdToLocalId.get(syncVal);
      if (localId !== undefined) {
        out[field] = localId;
      }
      delete out[syncKey];
    }
  }

  // Eingebettete FKs zurückübersetzen (siehe translateRowToWire). Einträge im
  // Legacy-Wire-Format (rohe numerische meterId, vor diesem Fix exportiert)
  // werden verworfen: die Auto-ID des Export-Geräts zeigt lokal typischerweise
  // auf einen falschen Zähler und würde beim nächsten Export als falsche
  // meterId__sync weiterpropagieren.
  if (tableName === "handoverProtocols" && Array.isArray(out.meterReadings)) {
    const localReadings: AnyRecord[] = [];
    for (const mr of out.meterReadings as AnyRecord[]) {
      if (typeof mr.meterId__sync === "string") {
        const localId = syncIdToLocalId.get(mr.meterId__sync);
        if (localId !== undefined) {
          localReadings.push({ meterId: localId, value: mr.value });
        }
      }
    }
    out.meterReadings = localReadings;
  }

  // Dynamische FKs zurückübersetzen
  if (tableName === "documents" && typeof out.entityId__sync === "string") {
    const localId = syncIdToLocalId.get(out.entityId__sync as string);
    if (localId !== undefined) {
      out.entityId = localId;
    }
    delete out.entityId__sync;
  }

  // `id` niemals übernehmen (wird lokal vergeben oder vom Upsert gesetzt)
  delete out.id;

  return out;
}

/**
 * Grobe Reihenfolge, in der Tabellen beim Apply verarbeitet werden,
 * damit FK-Ziele vor ihren Referenzen existieren.
 */
function topologicalOrder(): readonly string[] {
  return [
    "properties",
    "costTypes",
    "meterTypes",
    "units",
    "tenants",
    "meters",
    "occupancies",
    "costs",
    "maintenanceItems",
    "supplierBills",
    "heatingStatements",
    "costShares",
    "prepayments",
    "meterReadings",
    "payments",
    "handoverProtocols",
    "rentChanges",
    "depositEvents",
    "documents",
    "settings",
  ];
}

function updatedAtOf(record: AnyRecord): number {
  return (record.updatedAt as number) ?? 0;
}

/** Unique compound indexes per table (see idb.ts) — natural keys for LWW on clash. */
const UNIQUE_KEYS: Record<string, { index: string; fields: string[] }> = {
  occupancies: { index: "[unitId+from]", fields: ["unitId", "from"] },
  payments: { index: "[occupancyId+month]", fields: ["occupancyId", "month"] },
};

async function findBySyncId(
  tx: ApplyTx,
  tableName: string,
  syncId: string,
): Promise<AnyRecord | undefined> {
  return (await tx.objectStore(tableName).index("syncId").get(syncId)) as AnyRecord | undefined;
}

/** Schreibt eine Tombstone; eine lokal jüngere Löschung behält ihren Zeitpunkt. */
async function putTombstone(tx: ApplyTx, tombstone: Tombstone): Promise<void> {
  const store = tx.objectStore("tombstones");
  const current = (await store.get(tombstone.syncId)) as Tombstone | undefined;
  if (current && current.deletedAt >= tombstone.deletedAt) return;
  await store.put(tombstone);
}

async function findUniqueClash(
  tx: ApplyTx,
  tableName: string,
  record: AnyRecord,
  excludeId?: number,
): Promise<AnyRecord | undefined> {
  const spec = UNIQUE_KEYS[tableName];
  if (!spec) return undefined;
  const key = spec.fields.map((f) => record[f]);
  if (key.some((k) => k === undefined || k === null)) return undefined;
  const rows = (await tx
    .objectStore(tableName)
    .index(spec.index)
    .getAll(key as IDBValidKey)) as AnyRecord[];
  return rows.find((r) => r.id !== excludeId);
}

/**
 * LWW mit deterministischem Tie-Break: höheres `updatedAt` gewinnt, bei
 * Gleichstand der größere `syncId`. So wählen alle Geräte denselben Sieger —
 * sonst hielte bei Gleichstand jedes Gerät seinen lokalen Record und
 * tombstonte den jeweils anderen, und der nächste Merge löschte beide.
 */
function incomingWins(incoming: AnyRecord, local: AnyRecord): boolean {
  const a = updatedAtOf(incoming);
  const b = updatedAtOf(local);
  if (a !== b) return a > b;
  return String(incoming.syncId ?? "") > String(local.syncId ?? "");
}

/**
 * Tombstone für den Kollisions-Verlierer. `mergeSnapshots` unterdrückt einen
 * Record nur bei `deletedAt >= updatedAt` — bei Clock-Skew (Verlierer mit
 * Zeitstempel in der Zukunft) muss die Tombstone daher mindestens dessen
 * `updatedAt` tragen, sonst taucht er beim nächsten Merge wieder auf.
 */
async function tombstoneLoser(
  tx: ApplyTx,
  tableName: string,
  syncId: unknown,
  loser: AnyRecord,
): Promise<void> {
  if (typeof syncId !== "string") return;
  const deletedAt = Math.max(Date.now(), (loser.updatedAt as number) ?? 0);
  await putTombstone(tx, { syncId, tableName, deletedAt });
}
