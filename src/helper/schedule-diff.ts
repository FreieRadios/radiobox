import { TimeGrid, TimeSlot } from '../types/types';

/*
 * Compares two expanded schedules slot by slot — the acceptance test for a
 * new programme source: the switch from the sheet to blyxa happens at zero
 * differences (blyxa ROADMAP item 15).
 *
 * The schedule (who airs when, what is a repeat of what) and the texts a
 * show carries (caption, genre tags, draft marker) are counted apart: a
 * caption with another dash in it changes a WeLocal title, not what is on
 * air.
 */

export type SlotDigest = {
  start: string;
  // The broadcast the slot is assigned to, and what it is a repeat of
  name: string | null;
  isRepeat: boolean | null;
  repeatFrom: string | null;
  // Every match in the slot, sorted — more than one is an integrity error
  // either way, but both sources should have the same ones
  matches: string[];
  caption: string | null;
  tags: string[];
  draft: boolean;
};

export type SlotDifference = {
  start: string;
  what: 'schedule' | 'texts';
  left: string;
  right: string;
};

export type ScheduleDiff = {
  slots: number;
  schedule: SlotDifference[];
  texts: SlotDifference[];
};

const norm = (s: unknown): string | null =>
  typeof s === 'string' ? s.normalize('NFC').replace(/\s+/g, ' ').trim() : null;

const tagsOf = (s: unknown): string[] =>
  (norm(s) ?? '')
    .split(' ')
    .filter((t) => t.length)
    .sort();

export const digestSlot = (slot: TimeSlot): SlotDigest => {
  const first = slot.matches[0];
  return {
    start: slot.start.toISO(),
    name: norm(slot.broadcast?.name),
    isRepeat: first ? first.isRepeat === true : null,
    repeatFrom: slot.repeatFrom ? slot.repeatFrom.start.toISO() : null,
    matches: slot.matches.map((m) => `${norm(m.name)}${m.isRepeat ? ' (rep.)' : ''}`).sort(),
    caption: norm(slot.broadcast?.info[0]),
    tags: tagsOf(slot.broadcast?.info[1]),
    draft: !!slot.broadcast?.info[2]?.length,
  };
};

const scheduleKey = (d: SlotDigest) =>
  `${d.name ?? '—'} | repeat=${d.isRepeat} of ${d.repeatFrom ?? '—'} | matches=${d.matches.join(', ')}`;

const textsKey = (d: SlotDigest) =>
  `"${d.caption ?? ''}" | tags=${d.tags.join(' ')} | draft=${d.draft}`;

/*
 * Both grids have to cover the same hours; a slot missing on one side is a
 * schedule difference.
 */
export const diffGrids = (left: TimeGrid, right: TimeGrid): ScheduleDiff => {
  const rights = new Map(right.map((slot) => [slot.start.toISO(), digestSlot(slot)]));
  const diff: ScheduleDiff = {
    slots: Math.max(left.length, right.length),
    schedule: [],
    texts: [],
  };
  const seen = new Set<string>();
  for (const slot of left) {
    const l = digestSlot(slot);
    seen.add(l.start);
    const r = rights.get(l.start);
    if (!r) {
      diff.schedule.push({
        start: l.start,
        what: 'schedule',
        left: scheduleKey(l),
        right: '(no slot)',
      });
      continue;
    }
    if (scheduleKey(l) !== scheduleKey(r)) {
      diff.schedule.push({
        start: l.start,
        what: 'schedule',
        left: scheduleKey(l),
        right: scheduleKey(r),
      });
    } else if (l.name && textsKey(l) !== textsKey(r)) {
      diff.texts.push({ start: l.start, what: 'texts', left: textsKey(l), right: textsKey(r) });
    }
  }
  for (const [start, r] of rights) {
    if (!seen.has(start)) {
      diff.schedule.push({ start, what: 'schedule', left: '(no slot)', right: scheduleKey(r) });
    }
  }
  return diff;
};

/*
 * Text differences collapse to one line per show: a caption differs in every
 * slot of the show, and one line says so.
 */
export const textsByShow = (
  left: TimeGrid,
  right: TimeGrid
): { name: string; left: string; right: string }[] => {
  const rights = new Map(right.map((slot) => [slot.start.toISO(), digestSlot(slot)]));
  const byShow = new Map<string, { name: string; left: string; right: string }>();
  for (const slot of left) {
    const l = digestSlot(slot);
    const r = rights.get(l.start);
    if (!l.name || !r || scheduleKey(l) !== scheduleKey(r)) continue;
    if (textsKey(l) !== textsKey(r) && !byShow.has(l.name)) {
      byShow.set(l.name, { name: l.name, left: textsKey(l), right: textsKey(r) });
    }
  }
  return [...byShow.values()].sort((a, b) => a.name.localeCompare(b.name, 'de'));
};
