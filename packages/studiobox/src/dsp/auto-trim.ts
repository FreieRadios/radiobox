import { AutoTrimConfig } from '../config/schema';

/**
 * "Auto-Pegel": one mic's input trim, found during the show instead of in a
 * setup run before it. Shows start on time and nobody is free to turn the
 * desk's gain knobs while people talk; the digital trim has the range
 * (24-bit capture: on 2026-10-07 the preamp floor sat ~20 dB under the room
 * noise even at the lowest knob setting, and +28 dB of trim stayed clean).
 *
 * It learns the speech level of the person at this mic — measured exactly as
 * the setup assistant does: raw RMS (before trim and filters) of the frames
 * in which this mic's own talker speaks, at least 12 dB over the floor — and
 * moves the trim so that speech sits at `targetDb`. Which frames are this
 * mic's talker comes from arrival time (`arrival.ts`), not from levels, so a
 * wrong trim cannot mislead its own correction.
 *
 * The speech level is the power mean of this mic's last 10 s of talk (a
 * sliding window of its talker frames, so it lets go of a loud past as fast
 * as of a quiet one). A shout or a laugh is not a new level: every frame
 * enters that mean at most `CLIP_DB` over the voice's typical frame (the
 * median of the window plus the usual distance of a power mean above it), so
 * a burst 30 dB over the speech moves it by a dB or two, not by 17.
 *
 * A gain-knob turn shows as the median of the last 2 s of talk standing more
 * than 6 dB off the median of the window (as it was when they began to
 * disagree): the window then keeps only those 2 s. Medians, because a shout
 * lifts a few frames and a knob turn all of them. Downwards a second of that
 * is enough. Upwards a laugh or an excited phrase holds the median up for
 * seconds, so it takes `JUMP_UP_SEC` of talk; meanwhile the mean follows a
 * knob turned up part of the way (frames up to 13 dB over the old median
 * stay under the clip). Only dense talk counts: the 2 s must have been heard
 * within `DENSE_SEC`, else stray bleed frames collected over minutes (taken
 * for this mic's talker, ~-60 dBFS) would read as a knob turned down.
 *
 * The trim glides at `rateDbPerSec`, three times that for a new voice, after
 * a knob turn and while it is more than 6 dB off, ignores differences under
 * half a dB, and moves only while the voice is talking (1.5 s of it within
 * the last 10 s).
 */

/** Talk the speech level is averaged over (s). */
const WINDOW_SEC = 10;
/** Recent talk compared against it to notice a knob turn (s). */
const RECENT_SEC = 2;
/** Talk needed before the trim moves at all. */
const MIN_TALK_SEC = 1.5;
/** Talk during which the trim may move faster (a new voice, a knob turn). */
const FAST_TALK_SEC = 6;
const FAST_FACTOR = 3;
const JUMP_DB = 6;
const JUMP_SEC = 1;
/** The recent talk compared must lie within this much clock (s). */
const DENSE_SEC = 5;
/** An upward turn: the median stays up this much talk (s); a laugh does not. */
const JUMP_UP_SEC = 6;
/**
 * A talk frame counts at most this far over the voice's power mean. The
 * clip is set from the window's median (robust from the first second of a
 * voice, a shout cannot raise its own ceiling): the median plus the usual
 * distance of the power mean over it (`MEAN_OVER_MEDIAN_DB`) plus `CLIP_DB`.
 */
const CLIP_DB = 10;
const MEAN_OVER_MEDIAN_DB = 3;
/** Talk before the clip applies (s): a median of fewer frames says little. */
const CLIP_AFTER_SEC = 0.5;
const DEADBAND_DB = 0.5;
/** The trim moves only with `MIN_TALK_SEC` of talk within this much time (s). */
const RECENT_WALL_SEC = 10;
/** Talker frames kept (hops of 40 ms; more than the window needs at any hop). */
const RING = 1024;

const toDb = (p: number): number => 10 * Math.log10(Math.max(p, 1e-20));
const fromDb = (db: number): number => Math.pow(10, db / 10);

