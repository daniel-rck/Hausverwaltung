import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { db } from "../../lib/db";
import type { Occupancy, Unit } from "../../lib/db/schema";
import { ConfirmProvider, ToastProvider } from "../../lib/ui/ui";
import { DepositManager } from "./DepositManager";
import { DocumentStore } from "./DocumentStore";
import { RentBenchmark } from "./RentBenchmark";
import { RentHistory } from "./RentHistory";

const unit: Unit = { id: 1, propertyId: 1, name: "EG", area: 50 };

async function addOccupancy(patch: Partial<Occupancy> = {}): Promise<Occupancy> {
  const occupancy: Occupancy = {
    unitId: 1,
    tenantId: 1,
    persons: 1,
    from: "2020-01",
    to: null,
    rentCold: 500,
    rentUtilities: 100,
    deposit: 1500,
    depositPaid: true,
    ...patch,
  };
  const id = (await db.occupancies.add(occupancy)) as number;
  return { ...occupancy, id };
}

function show(ui: React.ReactNode) {
  return render(
    <ToastProvider>
      <ConfirmProvider>{ui}</ConfirmProvider>
    </ToastProvider>,
  );
}

beforeEach(async () => {
  for (const t of db.tables) await t.clear();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 5, 15) });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("Miethistorie rechnet mit einer inzwischen wirksamen, im Voraus erfassten Erhöhung", async () => {
  const user = userEvent.setup();
  const occupancy = await addOccupancy();
  // Vor dem März erfasst: `occupancy.rentCold` steht weiter auf 500.
  await db.rentChanges.add({
    occupancyId: occupancy.id ?? 0,
    effectiveDate: "2026-03",
    oldRentCold: 500,
    newRentCold: 550,
    reason: "agreement",
  });
  show(<RentHistory occupancy={occupancy} unit={unit} />);
  await waitFor(() => {
    expect(screen.getByText(/Aktuelle Kaltmiete/).textContent).toContain("550,00");
  });

  await user.click(screen.getByRole("button", { name: /Mieterhöhung erfassen/ }));
  await user.type(screen.getByLabelText(/Wirksam ab/), "2028-01");
  const rent = screen.getByLabelText(/Neue Kaltmiete/);
  await user.clear(rent);
  await user.type(rent, "600");
  await user.click(screen.getByRole("button", { name: "Speichern" }));

  await waitFor(async () => expect(await db.rentChanges.count()).toBe(2));
  const added = (await db.rentChanges.toArray()).find((c) => c.effectiveDate === "2028-01");
  expect(added).toMatchObject({ oldRentCold: 550, newRentCold: 600 });
});

it("Mietspiegel-Vergleich nutzt die geltende Miete", async () => {
  const occupancy = await addOccupancy();
  await db.settings.put({
    key: "mietspiegel_1",
    value: { pricePerSqm: 12, source: "", validUntil: "" },
  });
  await db.rentChanges.add({
    occupancyId: occupancy.id ?? 0,
    effectiveDate: "2026-03",
    oldRentCold: 500,
    newRentCold: 550,
    reason: "agreement",
  });
  show(<RentBenchmark propertyId={1} units={[unit]} occupancies={[occupancy]} />);
  // Tabelle und mobile Kartenliste stehen beide im DOM.
  expect(await screen.findAllByText(/550,00/)).not.toHaveLength(0);
});

it("Kautionsfrist läuft ab dem Ende des letzten Mietmonats", async () => {
  const add = async (occupancy: Occupancy) => {
    await db.depositEvents.add({
      occupancyId: occupancy.id ?? 0,
      date: "2020-01-01",
      type: "payment",
      amount: 1500,
    });
    return occupancy;
  };
  // Auszug Ende Dezember → Frist bis 30.06.2026, am 15.06. noch offen.
  const running = await add(await addOccupancy({ to: "2025-12" }));
  const over = await add(await addOccupancy({ from: "2019-01", to: "2025-11" }));

  const { unmount } = show(<DepositManager occupancy={running} />);
  await screen.findAllByText(/1\.500,00/);
  expect(screen.queryByText(/innerhalb von 6 Monaten/)).toBeNull();
  unmount();

  show(<DepositManager occupancy={over} />);
  expect(await screen.findByText(/bis 30\.05\.2026/)).toBeInTheDocument();
});

it("meldet eine geöffnete PDF nicht als blockiertes Pop-up", async () => {
  const user = userEvent.setup();
  // Wie im Browser: mit "noopener" liefert window.open auch bei Erfolg null.
  const open = vi.fn<typeof window.open>((_url, _target, features) =>
    features?.includes("noopener") ? null : ({ opener: window } as unknown as Window),
  );
  vi.stubGlobal("open", open);
  URL.createObjectURL = () => "blob:test";
  URL.revokeObjectURL = () => {};
  await db.documents.add({
    entityType: "unit",
    entityId: 1,
    name: "vertrag.pdf",
    mimeType: "application/pdf",
    size: 3,
    data: "data:application/pdf;base64,AAAA",
    uploadedAt: "2026-01-01T00:00:00.000Z",
  });
  show(<DocumentStore entityType="unit" entityId={1} />);
  await user.click(await screen.findByRole("button", { name: "vertrag.pdf" }));
  expect(open).toHaveBeenCalled();
  expect(screen.queryByText(/Pop-up wurde blockiert/)).toBeNull();
  expect(open.mock.results[0]?.value).toMatchObject({ opener: null });
});
