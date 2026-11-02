import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  BlyxaSession,
  expandNumbers,
  parseRules,
  parseRule,
  ScheduleRule,
} from '@freieradios/programme';
import { Broadcast, BroadcastSource, Schedule } from '../types/types';
import { makeBroadcast } from '../helper/broadcast';

/*
 * The programme as blyxa serves it, in the shape BroadcastSchema reads out
 * of the xlsx sheet — so BroadcastSchedule expands both the same way and
 * the two can be diffed (src/examples/schedule-parity.ts).
 *
 * Two exports of the station's programme app (BLYXA_APP):
 *  - `schedule-rules`: one row per Sendeplatz of a show that is on air —
 *    weekday (ISO, 1 = Monday), startHour, durationHours, weeksOfMonth
 *    ("1-5", "2,4", "-1" = the last), monthsOfYear, repeatOffset, overrides,
 *    noMerge, plus the show's name, slug and caption and the slot's info.
 *    Read by `parseRule` of @freieradios/programme, the same reader studiobox
 *    uses for "now and next".
 *  - `sendungen`: one row per show — slug, genres, startseite, uploadAsDraft —
 *    joined on the slug, because the recorder and the uploaders read the
 *    sheet's Genre and Status columns as `broadcast.info[1]` and `info[2]`.
 *
 * blyxa expands nothing: which dates a rule falls on, what repeats where and
 * which slots merge stays BroadcastSchedule's job, as with the sheet.
 * __tests__/programme-parity.test.ts pins that this gives the same airings as
 * the package's own expansion.
 */

export type BlyxaRow = Record<string, unknown>;

// The exports of one blyxa app; `BlyxaSession.exportRows` bound to the app,
// or anything that answers like it (tests).
export interface BlyxaExports {
  exportRows(name: string, params?: Record<string, string>): Promise<BlyxaRow[]>;
}

export type BroadcastSourceBlyxaProps = {
  baseUrl?: string;
  username?: string;
  password?: string;
  // The blyxa app whose exports are read (BLYXA_APP); no default.
  app: string;
  stationName?: string;
  // Where the last answer is kept, so a start without blyxa still has a
  // programme. Omit to keep nothing.
  cacheFile?: string;
  // For tests: the exports, instead of a session at baseUrl
  connector?: BlyxaExports;
};

type BlyxaCache = {
  fetchedAt: string;
  rules: BlyxaRow[];
  shows: BlyxaRow[];
};

// What the sheet's Status column says for a show whose recordings go up as
// drafts; the uploader only asks whether the cell is non-empty.
export const DRAFT_MARKER = 'Draft';
// The sheet listed it among the genres, and the uploads carry it as a
// category; blyxa keeps it as the flag it is.
export const STARTSEITE_TAG = 'Startseite';

const ALL_WEEKS = [1, 2, 3, 4, 5];
const ALL_MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

/*
 * A rule's weeks or months as numbers. The package reads an empty (or
 * unreadable) list as "every", BroadcastSchedule needs them spelled out — an
 * empty monthsOfYear would match no month there.
 */
const listOrAll = (raw: string, all: number[]): number[] => {
  const numbers = expandNumbers(raw);
  return numbers.length ? numbers : all;
};

const asString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length ? v : undefined;

/*
 * A rule's hours, by weekday. The sheet says `H:[22,23]` on one weekday
 * and continues a show past midnight in the next weekday's cell; blyxa says
 * startHour 22 and durationHours 2, so hours from 24 on go to the next
 * weekday here, with `dayOffset` 1: their week of the month and month stay
 * those of the day the slot began on, as in @freieradios/programme (a
 * last-Saturday show runs on into Sunday the 1st).
 */
export const hoursByWeekday = (
  weekday: number,
  startHour: number,
  durationHours: number
): { weekday: number; dayOffset: number; hoursOfDay: number[] }[] => {
  const byDay = new Map<number, { weekday: number; dayOffset: number; hoursOfDay: number[] }>();
  const count = Math.max(1, Math.round(durationHours));
  for (let i = 0; i < count; i++) {
    const hour = startHour + i;
    const dayOffset = Math.floor(hour / 24);
    const part = byDay.get(dayOffset) ?? {
      weekday: ((weekday - 1 + dayOffset) % 7) + 1,
      dayOffset,
      hoursOfDay: [],
    };
    part.hoursOfDay.push(hour % 24);
    byDay.set(dayOffset, part);
  }
  return [...byDay.values()];
};

/*
 * A schedule rule -> the Schedule blocks the sheet's cell would have given.
 */
export const schedulesOfRule = (rule: ScheduleRule): Schedule[] =>
  hoursByWeekday(rule.weekday, rule.startHour, rule.durationHours).map(
    (part) =>
      ({
        name: rule.name,
        ...(rule.info !== null ? { info: rule.info } : {}),
        ...(rule.overrides ? { overrides: true } : {}),
        ...(rule.noMerge ? { noMerge: true } : {}),
        weekday: part.weekday,
        ...(part.dayOffset ? { dayOffset: part.dayOffset } : {}),
        monthsOfYear: listOrAll(rule.monthsOfYear, ALL_MONTHS),
        nthWeekdaysOfMonth: listOrAll(rule.weeksOfMonth, ALL_WEEKS),
        hoursOfDay: part.hoursOfDay,
        repeatOffset: rule.repeatOffset ?? undefined,
      }) as Schedule
  );

/*
 * One schedule-rules row -> its Schedule blocks; null when the row cannot be
 * read (neither name nor slug, impossible time — `parseRule`).
 */
