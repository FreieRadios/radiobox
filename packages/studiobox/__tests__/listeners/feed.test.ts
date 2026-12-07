import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FetchLike } from '@freieradios/programme';
import { BlyxaConfig } from '../../src/config/schema';
import {
  ListenerFeed,
  ListenerStatus,
  SocketFactory,
  selectFeedback,
} from '../../src/listeners/feed';
import { PlaylistFiles } from '../../src/listeners/playlist';
import { ProgrammeStatus } from '../../src/listeners/programme';

const at = (y: number, mo: number, d: number, h: number, mi = 0, sec = 0) =>
  new Date(y, mo - 1, d, h, mi, sec).getTime();

// Wednesday 30 September 2026: Wochenmarkt 18–19, Stadtgeflüster 19–20.
const RULES = [
  {
    name: 'Wochenmarkt',
    slug: 'wochenmarkt',
    weekday: 3,
    startHour: 18,
    durationHours: 1,
    weeksOfMonth: '1-5',
    monthsOfYear: '1-12',
    overrides: false,
  },
  {
    name: 'Stadtgeflüster',
    slug: 'stadtgefluester',
    weekday: 3,
    startHour: 19,
    durationHours: 1,
    weeksOfMonth: '1-5',
    monthsOfYear: '1-12',
    overrides: false,
  },
];

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

/** blyxa's three exports behind a login; `down` makes it unreachable. */
function fakeBlyxa() {
  const urls: string[] = [];
  const data = {
    comments: [
      {
        id: 'c1',
        slug: 'wochenmarkt',
        text: 'Grüße aus Gostenhof!',
        receivedAt: '2026-09-30T16:11:00.000Z',
      },
      {
        id: 'c2',
        slug: 'stadtgefluester',
        text: 'Nicht für Wochenmarkt',
        receivedAt: '2026-09-30T16:12:00.000Z',
      },
    ],
    hearts: [
      { slug: 'wochenmarkt', hearts: 7 },
      { slug: 'stadtgefluester', hearts: 2 },
    ],
    /** The guide's exports; null: a blyxa that does not have them (404). */
    episodes: null as Record<string, unknown>[] | null,
    topics: {} as Record<string, Record<string, unknown>[]>,
    questions: {} as Record<string, Record<string, unknown>[]>,
    /** The playlists; null: a blyxa without that export (404). */
    tracks: {} as Record<string, Record<string, unknown>[]> | null,
  };
  let down = false;
  let refuse = false;
  const res = (status: number, body: unknown) => ({
    ok: status < 300,
    status,
    json: () => Promise.resolve(body),
  });
  const fetch: FetchLike = async (url) => {
    const path = url.replace('http://blyxa', '');
    urls.push(path);
    if (down) throw new Error('ECONNREFUSED');
    if (path === '/auth/login') {
      return refuse
        ? res(401, { error: 'Invalid credentials' })
        : res(200, { token: 'h.e30.s', refreshToken: 'r' });
    }
    if (path.startsWith('/exports/station/schedule-rules')) return res(200, { rows: RULES });
    if (path.startsWith('/exports/station/listener-comments'))
      return res(200, { rows: data.comments });
    if (path.startsWith('/exports/station/listener-hearts')) return res(200, { rows: data.hearts });
    const ep = decodeURIComponent(path.split('?episode=')[1] ?? '');
    if (data.episodes && path === '/exports/station/episodes')
      return res(200, { rows: data.episodes });
    if (data.episodes && path.startsWith('/exports/station/episode-topics?'))
      return res(200, { rows: data.topics[ep] ?? [] });
    if (data.episodes && path.startsWith('/exports/station/episode-questions?'))
      return res(200, { rows: data.questions[ep] ?? [] });
    if (data.episodes && data.tracks && path.startsWith('/exports/station/episode-tracks?'))
      return res(200, { rows: data.tracks[ep] ?? [] });
    return res(404, {});
  };
  return {
    fetch,
    urls,
    data,
    setDown: (d: boolean) => (down = d),
    setRefuse: (r: boolean) => (refuse = r),
    exports: () => urls.filter((u) => u.includes('/listener-')),
    guide: () => urls.filter((u) => u.includes('/episode')),
  };
}

