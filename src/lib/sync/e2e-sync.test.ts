import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db";
import { seedDatabase } from "../db/seed";
import type { SyncState } from "./service";
import { deriveSyncId } from "./sync-crypto";

/**
 * Whole sync against an in-memory stand-in for the Worker that records
 * everything it is sent: what leaves the device, pairing of a second device,
 * and the move from the unencrypted first version.
 */

const LEGACY_SECRET = "legacy-secret-the-server-has-seen";

const objects = new Map<string, { body: Uint8Array<ArrayBuffer>; etag: string }>();
const tickets = new Map<string, string>();
let wire: string[] = [];
let etagCounter = 0;
/** Runs once, right before the next PUT is handled. */
let beforePut: ((id: string) => void) | null = null;

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function toBytes(body: unknown): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof body === "string") return new Uint8Array(new TextEncoder().encode(body));
  return new Uint8Array(body as Uint8Array<ArrayBuffer>);
}

function store(id: string, body: Uint8Array<ArrayBuffer>): string {
  const etag = `"e${++etagCounter}"`;
  objects.set(id, { body, etag });
  return etag;
}

async function fakeServer(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const body = init.body ? await toBytes(init.body) : new Uint8Array(0);
  wire.push(url, ...headers.values(), text(body));

  if (url.endsWith("/pair/create")) {
    const { ticket, ...payload } = JSON.parse(text(body)) as { ticket: string };
    tickets.set(ticket, JSON.stringify(payload));
    return Response.json({ expiresAt: Date.now() + 300_000 });
  }
  if (url.endsWith("/pair/claim")) {
    const { ticket } = JSON.parse(text(body)) as { ticket: string };
    const payload = tickets.get(ticket);
    tickets.delete(ticket);
    return new Response(payload ?? null, { status: payload ? 200 : 404 });
  }

  const id = /objects\/([^/]+)\/data$/.exec(url)?.[1] ?? "";
  const token = headers.get("authorization")?.slice("Bearer ".length) ?? "";
  if ((await deriveSyncId(token)) !== id) return new Response(null, { status: 403 });

  if (init.method === "PUT") {
    const hook = beforePut;
    beforePut = null;
    hook?.(id);
    const ifMatch = headers.get("if-match");
    if (ifMatch && objects.get(id)?.etag !== ifMatch) return new Response(null, { status: 412 });
    return new Response("{}", { headers: { ETag: store(id, body) } });
  }
  const obj = objects.get(id);
  if (!obj) return new Response(null, { status: 404 });
  if (headers.get("if-none-match") === obj.etag) return new Response(null, { status: 304 });
  return new Response(obj.body, { headers: { ETag: obj.etag } });
}

type Service = typeof import("./service").syncService;
let current: Service | null = null;

/** Another device: empty database and storage, fresh service. */
async function newDevice(storage: Record<string, string> = {}): Promise<Service> {
  await current?.disconnect();
  for (const t of db.tables) await t.clear();
  localStorage.clear();
  for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value);
  return restart();
}

/** The same device after the app was closed and opened again. */
async function restart(): Promise<Service> {
  vi.resetModules();
  current = (await import("./service")).syncService;
  return current;
}

async function settled(service: Service, done: (s: SyncState) => boolean): Promise<SyncState> {
  await vi.waitFor(() => {
    const s = service.getState();
    if (!done(s)) throw new Error(`still ${s.status}: ${s.lastError}`);
  });
  return service.getState();
}

function legacySnapshot(name: string, syncId = "p-legacy", updatedAt = 1000): string {
  return JSON.stringify({
    version: 1,
    app: "hausverwaltung",
    exportedAt: 1,
    tables: { properties: [{ syncId, name, address: "", units: 1, updatedAt }] },
    tombstones: [],
  });
}

const propertyNames = async () => (await db.properties.toArray()).map((p) => p.name).toSorted();
const serverText = () => [...objects.values()].map((o) => text(o.body)).join("\n");
const synced = (s: SyncState) => s.status === "idle" && s.lastSyncedAt !== null;

beforeEach(() => {
  objects.clear();
  tickets.clear();
  wire = [];
  beforePut = null;
  vi.stubGlobal("fetch", vi.fn<typeof fakeServer>(fakeServer));
});

afterEach(async () => {
  await current?.disconnect();
  current = null;
  vi.unstubAllGlobals();
});

