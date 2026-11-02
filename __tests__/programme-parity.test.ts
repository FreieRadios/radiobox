/**
 * The autopilot and the studio read the same programme: blyxa's
 * schedule-rules, once through BroadcastSourceBlyxa + BroadcastSchedule (what
 * radiobox records, uploads and repeats) and once through
 * @freieradios/programme (what studiobox shows as "now and next", the same
 * expansion as blyxa's website). Over weeks without a clock change both have
 * to give the same airings: start, length, show and repeat flag.
 *
 * Two things on the radiobox side were wrong before this test (2026-10-28):
 * a slot without a repeat offset was made its own repeat (a second match,
 * repeatFrom = itself), and the hours of a single rule past midnight were
 * matched against the next day's week and month instead of the start day's.
 *
 * A third, found on 2026-10-25: radiobox counted a repeat offset in real
 * hours, so across a clock change every repeat landed an hour early (autumn)
 * or late (spring) and left its slot empty; the autopilot then crash-looped
 * on the empty slot. Both count wall-clock hours now, as the package's
 * README describes.
 */

import { DateTime, Settings } from 'luxon';
import { airingsBetween, parseRules, wallAiringsBetween } from '@freieradios/programme';
import BroadcastSchedule from '../src/classes/broadcast-schedule';
import BroadcastSourceBlyxa from '../src/classes/broadcast-source-blyxa';

const ZONE = 'Europe/Berlin';
const STATION = 'Testradio';

type Row = Record<string, unknown>;

let ids = 0;
const rule = (
  name: string,
  weekday: number,
  startHour: number,
  durationHours: number,
  rest: Row = {}
): Row => ({
  id: `rule-${++ids}`,
  name,
  slug: name.toLowerCase().replace(/[^a-z]+/g, '-'),
  caption: null,
  info: null,
  weekday,
  startHour,
  durationHours,
  weeksOfMonth: '1-5',
  monthsOfYear: '1-12',
  repeatOffset: null,
  overrides: false,
  noMerge: false,
  ...rest,
});

const WEEKDAYS = [1, 2, 3, 4, 5];
const DAILY = [1, 2, 3, 4, 5, 6, 7];

/*
 * A week of a fictional station: weekday strips with repeats 12 and 17 hours
 * later, a weekly night programme, Saturday shows on the 1st/3rd, 2nd/4th,
 * 5th and last weekday of the month, a monthly special that overrides, a
 * play in single hours (noMerge) repeated a day later, a December-only show,
 * a show without week and month lists (= always) and one that runs past
 * midnight entered as two rules, as the sheet has it.
 */
const RULES: Row[] = [
  ...WEEKDAYS.map((d) => rule('Morgenmagazin', d, 6, 3, { repeatOffset: 12 })),
  ...WEEKDAYS.map((d) => rule('Vormittagswelle', d, 9, 3)),
  ...WEEKDAYS.map((d) => rule('Mittagsrunde', d, 12, 2)),
  ...WEEKDAYS.map((d) => rule('Nachmittagsdienst', d, 16, 2)),
  ...WEEKDAYS.map((d) => rule('Spätlese', d, 21, 2, { repeatOffset: 17 })),
  ...DAILY.map((d) => rule('Nachtprogramm', d, 0, 5)),
  rule('Stadtgespräch', 1, 12, 1, { weeksOfMonth: '1', overrides: true }),
  rule('Wochenmarkt', 6, 10, 2, { weeksOfMonth: '1,3', repeatOffset: 8 }),
  rule('Plattenkiste', 6, 10, 2, { weeksOfMonth: '2,4', repeatOffset: 8 }),
  rule('Restposten', 6, 10, 2, { weeksOfMonth: '5' }),
  rule('Monatsende', 6, 11, 1, { weeksOfMonth: '-1', overrides: true }),
  rule('Wintergarten', 6, 12, 2, { monthsOfYear: '12', weeksOfMonth: '1,3' }),
  rule('Hörspielzeit', 6, 16, 2, { noMerge: true, repeatOffset: 24 }),
  rule('Clubnacht', 6, 20, 3, { weeksOfMonth: '2,4' }),
  rule('Mitternachtsmix', 6, 23, 1, { weeksOfMonth: '-1' }),
  rule('Mitternachtsmix', 7, 0, 2, { weeksOfMonth: '-1', overrides: true }),
  rule('Sonntagsfrühstück', 7, 9, 2, { repeatOffset: 12 }),
  rule('Kirchturm', 7, 12, 2, { weeksOfMonth: '2,4' }),
  rule('Weltempfänger', 7, 19, 2, { weeksOfMonth: '', monthsOfYear: '' }),
];

type Seen = { start: string; hours: number; show: string; repeat: boolean };

const fmt = (ms: number) =>
  DateTime.fromMillis(ms, { zone: ZONE }).toFormat('ccc yyyy-MM-dd HH:mm');

