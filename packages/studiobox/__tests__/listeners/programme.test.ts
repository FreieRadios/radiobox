import { parseRules } from '@freieradios/programme';
import {
  liveAt,
  nextBoundary,
  programmeOf,
  recordingShowAt,
  toProgrammeAiring,
} from '../../src/listeners/programme';

/**
 * studiobox's two readings of blyxa's plan (the expansion itself is tested in
 * packages/programme): the display, repeats included and flagged, and what
 * has somebody at the microphone — feedback, guide and recordings.
 */

// Local wall-clock instants: the rules are read in the server's time zone.
const at = (y: number, mo: number, d: number, h: number, mi = 0) =>
  new Date(y, mo - 1, d, h, mi).getTime();

const row = (o: Record<string, unknown>) => ({
  name: 'Show',
  slug: 'show',
  weekday: 3,
  startHour: 18,
  durationHours: 1,
  weeksOfMonth: '1-5',
  monthsOfYear: '1-12',
  repeatOffset: 17,
  overrides: false,
  noMerge: false,
  ...o,
});

// September 2026: Wednesdays are the 2nd, 9th, 16th, 23rd and 30th.
describe('liveAt — the show with somebody at the microphone', () => {
  it('finds the show on air, with the start and end of its slot', () => {
    const rules = parseRules([row({ slug: 'wochenmarkt', name: 'Wochenmarkt' })]);
    expect(liveAt(rules, at(2026, 9, 30, 18, 20))).toMatchObject({
      slug: 'wochenmarkt',
      name: 'Wochenmarkt',
      startMs: at(2026, 9, 30, 18),
      endMs: at(2026, 9, 30, 19),
      isRepeat: false,
    });
    expect(liveAt(rules, at(2026, 9, 30, 17, 59))).toBeNull();
    expect(liveAt(rules, at(2026, 9, 30, 19))).toBeNull(); // end is exclusive
  });

  it('keeps a show that runs across midnight on air after it', () => {
    // Sunday 27 September, 23:00 for two hours.
    const rules = parseRules([row({ weekday: 7, startHour: 23, durationHours: 2 })]);
    expect(liveAt(rules, at(2026, 9, 28, 0, 30))?.startMs).toBe(at(2026, 9, 27, 23));
    expect(liveAt(rules, at(2026, 9, 28, 1, 0))).toBeNull();
  });

  it('lets a special edition take the hour from the regular show', () => {
    const rules = parseRules([
      row({ slug: 'regular', startHour: 18, durationHours: 2 }),
      row({ slug: 'special', startHour: 18, weeksOfMonth: '-1', overrides: true }),
    ]);
    expect(liveAt(rules, at(2026, 9, 30, 18, 30))?.slug).toBe('special');
    // The special edition is one hour: the second hour is the regular show's.
    expect(liveAt(rules, at(2026, 9, 30, 19, 30))?.slug).toBe('regular');
    expect(liveAt(rules, at(2026, 9, 23, 18, 30))?.slug).toBe('regular');
  });

  it('is not fooled by repeats: a rerun has nobody at the microphone', () => {
    // 18:00 + 17 h is Thursday 11:00.
    const rules = parseRules([row({})]);
    expect(liveAt(rules, at(2026, 10, 1, 11, 30))).toBeNull();
  });
});

describe('programmeOf — what the views show', () => {
  it('includes the repeat, flagged, and names what comes next', () => {
    const rules = parseRules([row({ name: 'Wochenmarkt', slug: 'wochenmarkt' })]);
    const p = programmeOf(rules, at(2026, 10, 1, 11, 30));
    expect(toProgrammeAiring(p.now)).toEqual({
      slug: 'wochenmarkt',
      name: 'Wochenmarkt',
      caption: null,
      startMs: at(2026, 10, 1, 11),
      endMs: at(2026, 10, 1, 12),
      repeat: true,
    });
    expect(toProgrammeAiring(p.next)).toMatchObject({
      startMs: at(2026, 10, 7, 18),
      repeat: false,
    });
    // Recomputed at the end of the rerun, not 30 s later.
    expect(nextBoundary(p)).toBe(at(2026, 10, 1, 12));
  });

  it('says nothing is on in a gap of the plan, and when the next begins', () => {
    const rules = parseRules([row({ repeatOffset: null })]);
    const p = programmeOf(rules, at(2026, 9, 30, 12));
    expect(p.now).toBeNull();
    expect(p.next?.startMs).toBe(at(2026, 9, 30, 18));
    expect(nextBoundary(p)).toBe(at(2026, 9, 30, 18));
    expect(nextBoundary(programmeOf([], at(2026, 9, 30, 12)))).toBeNull();
  });
});

describe('recordingShowAt — the show a recording belongs to', () => {
  const rules = parseRules([row({ slug: 'wochenmarkt', name: 'Wochenmarkt' })]);

  it('is the live show on air', () => {
    expect(recordingShowAt(rules, at(2026, 9, 30, 18, 40))?.slug).toBe('wochenmarkt');
  });

  it('is the next live show when the recording starts up to 30 minutes early', () => {
    expect(recordingShowAt(rules, at(2026, 9, 30, 17, 30))?.startMs).toBe(at(2026, 9, 30, 18));
    expect(recordingShowAt(rules, at(2026, 9, 30, 17, 29))).toBeNull();
  });

  it('is nothing during a rerun (nobody at the microphone)', () => {
    expect(recordingShowAt(rules, at(2026, 10, 1, 11, 30))).toBeNull();
  });
});
