import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { db, useLiveQuery } from "../../lib/db";
import type { LandlordInfo } from "../../lib/db/schema";
import {
  DEFAULT_MODEL,
  getApiKey,
  getModel,
  setApiKey,
  setModel,
  testApiKey,
} from "../../lib/gemini";
import { PageHeader } from "../../lib/ui/layout/PageHeader";
import { Card } from "../../lib/ui/shared/Card";
import { SyncSettings } from "../../lib/ui/sync/SyncSettings";
import { Button, FormField, Input, Skeleton, type TabItem, Tabs, useToast } from "../../lib/ui/ui";
import { Settings } from "../../lib/ui/ui/icons";
import { ExportImport } from "../dashboard/ExportImport";

type Tab = "allgemein" | "sync" | "daten";

const tabItems: TabItem<Tab>[] = [
  { id: "allgemein", label: "Allgemein" },
  { id: "sync", label: "Sync" },
  { id: "daten", label: "Daten" },
];

export function EinstellungenPage() {
  // In the URL so that the sync notice can link to its tab.
  const [params, setParams] = useSearchParams();
  const tab = tabItems.find((t) => t.id === params.get("tab"))?.id ?? "allgemein";
  const setTab = (next: Tab) => setParams({ tab: next }, { replace: true });

  return (
    <div className="space-y-5">
      <PageHeader
        title="Einstellungen"
        description="Vermieter-Daten, Sync & Datenverwaltung."
        icon={<Settings size={20} strokeWidth={1.75} />}
      >
        <Tabs items={tabItems} value={tab} onChange={setTab} ariaLabel="Einstellungen-Bereiche" />
      </PageHeader>

      {tab === "allgemein" && (
        <div className="space-y-4">
          <AllgemeinTab />
          <GeminiCard />
        </div>
      )}
      {tab === "sync" && <SyncSettings />}
      {tab === "daten" && <ExportImport />}
    </div>
  );
}

