import { beforeEach, describe, expect, it } from "vitest";
import { exportDatabase, importDatabase } from "./export-import";
import { db } from "./index";

beforeEach(async () => {
  for (const t of db.tables) await t.clear();
});

const backup = (data: Record<string, unknown[]>, version = "2.0") =>
  JSON.stringify({ app: "hausverwaltung", version, exported: "", data });

describe("importDatabase", () => {
  it("lässt den Bestand stehen, wenn ein Record des Backups nicht speicherbar ist", async () => {
    await db.properties.add({ name: "Bestand", address: "", units: 1 });
    await db.payments.add({
      occupancyId: 1,
      month: "2026-01",
      amountCold: 500,
      amountUtilities: 100,
      method: "transfer",
    });
    const payment = { occupancyId: 9, month: "2020-01", amountCold: 1, amountUtilities: 0 };

    // Zwei Zahlungen für denselben Monat verletzen den Unique-Index, ein
    // Setting ohne `key` hat keinen Primärschlüssel.
    const broken: Record<string, unknown[]>[] = [
      {
        payments: [
          { id: 1, ...payment },
          { id: 2, ...payment },
        ],
      },
      { settings: [{ value: "ohne key" }] },
    ];
    for (const data of broken) {
      await expect(
        importDatabase(backup({ properties: [{ id: 1, name: "Backup" }], ...data }, "1.0")),
      ).rejects.toThrow(/Data provided|constraint/i);
      expect((await db.properties.toArray()).map((p) => p.name)).toEqual(["Bestand"]);
      expect(await db.payments.count()).toBe(1);
    }
  });

  it("ersetzt den Bestand durch einen Export (Roundtrip)", async () => {
    await db.properties.add({ name: "Haus A", address: "Weg 1", units: 3 });
    await db.settings.put({ key: "messdienstName", value: "Techem" });
    const json = await exportDatabase();
    await db.properties.add({ name: "Später", address: "", units: 1 });
    await db.tombstones.put({ syncId: "x", tableName: "units", deletedAt: 1 });

    await importDatabase(json);

    expect((await db.properties.toArray()).map((p) => p.name)).toEqual(["Haus A"]);
    expect((await db.settings.get("messdienstName"))?.value).toBe("Techem");
    expect(await db.tombstones.count()).toBe(0);
  });
});
