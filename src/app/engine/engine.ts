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
import { type FerryRun, buildFerryRuns, ferryPath, ferryStateAt, ferryStops } from './ferries';
import { AMSTERDAM_BBOX, bearingDegrees, distanceMeters, inBbox } from './geo';
import { Polyline, buildKeys, keysAt, keysToPath, stopDistances } from './motion';
import { Network, isBusType, isFerryType, isTramType } from './network';
import type { StopTimeRow } from './network-format';
import { amsterdamDate, amsterdamSecondsOfDay, serviceTimeToEpoch } from './time';

/** Trip updates (3 MB) feed the path predictions; fetched at most this often. */
const TRIP_UPDATES_MAX_AGE_MS = 30_000;
/** Positions older than this are considered stale and dropped. */
const MAX_AGE_S = 10 * 60;

/** How live vehicles move: only up to their last GPS position, or predicted onwards from it. */
export type MotionMode = 'gps' | 'smooth';

/** Smooth mode: load a trip's timetable once its live predictions end within this time. */
const PREDICTIONS_LOW_S = 5 * 60;
/** GPS further from the route than this (metres) is shown as is instead of on the road. */
const ON_ROUTE_M = 40;
/** A vehicle drives to its newest GPS position in half the time it really took, within these seconds. */
const GLIDE_MIN_S = 5;
const GLIDE_MAX_S = 30;
/** Don't replay the road between two fixes that are further apart than this. */
const GLIDE_MAX_GAP_S = 180;

/** How a vehicle is drawn: along `keys` ([distance, time]) to its GPS position, then standing there. */
interface Drawn { tripId: string; timestamp: number; lineLength: number; keys: [number, number][] }

/** [stopSequence, stopId, arrivalTime, arrivalDelay, departureTime, departureDelay, skipped] */
type StopUpdate = [number, string, number | null, number, number | null, number, boolean];
type Loc = { currentIndex: number; atStop: boolean; nextIndex: number | null; progress: number };
interface TripCore {
  stops: TripStop[];
  realtime: boolean;
  loc: Loc;
  delaySec: number | null;
  line: Polyline;
  stopDist: number[];
  /** Movement along `line` as drawn, null when the vehicle is off its route. */
  keys: [number, number][] | null;
}
interface LiveMeta { tripId: string; startDate: string; stopSeq: number | null; status: string | null }

export class TransitEngine {
  private network: Network | null = null;
  private networkError: string | null = null;
  private liveVehicles: Vehicle[] = [];
  private feedTimestamp: number | null = null;
  private feedError: string | null = null;
  private positionsEtag: string | null = null;
  private tripUpdatesEtag: string | null = null;
  private readonly liveMeta = new Map<string, LiveMeta>();
  private readonly lastPos = new Map<string, { lat: number; lon: number; bearing: number | null }>();
  private tripUpdates = new Map<string, StopUpdate[]>();
  private tripUpdatesAt = 0;
  private pathsBuiltAt = 0;
  private tripUpdatesInFlight: Promise<void> | null = null;
  /** Timetabled stops of bus trips, for trips without live predictions. */
  private readonly planned = new Map<string, StopTimeRow[] | null>();
  /** Current movement of each live vehicle, kept until its next GPS fix. */
  private readonly drawn = new Map<string, Drawn>();
  private readonly routeLineCache = new Map<string, { line: Polyline; stopDist: number[] }>();
  /** Simulated ferries by vehicle id, rebuilt with the network. */
  private ferryRuns = new Map<string, FerryRun>();
  private lastNetworkCheck = 0;
  /** Back off after feed errors (e.g. rate limiting) instead of retrying every refresh. */
  private feedFailures = 0;
  private feedRetryAt = 0;

  /** @param feedBase URL prefix of the relay serving vehiclePositions.pb and tripUpdates.pb */
  constructor(private readonly feedBase: string, private readonly dataUrl = 'data') {}

  private motion: MotionMode = 'gps';

