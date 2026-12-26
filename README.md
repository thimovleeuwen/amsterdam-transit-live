# Amsterdam Transit Live

Angular dashboard with an animated 3D map of Amsterdam showing live buses, trams and ferries as 3D models, built on open public-transport data.
Click a vehicle for a countdown to its next stop, that stop's departure time, and the whole route with the vehicle's position on it.
Hold ⌘ (Ctrl on Windows/Linux) and drag to tilt and rotate the 3D view; on phones use two fingers.
On phones the dashboard is a bottom sheet over a full-screen map (drag or tap its header).

## Run locally

```bash
npm install
npm start          # builds public/data once (a few minutes), then opens the dev server
```

`npm run build:data` refreshes the timetable data (it's built for one service day).
Requires Node ≥ 22.18 (the data script runs its TypeScript directly).

Locally the dev server proxies `/feed/*` to OVapi, so no relay is needed.

## How it works

Everything runs in the browser; the site is fully static.

| Piece | Where | What |
|---|---|---|
| Static network data | `public/data/` built by `scripts/build-data.ts` (nightly in GitHub Actions) | Bus, tram and ferry routes, stops, simplified street shapes, ferry timetables (`network.json`) and per-route bus and tram timetables (`stoptimes/`), extracted from the national GTFS `https://gtfs.ovapi.nl/nl/gtfs-nl.zip` via HTTP range requests. |
| Live data | `https://gtfs.ovapi.nl/nl/vehiclePositions.pb` and `tripUpdates.pb` (OVapi GTFS-realtime, NDOV open data) | Fetched through a small CORS relay (`worker/`, a Cloudflare Worker), because the feeds send no CORS headers. OVapi publishes them once a minute and refuses clients that ask too often, so all visitors share one cached copy and the worker only asks again when a new edition is due, backing off after a refusal. |
| Engine | `src/app/engine/` | Decodes the protobuf feeds, keeps Amsterdam buses, trams and ferries, moves vehicles to their GPS positions, estimates ferries, builds trip details. |

**Real-time movement:** buses and trams report GPS about once a minute, and that position always leads. When
a new fix comes in, the vehicle drives along its route's street geometry (GTFS `shapes.txt`) to that point in at
most 30 seconds, and waits there for the next one. It is never drawn past its last GPS position; live predictions
and the timetable are only used for the listed times. A vehicle more than 40 m off its route is shown at its raw
GPS position. The trip card shows how old the GPS position is.

That is the default, "GPS only". The "Smooth" switch on the map keeps vehicles driving from their last GPS position on
live predictions and the timetable, and corrects them when a new fix arrives. The choice is remembered in the browser.

**Ferries:** GVB ferries (F1–F7, F20–F22) currently publish no GPS in the open feed, so their positions
are *estimated from the timetable* (dashed markers). The timetable rounds short crossings up a lot, so the
sailing time is estimated from the distance instead (accelerate, cruise at ~14 km/h, slow down to dock; never
longer than the timetable). Ferries leave on the timetabled minute, arrive early and wait at the dock for
their next departure. The constants are in `src/app/engine/ferries.ts`. If live ferry positions show up in the feed, they
replace the estimate for that line automatically.

The feed often predicts only part of a trip. The remaining stops come from the timetable plus the last known
delay, and stops the feed marks as skipped are left out. If a trip has no live predictions at all, its route and
times come from the timetable (marked "Timetable times").

Map: [OpenFreeMap](https://openfreemap.org) vector tiles (OpenStreetMap data, 3D building heights) rendered with MapLibre GL;
vehicles are procedural three.js models drawn in a MapLibre custom layer. Bus colours roughly follow operator liveries.

## Deploying (GitHub Pages + Cloudflare Worker)

1. **Feed relay:** deploy the worker once (free Cloudflare account):
   ```bash
   cd worker
   npm install
   npx wrangler login
   npx wrangler deploy --config wrangler.toml
   ```
   Note the URL it prints (`https://amsterdam-transit-feed.<you>.workers.dev`). Optionally set
   `ALLOWED_ORIGINS` in `worker/wrangler.toml` to your Pages origin and deploy again.
2. **Repository variable:** in GitHub → Settings → Secrets and variables → Actions → *Variables*, add
   `FEED_RELAY_URL` with the worker URL.
3. **Pages:** Settings → Pages → Source: *GitHub Actions*.
4. Push to `main` (or run the workflow by hand). `.github/workflows/deploy.yml` builds the data and the
   app and publishes it; it also runs every night to refresh the timetable data.

## Layout

- `scripts/` – `build-data.ts` (static data), GTFS range-request reader, timetable extraction
- `worker/` – Cloudflare Worker: CORS relay + shared cache for the realtime feeds
- `src/app/engine/` – in-browser engine (`engine.ts`), network data loader, movement along routes (`motion.ts`)
- `src/app/services/` – refresh loop (`vehicle.service.ts`, every 10 s) and selected trip (`trip.service.ts`)
- `src/app/components/transit-map.ts` – MapLibre 3D map, route drawing, labels, camera (intro, orbit, follow, ⌘-drag)
- `src/app/map/vehicle-layer.ts` – three.js custom layer: animated vehicles, picking
- `src/app/map/models.ts` – low-poly bus, tram and ferry models
- `src/app/components/trip-panel.*` – next stop countdown, departure, route timeline
- `src/app/app.*` – dashboard: stats, filters (type, operator, search), line list

Data: OVapi / NDOV open data. Map data © OpenStreetMap contributors.