export class AutoTrim {
  /** False: the trim is the technician's (a hand trim switched this off). */
  on = true;
  private trim: number;
  // Talker frames, newest last: level (dB), power as it counts (clipped),
  // duration and the clock at the frame.
  private readonly db = new Float64Array(RING);
  private readonly pow = new Float64Array(RING);
  private readonly dur = new Float64Array(RING);
  private readonly when = new Float64Array(RING); // clock at the frame (s)
  private clock = 0; // seconds of hops seen, talk or not
  private head = 0; // next write
  private count = 0;
  private talkSec = 0;
  private disagreeSec = 0;
  /** The window's median when the last 2 s began to disagree with it (dB). */
  private refDb = 0;
  private level: number | null = null; // power mean over the window
  /** Talk time up to which the trim may glide fast (a new voice, a knob turn). */
  private fastUntil = FAST_TALK_SEC;
  // Scratch for the medians (no allocation per hop).
  private readonly sDb = new Float64Array(RING);
  private readonly sDur = new Float64Array(RING);
  private readonly sIdx = new Uint16Array(RING);
  /** Knob turns noticed (down, up): diagnostics for the replay. */
  readonly turns = { down: 0, up: 0 };

  constructor(
    private readonly cfg: AutoTrimConfig,
    startTrimDb: number
  ) {
    this.trim = this.clamp(startTrimDb);
  }

  private clamp(db: number): number {
    return Math.min(this.cfg.maxDb, Math.max(this.cfg.minDb, db));
  }

  /** The trim in force (dB). */
  get trimDb(): number {
    return this.trim;
  }

  /** The speech level learned so far (raw dBFS RMS), or null. */
  get speechDb(): number | null {
    return this.level === null ? null : toDb(this.level);
  }

  /** Seconds of this mic's speech heard. */
  get talkSeconds(): number {
    return this.talkSec;
  }

  /** Power mean of the newest frames covering `sec` of talk (null: none). */
  private mean(sec: number): number | null {
    let p = 0;
    let t = 0;
    for (let k = 1; k <= this.count && t < sec; k++) {
      const i = (this.head - k + RING) % RING;
      p += this.pow[i] * this.dur[i];
      t += this.dur[i];
    }
    return t > 0 ? p / t : null;
  }

  /** Duration-weighted median level (dB) of the newest frames covering `sec`
   *  of talk (null: none). */
  private median(sec: number): number | null {
    let n = 0;
    let t = 0;
    for (let k = 1; k <= this.count && t < sec; k++) {
      const i = (this.head - k + RING) % RING;
      this.sDb[n] = this.db[i];
      this.sDur[n] = this.dur[i];
      this.sIdx[n] = n;
      t += this.dur[i];
      n++;
    }
    if (n === 0) return null;
    const dbs = this.sDb;
    const idx = this.sIdx.subarray(0, n).sort((a, b) => dbs[a] - dbs[b]);
    let acc = 0;
    for (let k = 0; k < n; k++) {
      acc += this.sDur[idx[k]];
      if (acc >= t / 2) return dbs[idx[k]];
    }
    return dbs[idx[n - 1]];
  }

  /** Clock time back to the oldest of the newest frames covering `sec` of talk. */
  private span(sec: number): number {
    let t = 0;
    let k = 1;
    for (; k <= this.count && t < sec; k++) t += this.dur[(this.head - k + RING) % RING];
    return this.clock - this.when[(this.head - k + 1 + RING) % RING];
  }

  /** Talk heard within the last `sec` seconds of clock. */
  private recentTalk(sec: number): number {
    let t = 0;
    for (let k = 1; k <= this.count; k++) {
      const i = (this.head - k + RING) % RING;
      if (this.when[i] < this.clock - sec) break;
      t += this.dur[i];
    }
    return t;
  }

  private push(db: number, sec: number, pow: number): void {
    this.db[this.head] = db;
    this.pow[this.head] = pow;
    this.dur[this.head] = sec;
    this.when[this.head] = this.clock;
    this.head = (this.head + 1) % RING;
    if (this.count < RING) this.count++;
  }

  /** Start from a trim someone set (setup assistant, restored state): the
   *  learned speech level becomes what that trim implies, worth `sec`
   *  seconds of talk. 0 = only the starting point, the next voice decides. */
  seed(trimDb: number, sec = 0): void {
    this.trim = this.clamp(trimDb);
    this.count = 0;
    this.head = 0;
    this.disagreeSec = 0;
    this.talkSec = Math.max(0, sec);
    // The seed is a power mean: as a "typical frame" it sits the usual
    // distance under it, so the median a voice's real frames are compared
    // with is where they will be.
    const implied = this.cfg.targetDb - trimDb;
    if (sec > 0)
      this.push(implied - MEAN_OVER_MEDIAN_DB, Math.min(sec, WINDOW_SEC), fromDb(implied));
    this.level = this.mean(WINDOW_SEC);
    this.fastUntil = sec > 0 ? 0 : FAST_TALK_SEC;
  }

