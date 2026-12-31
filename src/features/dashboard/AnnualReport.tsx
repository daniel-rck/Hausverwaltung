import { useId, useMemo, useState } from "react";
import { db, useLiveQuery } from "../../lib/db";
import { isMaintenanceForProperty } from "../../lib/db/queries";
import type { FinancingData } from "../../lib/db/schema";
import { Card } from "../../lib/ui/shared/Card";
import { EmptyState } from "../../lib/ui/shared/EmptyState";
import { Button, Select, Skeleton } from "../../lib/ui/ui";
import { BarChart3, Printer } from "../../lib/ui/ui/icons";
import { lastDueMonth } from "../../lib/utils/dates";
import { formatEuro, formatPercent } from "../../lib/utils/format";
import { buildRentLookup, outstandingAmount } from "../../lib/utils/rent";
import { buildYearOptions } from "../../lib/utils/years";

type AnnualReportProps = {
  propertyId: number;
};

export function AnnualReport({ propertyId }: AnnualReportProps) {
  // oxlint-disable-next-line react/purity -- the current year is read per render on purpose so it rolls over at New Year
  const currentYear = new Date().getFullYear();
  const [year, setYear] = useState(currentYear);
  const yearId = useId();

  const data = useLiveQuery(async () => {
    const units = await db.units.where("propertyId").equals(propertyId).toArray();

    const unitIds = units.flatMap((u) => (u.id === undefined ? [] : [u.id]));
    if (unitIds.length === 0) return null;

    const totalUnits = units.length;

    // Occupancies for this property
    const allOccupancies = await db.occupancies.toArray();
    const occupancies = allOccupancies.filter((o) => unitIds.includes(o.unitId));

    const yearStart = `${year}-01`;
    const yearEnd = `${year}-12`;

    // Active occupancies during the year
    const relevantOccs = occupancies.filter(
      (o) => o.from <= yearEnd && (o.to === null || o.to >= yearStart),
    );

    // --- Einnahmen (from payments) ---
    const allPayments = await db.payments.toArray();
    const occIds = new Set(occupancies.map((o) => o.id));
    const yearPayments = allPayments.filter(
      (p) => p.month.startsWith(`${year}-`) && occIds.has(p.occupancyId),
    );

    const totalColdReceived = yearPayments.reduce((s, p) => s + p.amountCold, 0);
    const totalUtilitiesReceived = yearPayments.reduce((s, p) => s + p.amountUtilities, 0);
    const totalEinnahmen = totalColdReceived + totalUtilitiesReceived;

    // --- Ausgaben ---
    // Costs from cost table
    const allCosts = await db.costs.where("propertyId").equals(propertyId).toArray();
    const yearCosts = allCosts.filter((c) => c.year === year);
    const totalNebenkosten = yearCosts.reduce((s, c) => s + c.totalAmount, 0);

    // Maintenance costs
    const allMaintenance = await db.maintenanceItems.toArray();
    const yearMaintenance = allMaintenance.filter(
      (m) => m.date.startsWith(`${year}`) && isMaintenanceForProperty(m, propertyId, unitIds),
    );
    const totalInstandhaltung = yearMaintenance.reduce((s, m) => s + m.cost, 0);

    // Financing: Schuldzinsen + AfA
    const financingSetting = await db.settings.get(`financing_${propertyId}`);
    const financing = (financingSetting?.value as FinancingData) ?? null;

    const schuldzinsen = financing ? (financing.kreditbetrag * financing.zinssatz) / 100 : 0;
    const afa =
      financing && financing.afaSatz > 0 ? (financing.kaufpreis * financing.afaSatz) / 100 : 0;

    const totalAusgaben = totalNebenkosten + totalInstandhaltung + schuldzinsen + afa;

    // --- Ergebnis ---
    const ergebnis = totalEinnahmen - totalAusgaben;

    // --- Leerstand ---
    // For each month of the year, count how many units are vacant
    let vacantMonths = 0;
    const totalMonths = totalUnits * 12;

    for (let m = 1; m <= 12; m++) {
      const month = `${year}-${String(m).padStart(2, "0")}`;
      const occupiedUnitIds = new Set(
        relevantOccs
          .filter((o) => o.from <= month && (o.to === null || o.to >= month))
          .map((o) => o.unitId),
      );
      vacantMonths += totalUnits - occupiedUnitIds.size;
    }

    // --- Offene Posten ---
    // For each active occupancy+month, check if payment is missing/partial
    const paymentMap = new Map<string, number>();
    for (const p of yearPayments) {
      const key = `${p.occupancyId}-${p.month}`;
      paymentMap.set(key, (paymentMap.get(key) ?? 0) + p.amountCold + p.amountUtilities);
    }

    let openCount = 0;
    let openSum = 0;

    // Nur bereits fällige Monate (laufender Monat erst ab dem 4.).
    const dueUntil = lastDueMonth();
    const currentMonth = dueUntil < yearEnd ? dueUntil : yearEnd;
    const rentAt = buildRentLookup(await db.rentChanges.toArray());

    for (const occ of relevantOccs) {
      for (let m = 1; m <= 12; m++) {
        const month = `${year}-${String(m).padStart(2, "0")}`;
        if (month > currentMonth) break;
        if (month < occ.from) continue;
        if (occ.to !== null && month > occ.to) continue;

        const expected = rentAt(occ, month) + occ.rentUtilities;
        const received = paymentMap.get(`${occ.id}-${month}`) ?? 0;
        const difference = outstandingAmount(expected, received);
        if (difference > 0) {
          openCount++;
          openSum += difference;
        }
      }
    }

    // --- Rendite ---
    const kaufpreis = financing?.kaufpreis ?? 0;
    const bruttomietrendite = kaufpreis > 0 ? totalColdReceived / kaufpreis : null;

    return {
      totalColdReceived,
      totalUtilitiesReceived,
      totalEinnahmen,
      totalNebenkosten,
      totalInstandhaltung,
      schuldzinsen,
      afa,
      totalAusgaben,
      ergebnis,
      vacantMonths,
      totalMonths,
      openCount,
      openSum,
      bruttomietrendite,
      hasFinancing: financing !== null,
    };
  }, [propertyId, year]);

  const yearOptions = useMemo(() => buildYearOptions({ currentYear }), [currentYear]);

  if (data === undefined) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {["einnahmen", "ausgaben", "ergebnis", "leerstand"].map((k) => (
            <Skeleton key={k} height="4.5rem" />
          ))}
        </div>
        <Skeleton height="20rem" />
      </div>
    );
  }

  if (data === null) {
    return (
      <Card>
        <EmptyState
          icon={<BarChart3 size={24} strokeWidth={1.75} />}
          title="Keine Einheiten vorhanden"
          description="Legen Sie zuerst Wohneinheiten an, um den Jahresabschluss zu sehen."
        />
      </Card>
    );
  }

  const ergebnisPositive = data.ergebnis >= 0;
  const vacancyRate = data.totalMonths > 0 ? data.vacantMonths / data.totalMonths : 0;

  return (
    <div className="space-y-4">
      {/* Year selector + print button */}
      <div className="no-print flex items-center justify-between">
        <div className="flex items-center gap-2">
          <label htmlFor={yearId} className="text-sm font-medium text-fg-muted">
            Jahr:
          </label>
          <Select
            id={yearId}
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            className="w-auto"
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </Select>
        </div>
        <Button variant="secondary" leftIcon={<Printer size={14} />} onClick={() => window.print()}>
          Drucken
        </Button>
      </div>

      {/* Key numbers */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Card>
          <div className="text-center">
            <p className="text-xs text-fg-muted mb-1">Einnahmen</p>
            <p className="text-xl font-semibold font-mono font-tabular text-success-fg">
              {formatEuro(data.totalEinnahmen)}
            </p>
          </div>
        </Card>
        <Card>
          <div className="text-center">
            <p className="text-xs text-fg-muted mb-1">Ausgaben</p>
            <p className="text-xl font-semibold font-mono font-tabular text-danger-fg">
              {formatEuro(data.totalAusgaben)}
            </p>
          </div>
        </Card>
        <Card>
          <div className="text-center">
            <p className="text-xs text-fg-muted mb-1">Ergebnis</p>
            <p
              className={`text-xl font-bold font-mono font-tabular ${
                ergebnisPositive ? "text-success-fg" : "text-danger-fg"
              }`}
            >
              {formatEuro(data.ergebnis)}
            </p>
          </div>
        </Card>
        <Card>
          <div className="text-center">
            <p className="text-xs text-fg-muted mb-1">Leerstand</p>
            <p
              className={`text-xl font-semibold font-mono font-tabular ${
                data.vacantMonths > 0 ? "text-warning-fg" : "text-fg-subtle"
              }`}
            >
              {data.vacantMonths} / {data.totalMonths} Mon.
            </p>
          </div>
        </Card>
      </div>

      {/* Detailed table */}
      <Card title={`Jahresabschluss ${year}`}>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            {/* Einnahmen section */}
            <thead>
              <tr className="border-b-2 border-border">
                <th colSpan={2} className="py-2 px-3 text-left font-semibold text-fg">
                  Einnahmen
                </th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-border">
                <td className="py-2 px-3 text-fg-muted">Kaltmiete (erhalten)</td>
                <td className="py-2 px-3 text-right font-mono text-fg">
                  {formatEuro(data.totalColdReceived)}
                </td>
              </tr>
              <tr className="border-b border-border">
                <td className="py-2 px-3 text-fg-muted">Nebenkostenvorauszahlungen (erhalten)</td>
                <td className="py-2 px-3 text-right font-mono text-fg">
                  {formatEuro(data.totalUtilitiesReceived)}
                </td>
              </tr>
              <tr className="border-b-2 border-border font-semibold">
                <td className="py-2 px-3 text-fg">Summe Einnahmen</td>
                <td className="py-2 px-3 text-right font-mono text-success-fg">
                  {formatEuro(data.totalEinnahmen)}
                </td>
              </tr>
            </tbody>

            {/* Ausgaben section */}
            <thead>
              <tr className="border-b-2 border-border">
                <th colSpan={2} className="py-2 px-3 text-left font-semibold text-fg pt-4">
                  Ausgaben
                </th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-border">
                <td className="py-2 px-3 text-fg-muted">Nebenkosten / Betriebskosten</td>
                <td className="py-2 px-3 text-right font-mono text-fg">
                  {formatEuro(data.totalNebenkosten)}
                </td>
              </tr>
              <tr className="border-b border-border">
                <td className="py-2 px-3 text-fg-muted">Instandhaltung / Reparaturen</td>
                <td className="py-2 px-3 text-right font-mono text-fg">
                  {formatEuro(data.totalInstandhaltung)}
                </td>
              </tr>
              {data.schuldzinsen > 0 && (
                <tr className="border-b border-border">
                  <td className="py-2 px-3 text-fg-muted">Schuldzinsen</td>
                  <td className="py-2 px-3 text-right font-mono text-fg">
                    {formatEuro(data.schuldzinsen)}
                  </td>
                </tr>
              )}
              {data.afa > 0 && (
                <tr className="border-b border-border">
                  <td className="py-2 px-3 text-fg-muted">Abschreibung (AfA)</td>
                  <td className="py-2 px-3 text-right font-mono text-fg">{formatEuro(data.afa)}</td>
                </tr>
              )}
              <tr className="border-b-2 border-border font-semibold">
                <td className="py-2 px-3 text-fg">Summe Ausgaben</td>
                <td className="py-2 px-3 text-right font-mono text-danger-fg">
                  {formatEuro(data.totalAusgaben)}
                </td>
              </tr>
            </tbody>

            {/* Ergebnis */}
            <tfoot>
              <tr>
                <td className="py-3 px-3 font-bold text-fg text-base">Ergebnis</td>
                <td
                  className={`py-3 px-3 text-right font-mono font-bold text-base ${
                    ergebnisPositive ? "text-success-fg" : "text-danger-fg"
                  }`}
                >
                  {formatEuro(data.ergebnis)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>

        {/* Additional details */}
        <div className="mt-6 grid grid-cols-1 sm:grid-cols-3 gap-4">
          {/* Leerstand */}
          <div className="p-3 bg-surface-sunken rounded-lg">
            <p className="text-xs text-fg-muted mb-1">Leerstand</p>
            <p className="font-semibold font-mono text-fg">
              {data.vacantMonths} von {data.totalMonths} Monaten
            </p>
            <p className="text-xs text-fg-muted mt-0.5">
              Leerstandsquote: {formatPercent(vacancyRate)}
            </p>
          </div>

          {/* Offene Posten */}
          <div className="p-3 bg-surface-sunken rounded-lg">
            <p className="text-xs text-fg-muted mb-1">Offene Posten</p>
            <p
              className={`font-semibold font-mono ${
                data.openCount > 0 ? "text-danger-fg" : "text-fg"
              }`}
            >
              {data.openCount > 0
                ? `${data.openCount} offen (${formatEuro(data.openSum)})`
                : "Keine"}
            </p>
          </div>

          {/* Rendite */}
          <div className="p-3 bg-surface-sunken rounded-lg">
            <p className="text-xs text-fg-muted mb-1">Bruttomietrendite</p>
            <p className="font-semibold font-mono text-fg">
              {data.hasFinancing && data.bruttomietrendite !== null
                ? formatPercent(data.bruttomietrendite)
                : "k. A."}
            </p>
            {!data.hasFinancing && (
              <p className="text-xs text-fg-subtle mt-0.5">Finanzierungsdaten fehlen</p>
            )}
          </div>
        </div>
      </Card>
    </div>
  );
}