/** A socket the test drives by hand. */
function fakeSocket() {
  const handlers: Record<string, (...a: unknown[]) => void> = {};
  let auth: Parameters<SocketFactory>[1] | null = null;
  const s = {
    active: true,
    connects: 0,
    disconnected: false,
    authed: null as object | null,
    on: (e: string, fn: (...a: unknown[]) => void) => (handlers[e] = fn),
    // Like socket.io: every attempt asks the auth callback again.
    connect: () => {
      s.connects++;
      auth?.((d) => (s.authed = d));
    },
    disconnect: () => (s.disconnected = true),
    emit: (e: string, ...a: unknown[]) => handlers[e]?.(...a),
  };
  const factory: SocketFactory = (_url, a) => {
    auth = a;
    auth((d) => (s.authed = d));
    return s as never;
  };
  return { s, factory };
}

/** The show folders of a box: `wochenmarkt` is folder 2, and the files in
 *  `have` are there (answered at once, so fake timers need no real I/O). */
function fakeFiles(have: string[]) {
  const files = new Set(have);
  const f: PlaylistFiles = {
    showFolder: (slug) => (slug === 'wochenmarkt' ? 2 : -1),
    pathIn: (_folder, name) => (name.startsWith('..') ? null : `/show/${name}`),
    exists: (p) => Promise.resolve(files.has(p.replace('/show/', ''))),
  };
  return { f, files };
}

function setup(
  over: Partial<BlyxaConfig> = {},
  start = at(2026, 9, 30, 18, 20),
  files: PlaylistFiles | null = null
) {
  let clock = start;
  const blyxa = fakeBlyxa();
  const sock = fakeSocket();
  const pushed: ListenerStatus[] = [];
  const progs: ProgrammeStatus[] = [];
  const warns: string[] = [];
  const feed = new ListenerFeed({
    cfg: {
      enabled: true,
      url: 'http://blyxa',
      app: 'station',
      username: 'studiobox',
      password: 'demo1234',
      pollSeconds: 45,
      ...over,
    },
    clock: () => clock,
    onChange: (s) => pushed.push(s),
    onProgramme: (p) => progs.push(p),
    log: { ...quiet, warn: (m: string) => warns.push(m) },
    fetch: blyxa.fetch,
    socket: sock.factory,
    files,
  });
  return {
    feed,
    warns,
    blyxa,
    sock,
    pushed,
    last: () => pushed[pushed.length - 1],
    progs,
    prog: () => progs[progs.length - 1],
    setClock: (ms: number) => (clock = ms),
  };
}

/** A playlist as `id:state`, in its order. */
const states = (s: ListenerStatus | undefined) =>
  s?.episode?.tracks.map((x) => `${x.id}:${x.state}`);

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

const settle = () => jest.advanceTimersByTimeAsync(0);

describe('the name of blyxa', () => {
  it('is the configured one in the status, blyxa without one', () => {
    expect(setup().feed.status().name).toBe('blyxa');
    expect(setup({ name: 'Beispiel' }).feed.status().name).toBe('Beispiel');
  });
});

describe('selectFeedback', () => {
  it("keeps only the show's rows; no heart row is zero", () => {
    const out = selectFeedback(
      'x',
      {
        rows: [
          { id: '1', slug: 'x', text: 'a', receivedAt: '2026-09-30T10:00:00Z' },
          { id: '2', slug: 'y', text: 'b' },
        ],
      },
      { rows: [{ slug: 'y', hearts: 3 }] }
    );
    expect(out.comments.map((c) => c.id)).toEqual(['1']);
    expect(out.hearts).toBe(0);
  });
});

