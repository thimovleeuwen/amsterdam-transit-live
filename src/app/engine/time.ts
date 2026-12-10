/** Europe/Amsterdam calendar helpers for GTFS service days. */

const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit' });
const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const offsetFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Amsterdam', timeZoneName: 'longOffset' });

/** YYYYMMDD in Europe/Amsterdam, offset by `days`. */
export function amsterdamDate(offsetDays = 0, now = Date.now()): string {
  const parts = dateFmt.formatToParts(new Date(now + offsetDays * 86_400_000));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}${get('month')}${get('day')}`;
}

/** Seconds since local midnight in Europe/Amsterdam. */
export function amsterdamSecondsOfDay(now = Date.now()): number {
  const parts = timeFmt.formatToParts(new Date(now));
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return get('hour') * 3600 + get('minute') * 60 + get('second') + (now % 1000) / 1000;
}

/** Day number of a YYYYMMDD date (for differences in days). */
export const dayIndex = (yyyymmdd: string) =>
  Date.UTC(Number(yyyymmdd.slice(0, 4)), Number(yyyymmdd.slice(4, 6)) - 1, Number(yyyymmdd.slice(6, 8))) / 86_400_000;

/** Epoch seconds for a GTFS time (seconds after the service day's local midnight). */
export function serviceTimeToEpoch(serviceDate: string, seconds: number): number {
  const y = Number(serviceDate.slice(0, 4)), m = Number(serviceDate.slice(4, 6)) - 1, d = Number(serviceDate.slice(6, 8));
  // Local noon is never near a DST switch, so its UTC offset is the service day's offset.
  const name = offsetFmt.formatToParts(new Date(Date.UTC(y, m, d, 12))).find((p) => p.type === 'timeZoneName')!.value;
  const match = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
  const offsetMin = match ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : 0;
  return Date.UTC(y, m, d) / 1000 - offsetMin * 60 + seconds;
}
