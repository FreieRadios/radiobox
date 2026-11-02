import * as path from 'node:path';
import { Airing, addDays } from '@freieradios/programme';
import { FileDirs } from './audio/file-dirs';
import { ScheduleEntry } from './schedule';
import { Log } from './util/log';

/**
 * Repeats from the programme: a rerun in blyxa's rules plays the recording
 * of its original airing, found by the original's `YYYYMMDD-HHMMSS` stamp
 * in the name (the recorder role writes `studiobox-<stamp>-<slug>.flac`;
 * the classic autopilot's `<prefix>-<stamp>-<Name>.flac` matches too). No
 * timestamped copy per repeat is needed any more, and the rules are cached
 * on disk, so a box airs its repeats without a network.
 *
 * The entries join the timestamped files in the scheduler; a timestamped
 * file within a minute of a repeat's start is the override (a pre-produced
 * edition, a replacement). A repeat ends on its slot (`endMs`). A repeat
 * whose recording is missing is reported (the page's "Geplante Sendungen",
 * a warning in the log a few hours ahead), not silently skipped.
 */

export interface RepeatEntry extends ScheduleEntry {
  kind: 'repeat';
  show: string;
  slug: string;
  endMs: number;
  /** The original airing's stamp, what the file was looked up by. */
  original: string;
}

export interface MissingRepeat {
  show: string;
  slug: string;
  playAtMs: number;
  endMs: number;
  original: string;
}

export interface RepeatSourceOptions {
  /** The repeat airings beginning in a window (the blyxa feed's). */
  airings: (fromMs: number, toMs: number) => Airing[];
  dirs: FileDirs;
  /** Indexes into the configured folders to search. */
  folders: number[];
  horizonMs?: number;
  /** Log a missing recording this far ahead (default 6 h). */
  warnAheadMs?: number;
  now?: () => number;
  log: Log;
}

/** How deep the folders are walked for recordings (a year/month tree). */
const MAX_DEPTH = 3;
/** A folder walk is reused this long (the scheduler asks every tick). */
const CACHE_MS = 5_000;
/** A timestamped file this close to a repeat's start replaces it. */
export const OVERRIDE_WINDOW_MS = 60_000;

/** The `YYYYMMDD-HHMMSS` stamp of a repeat's original airing, on the wall
 *  clock (a repeat 24 hours later has the same time of day, also across a
 *  clock change); null for a live airing or one without an offset. */
export function originalStamp(a: Airing): string | null {
  const offset = a.rule.repeatOffset;
  if (!a.isRepeat || !offset) return null;
  const total = a.startHour - offset;
  const days = Math.floor(total / 24);
  const hour = ((total % 24) + 24) % 24;
  return `${addDays(a.day, days).replace(/-/g, '')}-${String(hour).padStart(2, '0')}0000`;
}

/** The timestamped files and the repeats as one list; a file within
 *  `windowMs` of a repeat's start is the override. */
export function mergeSchedule(
  files: ScheduleEntry[],
  repeats: RepeatEntry[],
  windowMs = OVERRIDE_WINDOW_MS
): ScheduleEntry[] {
  const kept = repeats.filter(
    (r) => !files.some((f) => Math.abs(f.playAtMs - r.playAtMs) <= windowMs)
  );
  return [...files, ...kept];
}

interface Found {
  folder: number;
  name: string;
}

export class RepeatSource {
  private readonly now: () => number;
  private readonly horizonMs: number;
  private readonly warnAheadMs: number;
  private files: { folder: number; name: string; base: string }[] = [];
  private filesAt = -Infinity;
  private warned = new Set<string>();

  constructor(private readonly opts: RepeatSourceOptions) {
    this.now = opts.now ?? Date.now;
    this.horizonMs = opts.horizonMs ?? 36 * 3_600_000;
    this.warnAheadMs = opts.warnAheadMs ?? 6 * 3_600_000;
  }

  /** The repeats of the coming hours with a recording to play. */
  entries(): RepeatEntry[] {
    return this.scan().entries;
  }

  /** The repeats of the coming hours without one. */
  missing(): MissingRepeat[] {
    return this.scan().missing;
  }

  scan(): { entries: RepeatEntry[]; missing: MissingRepeat[] } {
    const t = this.now();
    const entries: RepeatEntry[] = [];
    const missing: MissingRepeat[] = [];
    // From an hour back, so a box restarted during a repeat picks it up
    // (the scheduler's grace decides whether it still starts).
    for (const a of this.opts.airings(t - 3_600_000, t + this.horizonMs)) {
      const original = originalStamp(a);
      if (!original) continue;
      const found = this.find(original, a.slug);
      if (found) {
        entries.push({
          ...found,
          playAtMs: a.startMs,
          endMs: a.endMs,
          kind: 'repeat',
          show: a.name,
          slug: a.slug,
          original,
        });
        continue;
      }
      missing.push({ show: a.name, slug: a.slug, playAtMs: a.startMs, endMs: a.endMs, original });
      const key = `${a.slug}@${a.startMs}`;
      if (a.startMs - t <= this.warnAheadMs && a.startMs > t && !this.warned.has(key)) {
        this.warned.add(key);
        this.opts.log.warn(
          `repeat of "${a.name}" at ${new Date(a.startMs).toLocaleString()}: ` +
            `no recording with ${original} in its name`
        );
      }
    }
    return { entries, missing };
  }

  /** The recording for a stamp: one carrying the slug first, lossless first. */
  private find(stamp: string, slug: string): Found | null {
    const hits = this.listFiles().filter((f) => f.base.includes(stamp));
    if (!hits.length) return null;
    const score = (f: { base: string }) =>
      (slug && f.base.includes(slug) ? 2 : 0) + (/\.(flac|wav)$/i.test(f.base) ? 1 : 0);
    // Then the folders' order in the config, then the name.
    hits.sort((a, b) => score(b) - score(a) || a.folder - b.folder || a.name.localeCompare(b.name));
    return { folder: hits[0].folder, name: hits[0].name };
  }

  private listFiles(): { folder: number; name: string; base: string }[] {
    const t = this.now();
    if (t - this.filesAt < CACHE_MS) return this.files;
    const out: { folder: number; name: string; base: string }[] = [];
    for (const folder of this.opts.folders) this.walk(folder, '', 0, out);
    this.files = out;
    this.filesAt = t;
    return out;
  }

  private walk(
    folder: number,
    sub: string,
    depth: number,
    out: { folder: number; name: string; base: string }[]
  ): void {
    if (depth > MAX_DEPTH) return;
    for (const e of this.opts.dirs.entries(folder, sub)) {
      const rel = sub ? `${sub}/${e.name}` : e.name;
      if (e.dir) this.walk(folder, rel, depth + 1, out);
      else if (!e.stream) out.push({ folder, name: rel, base: path.basename(e.name) });
    }
  }
}
