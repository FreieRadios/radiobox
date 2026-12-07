import { Airing, ScheduleRule, nowAndNext } from '@freieradios/programme';

/**
 * The station's programme as studiobox shows it: what is on now and what
 * comes next, expanded from blyxa's schedule rules by `@freieradios/programme`
 * (the same expansion the station's website uses) against studiobox's clock —
 * Sendezeit in live mode, the wall clock in playout mode.
 *
 * Two readings of the same plan:
 *  - the display (`programmeOf`) includes repeats and flags them: a listener
 *    hears the rerun, so the screen names it;
 *  - what has somebody at the microphone (`liveAt`, `recordingShowAt`) leaves
 *    them out: feedback, the episode guide and a recording's show belong to
 *    a live airing only.
 */

/** One airing as the page gets it. */
export interface ProgrammeAiring {
  slug: string;
  name: string;
  caption: string | null;
  startMs: number;
  endMs: number;
  repeat: boolean;
}

/** Pushed to every connection as `{ type: 'programme', programme }`. */
export interface ProgrammeStatus {
  /** `pending` until the rules arrived; `offline`/`denied` keep the last
   *  known now/next (computed on from the rules read last); `local` is the
   *  cache on purpose (no password), said nowhere on the pages. */
  state: 'pending' | 'ok' | 'offline' | 'denied' | 'local';
  now: ProgrammeAiring | null;
  next: ProgrammeAiring | null;
  /** Title of the episode of `now` (live airings only), when blyxa has one. */
  episodeTitle: string | null;
  /** When the rules in use were read, ms; null before the first answer. */
  rulesAt: number | null;
}

/** A recording starts this long before a live airing at most and still
 *  belongs to it (a session often arms a few minutes early). */
export const RECORDING_LEAD_MS = 30 * 60_000;

export function toProgrammeAiring(a: Airing | null): ProgrammeAiring | null {
  if (!a) return null;
  return {
    slug: a.slug,
    name: a.name,
    caption: a.caption,
    startMs: a.startMs,
    endMs: a.endMs,
    repeat: a.isRepeat,
  };
}

/** Now and next for the display, repeats included. */
export function programmeOf(
  rules: ScheduleRule[],
  atMs: number
): { now: Airing | null; next: Airing | null } {
  return nowAndNext(rules, atMs);
}

/** The live airing on at `atMs` (a rerun has nobody at the microphone). */
export function liveAt(rules: ScheduleRule[], atMs: number): Airing | null {
  return nowAndNext(rules, atMs, { liveOnly: true, horizonDays: 1 }).now;
}

/**
 * The show a recording started at `atMs` belongs to: the live airing on
 * then, else a live airing that begins within `RECORDING_LEAD_MS`; null
 * otherwise (a rehearsal, a rerun, a gap in the plan).
 */
export function recordingShowAt(rules: ScheduleRule[], atMs: number): Airing | null {
  const { now, next } = nowAndNext(rules, atMs, { liveOnly: true, horizonDays: 1 });
  if (now) return now;
  return next && next.startMs - atMs <= RECORDING_LEAD_MS ? next : null;
}

/** When the display has to be recomputed at the latest: the next airing
 *  boundary after `atMs`; null when the plan names none. */
export function nextBoundary(p: { now: Airing | null; next: Airing | null }): number | null {
  const times = [p.now?.endMs, p.next?.startMs].filter((t): t is number => t !== undefined);
  return times.length ? Math.min(...times) : null;
}
