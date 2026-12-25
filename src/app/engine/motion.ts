/**
 * Route geometry helpers: project positions/stops onto a route's street shape and build a
 * timed path ([lon, lat, epochSec] points) the dashboard can animate along in real time.
 */
import type { PathPoint, TripStop } from '../models/vehicle';

const LAT0 = 52.37;
const M_PER_DEG_LAT = 110_540;
const M_PER_DEG_LON = 111_320 * Math.cos((LAT0 * Math.PI) / 180);

/** Assumed speed when predictions are missing or already overdue (≈ 25 km/h). */
const FALLBACK_SPEED = 7;

export class Polyline {
  readonly lon: number[] = [];
  readonly lat: number[] = [];
  readonly x: number[] = [];
  readonly y: number[] = [];
  /** Cumulative distance in metres at each vertex. */
  readonly cum: number[] = [];

  constructor(flat: number[]) {
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const lon = flat[i], lat = flat[i + 1];
      const x = lon * M_PER_DEG_LON, y = lat * M_PER_DEG_LAT;
      const n = this.x.length;
      if (n && x === this.x[n - 1] && y === this.y[n - 1]) continue;
      this.cum.push(n ? this.cum[n - 1] + Math.hypot(x - this.x[n - 1], y - this.y[n - 1]) : 0);
      this.lon.push(lon); this.lat.push(lat); this.x.push(x); this.y.push(y);
    }
  }

  get length(): number { return this.cum[this.cum.length - 1] ?? 0; }

  /** Nearest point on the line (optionally only between distances lo..hi): distance along + offset. */
  project(lon: number, lat: number, lo = -Infinity, hi = Infinity): { dist: number; offset: number } {
    const px = lon * M_PER_DEG_LON, py = lat * M_PER_DEG_LAT;
    let best = { dist: 0, offset: Infinity };
    for (let i = 0; i < this.x.length - 1; i++) {
      if (this.cum[i + 1] < lo || this.cum[i] > hi) continue;
      const ax = this.x[i], ay = this.y[i], dx = this.x[i + 1] - ax, dy = this.y[i + 1] - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
      const off = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (off < best.offset) best = { dist: this.cum[i] + t * Math.sqrt(len2), offset: off };
    }
    if (best.offset === Infinity && (lo !== -Infinity || hi !== Infinity)) return this.project(lon, lat);
    return best;
  }

  /**
   * Nearest point on the line, preferring the stretch between `lo` and `hi`. Where the line passes
   * the same spot twice (loops, out-and-back) that picks the right pass; a point clearly somewhere
   * else on the line is still found there.
   */
  projectNear(lon: number, lat: number, lo: number, hi: number): { dist: number; offset: number } {
    const px = lon * M_PER_DEG_LON, py = lat * M_PER_DEG_LAT;
    let best = { dist: 0, offset: Infinity };
    let bestCost = Infinity;
    for (let i = 0; i < this.x.length - 1; i++) {
      const ax = this.x[i], ay = this.y[i], dx = this.x[i + 1] - ax, dy = this.y[i + 1] - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
      const offset = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      const dist = this.cum[i] + t * Math.sqrt(len2);
      const cost = offset + Math.min(60, 0.05 * Math.max(0, lo - dist, dist - hi));
      if (cost < bestCost) { bestCost = cost; best = { dist, offset }; }
    }
    return best;
  }

  pointAt(dist: number): [number, number] {
    const d = Math.max(0, Math.min(this.length, dist));
    let i = 0;
    while (i < this.cum.length - 2 && this.cum[i + 1] < d) i++;
    const seg = this.cum[i + 1] - this.cum[i];
    const t = seg ? (d - this.cum[i]) / seg : 0;
    return [this.lon[i] + (this.lon[i + 1] - this.lon[i]) * t, this.lat[i] + (this.lat[i + 1] - this.lat[i]) * t];
  }

  /** Vertices strictly between two distances. */
  verticesBetween(d0: number, d1: number): { dist: number; lon: number; lat: number }[] {
    const out = [];
    for (let i = 0; i < this.cum.length; i++) {
      if (this.cum[i] > d0 && this.cum[i] < d1) out.push({ dist: this.cum[i], lon: this.lon[i], lat: this.lat[i] });
    }
    return out;
  }

  /** Coordinates of the whole line. */
  coords(): [number, number][] {
    return this.lon.map((lon, i) => [lon, this.lat[i]]);
  }
}

