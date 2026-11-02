import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Airing, parseRules, airingsBetween } from '@freieradios/programme';
import { FileDirs } from '../src/audio/file-dirs';
import { RepeatSource, mergeSchedule, originalStamp } from '../src/repeats';

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

// Saturday 20:00 for two hours, repeated 24 hours later; and Friday 22:00,
// repeated 17 hours later (Saturday 15:00), across the autumn clock change
// of 2026-10-25 as well.
const RULES = parseRules([
  {
    id: 'r1',
    name: 'Clubnacht',
    slug: 'clubnacht',
    caption: null,
    info: null,
    weekday: 6,
    startHour: 20,
    durationHours: 2,
    weeksOfMonth: '1-5',
    monthsOfYear: '1-12',
    repeatOffset: 24,
    overrides: false,
    noMerge: false,
  },
  {
    id: 'r2',
    name: 'Spätlese',
    slug: 'spaetlese',
    caption: null,
    info: null,
    weekday: 5,
    startHour: 22,
    durationHours: 1,
    weeksOfMonth: '1-5',
    monthsOfYear: '1-12',
    repeatOffset: 17,
    overrides: false,
    noMerge: false,
  },
]);
const at = (y: number, mo: number, d: number, h: number) => new Date(y, mo - 1, d, h).getTime();
const repeats = (fromMs: number, toMs: number) =>
  airingsBetween(RULES, fromMs, toMs).filter(
    (a) => a.isRepeat && a.startMs >= fromMs && a.startMs < toMs
  );

describe('originalStamp', () => {
  it('is the original airing on the wall clock, also across a clock change', () => {
    // Sunday 2026-11-08 20:00 is the repeat of Saturday 20:00.
    const sun = repeats(at(2026, 11, 8, 19), at(2026, 11, 8, 21))[0];
    expect(sun).toMatchObject({ slug: 'clubnacht', isRepeat: true });
    expect(originalStamp(sun)).toBe('20261107-200000');
    // Saturday 2026-10-24 22:00 repeated 24 h later: Sunday 25th 20:00, the
    // night the clocks go back — still 20:00 the day before.
    const dst = repeats(at(2026, 10, 25, 19), at(2026, 10, 25, 21))[0];
    expect(originalStamp(dst)).toBe('20261024-200000');
    // Friday 22:00 + 17 h = Saturday 15:00, borrowing a day.
    const sat = repeats(at(2026, 11, 7, 14), at(2026, 11, 7, 16))[0];
    expect(sat).toMatchObject({ slug: 'spaetlese' });
    expect(originalStamp(sat)).toBe('20261106-220000');
    // A live airing has no original.
    const live = airingsBetween(RULES, at(2026, 11, 7, 19), at(2026, 11, 7, 21)).find(
      (a) => !a.isRepeat
    )!;
    expect(originalStamp(live)).toBeNull();
  });
});

describe('mergeSchedule', () => {
  it('a timestamped file within a minute of a repeat is the override', () => {
    const file = {
      folder: 0,
      name: 'jingle-20261108-200030.mp3',
      playAtMs: at(2026, 11, 8, 20) + 30_000,
    };
    const rep = {
      folder: 1,
      name: 'studiobox-20261107-200000-clubnacht.flac',
      playAtMs: at(2026, 11, 8, 20),
      endMs: at(2026, 11, 8, 22),
      kind: 'repeat' as const,
      show: 'Clubnacht',
      slug: 'clubnacht',
      original: '20261107-200000',
    };
    expect(mergeSchedule([file], [rep])).toEqual([file]);
    expect(mergeSchedule([{ ...file, playAtMs: at(2026, 11, 8, 21) }], [rep])).toHaveLength(2);
    expect(mergeSchedule([], [rep])).toEqual([rep]);
  });
});

describe('RepeatSource', () => {
  let dir: string;
  let dirs: FileDirs;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-repeats-'));
    fs.mkdirSync(path.join(dir, 'rec', '2026'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'musik'));
    for (const f of [
      'rec/studiobox-20261107-200000-clubnacht.mp3',
      'rec/2026/studiobox-20261107-200000-clubnacht.flac',
      'rec/studiobox-20261107-200000.flac',
      'rec/station-stream-20261106-220000-Spaetlese.flac',
      'musik/studiobox-20261107-200000-clubnacht.flac',
    ])
      fs.writeFileSync(path.join(dir, f), 'x');
    dirs = new FileDirs(
      [
        {
          path: path.join(dir, 'musik'),
          label: 'Musik',
          hasScheduled: false,
          hideEmpty: false,
          icon: '🎵',
        },
        {
          path: path.join(dir, 'rec'),
          label: 'Aufnahmen',
          hasScheduled: false,
          hideEmpty: false,
          icon: '🎙',
        },
      ],
      quiet
    );
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('finds the original by its stamp in the folders it is told, slug and lossless first', () => {
    const t = at(2026, 11, 7, 12);
    const src = new RepeatSource({
      airings: repeats,
      dirs,
      folders: [1],
      now: () => t,
      log: quiet,
      horizonMs: 36 * 3_600_000,
    });
    const { entries, missing } = src.scan();
    expect(
      entries.map((e) => [
        e.show,
        e.name,
        new Date(e.playAtMs).getHours(),
        (e.endMs - e.playAtMs) / 3_600_000,
      ])
    ).toEqual([
      ['Spätlese', 'station-stream-20261106-220000-Spaetlese.flac', 15, 1],
      ['Clubnacht', '2026/studiobox-20261107-200000-clubnacht.flac', 20, 2],
    ]);
    expect(entries.every((e) => e.folder === 1 && e.kind === 'repeat')).toBe(true);
    expect(missing).toEqual([]);
    // The music folder is not searched; with every folder the first wins.
    expect(src.entries().find((e) => e.show === 'Clubnacht')!.folder).toBe(1);
    const all = new RepeatSource({
      airings: repeats,
      dirs,
      folders: [0, 1],
      now: () => t,
      log: quiet,
    });
    expect(all.entries().find((e) => e.show === 'Clubnacht')).toMatchObject({
      folder: 0,
      name: 'studiobox-20261107-200000-clubnacht.flac',
    });
  });

  it('reports a repeat without a recording and warns a few hours ahead, once', () => {
    const warns: string[] = [];
    const log = { ...quiet, warn: (m: string) => warns.push(m) };
    // Monday: the next Clubnacht repeat is Sunday the 15th; nothing recorded.
    const t = at(2026, 11, 14, 18);
    const src = new RepeatSource({
      airings: repeats,
      dirs,
      folders: [1],
      now: () => t,
      log,
      horizonMs: 36 * 3_600_000,
      warnAheadMs: 6 * 3_600_000,
    });
    expect(src.entries()).toEqual([]);
    expect(src.missing()).toEqual([
      expect.objectContaining({
        show: 'Clubnacht',
        playAtMs: at(2026, 11, 15, 20),
        original: '20261114-200000',
      }),
    ]);
    // Far ahead: nothing said yet.
    expect(warns).toEqual([]);
    // Two hours ahead: said once.
    const near = new RepeatSource({
      airings: repeats,
      dirs,
      folders: [1],
      now: () => at(2026, 11, 15, 18),
      log,
      warnAheadMs: 6 * 3_600_000,
    });
    near.scan();
    near.scan();
    expect(warns.filter((w) => w.includes('Clubnacht'))).toHaveLength(1);
    expect(warns[0]).toContain('20261114-200000');
  });
});
