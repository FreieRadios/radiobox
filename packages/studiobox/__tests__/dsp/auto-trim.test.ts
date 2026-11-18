import { AutoTrim } from '../../src/dsp/auto-trim';
import { AutoTrimConfig } from '../../src/config/schema';
import { rng } from '../../test-support/voice';

const CFG: AutoTrimConfig = {
  enabled: true,
  targetDb: -20,
  minDb: -10,
  maxDb: 30,
  rateDbPerSec: 2,
  maxLagMs: 10,
};
const DT = 0.04;
/** The trim stops within the deadband (0.5 dB) of where it wants to be. */
const near = (x: number, want: number) => expect(Math.abs(x - want)).toBeLessThan(0.5);

/** `sec` seconds of hops at `levelDb`, as this mic's talker or not. */
function feed(t: AutoTrim, sec: number, levelDb: number, talker = true): number {
  let trim = t.trimDb;
  for (let i = 0; i < Math.round(sec / DT); i++) trim = t.update(levelDb, talker, DT);
  return trim;
}

/**
 * Speech as Auto-Pegel sees it: frame levels spread around a median (sd
 * `sd` dB, Gaussian), so the power mean sits ~2.9 dB over the median as it
 * does for real voices (replays: 2-5 dB). Returns the trims, one per hop.
 */
function talk(t: AutoTrim, sec: number, medianDb: number, r: () => number, sd = 5): number[] {
  const out: number[] = [];
  for (let i = 0; i < Math.round(sec / DT); i++) {
    // Box-Muller from the deterministic generator ([-1, 1) -> (0, 1]).
    const u = (r() + 1) / 2 || 1e-9;
    const v = (r() + 1) / 2;
    const g = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    out.push(t.update(medianDb + sd * g, true, DT));
  }
  return out;
}

/** Seconds of talk until the trims stay within `tol` dB of `want`. */
function settles(trims: number[], want: number, tol: number): number {
  for (let i = 0; i < trims.length; i++)
    if (trims.slice(i).every((x) => Math.abs(x - want) < tol)) return (i + 1) * DT;
  return Infinity;
}

/** A voice that has been talking for a minute at a -45 dBFS median. */
function settled(seed = 3): { t: AutoTrim; r: () => number; trim: number } {
  const r = rng(seed);
  const t = new AutoTrim({ ...CFG, maxDb: 36 }, 0);
  talk(t, 60, -45, r);
  return { t, r, trim: t.trimDb };
}

