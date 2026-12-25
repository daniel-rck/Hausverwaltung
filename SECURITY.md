# Security Policy

## Unterstützte Versionen

Es gibt aktuell ein Rolling-Release-Modell — nur der `main`-Branch erhält
Sicherheits-Fixes. Bitte vor einem Report mit der neuesten Version testen.

| Version | Status |
|---|---|
| `main` (latest) | ✅ unterstützt |
| Frühere Commits | ❌ nur via Update |

## Sicherheitslücke melden

**Bitte nicht** als öffentliches Issue. Stattdessen einen der folgenden Wege:

1. **GitHub Security Advisory (bevorzugt)**:
   [Neues Advisory erstellen](https://github.com/daniel-rck/Hausverwaltung/security/advisories/new)
   — privat, koordinierte Offenlegung.
2. Falls Advisories nicht möglich: E-Mail an den Maintainer unter
   [daniel-rck@proton.me](mailto:daniel-rck@proton.me).

Bitte gib so viel Detail wie möglich an:

- Betroffene Komponente (SPA, Worker, Sync-Protokoll)
- Schritte zur Reproduktion / Proof-of-Concept
- Auswirkung (Daten-Lesung, -Manipulation, DoS, …)
- Vorgeschlagener Fix (falls vorhanden)

## Reaktionszeit

- **Bestätigung des Eingangs**: innerhalb von 7 Tagen
- **Erste Einschätzung**: innerhalb von 14 Tagen
- **Fix-Timeline**: abhängig vom Schweregrad, in der Regel 2–4 Wochen nach
  Bestätigung. Kritische Lücken werden priorisiert.

Nach Veröffentlichung des Fixes wird die Lücke im
[CHANGELOG](./CHANGELOG.md) und im jeweiligen Security Advisory dokumentiert.

## Scope

**In-Scope:**

- Sync-Backend (`worker/`): Pairing, Rate-Limiting,
  Authentifizierung von `/api/*`-Endpoints
- Client-seitige Daten-Integrität (Dexie-Schema, Cascade-Deletes, Import/Export)
- Crypto-Pfade in `src/lib/sync/` (HKDF, AES-GCM, Key-Ableitung)
- XSS / Injection in der SPA (`src/`)
- Information Disclosure über R2-Bucket-Schlüssel oder KV-Keys

**Out-of-Scope:**

- Lokale Angriffe auf das Endgerät (z.B. Zugriff auf IndexedDB ohne
  System-Disk-Encryption) — Local-First impliziert Vertrauen ins Gerät.
- Self-XSS (User fügt eigenes Skript in eigene Felder ein).
- Fehlende Security-Header im lokalen Vite-Dev-Server.
- DoS gegen das Free-Tier-Backend durch übermäßige Anfragen — wird über
  Cloudflare-Rate-Limits abgefedert.
- Probleme in Drittanbieter-Dependencies, bei denen kein verfügbarer Fix
  existiert.

## Sicherheits-Design (Kurzfassung)

- **Ende-zu-Ende-Verschlüsselung**: Alle Geräte eines Verbunds teilen ein
  zufälliges 256-Bit-Geheimnis, das sie nie unverschlüsselt verlässt. Daraus
  leitet HKDF-SHA256 zwei unabhängige Werte ab: das Auth-Token (geht als
  Bearer-Token an den Worker) und den Datenschlüssel (AES-256-GCM, bleibt auf
  den Geräten). Klartext vom Server lehnt der Client ab.
- **Object-ID** im R2-Bucket = die ersten 16 Bytes von `sha256(Auth-Token)`
  (Crockford-Base32) — keine User-Tabelle im Worker, keine Account-Daten.
- **Pairing**: 16-stelliger Code (80 Bit), 5 min TTL in Cloudflare KV. Der
  Worker bekommt nur ein daraus abgeleitetes Ticket und das mit dem Code
  verschlüsselte Geheimnis, nie den Code.
- **Was der Server trotzdem sieht**: IP-Adressen, Zeitpunkte und Größe der
  Uploads. Er kann Daten löschen oder einen älteren Stand ausliefern. Und wer
  die App ausliefert, könnte ihren Code ändern: Der Schutz gilt für die
  gespeicherten Daten, nicht gegen eine manipulierte App.
- **Umzug von der unverschlüsselten ersten Version**: Das alte Geheimnis kannte
  der Server, daher wird nichts davon abgeleitet. Das erste Gerät legt ein neues
  an und überschreibt die alte Datei; weitere Geräte müssen neu gekoppelt werden.
- **Konflikt-Schutz**: R2-`ETag` mit `If-Match` (Upload) und `If-None-Match`
  (Download) — paralleler Edit liefert 412 und wird client-seitig gemerged.
- **Rate-Limits**: KV-basierte Token-Buckets pro IP (5 `pair/create`/min,
  10 `pair/claim`/15 min, 60 Data-Ops/min).

Details siehe [README.md](./README.md) und [SETUP.md](./SETUP.md).

## Anerkennung

Wer eine Lücke verantwortungsvoll meldet, wird (auf Wunsch) im Advisory
und im Changelog namentlich erwähnt.