describe('ListenerFeed', () => {
  it('shows the released comments and hearts of the show on air, since its slot began', async () => {
    const t = setup();
    t.feed.start();
    await settle();
    const s = t.last();
    expect(s.state).toBe('ok');
    expect(s.show).toMatchObject({
      slug: 'wochenmarkt',
      name: 'Wochenmarkt',
      startMs: at(2026, 9, 30, 18),
    });
    expect(s.hearts).toBe(7);
    expect(s.comments).toEqual([
      { id: 'c1', text: 'Grüße aus Gostenhof!', receivedAtMs: Date.parse('2026-09-30T16:11:00Z') },
    ]);
    const since = encodeURIComponent(new Date(at(2026, 9, 30, 18)).toISOString());
    expect(t.blyxa.exports()).toEqual([
      `/exports/station/listener-comments?since=${since}`,
      `/exports/station/listener-hearts?since=${since}`,
    ]);
    // The socket signs in with the device token.
    expect(t.sock.s.authed).toEqual({ token: 'h.e30.s' });
    t.feed.stop();
    expect(t.sock.s.disconnected).toBe(true);
  });

  it('refetches once for a burst of change events', async () => {
    const t = setup();
    t.feed.start();
    await settle();
    const before = t.blyxa.exports().length;
    t.blyxa.data.hearts[0].hearts = 8;
    for (let i = 0; i < 5; i++)
      t.sock.s.emit('element:changed', { kind: 'created', id: String(i), aspects: ['status'] });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(t.blyxa.exports().length - before).toBe(2);
    expect(t.last().hearts).toBe(8);
    t.feed.stop();
  });

  it('pushes nothing when nothing the page shows changed', async () => {
    const t = setup();
    t.feed.start();
    await settle();
    const n = t.pushed.length;
    await jest.advanceTimersByTimeAsync(45_000); // a poll with the same answer
    expect(t.pushed.length).toBe(n);
    t.feed.stop();
  });

  it('starts empty when the next show goes on air', async () => {
    const t = setup();
    t.feed.start();
    await settle();
    t.setClock(at(2026, 9, 30, 19));
    // The screen empties on the slot check, before blyxa has answered.
    jest.advanceTimersByTime(5_000);
    const cleared = t.pushed.find((s) => s.show?.slug === 'stadtgefluester');
    expect(cleared).toMatchObject({ hearts: 0, comments: [] });
    await settle();
    expect(t.last()).toMatchObject({ show: { slug: 'stadtgefluester' }, hearts: 2 });
    expect(t.last().comments.map((c) => c.id)).toEqual(['c2']);
    const since = encodeURIComponent(new Date(at(2026, 9, 30, 19)).toISOString());
    expect(t.blyxa.exports().slice(-1)[0]).toBe(`/exports/station/listener-hearts?since=${since}`);
    t.feed.stop();
  });

  it('asks blyxa for nothing when the plan has no show on air', async () => {
    const t = setup({}, at(2026, 9, 30, 12));
    t.feed.start();
    await settle();
    expect(t.last()).toMatchObject({ show: null, state: 'ok' });
    expect(t.blyxa.exports()).toEqual([]);
    t.feed.stop();
  });

  it("uses blyxa's own window for a pinned show the plan does not have on air", async () => {
    const t = setup({ show: 'stadtgefluester' });
    t.feed.start();
    await settle();
    expect(t.last()).toMatchObject({
      pinned: true,
      show: { slug: 'stadtgefluester', name: 'Stadtgeflüster', startMs: null },
    });
    expect(t.blyxa.exports()).toEqual([
      '/exports/station/listener-comments',
      '/exports/station/listener-hearts',
    ]);
    t.feed.stop();
  });

  it('says so when blyxa is unreachable, keeps the last answer, and recovers', async () => {
    const t = setup();
    t.feed.start();
    await settle();
    t.blyxa.setDown(true);
    await jest.advanceTimersByTimeAsync(46_000); // the poll, then the debounce
    expect(t.last()).toMatchObject({ state: 'offline', hearts: 7 });
    expect(t.last().comments).toHaveLength(1);
    t.blyxa.setDown(false);
    await jest.advanceTimersByTimeAsync(46_000);
    expect(t.last().state).toBe('ok');
    t.feed.stop();
  });

  it('knocks again, slower, when blyxa refuses the socket handshake', async () => {
    const t = setup();
    t.feed.start();
    await settle();
    t.sock.s.active = false;
    t.sock.s.emit('connect_error', new Error('Invalid token'));
    await jest.advanceTimersByTimeAsync(4_999);
    expect(t.sock.s.connects).toBe(0);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.sock.s.connects).toBe(1);
    t.sock.s.emit('connect_error', new Error('Invalid token'));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(t.sock.s.connects).toBe(1);
    await jest.advanceTimersByTimeAsync(10_000);
    expect(t.sock.s.connects).toBe(2);
    t.feed.stop();
  });

  it('says why the socket has no token, once per reason, while the sign-in is refused', async () => {
    const t = setup();
    t.blyxa.setRefuse(true);
    t.feed.start();
    await settle();
    t.sock.s.active = false;
    for (let i = 0; i < 4; i++) {
      t.sock.s.emit('connect_error', new Error('No token'));
      await jest.advanceTimersByTimeAsync(60_000);
    }
    const socketWarns = t.warns.filter((w) => w.includes('socket'));
    expect(socketWarns).toHaveLength(1);
    expect(socketWarns[0]).toMatch(/no sign-in: sign-in as "studiobox" refused/);
    expect(socketWarns[0]).not.toMatch(/No token/);
    expect(t.sock.s.authed).toEqual({});
    // The account is back: the next knock signs in and hands over a token.
    t.blyxa.setRefuse(false);
    t.sock.s.emit('connect_error', new Error('No token'));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(t.sock.s.authed).toEqual({ token: 'h.e30.s' });
    t.sock.s.emit('connect');
    // A later refusal is a new reason, said once more.
    t.sock.s.emit('connect_error', new Error('Invalid token'));
    expect(t.warns.filter((w) => w.includes('socket'))).toHaveLength(2);
    expect(t.warns[t.warns.length - 1]).toMatch(/socket refused \(Invalid token\)/);
    t.feed.stop();
  });

  it('never writes to blyxa', async () => {
    const t = setup();
    t.feed.start();
    await settle();
    t.sock.s.emit('element:changed', { kind: 'updated', id: 'x' });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(t.blyxa.urls.filter((u) => !u.startsWith('/exports/') && u !== '/auth/login')).toEqual(
      []
    );
    t.feed.stop();
  });
});

