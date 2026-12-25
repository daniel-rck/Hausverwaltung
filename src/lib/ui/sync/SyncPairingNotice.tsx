import { Link, useLocation } from "react-router-dom";
import { ROUTES } from "../../routes";
import { useSyncStatus } from "../../sync/useSyncStatus";
import { Callout } from "../ui/Callout";

/**
 * Shown on every page while this device has dropped out of the sync, because
 * the status badge disappears then. The settings page explains it in detail.
 */
export function SyncPairingNotice() {
  const { needsPairing } = useSyncStatus();
  const { pathname } = useLocation();
  if (!needsPairing || pathname === ROUTES.einstellungen) return null;

  return (
    <Callout
      variant="warning"
      title="Dieses Gerät synchronisiert nicht mehr"
      className="mb-4 no-print"
      action={
        <Link
          to={`${ROUTES.einstellungen}?tab=sync`}
          className="font-medium underline underline-offset-2"
        >
          Neu verknüpfen
        </Link>
      }
    >
      Der Sync ist jetzt verschlüsselt und braucht einmal einen neuen Code.
    </Callout>
  );
}