/** Distance along the line of each stop, kept in order (handles loops / routes passing a stop twice). */
export function stopDistances(line: Polyline, stops: { lat: number; lon: number }[]): number[] {
  const out: number[] = [];
  let from = 0;
  for (const s of stops) {
    // Search forward from the previous stop, nearby first to avoid snapping to a later pass;
    // look further ahead when the stop isn't there (motorway stretches between stops).
    let p = line.project(s.lon, s.lat, from, from + 3000);
    for (const reach of [8000, Infinity]) {
      if (p.offset <= 100) break;
      const further = line.project(s.lon, s.lat, from, from + reach);
      if (further.offset < p.offset) p = further;
    }
    const d = Math.max(from, p.dist);
    out.push(d);
    from = d;
  }
  return out;
}

const round = (v: number, f: number) => Math.round(v * f) / f;

/**
 * Keyframes [distance along the line, epoch seconds] for a vehicle: starts at its position at
 * `startTime`, then arrives at / departs from the upcoming stops at their (expected) times.
 */
export function buildKeys(opts: {
  stopDist: number[];
  stops: TripStop[];
  startDist: number;
  startTime: number;
  /** First stop index still ahead of the vehicle. */
  nextIndex: number | null;
  /** If the vehicle is standing at a stop, when it leaves. */
  dwellUntil?: number | null;
  horizonSec?: number;
}): [number, number][] {
  const { stopDist, stops, startDist, startTime } = opts;
  const horizonEnd = startTime + (opts.horizonSec ?? 15 * 60);
  const keys: [number, number][] = [[startDist, startTime]];
  if (opts.dwellUntil && opts.dwellUntil > startTime) keys.push([startDist, opts.dwellUntil]);

  for (let i = opts.nextIndex ?? stops.length; i < stops.length; i++) {
    const [lastD, lastT] = keys[keys.length - 1];
    const d = stopDist[i];
    if (d <= lastD + 1) continue; // already past (or at) this stop
    const minT = lastT + (d - lastD) / 20; // never faster than ~70 km/h
    let arr = stops[i].arrival ?? stops[i].departure;
    if (arr == null || arr < minT) arr = Math.max(minT, lastT + (d - lastD) / FALLBACK_SPEED);
    let dep = stops[i].departure ?? arr;
    if (dep < arr) dep = arr;
    keys.push([d, arr]);
    if (dep > arr) keys.push([d, dep]);
    if (arr > horizonEnd) break;
  }
  return keys;
}

/** Distance along the line at a time, and whether the vehicle is standing still at that moment. */
export function keysAt(keys: [number, number][], time: number): { dist: number; standing: boolean } {
  if (time <= keys[0][1]) return { dist: keys[0][0], standing: keys.length > 1 && keys[1][0] === keys[0][0] };
  for (let k = 1; k < keys.length; k++) {
    const [d0, t0] = keys[k - 1];
    const [d1, t1] = keys[k];
    if (time < t1) return { dist: d0 + ((d1 - d0) * (time - t0)) / (t1 - t0), standing: d1 === d0 };
  }
  return { dist: keys[keys.length - 1][0], standing: true };
}

/** Timed path along the street shape through the keyframes. */
export function keysToPath(line: Polyline, keys: [number, number][]): PathPoint[] {
  const path: PathPoint[] = [];
  const push = (lon: number, lat: number, t: number) => path.push([round(lon, 1e6), round(lat, 1e6), round(t, 10)]);
  const [lon0, lat0] = line.pointAt(keys[0][0]);
  push(lon0, lat0, keys[0][1]);
  for (let k = 1; k < keys.length; k++) {
    const [d0, t0] = keys[k - 1];
    const [d1, t1] = keys[k];
    if (d1 > d0) {
      for (const v of line.verticesBetween(d0, d1)) push(v.lon, v.lat, t0 + ((v.dist - d0) / (d1 - d0)) * (t1 - t0));
    }
    const [lon, lat] = line.pointAt(d1);
    push(lon, lat, t1);
  }
  return path;
}
