export interface Bbox { south: number; west: number; north: number; east: number }

/** Greater Amsterdam (incl. Zaandam, Amstelveen, Diemen, Schiphol, Zuidoost). */
export const AMSTERDAM_BBOX: Bbox = { south: 52.27, west: 4.72, north: 52.44, east: 5.07 };

export const inBbox = (lat: number, lon: number, b: Bbox) =>
  lat >= b.south && lat <= b.north && lon >= b.west && lon <= b.east;

const rad = (d: number) => (d * Math.PI) / 180;

export function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.sqrt(a));
}

export function bearingDegrees(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const y = Math.sin(rad(lon2 - lon1)) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lon2 - lon1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}
