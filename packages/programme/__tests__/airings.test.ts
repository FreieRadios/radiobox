import {
  airingAt,
  airingsBetween,
  nowAndNext,
  parseRule,
  parseRules,
  ScheduleRule,
  wallAiringsBetween,
} from '../src';

const zone = 'Europe/Berlin';

/** A rule from export-like fields; every week, every month, no repeat. */
const rule = (fields: Record<string, unknown>): ScheduleRule => {
  const r = parseRule({
    weeksOfMonth: '1-5',
    monthsOfYear: '1-12',
    durationHours: 1,
    ...fields,
  });
  if (!r) throw new Error('unreadable test rule ' + JSON.stringify(fields));
  return r;
};

/** An instant on the station's wall clock, as ISO without offset. */
const at = (local: string) => {
  const { DateTime } = require('luxon') as typeof import('luxon');
  return DateTime.fromISO(local, { zone }).toMillis();
};
const iso = (ms: number) => new Date(ms).toISOString();

const wall = (rules: ScheduleRule[], from: string, to = from) =>
  wallAiringsBetween(rules, from, to).map(
    (a) => `${a.day} ${a.startHour}+${a.hours} ${a.rule.show}${a.isRepeat ? ' (R)' : ''}`
  );

describe('parseRules', () => {
  it('reads export rows, keys a show by its slug and skips what it cannot read', () => {
    const skipped: unknown[] = [];
    const rules = parseRules(
      [
        {
          id: 'a',
          name: 'Kaffeesatz',
          slug: 'kaffeesatz',
          weekday: 6,
          startHour: 7,
          durationHours: 1,
          repeatOffset: 0,
        },
        { name: 'No slug', weekday: '2', startHour: '20', durationHours: '2', repeatOffset: '17' },
        { name: 'Bad day', weekday: 8, startHour: 1 },
        { slug: '', name: '', weekday: 1, startHour: 1 },
        'nonsense',
      ],
      (row) => skipped.push(row)
    );
    expect(
      rules.map((r) => [r.show, r.name, r.weekday, r.startHour, r.durationHours, r.repeatOffset])
    ).toEqual([
      ['kaffeesatz', 'Kaffeesatz', 6, 7, 1, null],
      ['No slug', 'No slug', 2, 20, 2, 17],
    ]);
    expect(skipped).toHaveLength(3);
  });
});

describe('wallAiringsBetween', () => {
  it('matches the n-th and the last weekday of the month, both when mixed', () => {
    // October 2026: Saturdays are the 3rd, 10th, 17th, 24th and 31st.
    const rules = [
      rule({ slug: 'second', weekday: 6, startHour: 10, weeksOfMonth: '2' }),
      rule({ slug: 'last', weekday: 6, startHour: 11, weeksOfMonth: '-1' }),
      rule({ slug: 'fifth-and-last', weekday: 6, startHour: 12, weeksOfMonth: '5,-1' }),
      rule({ slug: 'first-and-last', weekday: 6, startHour: 13, weeksOfMonth: '1,-1' }),
    ];
    const days = ['2026-10-03', '2026-10-10', '2026-10-24', '2026-10-31'];
    expect(days.map((d) => wall(rules, d))).toEqual([
      [],
      ['2026-10-10 10+1 second'],
      [],
      ['2026-10-31 11+1 last', '2026-10-31 12+1 fifth-and-last'],
    ]);
  });

  it('keeps to the months of a rule', () => {
    const rules = [rule({ slug: 'summer', weekday: 3, startHour: 9, monthsOfYear: '6-8' })];
    expect(wall(rules, '2026-07-01')).toEqual(['2026-07-01 9+1 summer']);
    expect(wall(rules, '2026-10-07')).toEqual([]);
  });

  it('lets a special edition take the hour from the regular show', () => {
    const rules = [
      rule({
        slug: 'special',
        weekday: 1,
        startHour: 20,
        durationHours: 1,
        overrides: true,
        weeksOfMonth: '1',
      }),
      rule({ slug: 'regular', weekday: 1, startHour: 19, durationHours: 3 }),
    ];
    expect(wall(rules, '2026-10-05')).toEqual([
      '2026-10-05 19+1 regular',
      '2026-10-05 20+1 special',
      '2026-10-05 21+1 regular',
    ]);
    expect(wall(rules, '2026-10-12')).toEqual(['2026-10-12 19+3 regular']);
  });

  it('repeats a show its offset later, and never repeats a repeat', () => {
    const rules = [
      rule({ slug: 'evening', weekday: 2, startHour: 20, durationHours: 2, repeatOffset: 17 }),
      rule({ slug: 'morning', weekday: 3, startHour: 13, durationHours: 1, repeatOffset: 2 }),
    ];
    expect(wall(rules, '2026-10-21')).toEqual([
      '2026-10-21 13+2 evening (R)',
      '2026-10-21 15+1 morning (R)',
    ]);
    // The evening's repeat lands on 13:00 and takes the hour from the morning
    // show, whose own repeat at 15:00 still airs.
    expect(wall(rules, '2026-10-20')).toEqual(['2026-10-20 20+2 evening']);
  });

  it('merges adjacent hours of one show unless the rule says noMerge', () => {
    const rules = [
      rule({ slug: 'a', weekday: 4, startHour: 8, durationHours: 1 }),
      rule({ slug: 'a', weekday: 4, startHour: 9, durationHours: 1 }),
      rule({ slug: 'b', weekday: 4, startHour: 10, durationHours: 2, noMerge: true }),
    ];
    expect(wall(rules, '2026-10-22')).toEqual([
      '2026-10-22 8+2 a',
      '2026-10-22 10+1 b',
      '2026-10-22 11+1 b',
    ]);
  });

  it('runs a slot past midnight on its start day’s week and month', () => {
    // 31 October 2026 is the last Saturday; the hour after midnight is
    // November the 1st, a first Sunday.
    const rules = [
      rule({ slug: 'late', weekday: 6, startHour: 23, durationHours: 2, weeksOfMonth: '-1' }),
    ];
    expect(wall(rules, '2026-10-31')).toEqual(['2026-10-31 23+2 late']);
    expect(wall(rules, '2026-10-24')).toEqual([]);
  });
});

