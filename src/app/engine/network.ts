import type { FerryTripRow, NetworkFile, RouteRow, StopRow, StopTimeRow, StopTimesFile, TripRow } from './network-format';

export const isBusType = (t: number) => t === 3 || (t >= 700 && t < 800);
export const isFerryType = (t: number) => t === 4 || t === 1000 || t === 1200;
export const isTramType = (t: number) => t === 0 || (t >= 900 && t < 1000);

export interface Route { agency: string; shortName: string; longName: string; type: number }
export interface Stop { name: string; lat: number; lon: number }

/** The static network (routes, stops, trips, shapes) loaded from data/ on GitHub Pages. */
export class Network {
  readonly builtFor: string;
  readonly ferryTrips: FerryTripRow[];
  private readonly routes: Record<string, RouteRow>;
  private readonly stopRows: Record<string, StopRow>;
  private readonly trips: Record<string, TripRow>;
  private readonly encodedShapes: Record<string, string>;
  private readonly shapeCache = new Map<string, number[]>();
  private readonly stopTimes = new Map<string, Promise<StopTimesFile | null>>();
  private readonly dataUrl: string;

  private constructor(file: NetworkFile, dataUrl: string) {
    this.builtFor = file.builtFor;
    this.routes = file.routes;
    this.stopRows = file.stops;
    this.trips = file.trips;
    this.encodedShapes = file.shapes;
    this.ferryTrips = file.ferryTrips;
    this.dataUrl = dataUrl;
  }

  static async load(dataUrl = 'data', cacheBust?: string): Promise<Network> {
    const res = await fetch(`${dataUrl}/network.json${cacheBust ? `?v=${cacheBust}` : ''}`);
    if (!res.ok) throw new Error(`Timetable data missing (HTTP ${res.status}). Run \`npm run build:data\`.`);
    return new Network((await res.json()) as NetworkFile, dataUrl);
  }

  route(id: string): Route | null {
    const r = this.routes[id];
    return r ? { agency: r[0], shortName: r[1], longName: r[2], type: r[3] } : null;
  }

  stop(id: string): Stop | null {
    const s = this.stopRows[id];
    return s ? { name: s[0], lat: s[1], lon: s[2] } : null;
  }

  headsign(tripId: string): string | null {
    return this.trips[tripId]?.[1] || null;
  }

  tripRoute(tripId: string): string | null {
    return this.trips[tripId]?.[0] || null;
  }

  /** Street geometry of a trip as a flat [lon, lat, …] array, or null. */
  tripShape(tripId: string): number[] | null {
    const id = this.trips[tripId]?.[2];
    if (!id || !this.encodedShapes[id]) return null;
    let flat = this.shapeCache.get(id);
    if (!flat) {
      flat = decodePolyline(this.encodedShapes[id]);
      this.shapeCache.set(id, flat);
    }
    return flat;
  }

  /** Timetabled stops of a bus trip (fetched per route on first use). */
  async plannedStops(tripId: string): Promise<StopTimeRow[] | null> {
    const routeId = this.tripRoute(tripId);
    if (!routeId) return null;
    let file = this.stopTimes.get(routeId);
    if (!file) {
      file = fetch(`${this.dataUrl}/stoptimes/${encodeURIComponent(encodeURIComponent(routeId))}.json`)
        .then((r) => (r.ok ? (r.json() as Promise<StopTimesFile>) : null))
        .catch(() => null);
      this.stopTimes.set(routeId, file);
    }
    return (await file)?.[tripId] ?? null;
  }
}

/** Decode a Google encoded polyline (lat/lon, 1e5) into a flat [lon, lat, …] array. */
function decodePolyline(str: string): number[] {
  const out: number[] = [];
  let i = 0, lat = 0, lon = 0;
  const next = () => {
    let result = 0, shift = 0, b: number;
    do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < str.length) {
    lat += next();
    lon += next();
    out.push(lon / 1e5, lat / 1e5);
  }
  return out;
}