// Through radiobox: the rows as the autopilot reads them, the grid it records
// from, merged into airings.
const viaRadiobox = async (rows: Row[], fromMs: number, toMs: number): Promise<Seen[]> => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const source = await new BroadcastSourceBlyxa({
    app: 'station',
    stationName: STATION,
    connector: { exportRows: async (name) => (name === 'schedule-rules' ? rows : []) },
  }).load();
  log.mockRestore();
  // A week of margin on either side, so nothing at the edges is cut.
  const schedule = new BroadcastSchedule({
    schema: source,
    dateStart: DateTime.fromMillis(fromMs).minus({ weeks: 1 }),
    dateEnd: DateTime.fromMillis(toMs).plus({ weeks: 1 }),
    repeatPadding: 1,
  }).mergeSlots();
  return schedule
    .getGrid()
    .filter(
      (slot) => slot.broadcast && slot.start.toMillis() >= fromMs && slot.start.toMillis() < toMs
    )
    .map((slot) => ({
      start: fmt(slot.start.toMillis()),
      hours: slot.end.diff(slot.start, 'hours').hours,
      show: slot.broadcast.name,
      repeat: slot.matches[slot.matches.length - 1].isRepeat === true,
    }));
};

// Through the package: what studiobox and blyxa's website say.
const viaProgramme = (rows: Row[], fromMs: number, toMs: number): Seen[] =>
  airingsBetween(parseRules(rows), fromMs, toMs, { zone: ZONE })
    .filter((a) => a.startMs >= fromMs)
    .map((a) => ({
      start: fmt(a.startMs),
      hours: (a.endMs - a.startMs) / 3_600_000,
      show: a.name,
      repeat: a.isRepeat,
    }));