describe('the nights the clocks change (Europe/Berlin)', () => {
  // Saturday's afternoon shows, repeated the next morning — the shape of the
  // grid on 2026-10-25, when every repeat aired an hour early.
  const rules = [
    rule({ slug: 'morning-roast', weekday: 6, startHour: 14, durationHours: 1, repeatOffset: 17 }),
    rule({ slug: 'dub-hours', weekday: 6, startHour: 19, durationHours: 2, repeatOffset: 17 }),
    rule({ slug: 'low-end', weekday: 6, startHour: 21, durationHours: 1, repeatOffset: 5 }),
    rule({ slug: 'sunday-live', weekday: 7, startHour: 14, durationHours: 2 }),
  ];

  it('repeats on the wall clock in autumn, with no gap before the live show', () => {
    const sunday = airingsBetween(rules, at('2026-10-25T00:00'), at('2026-10-25T16:00'), { zone });
    expect(sunday.map((a) => [a.slug, a.isRepeat, iso(a.startMs), iso(a.endMs)])).toEqual([
      // Saturday 21:00 + 5 wall hours = 02:00, the first (summer-time) one;
      // the 02:00 hour lasts two real hours.
      ['low-end', true, '2026-10-25T00:00:00.000Z', '2026-10-25T02:00:00.000Z'],
      ['morning-roast', true, '2026-10-25T06:00:00.000Z', '2026-10-25T07:00:00.000Z'],
      ['dub-hours', true, '2026-10-25T11:00:00.000Z', '2026-10-25T13:00:00.000Z'],
      ['sunday-live', false, '2026-10-25T13:00:00.000Z', '2026-10-25T15:00:00.000Z'],
    ]);
  });

  it('repeats on the wall clock in spring, and nothing lands on the live show', () => {
    const sunday = airingsBetween(rules, at('2027-03-28T00:00'), at('2027-03-28T16:00'), { zone });
    expect(sunday.map((a) => [a.slug, a.isRepeat, iso(a.startMs), iso(a.endMs)])).toEqual([
      // Saturday 21:00 + 5 wall hours = 02:00, which does not exist: the
      // repeat has no air time and is left out.
      ['morning-roast', true, '2027-03-28T05:00:00.000Z', '2027-03-28T06:00:00.000Z'],
      ['dub-hours', true, '2027-03-28T10:00:00.000Z', '2027-03-28T12:00:00.000Z'],
      ['sunday-live', false, '2027-03-28T12:00:00.000Z', '2027-03-28T14:00:00.000Z'],
    ]);
  });
});

describe('airingAt and nowAndNext', () => {
  const rules = [
    rule({ slug: 'late', weekday: 6, startHour: 23, durationHours: 2, repeatOffset: 11 }),
    rule({ slug: 'talk', weekday: 3, startHour: 18, durationHours: 1, repeatOffset: 17 }),
    rule({ slug: 'music', weekday: 3, startHour: 20, durationHours: 2 }),
  ];

  it('finds an airing that began the day before', () => {
    // Saturday 23:00 + 11 wall hours: Sunday 10:00 to 12:00.
    const a = airingAt(rules, at('2026-10-25T10:30'), { zone });
    expect(a && [a.slug, a.isRepeat, a.day, a.startHour]).toEqual(['late', true, '2026-10-25', 10]);
    expect(airingAt(rules, at('2026-10-25T12:00'), { zone })).toBeNull();
    // ... and the live one, still on after midnight.
    expect(airingAt(rules, at('2026-10-25T00:30'), { zone })?.day).toBe('2026-10-24');
  });

  it('gives the airing on and the one after it', () => {
    const { now, next } = nowAndNext(rules, at('2026-10-28T18:20'), { zone });
    expect(now?.slug).toBe('talk');
    expect(next && [next.slug, iso(next.startMs)]).toEqual(['music', '2026-10-28T19:00:00.000Z']);
  });

  it('counts the first instant of an airing as on, the instant it ends as over', () => {
    expect(nowAndNext(rules, at('2026-10-28T18:00'), { zone }).now?.slug).toBe('talk');
    const { now, next } = nowAndNext(rules, at('2026-10-28T19:00'), { zone });
    expect(now).toBeNull();
    expect(next?.slug).toBe('music');
  });

  it('can leave the repeats out, for the studio', () => {
    const t = at('2026-10-29T11:30'); // the talk's repeat is on
    expect(nowAndNext(rules, t, { zone }).now?.isRepeat).toBe(true);
    const live = nowAndNext(rules, t, { zone, liveOnly: true });
    expect(live.now).toBeNull();
    expect(live.next && [live.next.slug, live.next.day]).toEqual(['late', '2026-10-31']);
  });

  it('has nothing to say about an empty plan', () => {
    expect(nowAndNext([], Date.now(), { zone })).toEqual({ now: null, next: null });
  });
});
