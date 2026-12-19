# TerraUncover data

Static, versioned geodata for the **TerraUncover** app (offline tunnel bridging, offline rail
networks for automatic train detection, worldwide Admin-1/Admin-2 administrative boundaries, and
festival layouts). Served through jsDelivr and downloaded on demand by the app.

**Data licences: [ODbL 1.0 / CC BY 4.0 / Open Data](LICENSE-DATA)** (tunnels and rail networks derive from OpenStreetMap under ODbL 1.0; administrative regions derive from geoBoundaries `gbOpen`).
**Scripts licence: [MIT](LICENSE).**

## Layout

```
tunnels/index.json          catalog of downloadable tunnel regions
tunnels/<cc>.json           one file per ISO-3166-1 alpha-2 country or ISO-3166-2 subregion
rail/index.json             catalog of downloadable worldwide rail regions
rail/<id>.json              rail tracks + stations per country or ISO-3166-2 subregion (≤ 8 MiB)
regions/index.json          catalog of downloadable worldwide Admin-1/Admin-2 boundary packs (SHA-256 verified)
regions/<cc>.json           Admin-1 / Admin-2 boundary polygons per ISO-3166-1 alpha-2 country (geoBoundaries gbOpen)
festivals/index.json        festival catalog (published festivals only, incl. geo.json & relays.json checksums)
festivals/geo.json          continent -> region -> country hierarchy (249 ISO-3166-1 entries, 6 languages)
festivals/relays.json       public Nostr relays for Festival VS-Camps (2–8 wss:// relays, SHA-256 verified)
festivals/festival_<id>.json one layout per published festival
festivals/_drafts/          unreleased drafts (validated as layouts, never indexed or read by app)
tools/validate.mjs          schema/size/checksum validator (run in CI)
tools/purge-cdn.mjs         jsDelivr cache purge helper (run automatically on push to main)
```

Since TerraUncover 4.9.2, no country tunnel or rail payloads are bundled inside the app binary: every
country (including `DE AT CH FR BE NL LU DK PL CZ`) is listed in its catalog and downloaded on demand.

## URLs

```
https://cdn.jsdelivr.net/gh/hamburg-software/terrauncover-data@main/tunnels/index.json
https://cdn.jsdelivr.net/gh/hamburg-software/terrauncover-data@main/rail/index.json
https://cdn.jsdelivr.net/gh/hamburg-software/terrauncover-data@main/regions/index.json
https://cdn.jsdelivr.net/gh/hamburg-software/terrauncover-data@main/festivals/index.json
```

`@main` is the mutable channel: a data fix reaches installed apps within the jsDelivr cache TTL
(≈12 h) without an app release. Monthly snapshots are additionally tagged (`data-YYYY.MM`) for
pinning, auditing and rollback:

```
https://cdn.jsdelivr.net/gh/hamburg-software/terrauncover-data@data-2026.12/tunnels/index.json
```

Clients must derive payload URLs from the catalog's own directory (`<catalog-dir>/<file>`), so a
tag or branch swap needs exactly one changed URL.

## Catalog fields

`tunnels/index.json`

| field | meaning |
|---|---|
| `v` | catalog format version (`1`) |
| `attribution` | human-readable attribution (shown in the app) |
| `regions[].id` | ISO-3166-1 alpha-2, uppercase |
| `regions[].file` | payload filename, relative to the catalog |
| `regions[].bytes` | exact payload size, used as a download guard |
| `regions[].tunnelCount` | expected number of tunnels |
| `regions[].bbox` | `[minLat, minLng, maxLat, maxLng]` |
| `regions[].generatedAt` | `YYYY-MM-DD` of the source extraction |
| `regions[].sha256` | payload checksum (optional for clients, mandatory here) |

`festivals/index.json` carries `file`, `bytes`, `sha256` and a compatibility `url` per festival.
The `url` is kept because shipped clients (≤ 4.7.x) download that absolute address directly; it
always points at `@main`, so the payload channel stays open even if the catalog host changes.

### `festivals/` — Internationales Katalog-Schema (v2, additiv & rückwärtskompatibel)

