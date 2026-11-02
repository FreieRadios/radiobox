/**
 * What airs when, expanded from the rules.
 *
 * The semantics are the station grid's (radiobox `BroadcastSchedule`), and
 * this is the same expansion as blyxa's own (`packages/shared/src/schedule.ts`,
 * used by the website's programme and "on air now"), so the studio and the
 * website never disagree about what is on:
 *
 * - A rule matches an hour when the weekday, the month, the week of the month
 *   and the hour all match. The n-th week is the n-th such weekday of the
 *   month (days 1–7 are the first); `-1` is the last one. A list that mixes
 *   both ("1,-1") needs both to hold.
 * - `overrides` clears whatever else matched the hour and keeps anything
 *   later from joining it.
 * - A rule with `repeatOffset` airs again that many hours after each of its
 *   hours, marked as a repeat. A repeat is never repeated again; it takes an
 *   hour that already has a show unless that show overrides.
 * - Adjacent hours of the same show merge into one airing, unless the rule of
 *   the first says `noMerge`.
 *
 * Hours are wall-clock hours, 24 to a day, and the repeat offset counts them
 * too: a show on Saturday at 13:00 repeated 24 hours later airs on Sunday at
 * 13:00 also on the night the clocks change. (radiobox's grid adds real hours
 * there, which shifted every repeat on 2026-10-25 by one.) Only when an
 * airing becomes an instant does the zone come in: in autumn the 02:00 hour
 * lasts two real hours, in spring an airing of only the skipped hour has no
 * air time and is left out.
 */
import { addDays, dayOf, daysBetween, instantOf, isoWeekday } from './days';
import { expandNumbers, ScheduleRule } from './rules';

/** One stretch of air time on the wall clock, possibly several merged hours.
 *  It may run past midnight (`startHour + hours` > 24). */
export interface WallAiring<R extends ScheduleRule = ScheduleRule> {
  rule: R;
  day: string;
  startHour: number;
  hours: number;
  isRepeat: boolean;
}

/** An airing with its instants in the station's zone. */
export interface Airing<R extends ScheduleRule = ScheduleRule> extends WallAiring<R> {
  slug: string;
  name: string;
  caption: string | null;
  startMs: number;
  endMs: number;
}

export interface ZoneOptions {
  /** IANA zone the rules are written in; default: luxon's default zone
   *  (the process's, unless `Settings.defaultZone` was set). */
  zone?: string;
}

type Match<R> = { rule: R; isRepeat: boolean };
type Hour<R> = { day: string; hour: number; matches: Match<R>[] };
type Parsed = { weeks: number[]; months: number[] };

const parsedLists = new WeakMap<ScheduleRule, Parsed>();
function lists(rule: ScheduleRule): Parsed {
  let p = parsedLists.get(rule);
  if (!p) {
    p = { weeks: expandNumbers(rule.weeksOfMonth), months: expandNumbers(rule.monthsOfYear) };
    parsedLists.set(rule, p);
  }
  return p;
}

function weekMatches(day: string, weeks: number[]): boolean {
  if (weeks.length === 0) return true;
  const date = Number(day.slice(8, 10));
  const daysInMonth = new Date(
    Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)
  ).getUTCDate();
  const nth = Math.ceil(date / 7);
  const isLast = date + 7 > daysInMonth;
  if (weeks.includes(-1) && !isLast) return false;
  const positive = weeks.filter((w) => w > 0);
  return positive.length === 0 || positive.includes(nth);
}

/**
 * Does the rule cover this hour of this day? Hours past midnight belong to
 * the day the slot starts on: a Saturday 23:00 slot of two hours covers
 * Sunday 00:00, and its week and month are Saturday's.
 */
function ruleMatches(rule: ScheduleRule, day: string, hour: number): boolean {
  for (let back = 0; back * 24 <= rule.startHour + rule.durationHours - 1; back++) {
    const h = hour + back * 24;
    if (h < rule.startHour || h >= rule.startHour + rule.durationHours) continue;
    const start = addDays(day, -back);
    if (rule.weekday !== isoWeekday(start)) continue;
    const { weeks, months } = lists(rule);
    if (months.length > 0 && !months.includes(Number(start.slice(5, 7)))) continue;
    if (weekMatches(start, weeks)) return true;
  }
  return false;
}

function push<R extends ScheduleRule>(slot: Hour<R>, match: Match<R>): void {
  if (match.rule.overrides) slot.matches = [];
  else if (slot.matches.some((m) => m.rule.overrides)) return;
  slot.matches.push(match);
}

/**
 * Every airing that begins on a day from `from` to `to` (both included,
 * "YYYY-MM-DD"), in order, on the wall clock. An airing that began the
 * evening before and runs past midnight is not among the next day's.
 */
