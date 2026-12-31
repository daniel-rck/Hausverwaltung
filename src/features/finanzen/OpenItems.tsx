import { useMemo } from "react";
import { db, useLiveQuery } from "../../lib/db";
import type { Occupancy, Payment, Tenant, Unit } from "../../lib/db/schema";
import { useProperty } from "../../lib/hooks/useProperty";
import { Card } from "../../lib/ui/shared/Card";
import { type Column, DataTable } from "../../lib/ui/shared/DataTable";
import { EmptyState } from "../../lib/ui/shared/EmptyState";
import { StatusBadge } from "../../lib/ui/shared/StatusBadge";
import { Skeleton } from "../../lib/ui/ui";
import { CheckCircle2 } from "../../lib/ui/ui/icons";
import { lastDueMonth } from "../../lib/utils/dates";
import { formatEuro, formatMonth } from "../../lib/utils/format";
import { buildRentLookup, outstandingAmount } from "../../lib/utils/rent";

interface OpenItem {
  id: string;
  unit: Unit;
  tenant: Tenant;
  occupancy: Occupancy;
  month: string;
  expected: number;
  received: number;
  difference: number;
  status: "red" | "yellow";
}

interface OpenItemsProps {
  year: number;
}

export function OpenItems({ year }: OpenItemsProps) {
  const { activeProperty } = useProperty();

  const data = useLiveQuery(async () => {
    if (!activeProperty?.id) return null;

    const units = await db.units.where("propertyId").equals(activeProperty.id).toArray();

    const unitIds = units.flatMap((u) => (u.id != null ? [u.id] : []));
    const allOccupancies = await db.occupancies.toArray();
    const occupancies = allOccupancies.filter((o) => unitIds.includes(o.unitId));

    const tenantIds = [...new Set(occupancies.map((o) => o.tenantId))];
    const tenants = await db.tenants.bulkGet(tenantIds);
    const tenantMap = new Map<number, Tenant>();
    for (const t of tenants) {
      if (t?.id != null) tenantMap.set(t.id, t);
    }

    const unitMap = new Map<number, Unit>();
    for (const u of units) {
      if (u.id != null) unitMap.set(u.id, u);
    }

    const allPayments = await db.payments.toArray();
    const paymentMap = new Map<string, Payment>();
    for (const p of allPayments) {
      paymentMap.set(`${p.occupancyId}-${p.month}`, p);
    }

    const rentChanges = await db.rentChanges.toArray();
    return { occupancies, unitMap, tenantMap, paymentMap, rentChanges };
  }, [activeProperty?.id]);

  const items = useMemo((): OpenItem[] => {
    if (!data) return [];

    const { occupancies, unitMap, tenantMap, paymentMap, rentChanges } = data;
    const rentAt = buildRentLookup(rentChanges);
    const result: OpenItem[] = [];

    const yearStart = `${year}-01`;
    const yearEnd = `${year}-12`;

    // Only consider months up to current month
    // Nur bereits fällige Monate (laufender Monat erst ab dem 4.).
    const dueUntil = lastDueMonth();
    const currentMonth = dueUntil < yearEnd ? dueUntil : yearEnd;

    for (const occ of occupancies) {
      if (occ.from > yearEnd || (occ.to !== null && occ.to < yearStart)) continue;

      const unit = unitMap.get(occ.unitId);
      const tenant = tenantMap.get(occ.tenantId);
      if (!unit || !tenant) continue;

      for (let m = 1; m <= 12; m++) {
        const month = `${year}-${String(m).padStart(2, "0")}`;
        if (month > currentMonth) break;
        if (month < occ.from) continue;
        if (occ.to !== null && month > occ.to) continue;

        const expected = rentAt(occ, month) + occ.rentUtilities;
        const payment = paymentMap.get(`${occ.id}-${month}`);
        const received = payment ? payment.amountCold + payment.amountUtilities : 0;

        const difference = outstandingAmount(expected, received);
        if (difference > 0) {
          result.push({
            id: `${occ.id}-${month}`,
            unit,
            tenant,
            occupancy: occ,
            month,
            expected,
            received,
            difference,
            status: received > 0 ? "yellow" : "red",
          });
        }
      }
    }

    // Sort most recent first
    result.sort((a, b) => b.month.localeCompare(a.month));

    return result;
  }, [data, year]);

  if (data === undefined) {
    return (
      <Card title="Offene Posten">
        <div className="space-y-2">
          <Skeleton height="2rem" />
          <Skeleton height="2rem" />
          <Skeleton height="2rem" />
        </div>
      </Card>
    );
  }

  if (!data) return null;

  const columns: Column<OpenItem>[] = [
    {
      key: "unit",
      header: "Einheit",
      render: (row) => <span className="font-medium text-fg">{row.unit.name}</span>,
      sortValue: (row) => row.unit.name,
    },
    {
      key: "tenant",
      header: "Mieter",
      render: (row) => row.tenant.name,
      sortValue: (row) => row.tenant.name,
    },
    {
      key: "month",
      header: "Monat",
      render: (row) => formatMonth(row.month),
      sortValue: (row) => row.month,
    },
    {
      key: "expected",
      header: "Soll",
      align: "right",
      render: (row) => <span className="font-mono">{formatEuro(row.expected)}</span>,
      sortValue: (row) => row.expected,
    },
    {
      key: "received",
      header: "Ist",
      align: "right",
      render: (row) => <span className="font-mono">{formatEuro(row.received)}</span>,
      sortValue: (row) => row.received,
    },
    {
      key: "difference",
      header: "Differenz",
      align: "right",
      render: (row) => (
        <span className="font-mono font-medium text-danger-fg">{formatEuro(row.difference)}</span>
      ),
      sortValue: (row) => row.difference,
    },
    {
      key: "status",
      header: "Status",
      render: (row) => (
        <StatusBadge status={row.status} label={row.status === "red" ? "Offen" : "Teilweise"} />
      ),
    },
  ];

  const totalDifference = items.reduce((s, i) => s + i.difference, 0);

  return (
    <Card
      title="Offene Posten"
      action={
        items.length > 0 ? (
          <span className="text-sm font-medium text-danger-fg">
            Gesamt offen: {formatEuro(totalDifference)}
          </span>
        ) : undefined
      }
    >
      {items.length === 0 ? (
        <EmptyState
          icon={<CheckCircle2 size={24} strokeWidth={1.75} />}
          title="Keine offenen Posten"
          description={`Alle Mietzahlungen für ${year} sind vollständig eingegangen.`}
        />
      ) : (
        <DataTable
          columns={columns}
          data={items}
          keyFn={(row) => row.id}
          emptyMessage="Keine offenen Posten vorhanden."
        />
      )}
    </Card>
  );
}