Neue optionale Felder (sowohl in `festivals/festival_<id>.json` als auch gespiegelt in `festivals/index.json`, damit Apps 4.9.x–4.11.2 denselben Katalog weiterlesen können):

| Feld | Typ / Regel | Bedeutung |
|---|---|---|
| `country` | ISO 3166-1 alpha-2, Großbuchstaben (z. B. `DE`, `US`, `JP`, `AU`) | Land für Länder-Gruppierung & Suche |
| `quality` | `'gold' \| 'silver' \| 'bronze'` (Default in der App: `'bronze'`) | Qualitätsstufe des Layouts (siehe unten) |
| `attribution` | String ≤ 300 Zeichen, ohne Steuerzeichen | Quellen-/Lizenzhinweis (wird im Detail in der App angezeigt, z. B. `Layout abgeleitet aus Luftbildern: © GeoBasis-DE/LVermGeo SH/CC BY 4.0`) |
| `sources` | Liste von max. 6 Einträgen `{ name, license, url }` (`https://`, ohne Zugangsdaten) | Strukturierte Datenquellen für Nachvollziehbarkeit & Lizenzpflichten |
| `timezone` | IANA-Zeitzone (z. B. `Europe/Berlin`, `America/Los_Angeles`, `Asia/Tokyo`) | Lokale Zeitzone für Ruhezeiten, Night-Owl-Bonus & Tagesgrenzen |
| `edition` | `{ start: "YYYY-MM-DD", end: "YYYY-MM-DD" }` (`start <= end`) | Optionaler Termin der aktuellen Ausgabe (reine Anzeige) |

#### Qualitätsstufen (`quality`) & `attribution`

- **`gold`** – Von Ortskundigen vor Ort geprüft (exakte Bühnen-, Markt- und Camping-Grenzen, z. B. Hörnerfest).
- **`silver`** – Aus offenen Luftbildern / OpenStreetMap abgeleitet und manuell geprüft.
- **`bronze`** – Grobe Schätzung auf Basis bekannter Gelände-Koordinaten (Zonen können in der App live verschoben werden).

Bitte bei abgeleiteten Luftbild- oder OSM-Layouts immer eine kurze `attribution` (≤ 300 Zeichen) und bei Bedarf `sources` mit Lizenz angeben, damit Lizenzen (CC BY, ODbL, dl-de/by-2-0 usw.) sauber in der App ausgewiesen werden.

#### Entwürfe in `festivals/_drafts/`

Ungeprüfte Entwürfe oder Community-Vorschläge ohne Freigabe gehören ausschließlich nach `festivals/_drafts/`.
- `tools/validate.mjs` prüft jede `.json`-Datei unter `festivals/_drafts/` gegen dasselbe Layout-Schema, zählt sie aber **nicht** gegen das Katalog-Größenlimit.
- `tools/normalize.mjs` ignoriert `festivals/_drafts/` vollständig; die App liest `_drafts/` niemals.
- Ein Entwurf, dessen `id` gleichzeitig in `festivals/index.json` auftaucht, führt in `tools/validate.mjs` zu einem Fehler.

#### Geografie-Hierarchie (`festivals/geo.json`)

`festivals/geo.json` (Schema v1) ordnet alle 249 ISO-3166-1-alpha-2-Länder/Gebiete den UN-M49-Unterregionen und 7 Kontinenten (`europe`, `north-america`, `south-america`, `asia`, `africa`, `oceania`, `antarctica`) zu — inkl. Anzeigenamen in 6 Sprachen (`de`, `en`, `es`, `fr`, `pt`, `it`).
- `festivals/index.json` referenziert die Datei additiv über `geo: { file: "geo.json", bytes, sha256 }`.
- `tools/normalize.mjs` berechnet `bytes` und `sha256` automatisch neu, sobald `festivals/geo.json` aktualisiert wird.
- `tools/validate.mjs` prüft u. a., dass jedes `country` im Katalog in `geo.json` existiert, jede Region auf einen Kontinent verweist, alle 6 Sprachnamen vorhanden sind, keine doppelten IDs vorkommen und die SHA-256-Prüfsumme stimmt.
- Neue Länder-Zuordnungen oder angepasste Kontinent-/Regionsnamen werden allein durch Bearbeiten von `festivals/geo.json` ohne App-Update ausgerollt.