export function wallAiringsBetween<R extends ScheduleRule>(
  rules: R[],
  from: string,
  to: string
): WallAiring<R>[] {
  // Repeats reach forward from earlier days, so the grid starts early enough
  // for the longest offset; merging reaches past `to`, so it ends a day late.
  const longest = Math.max(0, ...rules.map((r) => r.repeatOffset ?? 0));
  const first = addDays(from, -(Math.ceil(longest / 24) + 1));
  const last = addDays(to, 1);
  const grid: Hour<R>[] = [];
  for (let d = first; daysBetween(d, last) >= 0; d = addDays(d, 1)) {
    for (let h = 0; h < 24; h++) grid.push({ day: d, hour: h, matches: [] });
  }

  for (const slot of grid) {
    for (const rule of rules) {
      if (ruleMatches(rule, slot.day, slot.hour)) push(slot, { rule, isRepeat: false });
    }
  }
  // In grid order, and only from what was not itself a repeat.
  for (let i = 0; i < grid.length; i++) {
    for (const m of grid[i].matches.filter((x) => !x.isRepeat)) {
      if (!m.rule.repeatOffset) continue;
      const target = grid[i + m.rule.repeatOffset];
      if (target) push(target, { rule: m.rule, isRepeat: true });
    }
  }

  const airings: WallAiring<R>[] = [];
  let open: WallAiring<R> | null = null;
  for (const slot of grid) {
    // The hour's show is the last match that got in, as radiobox's
    // `slot.broadcast` is.
    const current = slot.matches[slot.matches.length - 1];
    if (!current) {
      open = null;
      continue;
    }
    if (open && open.rule.show === current.rule.show && !open.rule.noMerge) {
      open.hours++;
      continue;
    }
    open = {
      rule: current.rule,
      day: slot.day,
      startHour: slot.hour,
      hours: 1,
      isRepeat: current.isRepeat,
    };
    airings.push(open);
  }
  return airings.filter((a) => daysBetween(from, a.day) >= 0 && daysBetween(a.day, to) >= 0);
}

/** A wall-clock airing with its instants; null when it has no air time (an
 *  airing of only the hour the clocks skip in spring). */
export function toAiring<R extends ScheduleRule>(
  a: WallAiring<R>,
  opts: ZoneOptions = {}
): Airing<R> | null {
  const startMs = instantOf(a.day, a.startHour, opts.zone);
  const endMs = instantOf(a.day, a.startHour + a.hours, opts.zone);
  if (!(endMs > startMs)) return null;
  return {
    ...a,
    slug: a.rule.slug,
    name: a.rule.name,
    caption: a.rule.caption,
    startMs,
    endMs,
  };
}

/** Every airing that overlaps [fromMs, toMs), in order. */
export function airingsBetween<R extends ScheduleRule>(
  rules: R[],
  fromMs: number,
  toMs: number,
  opts: ZoneOptions = {}
): Airing<R>[] {
  if (!rules.length || !(toMs > fromMs)) return [];
  // The day before, for an airing that began then and is still on.
  const from = addDays(dayOf(fromMs, opts.zone), -1);
  const to = dayOf(toMs, opts.zone);
  const out: Airing<R>[] = [];
  for (const w of wallAiringsBetween(rules, from, to)) {
    const a = toAiring(w, opts);
    if (a && a.endMs > fromMs && a.startMs < toMs) out.push(a);
  }
  return out;
}

/** The airing on at `atMs`, or null when the plan has nothing then. */
export function airingAt<R extends ScheduleRule>(
  rules: R[],
  atMs: number,
  opts: ZoneOptions = {}
): Airing<R> | null {
  const on = airingsBetween(rules, atMs, atMs + 1, opts);
  return on.length ? on[on.length - 1] : null;
}

export interface NowAndNextOptions extends ZoneOptions {
  /** Only airings that are not repeats: somebody is at the microphone. */
  liveOnly?: boolean;
  /** How far ahead to look for the next airing, days (default 8). */
  horizonDays?: number;
}

export interface NowAndNext<R extends ScheduleRule = ScheduleRule> {
  /** On air at the instant asked; null in a gap of the plan. */
  now: Airing<R> | null;
  /** The first airing to begin after it (or after the instant, in a gap);
   *  null when none begins within the horizon. */
  next: Airing<R> | null;
}

/** What is on at `atMs` and what comes after it. */
export function nowAndNext<R extends ScheduleRule>(
  rules: R[],
  atMs: number,
  opts: NowAndNextOptions = {}
): NowAndNext<R> {
  const horizonMs = (opts.horizonDays ?? 8) * 86_400_000;
  const airings = airingsBetween(rules, atMs, atMs + horizonMs, opts).filter(
    (a) => !opts.liveOnly || !a.isRepeat
  );
  let now: Airing<R> | null = null;
  for (const a of airings) if (a.startMs <= atMs && atMs < a.endMs) now = a;
  const after = now ? now.endMs : atMs;
  const next = airings.find((a) => a !== now && a.startMs >= after && a.startMs > atMs) ?? null;
  return { now, next };
}