describe("encrypted sync", () => {
  it("hands data to a paired device without the server seeing data, root or code", async () => {
    const a = await newDevice();
    await db.properties.add({ name: "Haus Geheim", address: "", units: 2 });
    await a.connect();
    const root = localStorage.getItem("hv-sync-root") ?? "";
    expect(root).toHaveLength(52);
    const { code } = await a.createPairing();

    const b = await newDevice();
    await db.properties.add({ name: "Nur auf B", address: "", units: 1 });
    await b.claimPairing(code);

    expect(b.getState().status).toBe("idle");
    expect(await propertyNames()).toEqual(["Haus Geheim", "Nur auf B"]);
    expect(localStorage.getItem("hv-sync-root")).toBe(root);
    const sent = wire.join("\n");
    for (const secret of ["Haus Geheim", "Nur auf B", "properties", root, code]) {
      expect(sent.includes(secret)).toBe(false);
    }
  });

  it("keeps the landlord and one set of cost types when a fresh device pairs", async () => {
    const landlord = { name: "Frau Vermieterin", address: "Weg 1", iban: "DE00", taxId: "" };
    const a = await newDevice();
    await seedDatabase();
    await db.settings.put({ key: "landlord", value: landlord });
    await a.connect();
    const { code } = await a.createPairing();

    const b = await newDevice();
    await seedDatabase(); // opening the dashboard does this
    // An older version stamped the empty defaults with the current time.
    await db.settings.put({
      key: "landlord",
      value: { name: "", address: "", iban: "", taxId: "" },
    });
    await b.claimPairing(code);

    expect((await db.settings.get("landlord"))?.value).toEqual(landlord);
    const names = (await db.costTypes.toArray()).map((c) => c.name);
    expect(names).toHaveLength(new Set(names).size);
    expect(await db.meterTypes.count()).toBe(5);
  });

  it("refuses a plain object the server puts in place and keeps local data", async () => {
    const a = await newDevice();
    await db.properties.add({ name: "Haus A", address: "", units: 2 });
    await a.connect();
    const id = localStorage.getItem("hv-sync-id") ?? "";
    store(id, await toBytes(legacySnapshot("Untergeschoben")));

    await a.syncNow();

    expect(a.getState().status).toBe("error");
    expect(a.getState().lastError).toMatch(/nicht verschlüsselt/);
    expect(await propertyNames()).toEqual(["Haus A"]);
  });
});

describe("move from the unencrypted version", () => {
  let legacyId = "";
  const legacyStorage = () => ({ "hv-sync-secret": LEGACY_SECRET, "hv-sync-id": legacyId });

  beforeEach(async () => {
    legacyId = await deriveSyncId(LEGACY_SECRET);
    store(legacyId, await toBytes(legacySnapshot("Altbestand")));
  });

  it("merges, uploads encrypted and removes the plain data from the server", async () => {
    const a = await newDevice(legacyStorage());
    await db.properties.add({ name: "Noch nicht gepusht", address: "", units: 1 });
    await a.init();
    const state = await settled(a, synced);

    expect(await propertyNames()).toEqual(["Altbestand", "Noch nicht gepusht"]);
    expect(serverText()).not.toContain("Altbestand");
    expect(wire.join("\n")).not.toContain("Altbestand");
    expect(state.syncId).not.toBe(legacyId);
    expect(objects.has(state.syncId ?? "")).toBe(true);
    expect(localStorage.getItem("hv-sync-secret")).toBeNull();
    expect(localStorage.getItem("hv-sync-root-pending")).toBeNull();
  });

  it("asks the second device to pair again, keeps its data and merges it", async () => {
    const a = await newDevice(legacyStorage());
    await a.init();
    await settled(a, synced);
    const { code } = await a.createPairing();

    const b = await newDevice(legacyStorage());
    await db.properties.add({ name: "Offline auf B", address: "", units: 1 });
    await b.init();
    await settled(b, (s) => s.needsPairing);
    expect(b.getState().status).toBe("disconnected");
    expect(await propertyNames()).toEqual(["Offline auf B"]);

    // The notice survives a restart until the device is paired.
    const again = await restart();
    await again.init();
    expect(again.getState().needsPairing).toBe(true);
    await again.claimPairing(code);
    expect(again.getState()).toMatchObject({ status: "idle", needsPairing: false });
    expect(await propertyNames()).toEqual(["Altbestand", "Offline auf B"]);
  });

  it("does not lose a change another device pushes during the move", async () => {
    const a = await newDevice(legacyStorage());
    // The first PUT goes to the new namespace; the old app on another device
    // pushes at that moment, so the marker must hit a 412 and start over.
    const late = await toBytes(legacySnapshot("In letzter Sekunde", "p-late"));
    beforePut = () => store(legacyId, late);
    await a.init();
    await settled(a, synced);

    expect(await propertyNames()).toContain("In letzter Sekunde");
    expect(serverText()).not.toContain("In letzter Sekunde");
  });

  it("finishes an interrupted move instead of asking to pair again", async () => {
    const a = await newDevice(legacyStorage());
    await a.init();
    await settled(a, synced);
    const root = localStorage.getItem("hv-sync-root") ?? "";

    // App closed after the marker was written, before the switch was stored.
    localStorage.removeItem("hv-sync-root");
    localStorage.setItem("hv-sync-root-pending", root);
    localStorage.setItem("hv-sync-secret", LEGACY_SECRET);
    const again = await restart();
    await again.init();
    const state = await settled(
      again,
      (s) => synced(s) && localStorage.getItem("hv-sync-root") !== null,
    );

    expect(state.needsPairing).toBe(false);
    expect(localStorage.getItem("hv-sync-root")).toBe(root);
    expect(await propertyNames()).toEqual(["Altbestand"]);
  });
});