#### Relay-Liste ändern ohne App-Update (`festivals/relays.json`)

Die öffentlichen Nostr-Relays für **VS: Camp** im Festival-Modus werden zentral über `festivals/relays.json` gepflegt und per SHA-256 in `festivals/index.json` (`relays: { file: "relays.json", bytes, sha256 }`) abgesichert. Installierte Apps laden Änderungen (7-Tage-Cache) automatisch nach, ohne dass ein App-Update nötig ist.

Regeln (geprüft durch `tools/normalize.mjs` und `tools/validate.mjs`):
- Schema `v: 1`, `updatedAt: "YYYY-MM-DD"`, **2 bis 8** Einträge in `relays[]`, davon mindestens 1 mit `role: "primary"` (weitere als `"primary"` oder `"reserve"`).
- Jede `url` muss eine gültige `wss://`-Domain-URL sein (kein `ws://`, keine Zugangsdaten, kein Query/Fragment, kein `localhost`, keine IPv4-/IPv6-Literale, keine Duplikate).
- Optionale Hinweis-/Dokumentations-URLs (`infoUrl`, `docsUrl`, `noticeUrl`, `operatorUrl`, `policyUrl`, `homepage`) müssen `https://`-Domain-URLs ohne Zugangsdaten oder IP-Literale sein.
- Bei Ausfall oder fehlender `relays.json` (z. B. komplett offline) fällt die App sicher auf die eingebaute Standardliste zurück.

Ablauf zum Aktualisieren:
1. `festivals/relays.json` bearbeiten und `updatedAt` auf das heutige Datum setzen.
2. `node tools/normalize.mjs festivals festivals/index.json` ausführen (aktualisiert `relays.bytes` und `relays.sha256` in `festivals/index.json`).
3. `node tools/validate.mjs` ausführen und prüfen, dass `✓ catalogs valid` ohne Fehler gemeldet wird.
4. Per PR / Push auf `main` veröffentlichen — der automatische CDN-Purge (`.github/workflows/purge-cdn.yml`) leert `festivals/index.json` und `festivals/relays.json` innerhalb von 1–3 Minuten.

#### Neues Festival nachreichen (ohne App-Update)

Neue Festivals weltweit werden **ausschließlich** über dieses Daten-Repo veröffentlicht — es ist kein App-Release erforderlich:

1. **Layout-Datei anlegen:** Erstelle `festivals/festival_<id>.json` (kleingeschriebene ID `^[a-z0-9_-]{1,64}$`, inkl. `zones`, `center`, `bbox`, `defaultQuietHours`, `updatedAt`, `country` (ISO-3166-1 alpha-2, muss in `festivals/geo.json` existieren) sowie optional `quality`, `attribution`, `sources`, `timezone`, `edition`). Noch nicht freigegebene Entwürfe zunächst unter `festivals/_drafts/festival_<id>.json` ablegen.
2. **Katalog normalisieren:** `node tools/normalize.mjs festivals festivals/index.json` ausführen — das Skript erkennt neue `festival_*.json` (ignoriert `_drafts/`), übernimmt die optionalen v2-Felder und berechnet `zoneCount`, `stageCount`, `bytes`, `sha256`, `url` sowie die `geo.json`-Metadaten (`geo.bytes`, `geo.sha256`) automatisch.
3. **Validieren:** `node tools/validate.mjs` ausführen und sicherstellen, dass `✓ catalogs valid` ohne Fehler gemeldet wird.
4. **PR / Push auf `main`:** Änderungen per Pull Request prüfen und auf `main` mergen/pushen. Die öffentliche CI führt `tools/validate.mjs` erneut aus.
5. **Automatischer CDN-Purge (1–3 Minuten):** Nach erfolgreicher Validierung auf `main` startet automatisch der Workflow `.github/workflows/purge-cdn.yml` (`node tools/purge-cdn.mjs`) und leert den jsDelivr-Cache für `festivals/index.json`, `festivals/geo.json` sowie alle geänderten Dateien unter `festivals/`, `tunnels/` und `rail/`. Ein manueller `curl`-Aufruf ist nicht mehr nötig — die Änderungen sind typischerweise nach **1–3 Minuten** über jsDelivr live, und installierte Apps laden sie beim nächsten Katalog-Abruf (bzw. aktualisierte Layouts im WLAN im Hintergrund) automatisch nach.