  /** Switch how live vehicles move; returns the current picture redrawn that way. */
  async setMotion(mode: MotionMode): Promise<VehiclesResponse> {
    if (mode !== this.motion) {
      this.motion = mode;
      this.drawn.clear();
      if (this.network) {
        // New objects, so the map notices the change.
        this.liveVehicles = this.liveVehicles.map((v) => ({ ...v }));
        await this.updatePaths(this.liveVehicles, this.network);
      }
    }
    return this.buildResponse();
  }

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
        this.ferryRuns = new Map(buildFerryRuns(fresh).map((run) => [run.id, run]));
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
        const res = await this.fetchFeed('tripUpdates.pb', this.tripUpdatesEtag);
        if (res.status === 304) { // still the same predictions
          this.tripUpdatesAt = Date.now();
          return;
        }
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
            u.scheduleRelationship === transit_realtime.TripUpdate.StopTimeUpdate.ScheduleRelationship.SKIPPED,
          ]);
          rows.sort((a, b) => a[0] - b[0]);
          next.set(e.id, rows);
          if (tu.trip?.tripId) next.set(`${tu.trip.tripId}:${tu.trip.startDate ?? ''}`, rows);
        }
        this.tripUpdates = next;
        this.tripUpdatesEtag = res.headers.get('etag');
        this.tripUpdatesAt = Date.now();
      } catch {
        this.tripUpdatesAt = Date.now() - TRIP_UPDATES_MAX_AGE_MS + 20_000; // retry in 20 s
      } finally {
        this.tripUpdatesInFlight = null;
      }
    })();
    await this.tripUpdatesInFlight;
  }

  /** (Re)compute each live vehicle's movement along the road to its latest GPS position. */
  private async updatePaths(vehicles: Vehicle[], net: Network): Promise<void> {
    const now = Date.now() / 1000;
    for (const v of vehicles) {
      const core = this.liveTripCore(net, v, now);
      v.path = core?.keys ? keysToPath(core.line, core.keys) : null;
      if (core?.keys) {
        // Face along the road.
        const d = keysAt(core.keys, now).dist;
        const [lon0, lat0] = core.line.pointAt(d - 5), [lon1, lat1] = core.line.pointAt(d + 5);
        v.bearing = bearingDegrees(lat0, lon0, lat1, lon1);
      }
      if (core) v.nextStop = core.loc.nextIndex != null ? core.stops[core.loc.nextIndex].name : null;
    }
    this.pathsBuiltAt = this.tripUpdatesAt;
    const ids = new Set(vehicles.map((v) => v.id));
    for (const id of this.drawn.keys()) if (!ids.has(id)) this.drawn.delete(id);

    // Trips without live predictions: load their timetable in the background (it links the vehicle
    // to its route) and recompute on the next refresh. Smooth mode also needs it for trips whose
    // predictions are about to run out, to keep the vehicle moving.
    const missing = vehicles
      .map((v) => this.liveMeta.get(v.id))
      .filter((m): m is LiveMeta => !!m?.tripId && !this.planned.has(m.tripId))
      .filter((m) => {
        const rows = this.tripUpdates.get(`${m.tripId}:${m.startDate}`) ?? [];
        if (rows.length < 2) return true;
        const last = rows[rows.length - 1];
        return this.motion === 'smooth' && (last[2] ?? last[4] ?? 0) < now + PREDICTIONS_LOW_S;
      })
      .map((m) => m.tripId);
    if (missing.length && this.tripUpdates.size) {
      for (const id of missing) this.planned.set(id, null);
      void Promise.all(missing.map(async (id) => this.planned.set(id, await net.plannedStops(id))))
        .then(() => (this.pathsBuiltAt = 0));
    }
  }

  // ---------------------------------------------------------------- scheduled ferries

  private scheduledFerries(liveRouteLines: Set<string>): Vehicle[] {
    const now = Date.now() / 1000;
    const out: Vehicle[] = [];
    for (const run of this.ferryRuns.values()) {
      const { route } = run;
      if (liveRouteLines.has(`${route.agency}:${route.shortName}`)) continue;
      const state = ferryStateAt(run, now);
      if (!state) continue;
      const { leg } = state;
      const [lon, lat] = leg.line.pointAt(leg.d0 + (leg.d1 - leg.d0) * state.progress);
      out.push({
        id: run.id,
        kind: 'ferry',
        source: 'scheduled',
        line: route.shortName,
        routeName: route.longName,
        operator: route.agency,
        headsign: leg.headsign || null,
        lat, lon,
        bearing: bearingDegrees(leg.from.lat, leg.from.lon, leg.to.lat, leg.to.lon),
        timestamp: Math.floor(now),
        vehicleNumber: null,
        status: state.docked || state.finished ? 'STOPPED_AT' : 'IN_TRANSIT_TO',
        nextStop: state.docked ? leg.from.name : leg.to.name,
        path: ferryPath(run, state),
      });
    }
    return out;
  }

  // ---------------------------------------------------------------- trips

  /** Street geometry for a trip (its GTFS shape, else straight lines between stops), cached. */
  private routeLine(net: Network, tripId: string, stops: TripStop[]) {
    const key = `${tripId}:${stops.map((s) => s.stopId).join()}`;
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
    const live = this.tripUpdates.get(vehicle.id) ?? this.tripUpdates.get(`${meta.tripId}:${meta.startDate}`) ?? [];
    const realtime = live.filter((u) => !u[6]).length >= 2;
    const planned = this.planned.get(meta.tripId);
    const updates = (planned && meta.startDate ? completeUpdates(live, planned, meta.startDate) : live).filter((u) => !u[6]);
    if (updates.length < 2) return null;
    const stops: TripStop[] = updates.map(([, id, arr, arrDelay, dep, depDelay]) => {
      const s = net.stop(id) ?? { name: `Stop ${id}`, lat: vehicle.lat, lon: vehicle.lon };
      return {
        stopId: id, name: s.name, lat: s.lat, lon: s.lon, arrival: arr, departure: dep,
        scheduledArrival: arr != null ? arr - arrDelay : null, scheduledDeparture: dep != null ? dep - depDelay : null,
      };
    });
    const seqIndex = meta.stopSeq != null ? updates.findIndex((u) => u[0] === meta.stopSeq) : -1;
    const { line, stopDist } = this.routeLine(net, meta.tripId, stops);
    const fix = locateFix(line, stopDist, stops, vehicle, seqIndex, meta.status === 'STOPPED_AT');
    let loc = fix.loc;
    let keys: [number, number][] | null = null;
    if (line.length >= 1 && fix.offset <= ON_ROUTE_M) {
      /** Expected movement from the GPS position through the next stops. */
      const eta = buildKeys({
        stopDist, stops, startDist: fix.dist, startTime: vehicle.timestamp,
        nextIndex: fix.loc.nextIndex,
        dwellUntil: fix.loc.atStop ? stops[fix.loc.currentIndex].departure : null,
      });
      if (this.motion === 'smooth') {
        keys = eta;
        const { dist, standing } = keysAt(keys, now);
        loc = locAt(stopDist, dist, standing);
      } else {
        keys = this.driveToFix(vehicle, meta.tripId, line, fix.dist);
        // Until the drawn vehicle has reached the fix, describe where it is drawn.
        if (now < keys[keys.length - 1][1]) loc = locAt(stopDist, keysAt(keys, now).dist, false);
      }
      // Where a prediction had already expired at the time of the fix, list the arrival estimated
      // from the GPS position instead.
      for (let i = fix.loc.currentIndex + 1; i < stops.length; i++) {
        const key = eta.find(([d]) => d === stopDist[i]);
        const s = stops[i];
        const arr = s.arrival ?? s.departure;
        if (!key || (arr != null && arr >= key[1])) break;
        stops[i] = { ...s, arrival: key[1], departure: Math.max(s.departure ?? 0, key[1]) };
      }
    }
    const next = loc.nextIndex != null ? updates[loc.nextIndex] : null;
    return { stops, realtime, loc, delaySec: next && realtime ? next[3] : null, line, stopDist, keys };
  }

  /**
   * GPS-only movement of a live vehicle: along the road from where it is drawn now to its newest GPS
   * position, and never beyond it. It stands there until the next fix comes in.
   */
  private driveToFix(vehicle: Vehicle, tripId: string, line: Polyline, dist: number): [number, number][] {
    const prev = this.drawn.get(vehicle.id);
    const sameRoute = prev && prev.tripId === tripId && Math.abs(prev.lineLength - line.length) < 1;
    if (sameRoute && prev.timestamp === vehicle.timestamp) return prev.keys;

    const now = Date.now() / 1000;
    const from = sameRoute ? keysAt(prev.keys, now).dist : dist;
    const gap = sameRoute ? vehicle.timestamp - prev.timestamp : Infinity;
    // Going back (GPS noise) or too long without a fix: place it at the fix directly.
    const keys: [number, number][] = dist > from && gap <= GLIDE_MAX_GAP_S
      ? [[from, now], [dist, now + Math.min(GLIDE_MAX_S, Math.max(GLIDE_MIN_S, gap / 2))]]
      : [[dist, now], [dist, now]];
    this.drawn.set(vehicle.id, { tripId, timestamp: vehicle.timestamp, lineLength: line.length, keys });
    return keys;
  }

  private ferryTripCore(run: FerryRun, now: number): TripCore | null {
    const state = ferryStateAt(run, now);
    if (!state) return null;
    const { leg, docked, finished, progress } = state;
    const loc: Loc = finished
      ? { currentIndex: 1, atStop: false, nextIndex: null, progress: 0 }
      : { currentIndex: 0, atStop: docked, nextIndex: 1, progress: docked ? 0 : progress };
    return { stops: ferryStops(run, state), realtime: false, loc, delaySec: null, line: leg.line, stopDist: [leg.d0, leg.d1], keys: null };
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
      const run = this.ferryRuns.get(vehicleId);
      const state = run && ferryStateAt(run, now);
      if (!run || !state) return null;
      core = this.ferryTripCore(run, now);
      base = { kind: 'ferry', source: 'scheduled', line: run.route.shortName, operator: run.route.agency, headsign: state.leg.headsign || null };
    } else {
      const vehicle = this.liveVehicles.find((v) => v.id === vehicleId);
      if (!vehicle) return null;
      await this.ensureTripUpdates();
      const tripId = this.liveMeta.get(vehicle.id)?.tripId;
      if (tripId && !this.planned.get(tripId)) {
        const planned = await net.plannedStops(tripId);
        if (planned) {
          this.planned.set(tripId, planned);
        }
      }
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
    const ferries = net ? this.scheduledFerries(liveFerryLines) : [];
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

/**
 * All stops of a trip: live predictions where the feed has them, else the timetable plus the last
 * known delay. The feed only lists stops until a vehicle is expected to be back on schedule, and
 * leaves out stops where the delay doesn't change.
 */
function completeUpdates(live: StopUpdate[], planned: StopTimeRow[], startDate: string): StopUpdate[] {
  const matched = new Map<number, StopUpdate>();
  let from = 0;
  for (const u of live) {
    const i = planned[u[0] - 1]?.[0] === u[1] && u[0] > from ? u[0] - 1 : planned.findIndex((p, k) => k >= from && p[0] === u[1]);
    if (i < 0) return live; // the vehicle drives another route than the timetable's: trust the feed
    matched.set(i, u);
    from = i + 1;
  }
  const first = live.find((u) => !u[6]);
  let delay = first ? first[5] || first[3] : 0;
  let earliest = -Infinity;
  // For each stop, the next live time after it: filled-in times must not be later than that.
  const latest: number[] = new Array(planned.length).fill(Infinity);
  for (let i = planned.length - 2; i >= 0; i--) {
    const next = matched.get(i + 1);
    latest[i] = Math.min(latest[i + 1], (next && !next[6] ? next[2] ?? next[4] : null) ?? Infinity);
  }
  return planned.map(([id, arr, dep], i): StopUpdate => {
    let row = matched.get(i);
    if (row) {
      if (!row[6]) delay = row[4] != null ? row[5] : row[3];
    } else {
      const clamp = (t: number) => Math.max(earliest, Math.min(latest[i], t));
      const a = clamp(serviceTimeToEpoch(startDate, arr) + delay);
      const d = Math.max(a, clamp(serviceTimeToEpoch(startDate, dep) + delay));
      row = [i + 1, id, a, delay, d, delay, false];
    }
    if (!row[6]) earliest = Math.max(earliest, row[4] ?? row[2] ?? earliest);
    return row;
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

/** A vehicle standing this close to a stop (along the route) is at it. */
const AT_STOP_M = 80;

/** Which stops a distance along the route lies between. */
function locAt(stopDist: number[], dist: number, standing: boolean): Loc {
  let currentIndex = -1;
  while (currentIndex + 1 < stopDist.length && stopDist[currentIndex + 1] <= dist + 1) currentIndex++;
  const nextIndex = currentIndex + 1 < stopDist.length ? currentIndex + 1 : null;
  const atStop = standing && currentIndex >= 0 && dist - stopDist[currentIndex] <= AT_STOP_M;
  const from = stopDist[currentIndex], to = nextIndex != null ? stopDist[nextIndex] : 0;
  const progress = atStop || currentIndex < 0 || nextIndex == null || to <= from ? 0 : (dist - from) / (to - from);
  return { currentIndex, atStop, nextIndex, progress };
}

/**
 * Where on its trip a vehicle was at its last GPS fix. The position decides; the feed's stop is
 * only a hint for routes that pass the same street twice. (In OVapi's feed "in transit to stop N"
 * nearly always means that N is the stop it just left, not the one it is heading for.)
 */
function locateFix(line: Polyline, stopDist: number[], stops: TripStop[], v: Vehicle, seqIndex: number, stopped: boolean): { dist: number; offset: number; loc: Loc } {
  let hint = seqIndex;
  if (hint < 0) {
    // No stop reference: go by the clock.
    hint = 0;
    stops.forEach((s, i) => { if ((s.departure ?? s.arrival ?? Infinity) <= v.timestamp) hint = i; });
  }
  const lo = stopDist[hint];
  const hi = stopped && seqIndex >= 0 ? lo : stopDist[hint + 1] ?? lo;
  const p = line.projectNear(v.lon, v.lat, lo, hi);

  // Standing at a stop: reported by the feed, or right next to one it isn't due to leave yet.
  const near = stopDist.findIndex((d, i) => Math.abs(d - p.dist) <= AT_STOP_M
    && ((stopped && i === seqIndex) || (Math.abs(d - p.dist) <= 30 && (stops[i].departure ?? 0) > v.timestamp && i >= hint)));
  if (near >= 0) return { ...p, loc: locAt(stopDist, stopDist[near], true) };
  return { ...p, loc: locAt(stopDist, p.dist, false) };
}
