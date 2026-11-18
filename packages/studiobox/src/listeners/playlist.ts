import { promises as fsp } from 'node:fs';

/**
 * An episode's playlist from blyxa, and whether this box can play it.
 *
 * The host plans the tracks of an episode in blyxa, in running order, each
 * with a path relative to the show's folder (`Musik/Dota Kehr - Zwei im
 * Bus.flac`). Which folder that is, the box knows from its config: the
 * `filePlayer.dirs` entry whose `show` is the show's slug. Each track says
 * here whether it is ready, or why not — before the show, so a missing file
 * is found while somebody can still copy it.
 *
 * Nothing here plays anything: the page offers to put the ready tracks into
 * the queue, and the operator starts it as always.
 */

/** One row of the `episode-tracks` export, in blyxa's running order. */
export interface PlaylistRow {
  /** The link between episode and track: stable while the track is in the list. */
  id: string;
  artist: string;
  title: string;
  /** Relative to the show's folder; empty while no file is planned. */
  file: string;
}

/**
 * - `ready`: the file is there.
 * - `nofile`: blyxa has no file for the track yet.
 * - `nofolder`: this box has no folder for the show (`dirs[].show`).
 * - `invalid`: the path leaves the show's folder, or is not an audio file.
 * - `missing`: the file is not in the show's folder on this box.
 */
export type TrackState = 'ready' | 'nofile' | 'nofolder' | 'invalid' | 'missing';

export interface PlaylistTrack extends PlaylistRow {
  /** The show's folder (index into `filePlayer.dirs`) when `ready`; the
   *  queue takes `{folder, name: file}`. */
  folder: number | null;
  state: TrackState;
}

/** The part of `FileDirs` the playlist needs. */
export interface PlaylistFiles {
  /** The folder of the show `slug`, or -1. */
  showFolder(slug: string): number;
  /** The absolute path of `name` in the folder, or null when it would leave
   *  it or is no audio file. Does not look at the disk. */
  pathIn(folder: number, name: string): string | null;
  /** Whether a file is there (default: `stat`, without blocking the loop). */
  exists?(p: string): Promise<boolean>;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The tracks of the export, in its order (a row without a title is dropped). */
export function parseTracks(doc: unknown): PlaylistRow[] {
  const rows = (doc as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .filter((r) => str(r.title))
    .map((r) => ({ id: str(r.id), artist: str(r.artist), title: str(r.title), file: str(r.file) }));
}

const isFile = (p: string): Promise<boolean> =>
  fsp.stat(p).then(
    (st) => st.isFile(),
    () => false
  );

/** Each track with its state on this box (the files are looked at in parallel). */
export async function checkTracks(
  rows: PlaylistRow[],
  slug: string,
  files: PlaylistFiles | null
): Promise<PlaylistTrack[]> {
  const folder = files ? files.showFolder(slug) : -1;
  const exists = files?.exists ? (p: string) => files.exists!(p) : isFile;
  return Promise.all(
    rows.map(async (r): Promise<PlaylistTrack> => {
      const plain = { id: r.id, artist: r.artist, title: r.title, file: r.file };
      if (!r.file) return { ...plain, folder: null, state: 'nofile' };
      if (!files || folder < 0) return { ...plain, folder: null, state: 'nofolder' };
      const p = files.pathIn(folder, r.file);
      if (!p) return { ...plain, folder: null, state: 'invalid' };
      return (await exists(p))
        ? { ...plain, folder, state: 'ready' }
        : { ...plain, folder: null, state: 'missing' };
    })
  );
}
