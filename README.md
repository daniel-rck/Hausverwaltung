# Hausverwaltung

[![CI](https://github.com/daniel-rck/Hausverwaltung/actions/workflows/ci.yml/badge.svg)](https://github.com/daniel-rck/Hausverwaltung/actions/workflows/ci.yml)
[![Lizenz: MIT](https://img.shields.io/badge/Lizenz-MIT-blue.svg)](./LICENSE)
[![Live Demo](https://img.shields.io/badge/Live-Demo-22c55e)](https://hausverwaltung.daniel-rck.workers.dev/)
![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)
![Bun](https://img.shields.io/badge/Bun-1.3-000?logo=bun&logoColor=white)
![PWA](https://img.shields.io/badge/PWA-ready-5A0FC8)

> Kostenlose Open-Source Web-App für private Vermieter kleiner Mehrfamilienhäuser
> (3–10 Wohneinheiten). Komplett im Browser — keine Installation, kein Account,
> keine laufenden Kosten.

**[→ App starten](https://hausverwaltung.daniel-rck.workers.dev/)** ·
**[→ Issues](https://github.com/daniel-rck/Hausverwaltung/issues)**

## Highlights

- **12 Module**: Mieter, Nebenkosten, Versorger, Zähler, Mieteinnahmen, Steuer-Export (Anlage V), Mietverträge, Übergabeprotokolle, Rendite, Kaution, Mietspiegel, Instandhaltung
- **Local-First**: Daten bleiben im Browser (IndexedDB) — kein Account, keine E-Mail, keine Cloud-Pflicht
- **Optionaler Multi-Device-Sync**: über den eigenen Cloudflare Worker, ohne Account. Noch nicht Ende-zu-Ende verschlüsselt: Der Server-Betreiber kann die Sync-Daten lesen
- **PWA**: offline-fähig, installierbar auf Mobile, Dark Mode
- **Druckbar**: A4-Abrechnungen, Mietverträge, Mahnungen, Übergabeprotokolle direkt aus dem Browser

## Quick Start (Entwickler)

```bash
git clone https://github.com/daniel-rck/Hausverwaltung.git
cd Hausverwaltung
bun install
bun dev                  # SPA auf http://localhost:5173
```

Für lokales Sync-Backend (Worker + R2 + KV via Miniflare):

```bash
bun run worker:dev       # Worker + SPA gemeinsam
```

## Stack

React 19 · TypeScript 7 · Vite 8 · Tailwind 4 · idb (IndexedDB) ·
Cloudflare Workers + R2 + KV · Bun 1.3 · Vitest

## Scripts

| Script | Zweck |
|---|---|
| `bun dev` | Dev-Server (Vite) auf :5173 |
| `bun run worker:dev` | Worker + SPA via Wrangler |
| `bun run build` | Production-Build (`dist/`) |
| `bun run lint` | oxlint + oxfmt (Format-Check) |
| `bun run format` | oxfmt (formatiert) |
| `bun run typecheck` | TypeScript-Check (App + Worker) |
| `bun run test` | Vitest (single run) |
| `bun run test:run` | Vitest (single run, CI) |
| `bun run worker:deploy` | Manuelles Deploy via Wrangler |

## Architektur

SPA (`src/`) auf der Foundation [web-base](https://github.com/daniel-rck/web-base):
Module unter `src/features/`, IndexedDB-Schema in `src/lib/db/`, Sync-Client in
`src/lib/sync/`, Routen (Hash-Router) in `src/lib/router.tsx`. Cloudflare Worker
(`worker/`) routet `/api/*` an die Sync-Handler und liefert sonst die statischen
Assets. Der Sync-Snapshot
geht als JSON über TLS und liegt unverschlüsselt in R2; Konflikte löst der R2-ETag
(`If-Match`).

Deploy-Setup & Free-Tier-Bindings: **[SETUP.md](./SETUP.md)**

## Mitmachen

Bug-Reports und PRs willkommen — siehe **[CONTRIBUTING.md](./CONTRIBUTING.md)** für
Dev-Setup, Code-Style und PR-Prozess. Sicherheitslücken bitte **nicht** als
öffentliches Issue: **[SECURITY.md](./SECURITY.md)**. Versionsverlauf:
**[CHANGELOG.md](./CHANGELOG.md)**.

## Lizenz

MIT — siehe [LICENSE](./LICENSE).