describe('ListenerFeed — the episode guide', () => {
  const withGuide = (t: ReturnType<typeof setup>) => {
    t.blyxa.data.episodes = [
      {
        id: 'ep-markt',
        slug: 'wochenmarkt',
        title: 'Stadtbäume',
        airDate: '2026-09-30',
        status: 'freigegeben',
        repeat: null,
        opening: '*Jingle*',
        closing: 'Tschüss',
      },
      { id: 'ep-korn', slug: 'stadtgefluester', title: 'Herbst', airDate: '2026-09-30' },
      {
        id: 'ep-rerun',
        slug: 'stadtgefluester',
        title: 'Alt',
        airDate: '2026-09-30',
        repeat: true,
      },
    ];
    t.blyxa.data.topics['ep-markt'] = [
      { id: 't1', title: 'Linden', cue: 'Wer kennt die Linde?', body: '> Frage' },
      { id: 't2', title: 'Wasser', cue: null, body: null },
    ];
    t.blyxa.data.questions['ep-markt'] = [{ id: 'q1', text: 'Wer gießt?', asked: false }];
  };

  it('serves the episode of the show on air with its topics and questions', async () => {
    const t = setup();
    withGuide(t);
    t.feed.start();
    await settle();
    expect(t.last()).toMatchObject({
      guide: 'ok',
      episode: {
        id: 'ep-markt',
        title: 'Stadtbäume',
        opening: '<p><em>Jingle</em></p>',
        closing: '<p>Tschüss</p>',
        topics: [
          {
            id: 't1',
            title: 'Linden',
            cue: 'Wer kennt die Linde?',
            html: '<blockquote>Frage</blockquote>',
          },
          { id: 't2', title: 'Wasser', cue: '', html: '' },
        ],
        questions: [{ id: 'q1', text: 'Wer gießt?', asked: false }],
      },
    });
    expect(t.blyxa.guide()).toEqual([
      '/exports/station/episodes',
      '/exports/station/episode-topics?episode=ep-markt',
      '/exports/station/episode-questions?episode=ep-markt',
      '/exports/station/episode-tracks?episode=ep-markt',
    ]);
    t.feed.stop();
  });

  const TRACKS = [
    { id: 'l2', artist: 'Dota Kehr', title: 'Zwei im Bus', file: 'Musik/Zwei im Bus.flac' },
    { id: 'l1', artist: '', title: 'Intro', file: '2026-11/Intro.mp3' },
    { id: 'l3', artist: 'Provinz', title: 'Neonlicht', file: '' },
    { id: 'l4', artist: 'X', title: 'Raus', file: '../y.flac' },
  ];

  it("serves the playlist in blyxa's order, each track checked on this box", async () => {
    const { f } = fakeFiles(['Musik/Zwei im Bus.flac']);
    const t = setup({}, undefined, f);
    withGuide(t);
    t.blyxa.data.tracks!['ep-markt'] = TRACKS;
    t.feed.start();
    await settle();
    expect(states(t.last())).toEqual(['l2:ready', 'l1:missing', 'l3:nofile', 'l4:invalid']);
    expect(t.last().episode!.tracks[0]).toEqual({
      id: 'l2',
      artist: 'Dota Kehr',
      title: 'Zwei im Bus',
      file: 'Musik/Zwei im Bus.flac',
      folder: 2,
      state: 'ready',
    });
    t.feed.stop();
  });

  it('looks at the files again every 30 s, and follows a move in blyxa at once', async () => {
    const { f, files } = fakeFiles(['Musik/Zwei im Bus.flac']);
    const t = setup({}, undefined, f);
    withGuide(t);
    t.blyxa.data.tracks!['ep-markt'] = TRACKS;
    t.feed.start();
    await settle();
    const n = t.pushed.length;
    // Nothing changed on disk: nothing is pushed.
    await jest.advanceTimersByTimeAsync(30_000);
    expect(t.pushed.length).toBe(n);
    // The intro is copied in, the song renamed away.
    files.add('2026-11/Intro.mp3');
    files.delete('Musik/Zwei im Bus.flac');
    await jest.advanceTimersByTimeAsync(30_000);
    expect(states(t.last())).toEqual(['l2:missing', 'l1:ready', 'l3:nofile', 'l4:invalid']);
    // The host moves the intro up in blyxa: a link of the episode changed.
    t.blyxa.data.tracks!['ep-markt'] = [TRACKS[1], TRACKS[0], TRACKS[2], TRACKS[3]];
    t.sock.s.emit('relation:changed', { fromElementId: 'ep-markt' });
    await jest.advanceTimersByTimeAsync(1_100);
    expect(states(t.last())).toEqual(['l1:ready', 'l2:missing', 'l3:nofile', 'l4:invalid']);
    t.feed.stop();
  });

  it('has no playlist on a blyxa without the export, and keeps the guide', async () => {
    const t = setup({}, undefined, fakeFiles([]).f);
    withGuide(t);
    t.blyxa.data.tracks = null;
    t.feed.start();
    await settle();
    expect(t.last()).toMatchObject({ guide: 'ok', episode: { id: 'ep-markt', tracks: [] } });
    expect(t.warns.filter((w) => w.includes('no playlist'))).toHaveLength(1);
    t.feed.stop();
  });

  it("serves a picked show's guide: its airing next, its episode, its playlist", async () => {
    const { f } = fakeFiles(['Musik/a.flac']);
    const t = setup({}, undefined, f); // 18:20: Wochenmarkt on air
    withGuide(t);
    t.blyxa.data.tracks!['ep-korn'] = [
      { id: 'l1', artist: 'A', title: 'Eins', file: 'Musik/a.flac' },
    ];
    t.feed.start();
    await settle();
    const g = await t.feed.guideOfShow('stadtgefluester');
    expect(g).toMatchObject({
      show: { slug: 'stadtgefluester', name: 'Stadtgeflüster', startMs: at(2026, 9, 30, 19) },
      guide: 'ok',
      episode: { id: 'ep-korn', tracks: [{ id: 'l1', state: 'nofolder' }] },
    });
    // Asked again at once: the same answer, not another round trip.
    const n = t.blyxa.guide().length;
    await t.feed.guideOfShow('stadtgefluester');
    expect(t.blyxa.guide().length).toBe(n);
    // The show on air comes from what is pushed anyway.
    expect(await t.feed.guideOfShow('wochenmarkt')).toMatchObject({
      show: { slug: 'wochenmarkt' },
      episode: { id: 'ep-markt' },
    });
    expect(t.blyxa.guide().length).toBe(n);
    // A show nobody prepared: none, by its slug.
    expect(await t.feed.guideOfShow('gibts-nicht')).toMatchObject({
      show: { slug: 'gibts-nicht', name: 'gibts-nicht', startMs: null },
      guide: 'none',
      episode: null,
    });
    t.feed.stop();
  });

  it("answers a picked show's guide from the cache while blyxa is away", async () => {
    const t = setup();
    withGuide(t);
    t.feed.start();
    await settle();
    await t.feed.guideOfShow('stadtgefluester');
    t.blyxa.setDown(true);
    await jest.advanceTimersByTimeAsync(16_000);
    expect(await t.feed.guideOfShow('stadtgefluester')).toMatchObject({
      guide: 'unavailable',
      episode: { id: 'ep-korn' },
    });
    t.feed.stop();
  });

  it('marks every track without a show folder on this box', async () => {
    const t = setup(); // no folders at all
    withGuide(t);
    t.blyxa.data.tracks!['ep-markt'] = TRACKS.slice(0, 3);
    t.feed.start();
    await settle();
    expect(states(t.last())).toEqual(['l2:nofolder', 'l1:nofolder', 'l3:nofile']);
    t.feed.stop();
  });

  it("switches to the next show's episode, empty until blyxa has answered", async () => {
    const t = setup();
    withGuide(t);
    t.feed.start();
    await settle();
    t.setClock(at(2026, 9, 30, 19));
    jest.advanceTimersByTime(5_000);
    const cleared = t.pushed.find((s) => s.show?.slug === 'stadtgefluester');
    expect(cleared).toMatchObject({ episode: null, guide: 'pending' });
    await settle();
    // The rerun is not the episode on air.
    expect(t.last()).toMatchObject({ guide: 'ok', episode: { id: 'ep-korn', topics: [] } });
    t.feed.stop();
  });

  it('says so when blyxa has no episode for the show', async () => {
    const t = setup();
    withGuide(t);
    t.blyxa.data.episodes = [];
    t.feed.start();
    await settle();
    expect(t.last()).toMatchObject({ guide: 'none', episode: null, state: 'ok' });
    t.feed.stop();
  });

  it('costs the listener feedback nothing on a blyxa without the exports', async () => {
    const t = setup(); // episodes: null -> 404
    t.feed.start();
    await settle();
    expect(t.last()).toMatchObject({ state: 'ok', hearts: 7, guide: 'unavailable' });
    // …and is not asked for again with every refetch.
    const n = t.blyxa.guide().length;
    t.sock.s.emit('element:changed', { kind: 'updated', id: 'x' });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(t.blyxa.guide().length).toBe(n);
    t.feed.stop();
  });

  it('shows an edit of the episode at once, and hearts do not refetch it one by one', async () => {
    const t = setup();
    withGuide(t);
    t.feed.start();
    await settle();
    const n = t.blyxa.guide().length;
    // Three hearts: new elements and links, all within the guide's minimum age.
    for (let i = 0; i < 3; i++) {
      t.sock.s.emit('element:changed', {
        kind: 'created',
        id: `h${i}`,
        aspects: ['kind', 'status'],
      });
      t.sock.s.emit('relation:changed', { kind: 'created', id: `r${i}`, fromElementId: `h${i}` });
      await jest.advanceTimersByTimeAsync(1_000);
    }
    expect(t.blyxa.guide().length).toBe(n);
    // A question marked as asked in blyxa: the element is not the episode, so
    // it waits out the minimum age…
    t.blyxa.data.questions['ep-markt'][0].asked = true;
    t.sock.s.emit('element:changed', { kind: 'updated', id: 'q-elem', aspects: ['asked'] });
    await jest.advanceTimersByTimeAsync(10_000);
    t.sock.s.emit('element:changed', { kind: 'updated', id: 'q-elem', aspects: ['asked'] });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(t.last().episode?.questions[0].asked).toBe(true);
    // …while a topic added to the episode itself shows on the next fetch.
    t.blyxa.data.topics['ep-markt'].push({ id: 't3', title: 'Laub' });
    t.sock.s.emit('relation:changed', { kind: 'created', id: 'r9', fromElementId: 'ep-markt' });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(t.last().episode?.topics.map((x) => x.id)).toEqual(['t1', 't2', 't3']);
    t.feed.stop();
  });
});