export const schedulesFromRule = (row: unknown): Schedule[] | null => {
  const rule = parseRule(row);
  return rule ? schedulesOfRule(rule) : null;
};

/*
 * The sheet's info columns for a show: caption, the genre tags separated by
 * blanks (the uploader splits them on the blank), and the draft marker.
 */
export const infoFromShow = (caption: string | undefined, show: BlyxaRow | undefined): string[] => {
  const tags = (asString(show?.genres) ?? '')
    .split(',')
    .map((tag) => tag.trim())
    .filter((tag) => tag.length);
  if (show?.startseite === true) tags.push(STARTSEITE_TAG);
  return [caption ?? '', tags.join(' '), show?.uploadAsDraft === true ? DRAFT_MARKER : ''];
};

/*
 * The rows of both exports -> Broadcasts, one per show, in the order of the
 * sheet (by title), with every one of its slots as a Schedule.
 */
export const broadcastsFromBlyxa = (
  rules: unknown,
  shows: unknown,
  stationName: string
): Broadcast[] => {
  const showsBySlug = new Map<string, BlyxaRow>();
  if (Array.isArray(shows)) {
    for (const show of shows) {
      const slug = asString((show as BlyxaRow)?.slug);
      if (slug) showsBySlug.set(slug, show as BlyxaRow);
    }
  }

  const byShow = new Map<
    string,
    { name: string; caption?: string; slug?: string; schedules: Schedule[] }
  >();
  const parsed = parseRules(rules, (raw) =>
    console.error('[blyxa] skipping unreadable schedule rule: ' + JSON.stringify(raw))
  );
  for (const rule of parsed) {
    const show = byShow.get(rule.show) ?? {
      name: rule.name,
      caption: rule.caption ?? undefined,
      slug: rule.slug || undefined,
      schedules: [],
    };
    show.schedules.push(...schedulesOfRule(rule));
    byShow.set(rule.show, show);
  }

  return [...byShow.values()]
    .sort((a, b) => a.name.localeCompare(b.name, 'de'))
    .map((show) =>
      makeBroadcast(
        show.name,
        infoFromShow(show.caption, show.slug ? showsBySlug.get(show.slug) : undefined),
        show.schedules,
        stationName
      )
    );
};

export default class BroadcastSourceBlyxa implements BroadcastSource {
  stationName: string;
  app: string;
  cacheFile?: string;
  private connector: BlyxaExports;
  private broadcasts: Broadcast[] | null = null;
  // When the programme in use was read from blyxa (or written to the cache)
  fetchedAt: string | null = null;
  // True when the programme in use came from the cache file, not from blyxa
  fromCache = false;

  constructor(props: BroadcastSourceBlyxaProps) {
    this.stationName = props.stationName;
    this.app = props.app;
    this.cacheFile = props.cacheFile;
    if (props.connector) {
      this.connector = props.connector;
    } else {
      if (!props.app) throw new Error('[blyxa] no app given (BLYXA_APP)');
      if (!props.baseUrl) throw new Error('[blyxa] no URL given (BLYXA_URL)');
      const session = new BlyxaSession({
        url: props.baseUrl,
        username: props.username ?? '',
        password: props.password ?? '',
        timeoutMs: 20000,
      });
      this.connector = {
        exportRows: (name, params) => session.exportRows(props.app, name, params),
      };
    }
  }

  /*
   * Reads both exports. When blyxa cannot be reached the last answer is used,
   * if there is one; without one there is no programme and this throws.
   */
  async load(): Promise<this> {
    let cache: BlyxaCache;
    try {
      const [rules, shows] = await Promise.all([
        this.connector.exportRows('schedule-rules'),
        this.connector.exportRows('sendungen', { status: 'aktiv' }),
      ]);
      cache = { fetchedAt: new Date().toISOString(), rules, shows };
      this.fromCache = false;
      this.writeCache(cache);
    } catch (e) {
      const cached = this.readCache();
      if (!cached) {
        throw new Error(
          `[blyxa] could not read the programme and have no cached copy: ${(e as Error).message}`
        );
      }
      console.error(
        `[blyxa] could not read the programme (${(e as Error).message}); using the copy of ${cached.fetchedAt} from ${this.cacheFile}`
      );
      cache = cached;
      this.fromCache = true;
    }
    this.fetchedAt = cache.fetchedAt;
    this.broadcasts = broadcastsFromBlyxa(cache.rules, cache.shows, this.stationName);
    console.log(
      `[blyxa] programme: ${this.broadcasts.length} broadcasts, ${cache.rules.length} slots (${this.fromCache ? 'cached ' : ''}${cache.fetchedAt})`
    );
    return this;
  }

  getBroadcasts(): Broadcast[] {
    if (!this.broadcasts) {
      throw new Error('[blyxa] BroadcastSourceBlyxa.load() has to run before getBroadcasts()');
    }
    return this.broadcasts;
  }

  private writeCache(cache: BlyxaCache) {
    if (!this.cacheFile) return;
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      fs.writeFileSync(this.cacheFile, JSON.stringify(cache, null, 2));
    } catch (e) {
      console.error(`[blyxa] could not write ${this.cacheFile}: ${(e as Error).message}`);
    }
  }

  private readCache(): BlyxaCache | null {
    if (!this.cacheFile || !fs.existsSync(this.cacheFile)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')) as BlyxaCache;
      if (!Array.isArray(parsed.rules)) return null;
      return { fetchedAt: parsed.fetchedAt ?? '?', rules: parsed.rules, shows: parsed.shows ?? [] };
    } catch {
      return null;
    }
  }
}
