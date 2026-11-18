import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FileDirs } from '../../src/audio/file-dirs';
import { checkTracks, parseTracks } from '../../src/listeners/playlist';

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

// The export as blyxa serves it (episode-tracks), in its running order.
const DOC = {
  name: 'episode-tracks',
  columns: [{ name: 'id' }, { name: 'artist' }, { name: 'title' }, { name: 'file' }],
  rows: [
    {
      id: 'l3',
      artist: 'Dota Kehr',
      title: 'Zwei im Bus',
      file: 'Musik/Dota Kehr - Zwei im Bus.flac',
    },
    { id: 'l1', artist: '', title: 'Intro', file: '2026-11/01 Intro.mp3' },
    { id: 'l2', artist: 'Provinz', title: 'Neonlicht', file: '' },
    { id: 'l4', artist: 'Stuzzi', title: 'tagesanbruch', file: 'Musik/tagesanbruch.flac' },
    { id: 'l5', artist: 'X', title: 'Raus', file: '../Andere Sendung/x.flac' },
    { id: 'l6', artist: 'Y', title: 'Absolut', file: '/etc/passwd' },
    { id: 'l7', artist: 'Z', title: 'Kein Audio', file: 'Musik/notes.txt' },
    { id: 'l8', artist: 'Ohne Titel', title: '', file: 'Musik/x.flac' },
  ],
};

describe('parseTracks', () => {
  it("keeps blyxa's order and drops a row without a title", () => {
    expect(parseTracks(DOC).map((t) => t.id)).toEqual(['l3', 'l1', 'l2', 'l4', 'l5', 'l6', 'l7']);
    expect(parseTracks(DOC)[1]).toEqual({
      id: 'l1',
      artist: '',
      title: 'Intro',
      file: '2026-11/01 Intro.mp3',
    });
  });

  it('reads nothing out of something that is no export', () => {
    expect(parseTracks(null)).toEqual([]);
    expect(parseTracks({ rows: 'x' })).toEqual([]);
    expect(parseTracks({ rows: [null, 3, { id: 'a', title: 'T', file: 7 }] })).toEqual([
      { id: 'a', artist: '', title: 'T', file: '' },
    ]);
  });
});

describe('checkTracks', () => {
  let root: string;
  let dirs: FileDirs;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'playlist-'));
    const show = path.join(root, 'Frau Korn');
    fs.mkdirSync(path.join(show, 'Musik'), { recursive: true });
    fs.mkdirSync(path.join(show, '2026-11'));
    fs.mkdirSync(path.join(root, 'Andere Sendung'));
    fs.writeFileSync(path.join(show, 'Musik', 'Dota Kehr - Zwei im Bus.flac'), '');
    fs.writeFileSync(path.join(show, '2026-11', '01 Intro.mp3'), '');
    fs.writeFileSync(path.join(show, 'Musik', 'notes.txt'), '');
    fs.writeFileSync(path.join(root, 'Andere Sendung', 'x.flac'), '');
    dirs = new FileDirs(
      [
        { path: path.join(root, 'Jingles'), label: 'Jingles', hasScheduled: true },
        { path: show, label: 'Frau Korn', hasScheduled: false, show: 'frau-korn' },
      ],
      quiet
    );
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("says per track, in blyxa's order, whether this box can play it", async () => {
    const tracks = await checkTracks(parseTracks(DOC), 'frau-korn', dirs);
    expect(tracks.map((t) => [t.id, t.state, t.folder])).toEqual([
      ['l3', 'ready', 1],
      ['l1', 'ready', 1], // a subfolder of the show's folder
      ['l2', 'nofile', null],
      ['l4', 'missing', null],
      ['l5', 'invalid', null], // leaves the show's folder, though the file exists
      ['l6', 'invalid', null],
      ['l7', 'invalid', null], // no audio file
    ]);
    // The queue takes {folder, name: file}, which FileDirs resolves.
    expect(dirs.resolve(tracks[0].folder!, tracks[0].file)).toBe(
      path.join(root, 'Frau Korn', 'Musik', 'Dota Kehr - Zwei im Bus.flac')
    );
  });

  it('marks a file renamed on disk as missing at the next look', async () => {
    const rows = parseTracks(DOC).slice(0, 1);
    expect((await checkTracks(rows, 'frau-korn', dirs))[0].state).toBe('ready');
    const music = path.join(root, 'Frau Korn', 'Musik');
    fs.renameSync(
      path.join(music, 'Dota Kehr - Zwei im Bus.flac'),
      path.join(music, 'anders.flac')
    );
    expect((await checkTracks(rows, 'frau-korn', dirs))[0].state).toBe('missing');
  });

  it('has no folder for a show the box has none for', async () => {
    const tracks = await checkTracks(parseTracks(DOC).slice(0, 3), 'wochenmarkt', dirs);
    expect(tracks.map((t) => t.state)).toEqual(['nofolder', 'nofolder', 'nofile']);
    const none = await checkTracks(parseTracks(DOC).slice(0, 1), 'frau-korn', null);
    expect(none[0].state).toBe('nofolder');
  });
});
