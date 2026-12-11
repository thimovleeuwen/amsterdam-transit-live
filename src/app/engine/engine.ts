/**
 * Live transit engine, running in the browser.
 *
 * - Polls the open OVapi GTFS-realtime feeds (vehicle positions + stop predictions) through a
 *   small CORS relay (a Cloudflare Worker in production, the dev-server proxy locally).
 * - Keeps buses, trams and ferries in the Amsterdam area.
 * - Predicts each bus's path along its street shape, timed by the stop predictions.
 * - Estimates ferry positions from the timetable (GVB ferries publish no GPS).
 * - Builds the trip details (stops, countdown, progress) for the selected vehicle.
 *
 * The static network (routes, stops, shapes, timetables) comes from data/ (built daily).
 */
import { transit_realtime } from 'gtfs-realtime-bindings';
import type { PathPoint, TripDetails, TripStop, Vehicle, VehiclesResponse } from '../models/vehicle';
import { AMSTERDAM_BBOX, bearingDegrees, distanceMeters, inBbox } from './geo';
import { Polyline, buildPath, stopDistances } from './motion';
import { Network, isBusType, isFerryType, isTramType } from './network';
import type { StopTimeRow } from './network-format';
import { amsterdamDate, amsterdamSecondsOfDay, dayIndex, serviceTimeToEpoch } from './time';

/** Trip updates (3 MB) feed the path predictions; fetched at most this often. */
const TRIP_UPDATES_MAX_AGE_MS = 30_000;
/** Positions older than this are considered stale and dropped. */
const MAX_AGE_S = 10 * 60;

/** [stopSequence, stopId, arrivalTime, arrivalDelay, departureTime, departureDelay] */
type StopUpdate = [number, string, number | null, number, number | null, number];
type Loc = { currentIndex: number; atStop: boolean; nextIndex: number | null; progress: number };
interface TripCore {
  stops: TripStop[];
  realtime: boolean;
  loc: Loc;
  delaySec: number | null;
  line: Polyline;
  stopDist: number[];
}
interface LiveMeta { tripId: string; startDate: string; stopSeq: number | null; status: string | null }

export class TransitEngine {
  private network: Network | null = null;
  private networkError: string | null = null;
  private liveVehicles: Vehicle[] = [];
  private feedTimestamp: number | null = null;
  private feedError: string | null = null;
  private positionsEtag: string | null = null;
  private readonly liveMeta = new Map<string, LiveMeta>();
  private readonly lastPos = new Map<string, { lat: number; lon: number; bearing: number | null }>();
  private tripUpdates = new Map<string, StopUpdate[]>();
  private tripUpdatesAt = 0;
  private pathsBuiltAt = 0;
  private tripUpdatesInFlight: Promise<void> | null = null;
  /** Timetabled stops of bus trips, for trips without live predictions. */
  private readonly planned = new Map<string, StopTimeRow[] | null>();
  private readonly routeLineCache = new Map<string, { line: Polyline; stopDist: number[] }>();
  private readonly ferryPathCache = new Map<string, PathPoint[] | null>();
  private lastNetworkCheck = 0;
  /** Back off after feed errors (e.g. rate limiting) instead of retrying every refresh. */
  private feedFailures = 0;
  private feedRetryAt = 0;

  /** @param feedBase URL prefix of the relay serving vehiclePositions.pb and tripUpdates.pb */
  constructor(private readonly feedBase: string, private readonly dataUrl = 'data') {}

  /** Refresh everything that is due and return the current picture. */
  async refresh(): Promise<VehiclesResponse> {
    await this.ensureNetwork();
    if (this.network) await this.pollRealtime(this.network);
    return this.buildResponse();
  }

  // ---------------------------------------------------------------- static data

  private async ensureNetwork(): Promise<void> {
    const now = Date.now();
    const stale = this.network && this.network.builtFor !== amsterdamDate(0) && amsterdamSecondsOfDay() > 5 * 3600;
    if (this.network && !stale) return;
    if (this.network && now - this.lastNetworkCheck < 30 * 60_000) return; // new day's data not out yet
    this.lastNetworkCheck = now;
    try {
      const fresh = await Network.load(this.dataUrl, this.network ? String(now) : undefined);
      if (!this.network || fresh.builtFor !== this.network.builtFor) {
        this.network = fresh;
        this.planned.clear();
        this.routeLineCache.clear();
        this.ferryPathCache.clear();
      }
      this.networkError = null;
    } catch (err) {
      this.networkError = (err as Error).message;
    }
  }

