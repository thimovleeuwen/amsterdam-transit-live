/** Shared between the Angular app and the Node feed server (type-only). */

export type VehicleKind = 'bus' | 'tram' | 'ferry';

/** `live` = GPS position from the GTFS-realtime feed; `scheduled` = estimated from the timetable. */
export type PositionSource = 'live' | 'scheduled';

/** [lon, lat, epochSeconds] – where a vehicle is expected to be at that time. */
export type PathPoint = [number, number, number];

export interface Vehicle {
  id: string;
  kind: VehicleKind;
  source: PositionSource;
  /** Public line number, e.g. "22" or "F3". */
  line: string;
  routeName: string;
  /** Operator / agency code, e.g. GVB, CXX, EBS. */
  operator: string;
  headsign: string | null;
  lat: number;
  lon: number;
  /** Degrees clockwise from north, when known. */
  bearing: number | null;
  /** Unix epoch seconds of the position. */
  timestamp: number;
  vehicleNumber: string | null;
  status: string | null;
  nextStop: string | null;
  /**
   * Predicted movement along the street route, starting at the last GPS fix (live) or now
   * (timetable). The map animates along it in real time; null when no route is known.
   */
  path: PathPoint[] | null;
}

export interface VehiclesResponse {
  /** Unix epoch ms when the server produced this response. */
  generatedAt: number;
  /** Unix epoch seconds from the realtime feed header. */
  feedTimestamp: number | null;
  /** Service date (YYYYMMDD) the timetable data was built for. */
  timetableDate: string | null;
  vehicles: Vehicle[];
  warnings: string[];
}

export interface TripStop {
  stopId: string;
  name: string;
  lat: number;
  lon: number;
  /** Expected (realtime) or scheduled times, Unix epoch seconds. */
  arrival: number | null;
  departure: number | null;
  scheduledArrival: number | null;
  scheduledDeparture: number | null;
}

export interface TripDetails {
  vehicleId: string;
  kind: VehicleKind;
  source: PositionSource;
  line: string;
  operator: string;
  headsign: string | null;
  /** True when the times are realtime predictions, false when they are the timetable. */
  realtime: boolean;
  stops: TripStop[];
  /** Index of the stop the vehicle is at or last passed (-1 = not departed yet). */
  currentIndex: number;
  atStop: boolean;
  /** Index of the stop the vehicle is heading to, null at the end of the trip. */
  nextIndex: number | null;
  /** 0..1 progress between stops[currentIndex] and stops[nextIndex]. */
  progress: number;
  /** Street geometry of the whole trip ([lon, lat] pairs), when known. */
  shape: [number, number][] | null;
  /** For each stop, the index of the shape vertex nearest to it. */
  stopShapeIndex: number[] | null;
  /** Delay at the next stop in seconds (positive = late). */
  delaySec: number | null;
  /** Unix epoch ms when the server produced this. */
  generatedAt: number;
}
