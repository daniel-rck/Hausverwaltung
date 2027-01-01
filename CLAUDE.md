# Claude-Code-Hinweise für Hausverwaltung

Open-Source-Web-App für private Vermieter kleiner Mehrfamilienhäuser. Local-First
(IndexedDB), optionaler Multi-Device-Sync über einen Cloudflare Worker (R2 + KV). Der
Sync ist Ende-zu-Ende-verschlüsselt, siehe „Sync-Verschlüsselung“.

## Foundation: web-base

Diese App läuft auf der gemeinsamen Foundation **[`daniel-rck/web-base`](https://github.com/daniel-rck/web-base)**.
Die dortigen `docs/specs/` sind die maßgebliche Quelle für Konventionen, Tooling
und Layout-System. Bei ungeklärten Entscheidungen die minimale, zu den
bestehenden Mustern passende Variante wählen. Scaffolding & Updates über die CLI
(`bunx github:daniel-rck/web-base …`), nicht von Hand kopieren — wer eine *owned*
Datei anfasst, bricht den Drift-Guard in der CI.

## Quality Gates

Vor jedem Commit grün halten:

```bash
bun run lint        # oxlint + oxfmt --check
bun run format      # oxfmt (formatiert)
bun run typecheck   # tsc -b (App + Node + SW + Worker)
bun run test        # Vitest (run, kein Watch)
bun run build       # SPA + PWA (Worker-Dry-Run/Deploy: Cloudflare Workers Builds)
```

## Konventionen (gemäß web-base)

- **Bun** als Runtime & Package-Manager (kein npm/yarn-Lockfile).
- **oxlint + oxfmt** für Lint + Format. `oxlint.base.json` und `.oxfmtrc.json`
  kommen aus web-base und werden bei `update` überschrieben — nicht anfassen;
  app-eigene Regeln gehören in `.oxlintrc.json` (`overrides`), Format-Ausnahmen
  in `.prettierignore`. Einzelne Stellen mit
  `// oxlint-disable-next-line <regel> -- <grund>` begründen.
- **TypeScript strict**; `verbatimModuleSyntax` (→ `import type`), `any` vermeiden
  (lieber `unknown`), Non-Null-Assertions nur mit Begründung.
- `type`-Deklarationen statt `interface`, außer Declaration-Merging nötig.
- **Lokale Daten zuerst** via IndexedDB; `localStorage` nur für Settings.
- **DSGVO by design**: Verwaltungsdaten bleiben lokal, solange der Nutzer den Sync
  nicht einschaltet. Neue Datenflüsse nach außen gehören in `DatenschutzPage.tsx`.
- **Deutsche UI, englischer Quellcode** (Bezeichner/Kommentare englisch).
- **Design-Tokens statt Roh-Paletten**: `bg-surface`, `text-fg-muted`,
  `border-border`, `text-danger-fg`, `text-fg-on-accent` … aus
  `src/lib/ui/tokens.css` (owned, nie editieren). `src/lib/ui/theme.css` ist die
  Naht und setzt nur `--accent-h: 280` (Indigo, `theme_color` `#524bc2` in
  `public/manifest.json` und `index.html`); app-eigene Tokens stehen in
  `src/index.css`. Neue `zinc-*`-Klassen im Chrome sind ein Review-Fehler.
  Text auf einer Status-Tönung nutzt `text-*-fg`, Text auf Akzentflächen
  `text-fg-on-accent` statt `text-white`.
- **Keine externen Asset-Hosts.** Schriften liegen als `@fontsource`-Pakete im
  Bundle; eine PWA, deren Typografie am CDN hängt, ist offline kaputt.

## Architektur

Geteilte Infrastruktur liegt in `src/lib/{ui,db,sync,hooks,utils}`, Domänen in
`src/features/<modul>/`. Von web-base sind alle Blöcke außer `sync` übernommen, `check --strict`
ist grün und die CI prüft es so. Was abweicht und warum:

- **Storage** (`src/lib/db/`): `db.ts` ist die Naht (Name `hausverwaltung`, Version 51,
  Upgrade-Leiter gleicht deklarativ gegen `STORES` ab), `table.ts` eine Dexie-kompatible
  Query-Schicht, weil Tombstones, Kaskaden und Sync über das Template hinausgehen. **Den DB-Namen
  nie ändern** — ein neuer Name leert die Daten; eine neue Version braucht eine Migrationsstufe.
- **`db.transaction` rollt nicht zurück**: Es ist ein sequentieller Shim (Trade-off in
  `cascade.ts`). Wer Bestand ersetzt oder leert, öffnet mit `getDB()` eine echte
  IndexedDB-Transaktion wie `importDatabase`; sonst ist nach einem Fehler die Hälfte weg.
- **`useLiveQuery.ts`** ist `webBase.unmanaged` (Dexie-kompatible Signatur) und bleibt
  unangetastet; `.oxlintrc.json` schaltet dort `react/refs` und `react/exhaustive-deps` ab.
  Die owned `mutations.ts` liegt nur bei.
- **Router**: `createHashRouter`, weil geteilte Daten im Hash stecken (`#/import/:payload`) und so
  nie den Server erreichen. Pfade stehen in `src/lib/routes.ts` und sind im Umlauf.
- **Worker/Sync**: eigene Implementierung (Pairing-Code, R2-Snapshot mit `If-Match`, KV,
  Rate-Limit), nicht drahtkompatibel mit dem `sync`-Template. **Nie `web-base add sync` oder
  `web-base check sync` ausführen.** `handleApi` behält seinen 500er mit Fehlertext
  (`internal_error:<message>`) und die 503-Diagnose bei fehlenden Bindings.
- **Layout**: App-Code importiert aus den Unterordnern
  `src/lib/ui/{layout,ui,shared,charts,sync}/`. Die owned Dateien direkt in `src/lib/ui/`
  (`AppShell`, `PageHeader`, `Button`, `Card` …) liegen nur für den Drift-Guard bei; genutzt
  werden davon `tokens.css`, `useTheme`, `ThemeToggle` und `InstallButton`. Das Update-Toast ist
  die eigene `layout/UpdatePrompt.tsx` über web-bases `useAppUpdate()`.
- **Fokus-Stile** sind echte Outlines (`focus-visible:outline-2
  focus-visible:outline-accent-500`): ein `ring`-Schatten verschwindet im Forced-Colors-Modus.
- **CSP** (`public/_headers`): zusätzlich `connect-src https://generativelanguage.googleapis.com`
  (optionaler Gemini-Scan mit eigenem Key) und `object-src 'self' blob:` (PDF-Vorschau).
- **`compatibility_date`** (2026-04-01) in `wrangler.toml` weicht von der Flotte ab, und
  `nodejs_compat` fehlt mit Absicht: Beides ändert die Workers-Laufzeit, und jeder Merge auf
  `main` deployt. Einzeln ändern, mit Smoke-Test.

## Rechnen mit Geld und Miete

- Beträge sind Euro als Gleitkommazahl. Vergleiche und Salden gehen durch `roundCents` bzw.
  `outstandingAmount` (`src/lib/utils/rent.ts`), sonst mahnt die App 0,00 € an.
- Die geltende Kaltmiete liefert `rentColdAt`/`buildRentLookup`, nie `occupancy.rentCold`
  allein: Eine im Voraus erfasste Erhöhung steht nur in `rentChanges`.
- `occupancy.from` und `to` sind Monate (`YYYY-MM`), `to` einschließlich.

## Sync-Verschlüsselung

- **Schlüssel**: ein Root-Geheimnis je Geräteverbund (`localStorage`
  `hv-sync-root`), daraus per HKDF Auth-Token und Datenschlüssel
  (`src/lib/sync/sync-crypto.ts`). Das Root geht nie unverschlüsselt an den Server.
- **Ableitung und Format sind ausgeliefert.** Die HKDF-`info`-Strings, `HVE2` und
  die AAD nie ändern, sonst kommt niemand mehr an seine Sync-Daten; ein neues
  Format bekommt ein neues Magic neben dem alten.
- **Verschlüsselt wird nur in `cf-client.ts`**, `service.ts` arbeitet mit dem
  Klartext-JSON. Nie einen Klartext-Fallback beim Lesen einbauen.
- **`migrate-legacy.ts`** zieht Geräte der unverschlüsselten ersten Version um
  (`hv-sync-secret`). Nicht entfernen, solange es solche Installationen gibt: Es
  ist der einzige Weg, der die lesbaren Altdaten vom Server holt.

- **Während einer Sync-Runde wird weiter gearbeitet.** `applySnapshot` läuft deshalb in einer
  einzigen echten IndexedDB-Transaktion und vergleicht vor jedem Schreiben mit dem aktuellen
  `updatedAt` und den Tombstones; darin nur auf `tx` warten, nie auf `db.*` oder `fetch`. Nach
  jedem `await` in `syncOnce` gilt `isStale()` (getrennt, Backup importiert).
- **Vorgabewerte** (`seed.ts`) tragen `updatedAt: 0` und werden vor dem ersten Sync entfernt,
  sonst überschreibt ein frisches Gerät die Einstellungen der anderen.

## Altbestand

- Rund 70 oxlint-Warnungen (`warn` ist Absicht), beim Anfassen einer Datei mitaufräumen;
  `bun run lint` endet trotzdem mit Exit 0.
- Feature-Komponenten tragen teils noch `zinc-*`-Klassen statt semantischer Tokens.
- `PLAN.md` ist ein abgeschlossener Plan, keine offene Arbeit.
