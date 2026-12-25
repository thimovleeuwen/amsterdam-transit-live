/**
 * Timetable-based ferry simulation (GVB ferries publish no GPS).
 *
 * The timetable only gives a departure and a rounded-up arrival per one-way crossing (F3: 4:42 for
 * 285 m). So we estimate the real sailing time from the distance, and link crossings into
 * continuous runs: a ferry sails, arrives early, waits at the dock, and leaves on the next departure.
 */
import type { PathPoint, TripStop } from '../models/vehicle';
import { Polyline, stopDistances } from './motion';
import type { Network, Route } from './network';
import { serviceTimeToEpoch } from './time';

/** Cruising speed in m/s (≈ 14 km/h; the fleet's maximum is about 19 km/h). */
const CRUISE = 3.8;
/** Gentle acceleration and docking, m/s². */
const ACCEL = 0.04;
/** A ferry docked longer than this is taken out of service instead of linked to a later departure. */
const MAX_WAIT_S = 20 * 60;
/** How long a ferry is shown at the dock before its first and after its last crossing. */
const BEFORE_FIRST_S = 3 * 60;
const AFTER_LAST_S = 2 * 60;
/** Spacing of path points while sailing. */
const SAMPLE_S = 5;

export interface FerryLeg {
  headsign: string;
  from: TripStop;
  to: TripStop;
  line: Polyline;
  /** Position of both docks along `line`, in metres. */
  d0: number;
  d1: number;
  /** Epoch seconds: departure (timetable), arrival (estimated), arrival (timetable). */
  dep: number;
  arr: number;
  scheduledArr: number;
}

/** One physical ferry: consecutive crossings with waits in between. */
export interface FerryRun { id: string; route: Route; legs: FerryLeg[] }

export interface FerryState {
  leg: FerryLeg;
  legIndex: number;
  /** Waiting at `leg.from` (true) or sailing / arrived for good (false). */
  docked: boolean;
  /** When it arrived at the dock it leaves from. */
  since: number;
  finished: boolean;
  /** Fraction of the crossing covered, by distance. */
  progress: number;
}

/** Unconstrained sailing time for a distance: accelerate, cruise, slow down. */
function naturalTime(dist: number): number {
  return dist >= (CRUISE * CRUISE) / ACCEL ? dist / CRUISE + CRUISE / ACCEL : 2 * Math.sqrt(dist / ACCEL);
}

/** Estimated sailing time; never longer than the timetable allows. */
export function sailingTime(dist: number, scheduled: number): number {
  const t = naturalTime(dist);
  return scheduled > 0 ? Math.min(t, scheduled) : t;
}

/** Distance covered `elapsed` seconds into a crossing of `dist` metres lasting `total` seconds. */
export function sailedDistance(dist: number, total: number, elapsed: number): number {
  if (elapsed <= 0) return 0;
  if (elapsed >= total) return dist;
  const T = naturalTime(dist);
  const t = (elapsed / total) * T;
  const ramp = Math.min(T / 2, CRUISE / ACCEL);
  const vmax = ACCEL * ramp;
  if (t < ramp) return (ACCEL * t * t) / 2;
  if (t > T - ramp) return dist - (ACCEL * (T - t) ** 2) / 2;
  return (vmax * ramp) / 2 + vmax * (t - ramp);
}