describe('ListenerFeed — the programme (now and next)', () => {
  const markt = {
    slug: 'wochenmarkt',
    name: 'Wochenmarkt',
    caption: null,
    startMs: at(2026, 9, 30, 18),
    endMs: at(2026, 9, 30, 19),
    repeat: false,
  };
  const gefluester = {
    slug: 'stadtgefluester',
    name: 'Stadtgeflüster',
    caption: null,
    startMs: at(2026, 9, 30, 19),
    endMs: at(2026, 9, 30, 20),
    repeat: false,
  };

  it('is pending until the rules arrive, then names now and next', async () => {
    const t = setup();
    expect(t.feed.programmeStatus()).toMatchObject({ state: 'pending', now: null, next: null });
    t.feed.start();
    await settle();
    expect(t.prog()).toEqual({
      state: 'ok',
      now: markt,
      next: gefluester,
      episodeTitle: null,
      rulesAt: expect.any(Number),
    });
    t.feed.stop();
  });

  it('turns over with the plan and pushes nothing when nothing changed', async () => {
    const t = setup();
    t.feed.start();
    await settle();
    const n = t.progs.length;
    await jest.advanceTimersByTimeAsync(60_000);
    expect(t.progs.length).toBe(n);
    t.setClock(at(2026, 9, 30, 19, 0, 1));
    await jest.advanceTimersByTimeAsync(30_000);
    expect(t.prog()).toMatchObject({ now: gefluester });
    // Wednesday 30 September is the last one of the month: next is 7 October.
    expect(t.prog().next).toMatchObject({ slug: 'wochenmarkt', startMs: at(2026, 10, 7, 18) });
    t.feed.stop();
  });

  it('turns over on the boundary itself, not up to 30 s later', async () => {
    const start = at(2026, 9, 30, 18, 59, 50);
    jest.setSystemTime(start);
    const t = setup({}, start);
    t.feed.stop();
    // A feed on the real (here: fake) clock.
    const progs: ProgrammeStatus[] = [];
    const feed = new ListenerFeed({
      cfg: {
        enabled: true,
        url: 'http://blyxa',
        app: 'station',
        username: 'u',
        password: 'p',
        pollSeconds: 45,
      },
      clock: Date.now,
      onChange: () => {},
      onProgramme: (p) => progs.push(p),
      log: quiet,
      fetch: t.blyxa.fetch,
      socket: null,
    });
    feed.start();
    await settle();
    expect(progs[progs.length - 1].now?.slug).toBe('wochenmarkt');
    await jest.advanceTimersByTimeAsync(10_100);
    expect(progs[progs.length - 1].now?.slug).toBe('stadtgefluester');
    feed.stop();
  });

  it('includes a rerun, flagged, and says when nothing is on', async () => {
    const t = setup({}, at(2026, 9, 30, 12));
    t.feed.start();
    await settle();
    expect(t.prog()).toMatchObject({ state: 'ok', now: null, next: markt });
    t.feed.stop();
  });

  it('keeps the last now and next when blyxa goes away, and says so', async () => {
    const t = setup();
    t.feed.start();
    await settle();
    t.blyxa.setDown(true);
    await jest.advanceTimersByTimeAsync(46_000);
    expect(t.prog()).toMatchObject({ state: 'offline', now: markt, next: gefluester });
    t.feed.stop();
  });

  it('carries the title of the episode on air', async () => {
    const t = setup();
    t.blyxa.data.episodes = [
      { id: 'ep-markt', slug: 'wochenmarkt', title: 'Stadtbäume', airDate: '2026-09-30' },
    ];
    t.feed.start();
    await settle();
    expect(t.prog()).toMatchObject({ now: markt, episodeTitle: 'Stadtbäume' });
    t.feed.stop();
  });
});