function AllgemeinTab() {
  const landlord = useLiveQuery(async () => {
    const setting = await db.settings.get("landlord");
    return (setting?.value as LandlordInfo) ?? { name: "", address: "", iban: "", taxId: "" };
  });

  const messdienst = useLiveQuery(async () => {
    const setting = await db.settings.get("messdienstName");
    return (setting?.value as string) ?? "Messdienstleister";
  });

  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<LandlordInfo>({ name: "", address: "", iban: "", taxId: "" });
  const [messdienstName, setMessdienstName] = useState("");
  const toast = useToast();

  const loaded = landlord !== undefined && messdienst !== undefined;

  const startEditing = () => {
    if (!loaded) return;
    setForm(landlord);
    setMessdienstName(messdienst);
    setEditing(true);
  };

  const handleSave = async () => {
    setBusy(true);
    try {
      await db.settings.put({ key: "landlord", value: form });
      await db.settings.put({ key: "messdienstName", value: messdienstName });
      toast.success("Einstellungen gespeichert.");
      setEditing(false);
    } catch (err) {
      toast.error("Speichern fehlgeschlagen.");
      console.error(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      title="Vermieter & Messdienst"
      description="Diese Daten erscheinen auf Abrechnungen und Mietverträgen."
      action={
        !editing ? (
          <Button variant="ghost" size="sm" onClick={startEditing} disabled={!loaded}>
            Bearbeiten
          </Button>
        ) : undefined
      }
    >
      {!loaded ? (
        <div className="space-y-2">
          {["name", "address", "iban", "taxId", "messdienst"].map((k) => (
            <Skeleton key={k} variant="text" width="60%" />
          ))}
        </div>
      ) : !editing ? (
        <dl className="text-sm text-fg-muted space-y-1.5">
          <Row label="Vermieter" value={landlord?.name} />
          <Row label="Adresse" value={landlord?.address} />
          <Row label="IBAN" value={landlord?.iban} />
          <Row label="Steuer-ID" value={landlord?.taxId} />
          <Row label="Messdienstleister" value={messdienst} />
        </dl>
      ) : (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSave();
          }}
        >
          {(
            [
              { key: "name", label: "Vermieter-Name" },
              { key: "address", label: "Adresse" },
              { key: "iban", label: "IBAN" },
              { key: "taxId", label: "Steuer-ID" },
            ] as const
          ).map((field) => (
            <FormField key={field.key} label={field.label}>
              <Input
                value={form[field.key] ?? ""}
                onChange={(e) => setForm({ ...form, [field.key]: e.target.value })}
              />
            </FormField>
          ))}
          <FormField label="Messdienstleister">
            <Input
              value={messdienstName}
              onChange={(e) => setMessdienstName(e.target.value)}
              placeholder="z. B. Brunata, Techem, Ista"
            />
          </FormField>
          <div className="flex gap-2 pt-1">
            <Button type="submit" variant="primary" loading={busy}>
              Speichern
            </Button>
            <Button variant="secondary" onClick={() => setEditing(false)} disabled={busy}>
              Abbrechen
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

type KeyTestState = "idle" | "testing" | "ok" | "fail";

function GeminiCard() {
  const [apiKey, setApiKeyState] = useState(getApiKey);
  const [model, setModelState] = useState(getModel);
  const [keyTest, setKeyTest] = useState<KeyTestState>("idle");

  const saveApiKey = (value: string) => {
    setApiKeyState(value);
    setApiKey(value);
    setKeyTest("idle");
  };

  const saveModel = (value: string) => {
    setModelState(value);
    setModel(value);
    setKeyTest("idle");
  };

  const handleKeyTest = async () => {
    setKeyTest("testing");
    const ok = await testApiKey({ apiKey: getApiKey(), model: getModel() });
    setKeyTest(ok ? "ok" : "fail");
  };

  return (
    <Card
      title="KI-Scan (Gemini)"
      description="Fotografierte Messdienst-Abrechnungen automatisch auslesen — mit eigenem, kostenlosem Gemini-API-Key."
    >
      <div className="space-y-3">
        <p className="text-sm text-fg-muted">
          Erstelle den Key unter{" "}
          <a
            href="https://aistudio.google.com/apikey"
            target="_blank"
            rel="noreferrer"
            className="underline text-fg"
          >
            aistudio.google.com/apikey
          </a>
          . Er wird nur lokal auf diesem Gerät gespeichert (kein Sync, kein Export). Fotos verlassen
          das Gerät nur für die Auswertung an Googles Gemini-API; sie können Mieternamen enthalten —
          im kostenlosen Tarif kann Google die Daten zum Training verwenden.
        </p>
        <FormField label="API-Key">
          <Input
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => saveApiKey(e.target.value)}
          />
        </FormField>
        <FormField label="Modell">
          <Input
            type="text"
            className="font-mono"
            placeholder={DEFAULT_MODEL}
            value={model}
            onChange={(e) => saveModel(e.target.value)}
          />
        </FormField>
        <div className="flex items-center gap-3">
          <Button
            variant="secondary"
            disabled={apiKey.trim() === "" || keyTest === "testing"}
            onClick={() => void handleKeyTest()}
          >
            {keyTest === "testing" ? "Key wird getestet…" : "Key testen"}
          </Button>
          <span role="status" aria-live="polite" className="text-sm">
            {keyTest === "ok" && <span className="text-success-fg">Key funktioniert.</span>}
            {keyTest === "fail" && (
              <span className="text-danger-fg">Key oder Modell ungültig.</span>
            )}
          </span>
        </div>
      </div>
    </Card>
  );
}

function Row({ label, value }: { label: string; value: string | undefined }) {
  return (
    <div className="flex gap-2">
      <dt className="font-medium min-w-[140px] text-fg-muted">{label}:</dt>
      <dd>{value || "–"}</dd>
    </div>
  );
}
