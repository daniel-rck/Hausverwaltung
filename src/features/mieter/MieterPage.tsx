import { useState } from "react";
import { db, useLiveQuery } from "../../lib/db";
import type { Unit } from "../../lib/db/schema";
import { useProperty } from "../../lib/hooks/useProperty";
import { PageHeader } from "../../lib/ui/layout/PageHeader";
import { EmptyState } from "../../lib/ui/shared/EmptyState";
import { Building2, Users } from "../../lib/ui/ui/icons";
import { RentBenchmark } from "./RentBenchmark";
import { TenantForm } from "./TenantForm";
import { UnitList } from "./UnitList";

function MieterOverview({
  propertyId,
  onSelectUnit,
}: {
  propertyId: number;
  onSelectUnit: (u: Unit) => void;
}) {
  const units = useLiveQuery(
    () => db.units.where("propertyId").equals(propertyId).toArray(),
    [propertyId],
  );
  const occupancies = useLiveQuery(async () => {
    if (!units) return [];
    const unitIds = units.flatMap((u) => (u.id != null ? [u.id] : []));
    const all = await db.occupancies.toArray();
    return all.filter((o) => unitIds.includes(o.unitId));
  }, [units]);

  return (
    <div className="space-y-6">
      <UnitList onSelectUnit={onSelectUnit} />
      {units && units.length > 0 && occupancies && (
        <RentBenchmark
          key={propertyId}
          propertyId={propertyId}
          units={units}
          occupancies={occupancies}
        />
      )}
    </div>
  );
}

export function MieterPage() {
  const { activeProperty, addProperty } = useProperty();
  const [selectedUnit, setSelectedUnit] = useState<Unit | null>(null);

  if (!activeProperty) {
    return (
      <EmptyState
        icon={<Building2 size={24} strokeWidth={1.75} />}
        title="Kein Objekt vorhanden"
        description="Lege zuerst ein Mietobjekt an."
        action={{
          label: "Objekt anlegen",
          onClick: () => addProperty({ name: "Mein Haus", address: "", units: 0 }),
        }}
      />
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Mieterverwaltung"
        description={
          selectedUnit
            ? `Wohnung: ${selectedUnit.name}`
            : "Wohnungen, Mieter und Mietverhältnisse pflegen."
        }
        icon={<Users size={20} strokeWidth={1.75} />}
        accent="mieter"
        breadcrumbs={
          selectedUnit
            ? [{ label: "Mieter", to: "/mieter" }, { label: selectedUnit.name }]
            : undefined
        }
      />

      {selectedUnit ? (
        <TenantForm unit={selectedUnit} onBack={() => setSelectedUnit(null)} />
      ) : activeProperty.id != null ? (
        <MieterOverview propertyId={activeProperty.id} onSelectUnit={setSelectedUnit} />
      ) : null}
    </div>
  );
}
