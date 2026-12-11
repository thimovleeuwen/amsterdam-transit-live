/**
 * Builds the static data the dashboard needs into public/data/ (served by GitHub Pages):
 *   data/network.json            routes, stops, trips, simplified street shapes, ferry timetables
 *   data/stoptimes/<route>.json  timetabled stop times per bus route (loaded on demand)
 *
 * Source: the national GTFS feed from OVapi (only the needed parts are downloaded).
 * Run:    node scripts/build-data.ts [--if-missing]
 */
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FerryTripRow, NetworkFile, RouteRow, StopRow, StopTimesFile, TripRow } from '../src/app/engine/network-format.ts';
import { isBusType, isFerryType, isTramType, loadTimetable } from './timetable.ts';

const OUT_DIR = path.join(import.meta.dirname, '..', 'public', 'data');
const log = (msg: string) => console.log(`[data] ${msg}`);

if (process.argv.includes('--if-missing')) {
  try {
    await stat(path.join(OUT_DIR, 'network.json'));
    log('public/data already exists (run `npm run build:data` to refresh it)');
    process.exit(0);
  } catch { /* build it */ }
}

const tt = await loadTimetable(log);

// ---- routes: only bus, tram and ferry routes are relevant
const routes: Record<string, RouteRow> = {};
for (const [id, r] of Object.entries(tt.routes)) {
  if (isBusType(r.type) || isTramType(r.type) || isFerryType(r.type)) routes[id] = [r.agency, r.shortName, r.longName, r.type];
}

// ---- trips we keep: bus trips serving Amsterdam + Amsterdam ferry trips
const trips: Record<string, TripRow> = {};
const tripRoute = new Map<string, string>();
const ferryTrips: FerryTripRow[] = tt.ferryTrips.map((t) => ({
  tripId: t.tripId, routeId: t.routeId, headsign: t.headsign, serviceDates: t.serviceDates, stops: t.stops,
}));
const usedStops = new Set<string>();
const usedShapes = new Set<string>();

for (const [tripId, stopRows] of Object.entries(tt.busTrips)) {
  const routeId = tt.tripRoutes[tripId] ?? '';
  const shape = tt.tripShapes[tripId] ?? '';
  trips[tripId] = [routeId, tt.headsigns[tripId] ?? '', shape];
  tripRoute.set(tripId, routeId);
  if (shape) usedShapes.add(shape);
  for (const [stopId] of stopRows) usedStops.add(stopId);
}
for (const t of ferryTrips) {
  const shape = tt.tripShapes[t.tripId] ?? '';
  trips[t.tripId] = [t.routeId, t.headsign, shape];
  if (shape) usedShapes.add(shape);
  for (const [stopId] of t.stops) usedStops.add(stopId);
}

// ---- stops
const stops: Record<string, StopRow> = {};
for (const id of usedStops) {
  const s = tt.stops[id];
  if (s) stops[id] = [s.name, Math.round(s.lat * 1e6) / 1e6, Math.round(s.lon * 1e6) / 1e6];
}

// ---- shapes: simplify (≈2 m tolerance) and encode as polylines
const shapes: Record<string, string> = {};
let pointsIn = 0, pointsOut = 0;
for (const id of usedShapes) {
  const flat = tt.shapes[id];
  if (!flat) continue;
  const pts: [number, number][] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
  const simple = simplify(pts, 2);
  pointsIn += pts.length;
  pointsOut += simple.length;
  shapes[id] = encodePolyline(simple);
}
log(`shapes: ${Object.keys(shapes).length} (${pointsIn} → ${pointsOut} points after simplification)`);

// ---- write
await rm(OUT_DIR, { recursive: true, force: true });
await mkdir(path.join(OUT_DIR, 'stoptimes'), { recursive: true });

const network: NetworkFile = { builtFor: tt.builtFor, generatedAt: Date.now(), routes, stops, trips, shapes, ferryTrips };
const networkJson = JSON.stringify(network);
await writeFile(path.join(OUT_DIR, 'network.json'), networkJson);

const perRoute = new Map<string, StopTimesFile>();
for (const [tripId, rows] of Object.entries(tt.busTrips)) {
  const routeId = tripRoute.get(tripId) || '_';
  const file = perRoute.get(routeId) ?? {};
  file[tripId] = rows;
  perRoute.set(routeId, file);
}
let stopTimesBytes = 0;
for (const [routeId, file] of perRoute) {
  const json = JSON.stringify(file);
  stopTimesBytes += json.length;
  await writeFile(path.join(OUT_DIR, 'stoptimes', `${encodeURIComponent(routeId)}.json`), json);
}
log(`network.json: ${(networkJson.length / 1e6).toFixed(2)} MB · ${Object.keys(trips).length} trips · ${Object.keys(stops).length} stops`);
log(`stoptimes: ${perRoute.size} route files, ${(stopTimesBytes / 1e6).toFixed(1)} MB total`);
log(`written to ${path.relative(process.cwd(), OUT_DIR)}`);

// ------------------------------------------------------------------ helpers

/** Douglas–Peucker simplification on [lon, lat] points, tolerance in metres. */
function simplify(pts: [number, number][], tolerance: number): [number, number][] {
  if (pts.length <= 2) return pts;
  const kx = 111_320 * Math.cos((52.37 * Math.PI) / 180), ky = 110_540;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const ax = pts[a][0] * kx, ay = pts[a][1] * ky, bx = pts[b][0] * kx, by = pts[b][1] * ky;
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    let maxD = 0, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const px = pts[i][0] * kx, py = pts[i][1] * ky;
      const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tolerance && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Google encoded polyline (lat, lon order, precision 1e5). */
function encodePolyline(pts: [number, number][]): string {
  let out = '';
  let prevLat = 0, prevLon = 0;
  const enc = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) { out += String.fromCharCode((0x20 | (n & 0x1f)) + 63); n >>= 5; }
    out += String.fromCharCode(n + 63);
  };
  for (const [lon, lat] of pts) {
    const la = Math.round(lat * 1e5), lo = Math.round(lon * 1e5);
    enc(la - prevLat); enc(lo - prevLon);
    prevLat = la; prevLon = lo;
  }
  return out;
}