  // ---------------------------------------------------------------- realtime

  private async fetchFeed(name: string, etag: string | null = null): Promise<Response> {
    return fetch(`${this.feedBase}/${name}`, {
      cache: 'no-store',
      headers: etag ? { 'If-None-Match': etag } : {},
    });
  }

  private async pollRealtime(net: Network): Promise<void> {
    if (Date.now() < this.feedRetryAt) return;
    try {
      const res = await this.fetchFeed('vehiclePositions.pb', this.positionsEtag);
      if (res.status === 304) {
        // Positions unchanged, but newer stop predictions may have arrived: refresh paths.
        await this.ensureTripUpdates();
        if (this.tripUpdatesAt > this.pathsBuiltAt) await this.updatePaths(this.liveVehicles, net);
        this.feedError = null;
        this.feedFailures = 0;
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.positionsEtag = res.headers.get('etag');
      const feed = transit_realtime.FeedMessage.decode(new Uint8Array(await res.arrayBuffer()));
      this.feedTimestamp = Number(feed.header.timestamp ?? 0) || null;
      const vehicles = this.extractVehicles(feed, net);
      await this.ensureTripUpdates();
      await this.updatePaths(vehicles, net);
      this.liveVehicles = vehicles;
      this.feedError = null;
      this.feedFailures = 0;
    } catch (err) {
      this.feedError = `Realtime feed unavailable: ${(err as Error).message}`;
      this.feedFailures++;
      this.feedRetryAt = Date.now() + Math.min(120_000, 5_000 * 2 ** this.feedFailures);
    }
  }

  private extractVehicles(feed: transit_realtime.FeedMessage, net: Network): Vehicle[] {
    const now = Date.now() / 1000;
    const out: Vehicle[] = [];
    for (const entity of feed.entity) {
      const v = entity.vehicle;
      const pos = v?.position;
      const routeId = v?.trip?.routeId;
      if (!v || !pos || !routeId) continue;
      const route = net.route(routeId);
      if (!route) continue;
      const kind = isBusType(route.type) ? 'bus' : isTramType(route.type) ? 'tram' : isFerryType(route.type) ? 'ferry' : null;
      if (!kind || !inBbox(pos.latitude, pos.longitude, AMSTERDAM_BBOX)) continue;
      const timestamp = Number(v.timestamp ?? feed.header.timestamp ?? 0);
      if (now - timestamp > MAX_AGE_S) continue;

      const id = entity.id;
      let bearing = pos.bearing != null && pos.bearing !== 0 ? pos.bearing : null;
      const prev = this.lastPos.get(id);
      if (bearing == null && prev) {
        bearing = distanceMeters(prev.lat, prev.lon, pos.latitude, pos.longitude) > 15
          ? bearingDegrees(prev.lat, prev.lon, pos.latitude, pos.longitude)
          : prev.bearing;
      }
      this.lastPos.set(id, { lat: pos.latitude, lon: pos.longitude, bearing });

      const status = v.currentStatus != null ? transit_realtime.VehiclePosition.VehicleStopStatus[v.currentStatus] : null;
      this.liveMeta.set(id, {
        tripId: v.trip?.tripId ?? '', startDate: v.trip?.startDate ?? '',
        stopSeq: v.currentStopSequence ?? null, status: status ?? null,
      });
      out.push({
        id,
        kind,
        source: 'live',
        line: route.shortName,
        routeName: route.longName,
        operator: route.agency,
        headsign: (v.trip?.tripId && net.headsign(v.trip.tripId)) || null,
        lat: pos.latitude,
        lon: pos.longitude,
        bearing,
        timestamp,
        vehicleNumber: v.vehicle?.label || null,
        status: status ?? null,
        nextStop: (v.stopId && net.stop(v.stopId)?.name) || null,
        path: null,
      });
    }
    return out;
  }

  private async ensureTripUpdates(): Promise<void> {
    if (Date.now() - this.tripUpdatesAt < TRIP_UPDATES_MAX_AGE_MS) return;
    this.tripUpdatesInFlight ??= (async () => {
      try {
        const res = await this.fetchFeed('tripUpdates.pb');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const feed = transit_realtime.FeedMessage.decode(new Uint8Array(await res.arrayBuffer()));
        const next = new Map<string, StopUpdate[]>();
        for (const e of feed.entity) {
          const tu = e.tripUpdate;
          if (!tu?.stopTimeUpdate?.length) continue;
          // Only trips we can show: Amsterdam bus trips and ferries in the network data.
          if (tu.trip?.tripId && !this.network?.tripRoute(tu.trip.tripId)) continue;
          const rows: StopUpdate[] = tu.stopTimeUpdate.map((u) => [
            u.stopSequence ?? 0, u.stopId ?? '',
            u.arrival?.time != null ? Number(u.arrival.time) : null, u.arrival?.delay ?? 0,
            u.departure?.time != null ? Number(u.departure.time) : null, u.departure?.delay ?? 0,
          ]);
          rows.sort((a, b) => a[0] - b[0]);
          next.set(e.id, rows);
          if (tu.trip?.tripId) next.set(`${tu.trip.tripId}:${tu.trip.startDate ?? ''}`, rows);
        }
        this.tripUpdates = next;
        this.tripUpdatesAt = Date.now();
      } catch {
        this.tripUpdatesAt = Date.now() - TRIP_UPDATES_MAX_AGE_MS + 20_000; // retry in 20 s
      } finally {
        this.tripUpdatesInFlight = null;
      }
    })();
    await this.tripUpdatesInFlight;
  }

  /** (Re)compute each live vehicle's predicted street path from the latest stop predictions. */
  private async updatePaths(vehicles: Vehicle[], net: Network): Promise<void> {
    const now = Date.now() / 1000;
    for (const v of vehicles) {
      const core = this.liveTripCore(net, v, now);
      v.path = core ? this.livePath(core, v) : null;
    }
    this.pathsBuiltAt = this.tripUpdatesAt;

    // Trips without live predictions fall back to the timetable: load those routes' stop
    // times in the background and recompute on the next refresh.
    const missing = vehicles
      .map((v) => this.liveMeta.get(v.id))
      .filter((m): m is LiveMeta => !!m?.tripId && !this.planned.has(m.tripId))
      .filter((m) => (this.tripUpdates.get(`${m.tripId}:${m.startDate}`)?.length ?? 0) < 2)
      .map((m) => m.tripId);
    if (missing.length && this.tripUpdates.size) {
      for (const id of missing) this.planned.set(id, null);
      void Promise.all(missing.map(async (id) => this.planned.set(id, await net.plannedStops(id))))
        .then(() => (this.pathsBuiltAt = 0));
    }
  }

  // ---------------------------------------------------------------- scheduled ferries

  private ferryPathCached(net: Network, tripId: string, date: string): PathPoint[] | null {
    const key = `${tripId}:${date}`;
    if (!this.ferryPathCache.has(key)) {
      if (this.ferryPathCache.size > 2000) this.ferryPathCache.clear();
      const core = this.ferryTripCore(net, tripId, date, Date.now() / 1000);
      this.ferryPathCache.set(key, core ? ferryPath(core) : null);
    }
    return this.ferryPathCache.get(key)!;
  }

  private scheduledFerries(net: Network, liveRouteLines: Set<string>): Vehicle[] {
    const nowMs = Date.now();
    const today = amsterdamDate(0, nowMs);
    const secOfDay = amsterdamSecondsOfDay(nowMs);
    const out: Vehicle[] = [];

    for (const trip of net.ferryTrips) {
      const route = net.route(trip.routeId);
      if (!route || liveRouteLines.has(`${route.agency}:${route.shortName}`)) continue;
      for (const date of trip.serviceDates) {
        // GTFS times are relative to the service day and may exceed 24:00.
        const t = secOfDay + (dayIndex(today) - dayIndex(date)) * 86_400;
        const first = trip.stops[0];
        const last = trip.stops[trip.stops.length - 1];
        if (t < first[2] || t > last[1]) continue;

        let lat = 0, lon = 0, bearing: number | null = null, nextStop: string | null = null, status = 'IN_TRANSIT_TO';
        for (let i = 0; i < trip.stops.length - 1; i++) {
          const [aId, aArr, aDep] = trip.stops[i];
          const [bId, bArr] = trip.stops[i + 1];
          const a = net.stop(aId);
          const b = net.stop(bId);
          if (!a || !b) continue;
          if (t >= aArr && t <= aDep) {
            ({ lat, lon } = a); status = 'STOPPED_AT'; nextStop = a.name;
            bearing = bearingDegrees(a.lat, a.lon, b.lat, b.lon);
            break;
          }
          if (t > aDep && t <= bArr) {
            const f = bArr > aDep ? (t - aDep) / (bArr - aDep) : 1;
            lat = a.lat + (b.lat - a.lat) * f;
            lon = a.lon + (b.lon - a.lon) * f;
            bearing = bearingDegrees(a.lat, a.lon, b.lat, b.lon);
            nextStop = b.name;
            break;
          }
        }
        if (!lat) continue;
        out.push({
          id: `scheduled:${trip.tripId}:${date}`,
          kind: 'ferry',
          source: 'scheduled',
          line: route.shortName,
          routeName: route.longName,
          operator: route.agency,
          headsign: trip.headsign || null,
          lat, lon, bearing,
          timestamp: Math.floor(nowMs / 1000),
          vehicleNumber: null,
          status,
          nextStop,
          path: this.ferryPathCached(net, trip.tripId, date),
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- trips

  /** Street geometry for a trip (its GTFS shape, else straight lines between stops), cached. */
  private routeLine(net: Network, tripId: string, stops: TripStop[]) {
    const key = `${tripId}:${stops.length}:${stops[0]?.stopId}`;
    let r = this.routeLineCache.get(key);
    if (!r) {
      const shape = net.tripShape(tripId);
      const line = new Polyline(shape && shape.length >= 4 ? shape : stops.flatMap((s) => [s.lon, s.lat]));
      r = { line, stopDist: stopDistances(line, stops) };
      if (this.routeLineCache.size > 5000) this.routeLineCache.clear();
      this.routeLineCache.set(key, r);
    }
    return r;
  }

  private liveTripCore(net: Network, vehicle: Vehicle, now: number): TripCore | null {
    const meta = this.liveMeta.get(vehicle.id);
    if (!meta) return null;
    let updates = this.tripUpdates.get(vehicle.id) ?? this.tripUpdates.get(`${meta.tripId}:${meta.startDate}`) ?? [];
    const realtime = updates.length >= 2;
    const planned = this.planned.get(meta.tripId);
    if (!realtime && planned && meta.startDate) {
      // No (or only a single-stop) prediction for this trip: use the timetable, shifted by
      // the delay of that single prediction when there is one.
      const delay = updates.length ? updates[0][5] || updates[0][3] : 0;
      updates = planned.map(([id, arr, dep], i): StopUpdate => [
        i + 1, id, serviceTimeToEpoch(meta.startDate, arr) + delay, delay, serviceTimeToEpoch(meta.startDate, dep) + delay, delay,
      ]);
    }
    if (updates.length < 2) return null;
    const stops: TripStop[] = updates.map(([, id, arr, arrDelay, dep, depDelay]) => {
      const s = net.stop(id) ?? { name: `Stop ${id}`, lat: vehicle.lat, lon: vehicle.lon };
      return {
        stopId: id, name: s.name, lat: s.lat, lon: s.lon, arrival: arr, departure: dep,
        scheduledArrival: arr != null ? arr - arrDelay : null, scheduledDeparture: dep != null ? dep - depDelay : null,
      };
    });
    const seqIndex = realtime && meta.stopSeq != null ? updates.findIndex((u) => u[0] === meta.stopSeq) : -1;
    const loc = locate(stops, now, { seqIndex: seqIndex >= 0 ? seqIndex : null, stopped: meta.status === 'STOPPED_AT', useGps: true }, vehicle);
    const next = loc.nextIndex != null ? updates[loc.nextIndex] : null;
    return {
      stops, realtime, loc, delaySec: next && realtime ? next[3] : null,
      ...this.routeLine(net, meta.tripId, stops),
    };
  }

  private ferryTripCore(net: Network, tripId: string, date: string, now: number): TripCore | null {
    const trip = net.ferryTrips.find((t) => t.tripId === tripId);
    if (!trip) return null;
    const stops: TripStop[] = trip.stops.map(([id, arr, dep]) => {
      const s = net.stop(id) ?? { name: `Stop ${id}`, lat: 0, lon: 0 };
      const a = serviceTimeToEpoch(date, arr);
      const d = serviceTimeToEpoch(date, dep);
      return { stopId: id, name: s.name, lat: s.lat, lon: s.lon, arrival: a, departure: d, scheduledArrival: a, scheduledDeparture: d };
    });
    const loc: Loc = locate(stops, now, { seqIndex: null, stopped: false }, stops[0]);
    // Timetable trips have no GPS, so progress is by time.
    if (!loc.atStop && loc.nextIndex != null && loc.currentIndex >= 0) {
      const dep = stops[loc.currentIndex].departure!;
      const arr = stops[loc.nextIndex].arrival!;
      loc.progress = arr > dep ? Math.min(1, Math.max(0, (now - dep) / (arr - dep))) : 0;
    }
    return { stops, realtime: false, loc, delaySec: null, ...this.routeLine(net, tripId, stops) };
  }

  /** Timed path along the streets from the vehicle's last fix through its next stops. */
  private livePath(core: TripCore, vehicle: Vehicle): PathPoint[] | null {
    const { line, stopDist, stops, loc } = core;
    if (line.length < 1) return null;
    const lo = loc.currentIndex >= 0 ? stopDist[loc.currentIndex] - 150 : -Infinity;
    const hi = loc.nextIndex != null ? stopDist[loc.nextIndex] + 150 : Infinity;
    const p = line.project(vehicle.lon, vehicle.lat, lo, hi);
    if (p.offset > 120) return null; // detour / off-route: don't pretend we know where it drives
    const atStop = loc.atStop && loc.currentIndex >= 0;
    return buildPath({
      line, stopDist, stops,
      startDist: p.dist,
      startTime: vehicle.timestamp,
      nextIndex: atStop ? loc.currentIndex + 1 : loc.nextIndex,
      dwellUntil: atStop ? stops[loc.currentIndex].departure : null,
    });
  }

  /** Stops, progress and street shape of a vehicle's trip (for the trip panel). */
  async tripDetails(vehicleId: string): Promise<TripDetails | null> {
    await this.ensureNetwork();
    const net = this.network;
    if (!net) return null;
    const now = Date.now() / 1000;
    let core: TripCore | null;
    let base: Pick<TripDetails, 'kind' | 'source' | 'line' | 'operator' | 'headsign'>;

    if (vehicleId.startsWith('scheduled:')) {
      const [, tripId, date] = vehicleId.split(':');
      const trip = net.ferryTrips.find((t) => t.tripId === tripId);
      const route = trip && net.route(trip.routeId);
      if (!trip || !route) return null;
      core = this.ferryTripCore(net, tripId, date, now);
      base = { kind: 'ferry', source: 'scheduled', line: route.shortName, operator: route.agency, headsign: trip.headsign || null };
    } else {
      const vehicle = this.liveVehicles.find((v) => v.id === vehicleId);
      if (!vehicle) return null;
      await this.ensureTripUpdates();
      core = this.liveTripCore(net, vehicle, now);
      base = { kind: vehicle.kind, source: 'live', line: vehicle.line, operator: vehicle.operator, headsign: vehicle.headsign };
    }
    if (!core) {
      return {
        vehicleId, ...base, realtime: false, stops: [], currentIndex: -1, atStop: false, nextIndex: null, progress: 0,
        shape: null, stopShapeIndex: null, delaySec: null, generatedAt: Date.now(),
      };
    }
    return {
      vehicleId, ...base, realtime: core.realtime, stops: core.stops, ...core.loc,
      shape: core.line.coords(), stopShapeIndex: stopShapeIndex(core.line, core.stopDist),
      delaySec: core.delaySec, generatedAt: Date.now(),
    };
  }

  private buildResponse(): VehiclesResponse {
    const warnings = [this.feedError, this.networkError].filter((w): w is string => !!w);
    const net = this.network;
    const liveFerryLines = new Set(this.liveVehicles.filter((v) => v.kind === 'ferry').map((v) => `${v.operator}:${v.line}`));
    const ferries = net ? this.scheduledFerries(net, liveFerryLines) : [];
    return {
      generatedAt: Date.now(),
      feedTimestamp: this.feedTimestamp,
      timetableDate: net?.builtFor ?? null,
      vehicles: [...this.liveVehicles, ...ferries],
      warnings,
    };
  }
}

// ------------------------------------------------------------------ helpers

function ferryPath(core: TripCore): PathPoint[] {
  const { line, stopDist, stops } = core;
  return buildPath({
    line, stopDist, stops, startDist: stopDist[0], startTime: stops[0].departure ?? stops[0].arrival ?? 0,
    nextIndex: 1, horizonSec: 6 * 3600,
  });
}

/** Shape vertex nearest to each stop, so the map can split the route at the vehicle. */
function stopShapeIndex(line: Polyline, stopDist: number[]): number[] {
  return stopDist.map((d) => {
    let i = 0;
    while (i < line.cum.length - 1 && line.cum[i + 1] <= d) i++;
    return i;
  });
}

const segmentProgress = (a: TripStop, b: TripStop, lat: number, lon: number) => {
  const da = distanceMeters(a.lat, a.lon, lat, lon);
  const db = distanceMeters(lat, lon, b.lat, b.lon);
  return da + db > 0 ? Math.min(1, Math.max(0, da / (da + db))) : 0;
};

/** Work out where on its trip a vehicle is. */
function locate(stops: TripStop[], now: number, hint: { seqIndex: number | null; stopped: boolean; useGps?: boolean }, pos: { lat: number; lon: number }): Loc {
  let currentIndex: number;
  let atStop = false;
  if (hint.seqIndex != null && hint.seqIndex >= 0) {
    if (hint.stopped) { currentIndex = hint.seqIndex; atStop = true; }
    else currentIndex = hint.seqIndex - 1;
  } else if (hint.useGps && stops.length >= 2) {
    // No stop reference: snap the GPS position to the nearest route segment that is
    // plausible in time (within 30 min of the timetable), so loops don't confuse it.
    let best = Infinity;
    currentIndex = 0;
    for (let i = 0; i < stops.length - 1; i++) {
      const t = stops[i].departure ?? stops[i].arrival ?? now;
      if (Math.abs(t - now) > 1800 && i > 0) continue;
      const a = stops[i], b = stops[i + 1];
      const d = distanceMeters(a.lat, a.lon, pos.lat, pos.lon) + distanceMeters(pos.lat, pos.lon, b.lat, b.lon)
        - distanceMeters(a.lat, a.lon, b.lat, b.lon);
      if (d < best) { best = d; currentIndex = i; }
    }
    const a = stops[currentIndex];
    if (distanceMeters(a.lat, a.lon, pos.lat, pos.lon) < 40) atStop = true;
    const last = stops[stops.length - 1];
    if (distanceMeters(last.lat, last.lon, pos.lat, pos.lon) < 40) { currentIndex = stops.length - 1; atStop = true; }
  } else {
    // No stop reference from the vehicle: go by the clock.
    currentIndex = -1;
    for (let i = 0; i < stops.length; i++) {
      const t = stops[i].departure ?? stops[i].arrival;
      if (t != null && t <= now) currentIndex = i;
    }
    const s = stops[currentIndex];
    if (s && s.arrival != null && s.arrival <= now && (s.departure ?? s.arrival) >= now) atStop = true;
  }
  const nextIndex = currentIndex + 1 < stops.length ? currentIndex + 1 : null;
  const progress = atStop || currentIndex < 0 || nextIndex == null ? 0 : segmentProgress(stops[currentIndex], stops[nextIndex], pos.lat, pos.lon);
  return { currentIndex, atStop, nextIndex, progress };
}
