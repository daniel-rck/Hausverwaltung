import { useEffect, useState } from "react";
import {
  formatPairingCode,
  normalizePairingCode,
  PAIRING_CODE_LENGTH,
} from "../../sync/pair-crypto";
import { syncService } from "../../sync/service";
import { useSyncStatus } from "../../sync/useSyncStatus";
import { Card } from "../shared/Card";
import { Button } from "../ui/Button";
import { Callout } from "../ui/Callout";
import { Checkbox } from "../ui/Checkbox";
import { useConfirm } from "../ui/ConfirmProvider";
import { FormField } from "../ui/FormField";
import { Input } from "../ui/Input";

/**
 * Nutzerfreundliche (deutsche) Fehlermeldung. Technische Details landen nur in
 * der Konsole; Netzwerkfehler (fetch → TypeError) bekommen einen eigenen Hinweis.
 */
function syncErrorText(err: unknown, fallback: string): string {
  console.error(err);
  if (err instanceof TypeError) {
    return "Keine Verbindung zum Sync-Server. Bitte Internetverbindung prüfen.";
  }
  return fallback;
}

function formatAbsolute(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleString("de-DE", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatCountdown(msRemaining: number): string {
  const sec = Math.max(0, Math.floor(msRemaining / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

type Mode = "idle" | "showing-code" | "entering-code";

export function SyncSettings() {
  const state = useSyncStatus();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [mode, setMode] = useState<Mode>("idle");
  const [pairing, setPairing] = useState<{ code: string; expiresAt: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [codeInput, setCodeInput] = useState("");
  const confirm = useConfirm();

  // While a pairing code is active: tick `now` every second for the countdown,
  // and schedule a one-shot timer to auto-clear exactly when the code expires.
  useEffect(() => {
    if (!pairing) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const remaining = pairing.expiresAt - Date.now();
    const expire = setTimeout(
      () => {
        setPairing(null);
        setMode("idle");
      },
      Math.max(0, remaining),
    );
    return () => {
      clearInterval(tick);
      clearTimeout(expire);
    };
  }, [pairing]);

  const handleEnable = async () => {
    setMessage(null);
    setBusy(true);
    try {
      await syncService.connect();
      setMessage({ type: "success", text: "Sync aktiviert." });
    } catch (err) {
      setMessage({
        type: "error",
        text: syncErrorText(err, "Aktivierung fehlgeschlagen. Bitte später erneut versuchen."),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async () => {
    const ok = await confirm({
      title: "Sync zurücksetzen?",
      message:
        "Dieses Gerät wird vom Multi-Device-Sync getrennt. Die lokalen Daten bleiben erhalten; verknüpfte Geräte müssen danach neu gekoppelt werden.",
      confirmLabel: "Zurücksetzen",
      danger: true,
    });
    if (!ok) return;
    setMessage(null);
    setBusy(true);
    try {
      await syncService.disconnect();
      setPairing(null);
      setMode("idle");
      setMessage({ type: "success", text: "Sync zurückgesetzt." });
    } catch (err) {
      setMessage({ type: "error", text: syncErrorText(err, "Zurücksetzen fehlgeschlagen.") });
    } finally {
      setBusy(false);
    }
  };

  const handleSyncNow = async () => {
    setBusy(true);
    try {
      await syncService.syncNow();
    } catch (err) {
      setMessage({ type: "error", text: syncErrorText(err, "Synchronisierung fehlgeschlagen.") });
    } finally {
      setBusy(false);
    }
  };

  const handleStartPairing = async () => {
    setMessage(null);
    setBusy(true);
    try {
      const ticket = await syncService.createPairing();
      setPairing(ticket);
      setMode("showing-code");
    } catch (err) {
      setMessage({
        type: "error",
        text: syncErrorText(err, "Pairing-Code konnte nicht erzeugt werden."),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCancelPairing = () => {
    setPairing(null);
    setMode("idle");
  };

  const handleClaim = async () => {
    setMessage(null);
    setBusy(true);
    try {
      await syncService.claimPairing(codeInput);
      setCodeInput("");
      setMode("idle");
      setMessage({ type: "success", text: "Mit anderem Gerät verknüpft." });
    } catch (err) {
      setMessage({
        type: "error",
        text: syncErrorText(err, "Verknüpfung fehlgeschlagen. Code ungültig oder abgelaufen?"),
      });
    } finally {
      setBusy(false);
    }
  };

  const enabled = state.status !== "disconnected";
  const codeComplete = normalizePairingCode(codeInput).length === PAIRING_CODE_LENGTH;

  return (
    <Card title="Multi-Device-Sync">
      <p className="text-sm text-fg-muted mb-4">
        Daten zwischen mehreren Geräten synchronisieren. Kein Konto, keine E-Mail. Die Daten werden
        auf deinem Gerät verschlüsselt; den Schlüssel haben nur deine verknüpften Geräte.
      </p>

      {!enabled && state.needsPairing && (
        <Callout variant="warning" title="Dieses Gerät bitte neu verknüpfen" className="mb-4">
          Der Sync ist jetzt Ende-zu-Ende verschlüsselt, und ein anderes Gerät hat ihn umgestellt.
          Tippe dort auf „Weiteres Gerät verknüpfen“ und gib den Code hier ein. Deine Daten auf
          diesem Gerät bleiben erhalten und werden zusammengeführt.
        </Callout>
      )}

      {!enabled && mode === "idle" && (
        <div className="space-y-2">
          <Button
            variant={state.needsPairing ? "secondary" : "primary"}
            fullWidth
            onClick={() => void handleEnable()}
            loading={busy}
          >
            {busy ? "Aktiviere…" : "Sync aktivieren"}
          </Button>
          <Button
            variant={state.needsPairing ? "primary" : "secondary"}
            fullWidth
            onClick={() => setMode("entering-code")}
            disabled={busy}
          >
            Mit anderem Gerät verknüpfen
          </Button>
          <p className="text-xs text-fg-muted mt-2">
            Beim Aktivieren wird dieses Gerät zum Sync-Owner. Weitere Geräte verknüpfst du
            anschließend über einen Code.
          </p>
        </div>
      )}

      {!enabled && mode === "entering-code" && (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (codeComplete) void handleClaim();
          }}
        >
          <FormField label="Code vom anderen Gerät eingeben">
            <Input
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              // oxlint-disable-next-line jsx-a11y/no-autofocus -- the code field appears only after the user chose to pair; it is the step's only input
              autoFocus
              value={codeInput}
              onChange={(e) =>
                setCodeInput(formatPairingCode(normalizePairingCode(e.target.value)))
              }
              placeholder="XXXX-XXXX-XXXX-XXXX"
              className="h-14! text-center text-lg! font-mono tracking-wider"
            />
          </FormField>
          <div className="flex gap-2">
            <Button
              type="submit"
              variant="primary"
              className="flex-1"
              loading={busy}
              disabled={!codeComplete}
            >
              {busy ? "Verknüpfe…" : "Verknüpfen"}
            </Button>
            <Button
              variant="secondary"
              className="flex-1"
              onClick={() => {
                setMode("idle");
                setCodeInput("");
              }}
              disabled={busy}
            >
              Abbrechen
            </Button>
          </div>
        </form>
      )}

      {enabled && mode === "showing-code" && pairing && (
        <div className="space-y-3">
          <div className="text-sm text-fg">
            Code am anderen Gerät eingeben (gültig {formatCountdown(pairing.expiresAt - now)}):
          </div>
          <div className="text-xl sm:text-3xl text-center font-mono font-semibold tracking-wider whitespace-nowrap py-6 bg-surface-muted/60 rounded-lg text-fg border border-border select-all">
            {formatPairingCode(pairing.code)}
          </div>
          <Button variant="secondary" fullWidth onClick={handleCancelPairing}>
            Abbrechen
          </Button>
          <p className="text-xs text-fg-muted">
            Der Code kann nur einmal verwendet werden und läuft nach 5 Minuten ab. Er enthält den
            Schlüssel zu deinen Daten: Gib ihn nur auf deinen eigenen Geräten ein.
          </p>
        </div>
      )}

      {enabled && mode === "idle" && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-xs text-fg-muted">
                Status: {state.status === "idle" && "synchronisiert"}
                {state.status === "syncing" && "synchronisiere…"}
                {state.status === "connecting" && "verbinde…"}
                {state.status === "offline" && "offline (Daten werden später synchronisiert)"}
                {state.status === "error" && `Fehler: ${state.lastError ?? "unbekannt"}`}
              </div>
              {state.lastSyncedAt && (
                <div className="text-xs text-fg-subtle mt-0.5">
                  Letzter Sync: {formatAbsolute(state.lastSyncedAt)}
                </div>
              )}
              {state.syncId && (
                <div className="text-xs text-fg-subtle mt-0.5 font-mono">
                  ID: {state.syncId.slice(0, 8)}…
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-2">
            <Button
              variant="secondary"
              className="flex-1"
              onClick={() => void handleSyncNow()}
              disabled={busy || state.status === "syncing"}
            >
              Jetzt synchronisieren
            </Button>
            <Button
              variant="secondary"
              className="flex-1"
              onClick={() => void handleStartPairing()}
              disabled={busy}
            >
              Weiteres Gerät verknüpfen
            </Button>
            <Button
              variant="secondary"
              className="flex-1"
              onClick={() => void handleDisable()}
              disabled={busy}
            >
              Sync zurücksetzen
            </Button>
          </div>

          <Checkbox
            label="Automatisch bei Änderungen pushen"
            checked={state.autoSync}
            onChange={(e) => syncService.setAutoSync(e.target.checked)}
          />
        </div>
      )}

      {message && (
        <p
          role={message.type === "error" ? "alert" : "status"}
          className={`mt-3 text-sm ${
            message.type === "success" ? "text-success-fg" : "text-danger-fg"
          }`}
        >
          {message.text}
        </p>
      )}
    </Card>
  );
}