### `rail/`

Offline rail networks (tracks, stations/halts, and precomputed `sharedCorridor` flags for parallel
roads within 60 m / ≤ 30°) built exclusively from local Geofabrik OSM PBF extracts (ODbL 1.0).
The app downloads matching regions by `bbox` to detect train rides offline (excluding `railway=tram`
and industrial/military/test/tourism tracks). Since app 4.9.2, `bundled` is empty (`[]`) and all
countries (including `DE`) are ordinary catalog downloads.

Region IDs use ISO-3166-1 alpha-2 for whole countries (`FR`, `LU`, `CH`) and `ISO2-<SUB>`
(`^[A-Z]{2}(-[A-Z0-9]{1,3})?$`, e.g. `US-CA`, `RU-CFD`, `JP-KAN`, `GB-ENG`) when large countries
are split into Geofabrik subregions so every payload stays ≤ 8 MiB raw JSON. Payloads encode tracks
as `[flags, encodedPolyline_1e5]` (Douglas-Peucker 5 m) and stations as `[kind, latE5, lngE5]`.

`rail/index.json`

| field | meaning |
|---|---|
| `v` | catalog format version (`1`) |
| `generatedAt` | `YYYY-MM-DD` (only updated when catalog contents change) |
| `attribution` | `"© OpenStreetMap contributors (ODbL)"` |
| `license` | `"ODbL-1.0"` |
| `bundled` | regions bundled in the app binary (`["DE"]`) |
| `regions[].id` | uppercase region ID (`^[A-Z]{2}(-[A-Z0-9]{1,3})?$`) |
| `regions[].name` | English display name (e.g. `Luxembourg`, `US – California`) |
| `regions[].file` | payload filename (`<id>.toLowerCase() + ".json"`) |
| `regions[].bytes` | exact raw JSON byte length (≤ 8 MiB) |
| `regions[].gzipBytes` | gzip-compressed byte length |
| `regions[].sha256` | SHA-256 hex checksum of the payload file |
| `regions[].trackCount` | number of encoded track segments |
| `regions[].stationCount` | number of clustered stations/halts |
| `regions[].bbox` | `[west, south, east, north]` |
| `regions[].generatedAt` | `YYYY-MM-DD` of payload generation (stable on identical rebuild) |
| `regions[].sourceDate` | `YYYY-MM-DD` extracted from the Geofabrik PBF header |
| `regions[].sourceFiles` | source PBF filename(s) |

## Updating data

The pipeline runs **locally** — there is no CI that rebuilds payloads (GitHub Actions minutes
are not available for the private app repo, and private-repo minutes cost money anyway). From a
checkout of `fog-explorer` next to a clone of this repo:

```bash
node scripts/publish-data.mjs --what tunnels --countries IT,ES [--dry-run]
node scripts/publish-data.mjs --what festivals [--update-bundle] [--dry-run]
node scripts/publish-data.mjs --what all
node scripts/rail-world.mjs --plan
node scripts/rail-world.mjs --only AT,CH [--push]
```

That builds the payloads, refreshes `bytes`/`sha256`/`tunnelCount` via `tools/normalize.mjs`,
runs `tools/validate.mjs`, and commits + pushes to this repo. Rebuilds that change nothing
produce no commit (timestamps and field order are canonicalised).

`tools/validate.mjs` also runs in CI (`.github/workflows/validate.yml`) — free, because this
repository is public. Never hand-edit a payload file: the checksum check fails the build.

## Provenance

Initial tunnel and festival datasets were migrated on 2026-12-08 from the project's earlier v1
static feed (166 tunnel regions, 18 festival layouts) and extended with SHA-256 checksums, worldwide
rail networks, and 198 geoBoundaries administrative region packs.
