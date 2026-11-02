/**
 * Calendar days ("2026-10-25") and the wall clock of one time zone.
 *
 * A day is not an instant: it has no zone and no time of day, so day
 * arithmetic here is plain calendar arithmetic on midnight UTC. Only where a
 * wall-clock hour becomes an instant does the zone come in (`instantOf`).
 */
import { DateTime } from 'luxon';

const DAY_MS = 86_400_000;

const dayMs = (day: string): number => Date.parse(`${day}T00:00:00.000Z`);

export function addDays(day: string, n: number): string {
  return new Date(dayMs(day) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `a` to `b`; negative when `b` is earlier. */
export function daysBetween(a: string, b: string): number {
  return Math.round((dayMs(b) - dayMs(a)) / DAY_MS);
}

/** ISO weekday of a day: 1 is Monday, 7 is Sunday. */
export function isoWeekday(day: string): number {
  const d = new Date(dayMs(day)).getUTCDay();
  return d === 0 ? 7 : d;
}

/** The day an instant falls on in `zone` (default: luxon's default zone). */
export function dayOf(atMs: number, zone?: string): string {
  return DateTime.fromMillis(atMs, zone ? { zone } : {}).toISODate() as string;
}

/**
 * The instant a wall-clock hour of a day begins in `zone`. `hour` may be 24
 * or more (a show running past midnight ends on the next day's clock). An
 * hour the clocks skip in spring starts when the clock reaches the next one;
 * the hour they repeat in autumn starts at its first occurrence.
 */
export function instantOf(day: string, hour: number, zone?: string): number {
  const d = addDays(day, Math.floor(hour / 24));
  const [year, month, date] = d.split('-').map(Number);
  const opts = zone ? { zone } : {};
  const ms = DateTime.fromObject({ year, month, day: date, hour: hour % 24 }, opts).toMillis();
  // The hour the clocks repeat in autumn happens twice; it begins at the
  // first, so that the hour lasts both and nothing falls between two airings.
  const earlier = DateTime.fromMillis(ms - 3_600_000, opts);
  return earlier.toISODate() === d && earlier.hour === hour % 24 ? earlier.toMillis() : ms;
}