describe('AutoTrim', () => {
  it('trims a quiet speaker up to the target', () => {
    const t = new AutoTrim(CFG, 0);
    // Speech at -42 dBFS needs +22 dB.
    near(feed(t, 20, -42), 22);
    expect(t.speechDb).toBeCloseTo(-42, 1);
  });

  it('waits for 1.5 s of speech before it moves', () => {
    const t = new AutoTrim(CFG, 0);
    expect(feed(t, 1.4, -40)).toBe(0);
    expect(feed(t, 0.2, -40)).toBeGreaterThan(0);
  });

  it('glides: fast at the start of a voice, then at rateDbPerSec', () => {
    const t = new AutoTrim(CFG, 0);
    const start = feed(t, 1.6, -50); // wants +30
    const a = feed(t, 1, -50) - start;
    // In the first seconds 3 x 2 dB/s.
    expect(a).toBeGreaterThan(5.5);
    expect(a).toBeLessThanOrEqual(6 + 1e-9);
    const s = new AutoTrim(CFG, 0);
    s.seed(0, 30); // plenty of talk heard already: normal rate
    feed(s, 2, -26); // the long average moves towards -26 slowly
    const before = s.trimDb;
    const after = feed(s, 1, -26);
    expect(after - before).toBeLessThanOrEqual(2 + 1e-9);
  });

  it('only learns from frames of its own talker', () => {
    const t = new AutoTrim(CFG, 5);
    feed(t, 30, -60, false); // bleed of somebody else
    expect(t.trimDb).toBe(5);
    expect(t.speechDb).toBeNull();
  });

  it('follows a gain knob turned up in the middle of the show within seconds', () => {
    const t = new AutoTrim(CFG, 0);
    feed(t, 30, -40);
    near(t.trimDb, 20);
    // Knob +15 dB: speech now arrives at -25. Within 10 s of talk the trim
    // is back to within 3 dB (the leveler takes the rest), within 20 s there.
    feed(t, 10, -25);
    expect(Math.abs(t.trimDb - 5)).toBeLessThan(3);
    feed(t, 10, -25);
    near(t.trimDb, 5);
  });

  it('follows a gain knob turned down just as well', () => {
    const t = new AutoTrim(CFG, 0);
    feed(t, 30, -25);
    near(t.trimDb, 5);
    // Knob -15 dB: the loud past would hold a power average up for long;
    // the jump detection lets go of it.
    feed(t, 6, -40);
    near(t.trimDb, 20);
  });

  it('does not move on a few stray frames spread over minutes', () => {
    const t = new AutoTrim(CFG, 10);
    // One quiet "talker" frame every 2 s for 3 minutes: 3.6 s of evidence,
    // never 1.5 s within 10 s.
    for (let i = 0; i < 90; i++) {
      t.update(-60, true, DT);
      feed(t, 2 - DT, -60, false);
    }
    expect(t.trimDb).toBe(10);
  });

  it('stays within its limits', () => {
    const t = new AutoTrim(CFG, 0);
    near(feed(t, 60, -70), 30);
    near(feed(t, 60, 0), -10);
  });

  it('ignores differences under half a dB (no constant fiddling)', () => {
    const t = new AutoTrim(CFG, 0);
    t.seed(20, 30);
    expect(feed(t, 10, -40.3)).toBe(20);
  });

  it('switched off it keeps listening but leaves the trim alone', () => {
    const t = new AutoTrim(CFG, 3);
    t.on = false;
    expect(feed(t, 20, -40)).toBe(3);
    t.on = true;
    near(feed(t, 20, -40), 20);
  });

  it('a seeded trim (setup assistant) is kept until the voices say otherwise', () => {
    const t = new AutoTrim(CFG, 0);
    t.seed(14, 6);
    // Speech exactly where the measured trim puts it: nothing moves.
    expect(feed(t, 10, -34)).toBe(14);
  });

  describe('a shout is not a new level', () => {
    it('a 0.5 s shout 30 dB over the speech moves the trim by less than 2 dB', () => {
      const { t, r, trim } = settled();
      const after = [...talk(t, 0.5, -15, r, 4), ...talk(t, 30, -45, r)];
      const worst = Math.max(...after.map((x) => Math.abs(x - trim)));
      expect(worst).toBeLessThan(2);
    });

    it('a 2 s scream (+25 dB) costs a few dB, not twenty', () => {
      const { t, r, trim } = settled();
      const after = [...talk(t, 2, -20, r, 4), ...talk(t, 30, -45, r)];
      expect(Math.max(...after.map((x) => trim - x))).toBeLessThan(6);
      expect(Math.abs(after[after.length - 1] - trim)).toBeLessThan(2);
    });

    it('a 3 s laugh (+20 dB) does not count as a knob turn', () => {
      const { t, r, trim } = settled();
      const after = [...talk(t, 3, -25, r, 4), ...talk(t, 30, -45, r)];
      // The mean takes some of it (a 10 s window); the knob-turn rule, which
      // used to adopt the laugh as the new level (-17 dB), stays out.
      expect(Math.max(...after.map((x) => trim - x))).toBeLessThan(8);
      expect(t.turns.up).toBe(0);
    });

    it('stray frames over minutes are not a knob turned down', () => {
      const { t, r, trim } = settled();
      // Bleed taken for this mic's talker: a frame at -62 every 4 s for two
      // minutes (2.4 s of "talk", most of the window by count) ...
      for (let i = 0; i < 60; i++) {
        t.update(-62, true, DT);
        feed(t, 4 - DT, -62, false);
      }
      // ... then the voice is back where it was.
      const after = talk(t, 10, -45, r);
      expect(Math.max(...after.map((x) => Math.abs(x - trim)))).toBeLessThan(3);
      expect(t.turns.down).toBe(0);
    });

    it('still follows a knob turned down 10 dB within ~4 s of talk', () => {
      const { t, r, trim } = settled();
      expect(settles(talk(t, 20, -55, r), trim + 10, 2)).toBeLessThan(4.5);
      expect(t.turns.down).toBe(1);
    });

    // Upwards a turn has to stay for 6 s of talk before it counts (a laugh
    // or an excited phrase holds the median up for seconds); the old rule,
    // on the power mean, took ~7 s for +10 dB on speech like this too.
    it('follows a knob turned up 10 dB within ~8 s of talk', () => {
      const { t, r, trim } = settled();
      expect(settles(talk(t, 20, -35, r), trim - 10, 2)).toBeLessThan(8.5);
      expect(t.turns.up).toBe(1);
    });

    it('follows a knob turned up 15 dB within ~8 s of talk', () => {
      const { t, r, trim } = settled();
      expect(settles(talk(t, 20, -30, r), trim - 15, 2)).toBeLessThan(8.5);
      expect(t.turns.up).toBe(1);
    });
  });
});