describe('ListenerFeed — the show a recording belongs to', () => {
  it('is the live show on air, with its episode', async () => {
    const t = setup();
    t.blyxa.data.episodes = [
      { id: 'ep-markt', slug: 'wochenmarkt', title: 'Stadtbäume', airDate: '2026-09-30' },
    ];
    t.feed.start();
    await settle();
    expect(t.feed.recordingShow(at(2026, 9, 30, 18, 30))).toMatchObject({
      airing: { slug: 'wochenmarkt', startMs: at(2026, 9, 30, 18) },
      episode: { id: 'ep-markt', title: 'Stadtbäume' },
    });
    t.feed.stop();
  });

  it('is the coming show a few minutes early, its episode read ahead', async () => {
    const t = setup({}, at(2026, 9, 30, 17, 45));
    t.blyxa.data.episodes = [
      { id: 'ep-markt', slug: 'wochenmarkt', title: 'Stadtbäume', airDate: '2026-09-30' },
    ];
    t.feed.start();
    await settle();
    // Nothing on air yet: no feedback asked for, but the episodes are read.
    expect(t.blyxa.exports()).toEqual([]);
    expect(t.blyxa.guide()).toEqual(['/exports/station/episodes']);
    expect(t.feed.recordingShow(at(2026, 9, 30, 17, 45))).toMatchObject({
      airing: { slug: 'wochenmarkt' },
      episode: { id: 'ep-markt' },
    });
    // An hour early is a rehearsal, not the show.
    expect(t.feed.recordingShow(at(2026, 9, 30, 17))).toBeNull();
    t.feed.stop();
  });
});

