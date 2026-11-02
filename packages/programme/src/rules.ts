/**
 * The schedule as blyxa stores it: rules, never dated occurrences.
 *
 * `GET /exports/<app>/schedule-rules` (Radio Z: `radioz-programm`) serves one row per Sendeplatz
 * of a show that is on air: an ISO weekday, a start hour and a duration in
 * the station's time zone, the weeks of the month (`1-5`, `2,4`, `-1` = the
 * last one), the months, the hours to the repeat, and the two flags of the
 * old sheet (`overrides` = O:, `noMerge` = N:), plus the show's name, slug and
 * caption and the slot's variant. blyxa expands nothing; `airings.ts` does.
 */

export interface ScheduleRule {
  /** The Sendeplatz's id in blyxa; null when the row has none. */
  id: string | null;
  /** What airs: adjacent hours merge when they carry the same show. The
   *  slug, else the name. */
  show: string;
  slug: string;
  name: string;
  caption: string | null;
  /** The slot's variant ("Best of"); for information only. */
  info: string | null;
  /** ISO weekday, 1 = Monday … 7 = Sunday. */
  weekday: number;
  startHour: number;
  durationHours: number;
  /** As stored: "1-5", "2,4", "-1". Empty means every week. */
  weeksOfMonth: string;
  /** As stored: "1-12", "3,6,9". Empty means every month. */
  monthsOfYear: string;
  /** Hours from each of its hours to the repeat; null = none. */
  repeatOffset: number | null;
  /** Takes the hour from whatever else falls on it. */
  overrides: boolean;
  /** Never merged with the next hour into one airing. */
  noMerge: boolean;
}

/** `1-5`, `2,4`, `-1`, `2,4,6,8,10,12` -> numbers. Anything unreadable is
 *  dropped. A number is a list of one. */
export function expandNumbers(raw: unknown): number[] {
  if (typeof raw === 'number' && Number.isFinite(raw)) return [raw];
  if (typeof raw !== 'string') return [];
  const out: number[] = [];
  for (const part of raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    const range = /^(-?\d+)\s*-\s*(-?\d+)$/.exec(part);
    if (range) {
      for (let n = Number(range[1]); n <= Number(range[2]); n++) out.push(n);
    } else if (/^-?\d+$/.test(part)) {
      out.push(Number(part));
    }
  }
  return out;
}

const asString = (v: unknown): string | null => (typeof v === 'string' && v.length ? v : null);

const asNumber = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim().length && Number.isFinite(Number(v))) return Number(v);
  return null;
};

const asList = (v: unknown): string =>
  typeof v === 'number' ? String(v) : typeof v === 'string' ? v : '';

/**
 * One row of the export as a rule, or null when it cannot be read: neither
 * name nor slug, a weekday outside 1–7, a start outside 0–23 or a duration
 * outside (0, 24]. A broken rule matches nothing rather than everything.
 */
export function parseRule(row: unknown): ScheduleRule | null {
  if (!row || typeof row !== 'object') return null;
  const o = row as Record<string, unknown>;
  const slug = asString(o.slug) ?? '';
  const name = asString(o.name) ?? slug;
  const weekday = asNumber(o.weekday);
  const startHour = asNumber(o.startHour);
  const durationHours = asNumber(o.durationHours) ?? 1;
  if (!name) return null;
  if (weekday === null || !(weekday >= 1 && weekday <= 7)) return null;
  if (startHour === null || !(startHour >= 0 && startHour < 24)) return null;
  if (!(durationHours > 0 && durationHours <= 24)) return null;
  const repeatOffset = asNumber(o.repeatOffset);
  return {
    id: asString(o.id),
    show: slug || name,
    slug,
    name,
    caption: asString(o.caption),
    info: asString(o.info),
    weekday,
    startHour,
    durationHours,
    weeksOfMonth: asList(o.weeksOfMonth),
    monthsOfYear: asList(o.monthsOfYear),
    repeatOffset: repeatOffset ? repeatOffset : null,
    overrides: o.overrides === true,
    noMerge: o.noMerge === true,
  };
}

/** The rows of the `schedule-rules` export as rules; unreadable rows are
 *  skipped and handed to `onSkip`. */
export function parseRules(rows: unknown, onSkip?: (row: unknown) => void): ScheduleRule[] {
  if (!Array.isArray(rows)) return [];
  const out: ScheduleRule[] = [];
  for (const row of rows) {
    const rule = parseRule(row);
    if (rule) out.push(rule);
    else onSkip?.(row);
  }
  return out;
}
