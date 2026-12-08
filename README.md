# TerraUncover data

Static, versioned geodata for the **TerraUncover** app (offline tunnel bridging, festival layouts,
and — planned — typical flight routes). Served through jsDelivr; the app bundles a small core and
caches the rest on device.

**Data licence: [ODbL 1.0](LICENSE-DATA)** (tunnels derive from OpenStreetMap).
**Scripts licence: [MIT](LICENSE).**

## Layout

```
tunnels/index.json          catalog of downloadable tunnel regions
tunnels/<cc>.json           one file per ISO-3166-1 alpha-2 country (lowercase)
festivals/index.json        festival catalog
festivals/festival_<id>.json one layout per festival
tools/validate.mjs          schema/size/checksum validator (run in CI)
```

Countries bundled with the app (`DE AT CH FR BE NL LU DK PL CZ`) are intentionally absent from
`tunnels/index.json` — they ship inside the binary and are only ever updated via an app release.

## URLs

```
https://cdn.jsdelivr.net/gh/hamburg-software/terrauncover-data@main/tunnels/index.json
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

## Updating data

The pipeline runs **locally** — there is no CI that rebuilds payloads (GitHub Actions minutes
are not available for the private app repo, and private-repo minutes cost money anyway). From a
checkout of `fog-explorer` next to a clone of this repo:

```bash
node scripts/publish-data.mjs --what tunnels --countries IT,ES [--dry-run]
node scripts/publish-data.mjs --what festivals [--update-bundle] [--dry-run]
node scripts/publish-data.mjs --what all
```

That builds the payloads, refreshes `bytes`/`sha256`/`tunnelCount` via `tools/normalize.mjs`,
runs `tools/validate.mjs`, and commits + pushes to this repo. Rebuilds that change nothing
produce no commit (timestamps and field order are canonicalised).

`tools/validate.mjs` also runs in CI (`.github/workflows/validate.yml`) — free, because this
repository is public. Never hand-edit a payload file: the checksum check fails the build.

## Provenance

Contents were migrated on 2026-12-08 from the legacy secret gist
`gist.github.com/Karl-von-Heinz/a4f087c3ef8affe9e094b42c1d8f50a7` (166 tunnel regions,
18 festival layouts). The same payloads, unchanged, plus checksums.
