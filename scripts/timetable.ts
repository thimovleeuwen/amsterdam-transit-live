/**
 * Static GTFS data (OVapi national feed) reduced to what the dashboard needs:
 *  - route types/names (to tell buses from trams/metro/ferries)
 *  - headsigns of bus trips active around today
 *  - stop names and coordinates
 *  - full stop times of ferry trips, to estimate ferry positions
 * The result is cached on disk per service date.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RemoteZip, csvRecords, parseCsvLine } from './remote-zip.ts';
import { AMSTERDAM_BBOX, inBbox } from './geo.ts';

export const GTFS_ZIP_URL = 'https://gtfs.ovapi.nl/nl/gtfs-nl.zip';
const CACHE_DIR = path.join(import.meta.dirname, '.cache');

export interface RouteInfo {
  agency: string;
  shortName: string;
  longName: string;
  /** GTFS route_type: 3 = bus, 4 = ferry (plus extended 7xx / 1200). */
  type: number;
}

export interface StopInfo { name: string; lat: number; lon: number }

export interface FerryTrip {
  tripId: string;
  routeId: string;
  headsign: string;
  serviceDates: string[];
  /** [stopId, arrivalSec, departureSec] ordered by stop_sequence. */
  stops: [string, number, number][];
}

export interface Timetable {
  builtFor: string;
  routes: Record<string, RouteInfo>;
  /** trip_id -> headsign (bus + ferry trips active yesterday/today/tomorrow). */
  headsigns: Record<string, string>;
  stops: Record<string, StopInfo>;
  ferryTrips: FerryTrip[];
  /** Timetabled stops of bus trips that serve Amsterdam: trip_id -> [stopId, arrivalSec, departureSec][]. */
  busTrips: Record<string, [string, number, number][]>;
  /** trip_id -> route_id, for the bus trips above. */
  tripRoutes: Record<string, string>;
  /** trip_id -> shape_id, for the bus and ferry trips above. */
  tripShapes: Record<string, string>;
  /** shape_id -> street geometry as a flat [lon, lat, lon, lat, …] array. */
  shapes: Record<string, number[]>;
}

export const isBusType = (t: number) => t === 3 || (t >= 700 && t < 800);
export const isFerryType = (t: number) => t === 4 || t === 1000 || t === 1200;
export const isTramType = (t: number) => t === 0 || (t >= 900 && t < 1000);