describe('the autopilot and the studio agree on the programme', () => {
  const defaultZone = Settings.defaultZone;
  beforeAll(() => {
    Settings.defaultZone = ZONE;
  });
  afterAll(() => {
    Settings.defaultZone = defaultZone;
  });

  // Thirteen weeks from Monday 2026-11-02 to Monday 2027-02-01: after the end
  // of DST on 2026-10-25, before its start on 2027-03-28; with a fifth
  // Saturday (2027-01-30) and a turn of the year.
  const WEEKS = 13;
  const from = () => DateTime.fromISO('2026-11-02T00:00', { zone: ZONE });
  const to = () => from().plus({ weeks: WEEKS });

  test('the window has no clock change', () => {
    expect(to().diff(from(), 'hours').hours).toBe(WEEKS * 7 * 24);
    expect(from().offset).toBe(to().offset);
  });

  test('every airing: start, length, show and repeat flag', async () => {
    const fromMs = from().toMillis();
    const toMs = to().toMillis();
    const radiobox = await viaRadiobox(RULES, fromMs, toMs);
    const programme = viaProgramme(RULES, fromMs, toMs);
    expect(radiobox).toEqual(programme);

    // The wall-clock expansion says the same.
    const wall = wallAiringsBetween(parseRules(RULES), '2026-11-02', '2027-01-31');
    expect(wall.map((a) => `${a.rule.name} ${a.hours}${a.isRepeat ? ' R' : ''}`)).toEqual(
      programme.map((a) => `${a.show} ${a.hours}${a.repeat ? ' R' : ''}`)
    );

    // And the fixture covers what it claims to.
    const on = (start: string) => programme.find((a) => a.start === start);
    expect(on('Mon 2026-11-02 12:00')).toMatchObject({ show: 'Stadtgespräch', hours: 1 });
    expect(on('Mon 2026-11-02 13:00')).toMatchObject({ show: 'Mittagsrunde', hours: 1 });
    expect(on('Mon 2026-11-09 12:00')).toMatchObject({ show: 'Mittagsrunde', hours: 2 });
    expect(on('Mon 2026-11-02 18:00')).toMatchObject({ show: 'Morgenmagazin', repeat: true });
    expect(on('Tue 2026-11-03 14:00')).toMatchObject({ show: 'Spätlese', hours: 2, repeat: true });
    expect(on('Sat 2026-11-07 14:00')).toMatchObject({ show: 'Spätlese', hours: 2, repeat: true });
    expect(on('Sat 2026-11-07 18:00')).toMatchObject({
      show: 'Wochenmarkt',
      hours: 2,
      repeat: true,
    });
    expect(on('Sat 2026-11-14 10:00')).toMatchObject({ show: 'Plattenkiste', hours: 2 });
    // The last Saturday: the special takes the second hour, so only the
    // first is repeated.
    expect(on('Sat 2026-11-28 10:00')).toMatchObject({ show: 'Plattenkiste', hours: 1 });
    expect(on('Sat 2026-11-28 11:00')).toMatchObject({ show: 'Monatsende', hours: 1 });
    expect(on('Sat 2026-11-28 18:00')).toMatchObject({
      show: 'Plattenkiste',
      hours: 1,
      repeat: true,
    });
    expect(on('Sat 2026-11-07 16:00')).toMatchObject({ show: 'Hörspielzeit', hours: 1 });
    expect(on('Sat 2026-11-07 17:00')).toMatchObject({ show: 'Hörspielzeit', hours: 1 });
    expect(on('Sun 2026-11-08 17:00')).toMatchObject({ show: 'Hörspielzeit', repeat: true });
    expect(on('Sat 2026-12-05 12:00')).toMatchObject({ show: 'Wintergarten', hours: 2 });
    expect(on('Sat 2026-11-07 12:00')).toBeUndefined();
    expect(on('Sat 2027-01-02 12:00')).toBeUndefined();
    expect(on('Sat 2026-11-28 20:00')).toMatchObject({ show: 'Clubnacht', hours: 3 });
    expect(on('Sat 2026-11-28 23:00')).toMatchObject({ show: 'Mitternachtsmix', hours: 3 });
    expect(on('Sun 2026-11-29 02:00')).toMatchObject({ show: 'Nachtprogramm', hours: 3 });
    expect(on('Sat 2026-12-26 23:00')).toMatchObject({ show: 'Mitternachtsmix', hours: 3 });
    expect(on('Sat 2027-01-30 10:00')).toMatchObject({ show: 'Restposten', hours: 1 });
    expect(on('Sun 2026-11-29 19:00')).toMatchObject({ show: 'Weltempfänger', hours: 2 });
    expect(on('Sun 2026-11-08 12:00')).toMatchObject({ show: 'Kirchturm', hours: 2 });
    expect(on('Sun 2026-11-08 21:00')).toMatchObject({ show: 'Sonntagsfrühstück', repeat: true });
  });

  test('a repeat keeps its time of day across a clock change', async () => {
    // The end of DST on 2026-10-25 and its start on 2027-03-28, a week
    // around each. Hörspielzeit (Saturday 16:00 and 17:00, repeated 24 hours
    // later) crosses both nights.
    for (const day of ['2026-10-25', '2027-03-28']) {
      const change = DateTime.fromISO(day, { zone: ZONE });
      const fromMs = change.minus({ days: 3 }).toMillis();
      const toMs = change.plus({ days: 4 }).toMillis();
      const programme = viaProgramme(RULES, fromMs, toMs);
      expect(await viaRadiobox(RULES, fromMs, toMs)).toEqual(programme);
      const on = (start: string) => programme.find((a) => a.start === start);
      expect(on(`Sun ${day} 16:00`)).toMatchObject({ show: 'Hörspielzeit', repeat: true });
      expect(on(`Sun ${day} 17:00`)).toMatchObject({ show: 'Hörspielzeit', repeat: true });
      expect(on(`Sun ${day} 15:00`)).toBeUndefined();
      expect(on(`Sun ${day} 18:00`)).toBeUndefined();
    }
  });

  test('a single rule past midnight keeps the week and month of the day it starts on', async () => {
    // Saturday 23:00 for two hours on the first Saturday: the Sunday after
    // it is the second Sunday. Thursday 23:00 on the last Thursday of
    // December: it runs on into the 1st of January.
    const rows = [
      rule('Nachteule', 6, 23, 2, { weeksOfMonth: '1' }),
      rule('Jahresschluss', 4, 23, 2, { weeksOfMonth: '-1', monthsOfYear: '12' }),
    ];
    const fromMs = from().toMillis();
    const toMs = to().toMillis();
    const programme = viaProgramme(rows, fromMs, toMs);
    expect(programme.map((a) => `${a.start} ${a.hours} ${a.show}`)).toEqual([
      'Sat 2026-11-07 23:00 2 Nachteule',
      'Sat 2026-12-05 23:00 2 Nachteule',
      'Thu 2026-12-31 23:00 2 Jahresschluss',
      'Sat 2027-01-02 23:00 2 Nachteule',
    ]);
    expect(await viaRadiobox(rows, fromMs, toMs)).toEqual(programme);
  });

  test('a show without a repeat offset is not its own repeat', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const source = await new BroadcastSourceBlyxa({
      app: 'station',
      stationName: STATION,
      connector: {
        exportRows: async (name) =>
          name === 'schedule-rules' ? [rule('Mittagsrunde', 1, 12, 2)] : [],
      },
    }).load();
    log.mockRestore();
    const grid = new BroadcastSchedule({
      schema: source,
      dateStart: from(),
      dateEnd: from().plus({ days: 1 }),
    }).getGrid();
    const noon = grid.find((slot) => slot.start.hour === 12);
    expect(noon.matches.map((m) => m.isRepeat)).toEqual([false]);
    expect(noon.repeatFrom).toBeUndefined();
    expect(noon.matches[0].repeatAt).toBeUndefined();
  });
});