  /** A knob turn: forget what came before the last `RECENT_SEC` of talk and
   *  count those frames against their own median. */
  private restart(up: boolean): void {
    if (up) this.turns.up++;
    else this.turns.down++;
    let t = 0;
    let k = 0;
    while (k < this.count && t < RECENT_SEC) {
      t += this.dur[(this.head - 1 - k + RING) % RING];
      k++;
    }
    this.count = k;
    const m = this.median(RECENT_SEC)!;
    const ceiling = fromDb(m + MEAN_OVER_MEDIAN_DB + CLIP_DB);
    for (let j = 1; j <= k; j++) {
      const i = (this.head - j + RING) % RING;
      const p = fromDb(this.db[i]);
      this.pow[i] = p < ceiling ? p : ceiling;
    }
    this.disagreeSec = 0;
    this.fastUntil = this.talkSec + FAST_TALK_SEC;
  }

  /**
   * One analysis hop. `levelDb`: the mic's raw level; `talker`: this mic's
   * talker speaks in this hop (and stands clear of the floor). Returns the
   * trim to apply now (dB).
   */
  update(levelDb: number, talker: boolean, dtSec: number): number {
    this.clock += dtSec;
    if (talker && Number.isFinite(levelDb)) {
      // The window's median before this frame: the clip's base (a shout
      // cannot raise its own ceiling) and the knob-turn reference.
      const typical = this.count > 0 ? this.median(WINDOW_SEC)! : 0;
      const p = fromDb(levelDb);
      const ceiling =
        this.talkSec < CLIP_AFTER_SEC ? Infinity : fromDb(typical + MEAN_OVER_MEDIAN_DB + CLIP_DB);
      this.push(levelDb, dtSec, p < ceiling ? p : ceiling);
      this.talkSec += dtSec;
      // Knob turns: the recent median against the window's median as it was
      // when they began to disagree (the window catches up with a turn
      // within seconds; a laugh comes back to it, a turn does not). Counted
      // signed, down < 0 < up; a change of side starts over. Dense talk only.
      if (this.talkSec >= RECENT_SEC && this.span(RECENT_SEC) <= DENSE_SEC) {
        const recent = this.median(RECENT_SEC)!;
        const ref = this.disagreeSec === 0 ? typical : this.refDb;
        const d = recent - ref;
        if (d < -JUMP_DB && this.disagreeSec <= 0) {
          this.refDb = ref;
          this.disagreeSec -= dtSec;
          if (-this.disagreeSec >= JUMP_SEC) this.restart(false);
        } else if (d > JUMP_DB && this.disagreeSec >= 0) {
          this.refDb = ref;
          this.disagreeSec += dtSec;
          if (this.disagreeSec >= JUMP_UP_SEC) this.restart(true);
        } else {
          this.disagreeSec = 0;
        }
      } else {
        this.disagreeSec = 0;
      }
      this.level = this.mean(WINDOW_SEC);
    }
    if (!this.on || this.talkSec < MIN_TALK_SEC || this.level === null) return this.trim;
    // Only on a voice that is talking now: a few stray frames over minutes
    // (bleed taken for this mic's talker) must not move the trim.
    if (this.recentTalk(RECENT_WALL_SEC) < MIN_TALK_SEC) return this.trim;
    const want = this.clamp(this.cfg.targetDb - toDb(this.level));
    const d = want - this.trim;
    if (Math.abs(d) < DEADBAND_DB) return this.trim;
    // Fast while a voice is new or after a knob turn, and whenever the trim
    // is far off; slow for the small corrections of a running show.
    const fast = this.talkSec < this.fastUntil || Math.abs(d) > JUMP_DB;
    const rate = this.cfg.rateDbPerSec * (fast ? FAST_FACTOR : 1);
    const step = rate * dtSec;
    this.trim = Math.abs(d) <= step ? want : this.trim + Math.sign(d) * step;
    return this.trim;
  }
}