/** YYYYMMDD in Europe/Amsterdam, offset by `days`. */
export function amsterdamDate(offsetDays = 0, now = Date.now()): string {
  const d = new Date(now + offsetDays * 86_400_000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}${get('month')}${get('day')}`;
}

/** Seconds since local midnight in Europe/Amsterdam. */
export function amsterdamSecondsOfDay(now = Date.now()): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(now));
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return get('hour') * 3600 + get('minute') * 60 + get('second') + (now % 1000) / 1000;
}

/** Epoch seconds for a GTFS time (seconds after the service day's local midnight). */
export function serviceTimeToEpoch(serviceDate: string, seconds: number): number {
  const y = Number(serviceDate.slice(0, 4)), m = Number(serviceDate.slice(4, 6)) - 1, d = Number(serviceDate.slice(6, 8));
  // Local noon is never near a DST switch, so its UTC offset is the service day's offset.
  const noonUtc = Date.UTC(y, m, d, 12);
  const name = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Amsterdam', timeZoneName: 'longOffset' })
    .formatToParts(new Date(noonUtc)).find((p) => p.type === 'timeZoneName')!.value; // e.g. "GMT+01:00"
  const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  const offsetMin = match ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : 0;
  return Date.UTC(y, m, d) / 1000 - offsetMin * 60 + seconds;
}

const toSec = (t: string) => {
  const [h, m, s] = t.split(':').map(Number);
  return h * 3600 + m * 60 + s;
};

export async function loadTimetable(
  log: (msg: string) => void,
  /** Called with everything except ferry stop times, so buses can be served early. */
  onPartial?: (partial: Timetable) => void,
): Promise<Timetable> {
  const today = amsterdamDate(0);
  const cacheFile = path.join(CACHE_DIR, `timetable-v6-${today}.json`);
  try {
    const cached = JSON.parse(await readFile(cacheFile, 'utf8')) as Timetable;
    log(`Timetable loaded from cache (${today})`);
    return cached;
  } catch { /* build it */ }

  const window = new Set([amsterdamDate(-1), today, amsterdamDate(1)]);
  log('Reading GTFS index (range requests, the full ZIP is not downloaded)…');
  const zip = new RemoteZip(GTFS_ZIP_URL);
  await zip.open();

  const routes: Record<string, RouteInfo> = {};
  for await (const r of csvRecords(zip, 'routes.txt')) {
    routes[r['route_id']] = {
      agency: r['agency_id'], shortName: r['route_short_name'], longName: r['route_long_name'],
      type: Number(r['route_type']),
    };
  }
  log(`routes: ${Object.keys(routes).length}`);

  const serviceDates = new Map<string, string[]>();
  for await (const r of csvRecords(zip, 'calendar_dates.txt')) {
    if (r['exception_type'] !== '1' || !window.has(r['date'])) continue;
    const list = serviceDates.get(r['service_id']) ?? [];
    list.push(r['date']);
    serviceDates.set(r['service_id'], list);
  }
  log(`active services: ${serviceDates.size}`);

  const headsigns: Record<string, string> = {};
  const allTripShapes = new Map<string, string>();
  const allTripRoutes = new Map<string, string>();
  const ferryTripMeta = new Map<string, FerryTrip>();
  for await (const r of csvRecords(zip, 'trips.txt')) {
    const dates = serviceDates.get(r['service_id']);
    const route = routes[r['route_id']];
    if (!dates || !route) continue;
    if (isBusType(route.type) || isTramType(route.type) || isFerryType(route.type)) {
      headsigns[r['trip_id']] = r['trip_headsign'];
      allTripRoutes.set(r['trip_id'], r['route_id']);
      if (r['shape_id']) allTripShapes.set(r['trip_id'], r['shape_id']);
    }
    if (isFerryType(route.type)) {
      ferryTripMeta.set(r['trip_id'], {
        tripId: r['trip_id'], routeId: r['route_id'], headsign: r['trip_headsign'], serviceDates: dates, stops: [],
      });
    }
  }
  log(`active bus/tram/ferry trips: ${Object.keys(headsigns).length} (ferry: ${ferryTripMeta.size})`);

  const stops: Record<string, StopInfo> = {};
  for await (const r of csvRecords(zip, 'stops.txt')) {
    const lat = Number(r['stop_lat']);
    const lon = Number(r['stop_lon']);
    // All stops: bus trips that touch Amsterdam often start or end outside it.
    stops[r['stop_id']] = { name: r['stop_name'], lat, lon };
  }
  log(`stops: ${Object.keys(stops).length}`);
  onPartial?.({ builtFor: today, routes, headsigns, stops, ferryTrips: [], busTrips: {}, tripRoutes: {}, tripShapes: {}, shapes: {} });

  // stop_times.txt is ~1.5 GB uncompressed; stream it once and keep only ferry trips
  // and active bus trips that call at a stop in Amsterdam.
  log('Streaming stop_times.txt (one-off per day, can take a minute)…');
  const rawStops = new Map<string, [string, number, number, number][]>();
  const busTrips: Record<string, [string, number, number][]> = {};
  const busTripIds = new Set(Object.keys(headsigns).filter((id) => !ferryTripMeta.has(id)));
  // Rows are grouped per trip; buffer one trip at a time and keep it if it touches Amsterdam.
  let bufTrip = '';
  let buf: [string, number, number, number][] = [];
  let bufInAmsterdam = false;
  const flushBus = () => {
    if (bufTrip && bufInAmsterdam && buf.length >= 2) {
      buf.sort((a, b) => a[3] - b[3]);
      busTrips[bufTrip] = (busTrips[bufTrip] ?? []).concat(buf.map(([id, a, d]) => [id, a, d] as [string, number, number]));
    }
    bufTrip = ''; buf = []; bufInAmsterdam = false;
  };
  let header: string[] | null = null;
  let idx = { trip: 0, seq: 0, stop: 0, arr: 0, dep: 0 };
  for await (const line of zip.lines('stop_times.txt')) {
    if (!header) {
      header = parseCsvLine(line.replace(/^﻿/, ''));
      idx = {
        trip: header.indexOf('trip_id'), seq: header.indexOf('stop_sequence'), stop: header.indexOf('stop_id'),
        arr: header.indexOf('arrival_time'), dep: header.indexOf('departure_time'),
      };
      continue;
    }
    // Fast reject: trip_id is the first column in this feed.
    const tripId = idx.trip === 0 ? line.slice(0, line.indexOf(',')) : parseCsvLine(line)[idx.trip];
    if (tripId !== bufTrip) flushBus();
    if (busTripIds.has(tripId)) {
      const c = parseCsvLine(line);
      const stop = stops[c[idx.stop]];
      bufTrip = tripId;
      buf.push([c[idx.stop], toSec(c[idx.arr]), toSec(c[idx.dep]), Number(c[idx.seq])]);
      if (stop && inBbox(stop.lat, stop.lon, AMSTERDAM_BBOX)) bufInAmsterdam = true;
      continue;
    }
    const trip = ferryTripMeta.get(tripId);
    if (!trip) continue;
    const c = parseCsvLine(line);
    const rows = rawStops.get(tripId) ?? [];
    rows.push([c[idx.stop], toSec(c[idx.arr]), toSec(c[idx.dep]), Number(c[idx.seq])]);
    rawStops.set(tripId, rows);
  }

  flushBus();
  log(`bus + tram trips serving Amsterdam: ${Object.keys(busTrips).length}`);

  const ferryTrips: FerryTrip[] = [];
  for (const trip of ferryTripMeta.values()) {
    const rows = (rawStops.get(trip.tripId) ?? []).sort((a, b) => a[3] - b[3]);
    trip.stops = rows.map(([id, a, d]) => [id, a, d]);
    // Keep only ferries that sail within the Amsterdam area.
    if (trip.stops.length >= 2 && trip.stops.every(([id]) => stops[id] && inBbox(stops[id].lat, stops[id].lon, AMSTERDAM_BBOX))) {
      ferryTrips.push(trip);
    }
  }
  log(`ferry trips in Amsterdam: ${ferryTrips.length}`);

  // Street geometry (shapes.txt, ~100 MB compressed) for the trips we kept, streamed once.
  const tripRoutes: Record<string, string> = {};
  for (const id of Object.keys(busTrips)) tripRoutes[id] = allTripRoutes.get(id) ?? '';
  const tripShapes: Record<string, string> = {};
  for (const id of [...Object.keys(busTrips), ...ferryTrips.map((t) => t.tripId)]) {
    const shape = allTripShapes.get(id);
    if (shape) tripShapes[id] = shape;
  }
  const wanted = new Set(Object.values(tripShapes));
  log(`Streaming shapes.txt for ${wanted.size} route shapes…`);
  const rawShapes = new Map<string, [number, number, number][]>();
  for await (const r of csvRecords(zip, 'shapes.txt')) {
    if (!wanted.has(r['shape_id'])) continue;
    const pts = rawShapes.get(r['shape_id']) ?? [];
    pts.push([Number(r['shape_pt_sequence']), Number(r['shape_pt_lon']), Number(r['shape_pt_lat'])]);
    rawShapes.set(r['shape_id'], pts);
  }
  const shapes: Record<string, number[]> = {};
  for (const [id, pts] of rawShapes) {
    pts.sort((a, b) => a[0] - b[0]);
    shapes[id] = pts.flatMap(([, lon, lat]) => [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6]);
  }
  log(`shapes: ${Object.keys(shapes).length}`);

  const timetable: Timetable = { builtFor: today, routes, headsigns, stops, ferryTrips, busTrips, tripRoutes, tripShapes, shapes };
  await mkdir(CACHE_DIR, { recursive: true });
  await writeFile(cacheFile, JSON.stringify(timetable));
  return timetable;
}