describe('ListenerFeed — the rules cache on disk', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-cache-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('keeps the rules it fetched, and a box that starts without blyxa runs on them', async () => {
    const cacheFile = path.join(dir, 'state', 'blyxa-cache.json');
    const a = setup({ cacheFile });
    a.blyxa.data.episodes = [
      { id: 'ep-markt', slug: 'wochenmarkt', title: 'Stadtbäume', airDate: '2026-09-30' },
    ];
    a.feed.start();
    await settle();
    a.feed.stop();
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    expect(cache).toMatchObject({ version: 1, rulesAt: expect.any(Number) });
    expect(cache.rules).toHaveLength(2);
    expect(cache.episodes.rows).toHaveLength(1);

    // The next start finds blyxa away (no network at all).
    const b = setup({ cacheFile });
    b.blyxa.setDown(true);
    b.feed.start();
    await settle();
    expect(b.prog()).toMatchObject({
      state: 'offline',
      now: { slug: 'wochenmarkt' },
      next: { slug: 'stadtgefluester' },
      rulesAt: cache.rulesAt,
    });
    expect(b.feed.recordingShow(at(2026, 9, 30, 18, 30))).toMatchObject({
      airing: { slug: 'wochenmarkt' },
      episode: { id: 'ep-markt', title: 'Stadtbäume' },
    });
    expect(b.last()).toMatchObject({ state: 'offline', show: { slug: 'wochenmarkt' } });
    expect(b.warns.some((w) => w.includes('unreachable'))).toBe(true);

    // blyxa back: the next poll reads the rules again and the programme is ok.
    b.blyxa.setDown(false);
    await jest.advanceTimersByTimeAsync(46_000);
    expect(b.prog().state).toBe('ok');
    expect(b.last().state).toBe('ok');
    b.feed.stop();
  });

  it('runs on the cache without a password, and never asks blyxa', async () => {
    const cacheFile = path.join(dir, 'blyxa-cache.json');
    const a = setup({ cacheFile });
    a.feed.start();
    await settle();
    a.feed.stop();

    const b = setup({ cacheFile, password: '' });
    b.feed.start();
    await jest.advanceTimersByTimeAsync(120_000);
    expect(b.blyxa.urls).toEqual([]);
    expect(b.sock.s.authed).toBeNull();
    expect(b.prog()).toMatchObject({ state: 'local', now: { slug: 'wochenmarkt' } });
    expect(b.last().state).toBe('nologin');
    expect(b.warns.some((w) => w.includes('no password'))).toBe(true);
    await expect(b.feed.guideOfShow('stadtgefluester')).resolves.toMatchObject({
      guide: 'unavailable',
    });
    expect(b.blyxa.urls).toEqual([]);
    b.feed.stop();
  });

  it('keeps the guide and playlist of the episode, for a box that starts offline', async () => {
    const cacheFile = path.join(dir, 'blyxa-cache.json');
    const { f } = fakeFiles(['Musik/a.flac']);
    const a = setup({ cacheFile }, undefined, f);
    a.blyxa.data.episodes = [
      { id: 'ep-markt', slug: 'wochenmarkt', title: 'Stadtbäume', airDate: '2026-09-30' },
    ];
    a.blyxa.data.questions['ep-markt'] = [{ id: 'q1', text: 'Wer gießt?' }];
    a.blyxa.data.tracks!['ep-markt'] = [
      { id: 'l1', artist: 'A', title: 'Eins', file: 'Musik/a.flac' },
      { id: 'l2', artist: 'B', title: 'Zwei', file: 'Musik/b.flac' },
    ];
    a.feed.start();
    await settle();
    a.feed.stop();
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    expect(cache.guides['ep-markt'].tracks.rows).toHaveLength(2);

    const b = setup({ cacheFile }, undefined, f);
    b.blyxa.setDown(true);
    b.feed.start();
    await settle();
    expect(b.last()).toMatchObject({
      state: 'offline',
      guide: 'unavailable',
      episode: { id: 'ep-markt', questions: [{ text: 'Wer gießt?' }] },
    });
    expect(states(b.last())).toEqual(['l1:ready', 'l2:missing']);
    b.feed.stop();
  });

  it('forgets the guides of episodes blyxa no longer serves', async () => {
    const cacheFile = path.join(dir, 'blyxa-cache.json');
    const a = setup({ cacheFile });
    a.blyxa.data.episodes = [
      { id: 'ep-markt', slug: 'wochenmarkt', title: 'Stadtbäume', airDate: '2026-09-30' },
    ];
    a.feed.start();
    await settle();
    expect(Object.keys(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).guides)).toEqual([
      'ep-markt',
    ]);
    a.blyxa.data.episodes = [
      { id: 'ep-neu', slug: 'wochenmarkt', title: 'Neu', airDate: '2026-09-30' },
    ];
    await jest.advanceTimersByTimeAsync(5 * 60_000 + 46_000);
    expect(Object.keys(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).guides)).toEqual(['ep-neu']);
    a.feed.stop();
  });

  it('ignores an unreadable cache and starts pending', async () => {
    const cacheFile = path.join(dir, 'blyxa-cache.json');
    fs.writeFileSync(cacheFile, '{nope');
    const t = setup({ cacheFile });
    t.blyxa.setDown(true);
    t.feed.start();
    await settle();
    expect(t.warns.some((w) => w.includes('unreadable'))).toBe(true);
    expect(t.feed.programmeStatus()).toMatchObject({ now: null, next: null });
    expect(t.feed.recordingShow(at(2026, 9, 30, 18, 30))).toBeNull();
    t.feed.stop();
  });
});