/** Link all timetabled crossings into runs. */
export function buildFerryRuns(net: Network): FerryRun[] {
  const lines = new Map<number[], Polyline>();
  const midnights = new Map<string, number>();
  const byLine = new Map<string, { route: Route; key: string; leg: FerryLeg }[]>();

  for (const trip of net.ferryTrips) {
    const route = net.route(trip.routeId);
    const stops = trip.stops.map(([id]) => net.stop(id));
    if (!route || stops.length < 2 || stops.some((s) => !s)) continue;
    const known = stops as NonNullable<(typeof stops)[number]>[];
    const shape = net.tripShape(trip.tripId);
    let line = shape ? lines.get(shape) : undefined;
    if (!line) {
      line = new Polyline(shape ?? known.flatMap((s) => [s.lon, s.lat]));
      if (shape) lines.set(shape, line);
    }
    const dists = stopDistances(line, known);

    for (const date of trip.serviceDates) {
      let midnight = midnights.get(date);
      if (midnight === undefined) midnights.set(date, (midnight = serviceTimeToEpoch(date, 0)));
      for (let i = 0; i < known.length - 1; i++) {
        const dep = midnight + trip.stops[i][2];
        const scheduledArr = midnight + trip.stops[i + 1][1];
        const arr = dep + sailingTime(dists[i + 1] - dists[i], scheduledArr - dep);
        const stop = (k: number): TripStop => ({
          stopId: trip.stops[k][0], name: known[k].name, lat: known[k].lat, lon: known[k].lon,
          arrival: null, departure: null, scheduledArrival: null, scheduledDeparture: null,
        });
        const key = `${route.agency}:${route.shortName}`;
        const list = byLine.get(key) ?? [];
        byLine.set(key, list);
        list.push({
          route, key: `scheduled:${trip.tripId}:${date}:${i}`,
          leg: { headsign: trip.headsign, from: stop(i), to: stop(i + 1), line, d0: dists[i], d1: dists[i + 1], dep, arr, scheduledArr },
        });
      }
    }
  }

  const runs: FerryRun[] = [];
  for (const legs of byLine.values()) {
    legs.sort((a, b) => a.leg.dep - b.leg.dep);
    const lineRuns: FerryRun[] = [];
    for (const { route, key, leg } of legs) {
      // The ferry that docked here most recently takes this departure; one that is no longer
      // needed when the frequency drops is then left without a departure and goes out of service.
      let best: FerryRun | null = null;
      let bestArr = -Infinity;
      for (const run of lineRuns) {
        const last = run.legs[run.legs.length - 1];
        if (last.to.name !== leg.from.name || last.scheduledArr > leg.dep || leg.dep - last.scheduledArr > MAX_WAIT_S) continue;
        if (last.scheduledArr > bestArr) { best = run; bestArr = last.scheduledArr; }
      }
      if (best) best.legs.push(leg);
      else {
        const run = { id: key, route, legs: [leg] };
        lineRuns.push(run);
        runs.push(run);
      }
    }
  }
  return runs;
}

/** What a ferry is doing at a time, or null when it is out of service. */
export function ferryStateAt(run: FerryRun, now: number): FerryState | null {
  const { legs } = run;
  if (now < legs[0].dep - BEFORE_FIRST_S || now > legs[legs.length - 1].arr + AFTER_LAST_S) return null;
  let i = legs.findIndex((l) => now < l.arr);
  const finished = i < 0;
  if (finished) i = legs.length - 1;
  const leg = legs[i];
  const len = leg.d1 - leg.d0;
  return {
    leg, legIndex: i, finished,
    docked: now < leg.dep,
    since: i > 0 ? legs[i - 1].arr : leg.dep - BEFORE_FIRST_S,
    progress: len > 0 ? sailedDistance(len, leg.arr - leg.dep, now - leg.dep) / len : 0,
  };
}

/** Timed path: the current wait and crossing plus the next two, so it never runs out between refreshes. */
export function ferryPath(run: FerryRun, state: FerryState): PathPoint[] {
  const path: PathPoint[] = [];
  const push = (leg: FerryLeg, dist: number, t: number) => {
    const [lon, lat] = leg.line.pointAt(leg.d0 + dist);
    path.push([lon, lat, t]);
  };
  push(state.leg, 0, state.since);
  for (const leg of run.legs.slice(state.legIndex, state.legIndex + 3)) {
    const len = leg.d1 - leg.d0;
    const total = leg.arr - leg.dep;
    for (let t = 0; t < total; t += SAMPLE_S) push(leg, sailedDistance(len, total, t), leg.dep + t);
    push(leg, len, leg.arr);
  }
  return path;
}

/** The two docks of the current crossing, with the times this ferry is expected to be there. */
export function ferryStops(run: FerryRun, state: FerryState): TripStop[] {
  const { leg, since } = state;
  const next = run.legs[state.legIndex + 1];
  const timed = (s: TripStop, arrival: number, departure: number | null): TripStop =>
    ({ ...s, arrival, departure, scheduledArrival: arrival, scheduledDeparture: departure });
  return [timed(leg.from, since, leg.dep), timed(leg.to, leg.arr, next?.dep ?? null)];
}
