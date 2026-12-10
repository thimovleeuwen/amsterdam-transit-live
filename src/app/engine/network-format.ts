/**
 * Format of the static data files in public/data/, written by scripts/build-data.ts
 * (daily, in the GitHub Pages workflow) and read by the browser engine. Types only.
 */

/** [agency, shortName, longName, routeType] */
export type RouteRow = [string, string, string, number];
/** [name, lat, lon] */
export type StopRow = [string, number, number];
/** [routeId, headsign, shapeId ('' if none)] */
export type TripRow = [string, string, string];
/** [stopId, arrivalSec, departureSec] – seconds after the service day's midnight */
export type StopTimeRow = [string, number, number];

export interface FerryTripRow {
  tripId: string;
  routeId: string;
  headsign: string;
  serviceDates: string[];
  stops: StopTimeRow[];
}

/** data/network.json */
export interface NetworkFile {
  /** Service date (YYYYMMDD) the data was built for. */
  builtFor: string;
  /** Unix epoch ms. */
  generatedAt: number;
  routes: Record<string, RouteRow>;
  stops: Record<string, StopRow>;
  trips: Record<string, TripRow>;
  /** shapeId -> encoded polyline (Google polyline algorithm, precision 1e5, lat/lon order). */
  shapes: Record<string, string>;
  ferryTrips: FerryTripRow[];
}

/** data/stoptimes/<routeId>.json: tripId -> timetabled stops (bus trips serving Amsterdam). */
export type StopTimesFile = Record<string, StopTimeRow[]>;
