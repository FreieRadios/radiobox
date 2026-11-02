/**
 * The blyxa programme source against the xlsx reader: the same programme,
 * once as the sheet's cells and once as blyxa's export rows, has to expand
 * to the same grid — that is the acceptance test the switch depends on.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const WORKSHEET = [
  [
    'Broadcast Title',
    'Caption',
    'Genre',
    'Status',
    'Mon',
    'Tue',
    'Wed',
    'Thu',
    'Fri',
    'Sat',
    'Sun',
  ],
  [
    'Morgenmagazin',
    'Früh wach',
    'Information Startseite',
    null,
    'M:[1-12], D:[1-5], H:[7,8], R:12',
    'M:[1-12], D:[1-5], H:[7,8], R:12',
    'M:[1-12], D:[1-5], H:[7,8], R:12',
    'M:[1-12], D:[1-5], H:[7,8], R:12',
    'M:[1-12], D:[1-5], H:[7,8], R:12',
  ],
  [
    'Nachtfalter',
    'Spät dran',
    'Musik',
    'Draft',
    null,
    null,
    null,
    null,
    null,
    'M:[1-12], D:[2,4], H:[22,23], R:12, I:"Best of", N:true',
    'M:[1-12], D:[-1], H:[22,23], R:12',
  ],
  [
    'Sondersendung',
    'Einmal im Monat',
    'Kultur',
    null,
    'M:[1,2,3,4,5,6,7,8,9,10,11,12], D:[1], H:[7], R:12, O:true',
  ],
];

jest.mock('../src/helper/files', () => {
  const actual = jest.requireActual('../src/helper/files');
  return {
    ...actual,
    dataFromXlsx: jest.fn(() => WORKSHEET),
    getPath: (p: string) => p,
  };
});

import { DateTime } from 'luxon';
import BroadcastSchema from '../src/classes/broadcast-schema';
import BroadcastSchedule from '../src/classes/broadcast-schedule';
import BroadcastSourceBlyxa, {
  broadcastsFromBlyxa,
  hoursByWeekday,
  schedulesFromRule,
} from '../src/classes/broadcast-source-blyxa';
import { diffGrids, textsByShow } from '../src/helper/schedule-diff';
import { BroadcastSource } from '../src/types/types';

const rule = (
  name: string,
  slug: string,
  weekday: number,
  startHour: number,
  durationHours: number,
  rest: Record<string, unknown> = {}
) => ({
  id: `${slug}-${weekday}`,
  name,
  slug,
  caption: null,
  info: null,
  weekday,
  startHour,
  durationHours,
  weeksOfMonth: '1-5',
  monthsOfYear: '1-12',
  repeatOffset: 12,
  overrides: false,
  noMerge: false,
  ...rest,
});

const RULES = [
  ...[1, 2, 3, 4, 5].map((d) =>
    rule('Morgenmagazin', 'morgenmagazin', d, 7, 2, { caption: 'Früh wach' })
  ),
  rule('Nachtfalter', 'nachtfalter', 6, 22, 2, {
    caption: 'Spät dran',
    weeksOfMonth: '2,4',
    info: 'Best of',
    noMerge: true,
  }),
  rule('Nachtfalter', 'nachtfalter', 7, 22, 2, { caption: 'Spät dran', weeksOfMonth: '-1' }),
  rule('Sondersendung', 'sondersendung', 1, 7, 1, {
    caption: 'Einmal im Monat',
    weeksOfMonth: '1',
    overrides: true,
  }),
];

const SHOWS = [
  {
    slug: 'morgenmagazin',
    titel: 'Morgenmagazin',
    genres: 'Information',
    startseite: true,
    uploadAsDraft: null,
  },
  {
    slug: 'nachtfalter',
    titel: 'Nachtfalter',
    genres: 'Musik',
    startseite: false,
    uploadAsDraft: true,
  },
  {
    slug: 'sondersendung',
    titel: 'Sondersendung',
    genres: 'Kultur',
    startseite: null,
    uploadAsDraft: false,
  },
];

const STATION = 'Testradio';

const build = (source: BroadcastSource, weeks = 6) => {
  // A Monday; six weeks cover a 2nd/4th and a last Saturday.
  const dateStart = DateTime.fromISO('2026-10-05T00:00:00');
  return new BroadcastSchedule({
    schema: source,
    dateStart,
    dateEnd: dateStart.plus({ weeks }),
    repeatPadding: 1,
  });
};

const blyxaSource = (rules: unknown = RULES, shows: unknown = SHOWS): BroadcastSource => ({
  stationName: STATION,
  getBroadcasts: () => broadcastsFromBlyxa(rules, shows, STATION),
});

describe('blyxa rows -> broadcasts', () => {
  test('weeks and months are read as ranges, lists and the last week', () => {
    const weeks = (weeksOfMonth: unknown) =>
      schedulesFromRule({ ...RULES[0], weeksOfMonth })[0].nthWeekdaysOfMonth;
    expect(weeks('1-5')).toEqual([1, 2, 3, 4, 5]);
    expect(weeks('2,4')).toEqual([2, 4]);
    expect(weeks('-1')).toEqual([-1]);
    expect(weeks(3)).toEqual([3]);
    const months = (monthsOfYear: unknown) =>
      schedulesFromRule({ ...RULES[0], monthsOfYear })[0].monthsOfYear;
    expect(months('3,6,9')).toEqual([3, 6, 9]);
  });

  test('an empty or missing list means every week and every month, spelled out', () => {
    // The package reads "" as "every"; BroadcastSchedule matches no month
    // on an empty monthsOfYear, so the source spells the lists out.
    for (const empty of ['', null, undefined]) {
      const [schedule] = schedulesFromRule({
        ...RULES[0],
        weeksOfMonth: empty,
        monthsOfYear: empty,
      });
      expect(schedule.nthWeekdaysOfMonth).toEqual([1, 2, 3, 4, 5]);
      expect(schedule.monthsOfYear).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    }
    const everyWeek = RULES.map((r, i) =>
      i < 5 ? { ...r, weeksOfMonth: '', monthsOfYear: undefined } : r
    );
    const diff = diffGrids(build(blyxaSource()).getGrid(), build(blyxaSource(everyWeek)).getGrid());
    expect(diff.schedule).toEqual([]);
  });

  test('hours past midnight move to the next weekday', () => {
    expect(hoursByWeekday(6, 22, 2)).toEqual([{ weekday: 6, dayOffset: 0, hoursOfDay: [22, 23] }]);
    expect(hoursByWeekday(7, 23, 2)).toEqual([
      { weekday: 7, dayOffset: 0, hoursOfDay: [23] },
      { weekday: 1, dayOffset: 1, hoursOfDay: [0] },
    ]);
    // The part after midnight keeps the week and month of the start day.
    const [, after] = schedulesFromRule({ ...RULES[6], weekday: 6, startHour: 23 });
    expect(after).toMatchObject({ weekday: 7, dayOffset: 1, hoursOfDay: [0] });
  });

  test('a rule becomes the schedule the sheet cell would have given', () => {
    const [schedule] = schedulesFromRule(RULES[5]);
    expect(schedule).toEqual({
      name: 'Nachtfalter',
      info: 'Best of',
      noMerge: true,
      weekday: 6,
      monthsOfYear: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      nthWeekdaysOfMonth: [2, 4],
      hoursOfDay: [22, 23],
      repeatOffset: 12,
    });
    // Absent flags are absent, as in the sheet, not false.
    expect('overrides' in schedule).toBe(false);
  });

  test('a rule that cannot be read is dropped, not guessed', () => {
    expect(schedulesFromRule({ ...RULES[0], weekday: 9 })).toBeNull();
    expect(schedulesFromRule({ ...RULES[0], startHour: 24 })).toBeNull();
    expect(schedulesFromRule({ ...RULES[0], name: '', slug: '' })).toBeNull();
    // A rule without a name but with a slug is read under the slug.
    expect(schedulesFromRule({ ...RULES[0], name: '' })[0].name).toBe('morgenmagazin');
    // No repeat offset stays undefined, which is what a cell without R: gives.
    expect(schedulesFromRule({ ...RULES[0], repeatOffset: null })[0].repeatOffset).toBeUndefined();
  });

  test("one broadcast per show, sorted by title, with the sheet's info columns", () => {
    const broadcasts = broadcastsFromBlyxa(RULES, SHOWS, STATION);
    expect(broadcasts.map((b) => b.name)).toEqual([
      'Morgenmagazin',
      'Nachtfalter',
      'Sondersendung',
    ]);
    expect(broadcasts[0].schedules).toHaveLength(5);
    expect(broadcasts[0].info).toEqual(['Früh wach', 'Information Startseite', '']);
    expect(broadcasts[1].info).toEqual(['Spät dran', 'Musik', 'Draft']);
    expect(broadcasts[2].info).toEqual(['Einmal im Monat', 'Kultur', '']);
    // getTitle is the shared one: station name and times work.
    const slot = build(blyxaSource())
      .getGrid()
      .find((s) => s.broadcast?.name === 'Nachtfalter');
    expect(broadcasts[1].getTitle(slot, ['name', 'startEndTime', 'station'])).toBe(
      'Nachtfalter - 22:00-23:00 - Testradio'
    );
  });

  test('a show the sendungen export does not know keeps its caption and nothing else', () => {
    const [b] = broadcastsFromBlyxa([RULES[7]], [], STATION);
    expect(b.info).toEqual(['Einmal im Monat', '', '']);
  });
});

describe('the same programme from the sheet and from blyxa', () => {
  test('expands to the same grid', () => {
    const xlsx = new BroadcastSchema({ schemaFile: 'ignored.xlsx', stationName: STATION });
    const left = build(xlsx).getGrid();
    const right = build(blyxaSource()).getGrid();
    const diff = diffGrids(left, right);
    // Six weeks of hours — one more than 6 × 7 × 24, for the end of DST on
    // 2026-10-25.
    expect(diff.slots).toBe(6 * 7 * 24 + 1);
    expect(diff.schedule).toEqual([]);
    expect(diff.texts).toEqual([]);
    expect(textsByShow(left, right)).toEqual([]);
    // The grid has what the fixtures promise: a special edition on the first
    // Monday, a Best-of on the 2nd/4th Saturday with its repeat 12 h later.
    const special = left.find((s) => s.start.toISO().startsWith('2026-10-05T07:00'));
    expect(special.broadcast.name).toBe('Sondersendung');
    expect(special.matches).toHaveLength(1);
    const bestOf = left.find((s) => s.start.toISO().startsWith('2026-10-10T22:00'));
    expect(bestOf.broadcast.name).toBe('Nachtfalter');
    const repeat = left.find((s) => s.start.toISO().startsWith('2026-10-11T10:00'));
    expect(repeat.matches[0].isRepeat).toBe(true);
    expect(repeat.repeatFrom.start.toISO()).toBe(bestOf.start.toISO());
  });

  test('reports a slot moved by an hour, and the texts apart from the schedule', () => {
    const xlsx = new BroadcastSchema({ schemaFile: 'ignored.xlsx', stationName: STATION });
    const left = build(xlsx).getGrid();

    const moved = RULES.map((r) =>
      r.slug === 'nachtfalter' && r.weekday === 6 ? { ...r, startHour: 21 } : r
    );
    const diff = diffGrids(left, build(blyxaSource(moved)).getGrid());
    // Six weeks hold three 2nd/4th Saturdays (Oct 10, 24, Nov 14): the first
    // hour of each original, the hour before it, and the two repeat hours.
    expect(diff.schedule.length).toBe(3 * 4);
    expect(diff.schedule[0].what).toBe('schedule');

    const shows = SHOWS.map((s) => (s.slug === 'nachtfalter' ? { ...s, uploadAsDraft: false } : s));
    const textDiff = diffGrids(left, build(blyxaSource(RULES, shows)).getGrid());
    expect(textDiff.schedule).toEqual([]);
    expect(textDiff.texts.length).toBeGreaterThan(0);
    expect(textsByShow(left, build(blyxaSource(RULES, shows)).getGrid())).toEqual([
      {
        name: 'Nachtfalter',
        left: '"Spät dran" | tags=Musik | draft=true',
        right: '"Spät dran" | tags=Musik | draft=false',
      },
    ]);
  });
});

describe('BroadcastSourceBlyxa', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'radiobox-blyxa-'));
  const cacheFile = path.join(tmp, 'schema', 'blyxa-schedule.json');
  const props = {
    baseUrl: 'http://blyxa.test',
    username: 'u',
    password: 'p',
    app: 'station',
    stationName: STATION,
    cacheFile,
  };

  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('asks for nothing before load() and serves the programme after', async () => {
    const calls: string[] = [];
    const connector = {
      exportRows: async (name: string, params?: Record<string, string>) => {
        calls.push(name + (params ? '?' + new URLSearchParams(params) : ''));
        return name === 'schedule-rules' ? RULES : SHOWS;
      },
    };
    const source = new BroadcastSourceBlyxa({ ...props, connector });
    expect(() => source.getBroadcasts()).toThrow(/load\(\)/);
    await source.load();
    expect(calls.sort()).toEqual(['schedule-rules', 'sendungen?status=aktiv']);
    expect(source.getBroadcasts().map((b) => b.name)).toEqual([
      'Morgenmagazin',
      'Nachtfalter',
      'Sondersendung',
    ]);
    expect(source.fromCache).toBe(false);
    expect(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).rules).toHaveLength(RULES.length);
  });

  test('falls back to the cached copy when blyxa is unreachable, and says so', async () => {
    const connector = {
      exportRows: async () => {
        throw new Error('ECONNREFUSED');
      },
    };
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const source = await new BroadcastSourceBlyxa({ ...props, connector }).load();
    expect(source.fromCache).toBe(true);
    expect(source.getBroadcasts()).toHaveLength(3);
    expect(errors.mock.calls[0][0]).toMatch(/using the copy of/);
    errors.mockRestore();

    // Without a cache there is no programme.
    const noCache = new BroadcastSourceBlyxa({
      ...props,
      cacheFile: path.join(tmp, 'none.json'),
      connector,
    });
    await expect(noCache.load()).rejects.toThrow(/no cached copy/);
  });
});

describe('BroadcastSourceBlyxa with its own session', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test('signs in and reads both exports of the app it was given', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      const json = url.endsWith('/auth/login')
        ? { token: 'access', refreshToken: 'refresh' }
        : { rows: url.includes('/schedule-rules') ? RULES : SHOWS };
      return { ok: true, status: 200, json: async () => json };
    }) as unknown as typeof fetch;
    const source = await new BroadcastSourceBlyxa({
      baseUrl: 'http://blyxa.test/',
      username: 'u',
      password: 'p',
      app: 'station',
      stationName: STATION,
    }).load();
    expect(source.getBroadcasts()).toHaveLength(3);
    expect(urls.sort()).toEqual([
      'http://blyxa.test/auth/login',
      'http://blyxa.test/exports/station/schedule-rules',
      'http://blyxa.test/exports/station/sendungen?status=aktiv',
    ]);
  });

  test('has no default app', () => {
    expect(
      () =>
        new BroadcastSourceBlyxa({ baseUrl: 'http://blyxa.test', app: '', stationName: STATION })
    ).toThrow(/BLYXA_APP/);
  });
});
