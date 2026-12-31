import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./index";
import { dropSeedSettings, dropUnusedSeedTypes, seedDatabase } from "./seed";

async function wipe() {
  for (const t of db.tables) await t.clear();
}

beforeEach(wipe);

describe("seedDatabase — Messdienst-Kostenarten", () => {
  it("frische DB: getrennte Messdienst-Typen statt Sammelposten", async () => {
    await seedDatabase();
    const names = (await db.costTypes.toArray()).map((ct) => ct.name);
    expect(names).toContain("Heizung (Messdienst)");
    expect(names).toContain("Warmwasser (Messdienst)");
    expect(names).toContain("Kaltwasser (Messdienst)");
    expect(names).not.toContain("Heizung/Warmwasser");
  });

  it("Bestands-DB: fehlende Messdienst-Typen werden angehängt, Sammelposten bleibt", async () => {
    await db.costTypes.bulkAdd([
      { name: "Grundsteuer", distribution: "area", category: "tax", sortOrder: 1 },
      { name: "Heizung/Warmwasser", distribution: "messdienst", category: "heating", sortOrder: 4 },
      { name: "Sonstige", distribution: "units", category: "misc", sortOrder: 18 },
    ]);
    await seedDatabase();

    const all = await db.costTypes.toArray();
    const lump = all.find((ct) => ct.name === "Heizung/Warmwasser");
    expect(lump).toBeDefined();
    expect(lump?.sortOrder).toBe(4);

    const added = all.filter((ct) => ct.name.includes("(Messdienst)"));
    expect(added.map((ct) => ct.name).sort()).toEqual([
      "Heizung (Messdienst)",
      "Kaltwasser (Messdienst)",
      "Warmwasser (Messdienst)",
    ]);
    // angehängt hinter dem bisherigen Maximum, keine Umnummerierung
    for (const ct of added) expect(ct.sortOrder).toBeGreaterThan(18);
    expect(added.every((ct) => ct.distribution === "messdienst")).toBe(true);
  });

  it("ist idempotent: zweifacher Seed erzeugt keine Duplikate", async () => {
    await seedDatabase();
    const countAfterFirst = await db.costTypes.count();
    await seedDatabase();
    expect(await db.costTypes.count()).toBe(countAfterFirst);
  });
});

describe("Vorgaben vor dem ersten Sync", () => {
  it("entfernt nur unveränderte Vorgabe-Einstellungen", async () => {
    await seedDatabase();
    await db.settings.put({ key: "messdienstName", value: "Techem" });
    await dropSeedSettings();
    expect((await db.settings.toArray()).map((s) => s.key)).toEqual(["messdienstName"]);
  });

  it("behält Kostenarten und Zählertypen, an denen Daten hängen", async () => {
    await seedDatabase();
    const costType = (await db.costTypes.toArray()).find((c) => c.name === "Wasser");
    const meterType = (await db.meterTypes.toArray()).find((m) => m.name === "Strom");
    await db.costs.add({
      propertyId: 1,
      year: 2025,
      costTypeId: costType?.id ?? 0,
      totalAmount: 100,
    });
    await db.meters.add({ unitId: 1, meterTypeId: meterType?.id ?? 0, serialNumber: "1" });
    await dropUnusedSeedTypes();
    expect((await db.costTypes.toArray()).map((c) => c.name)).toEqual(["Wasser"]);
    expect((await db.meterTypes.toArray()).map((m) => m.name)).toEqual(["Strom"]);
  });

  it("behält unbenutzte, aber umgestellte Kostenarten und Zählertypen", async () => {
    await db.costTypes.add({
      name: "Wasser",
      distribution: "area",
      category: "water",
      sortOrder: 2,
    });
    await db.meterTypes.add({ name: "Strom", unit: "MWh", category: "energy" });
    await dropUnusedSeedTypes();
    expect(await db.costTypes.count()).toBe(1);
    expect(await db.meterTypes.count()).toBe(1);
  });
});
