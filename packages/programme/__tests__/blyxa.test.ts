import { BlyxaError, BlyxaSession, exportPath, FetchLike, jwtExpiryMs } from '../src/blyxa';

/** A JWT whose payload carries `exp` (the signature is never checked here). */
const jwt = (expSec: number, n = 0) =>
  `h.${Buffer.from(JSON.stringify({ exp: expSec, n })).toString('base64url')}.s`;

interface Call {
  url: string;
  method: string;
  body?: unknown;
  auth?: string;
}

/** A tiny blyxa: /auth/login, single-use /auth/refresh, and one GET route that
 *  wants a token it issued. */
function fakeBlyxa(now: () => number) {
  const calls: Call[] = [];
  let seq = 0;
  const live = new Set<string>();
  const refresh = new Set<string>();
  let password = 'demo1234';
  let down = false;
  let otp = false;
  const pair = () => {
    const token = jwt(Math.floor(now() / 1000) + 900, ++seq);
    const refreshToken = `r${seq}`;
    live.add(token);
    refresh.add(refreshToken);
    return { token, refreshToken };
  };
  const res = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  });
  const fetch: FetchLike = async (url, init = {}) => {
    const path = url.replace('http://blyxa', '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({
      url: path,
      method: init.method ?? 'GET',
      body,
      auth: init.headers?.authorization,
    });
    if (down) throw new Error('ECONNREFUSED');
    if (path === '/auth/login') {
      if (body.password !== password) return res(401, { error: 'invalid' });
      return otp ? res(200, { status: 'otp-required', challengeId: 'c1' }) : res(200, pair());
    }
    if (path === '/auth/refresh') {
      if (!refresh.delete(body.refreshToken)) return res(401, { error: 'invalid-session' });
      return res(200, pair());
    }
    const token = (init.headers?.authorization ?? '').replace('Bearer ', '');
    if (!live.has(token)) return res(401, { error: 'Unauthorized' });
    if (path.startsWith('/exports/station/schedule-rules')) {
      return res(200, { name: 'schedule-rules', rows: [{ slug: 'x' }], rowCount: 1 });
    }
    if (path.startsWith('/exports/station/broken')) return res(200, { error: 'nope' });
    return res(200, { rows: [] });
  };
  return {
    fetch,
    calls,
    paths: () => calls.map((c) => c.url),
    revokeAll: () => live.clear(),
    forgetRefresh: () => refresh.clear(),
    setPassword: (p: string) => (password = p),
    setDown: (d: boolean) => (down = d),
    setOtp: (o: boolean) => (otp = o),
  };
}

function setup() {
  let t = Date.UTC(2026, 8, 30, 12);
  const now = () => t;
  const blyxa = fakeBlyxa(now);
  const session = new BlyxaSession({
    url: 'http://blyxa/',
    username: 'studiobox',
    password: 'demo1234',
    fetch: blyxa.fetch,
    now,
  });
  return { blyxa, session, advance: (ms: number) => (t += ms) };
}

describe('jwtExpiryMs', () => {
  it('reads exp, and gives up quietly on anything else', () => {
    expect(jwtExpiryMs(jwt(1000))).toBe(1_000_000);
    expect(jwtExpiryMs('nonsense')).toBeNull();
  });
});

describe('BlyxaSession', () => {
  it('signs in once and reuses the token', async () => {
    const { blyxa, session } = setup();
    await session.get('/exports/station/listener-hearts');
    await session.get('/exports/station/listener-hearts');
    expect(blyxa.paths()).toEqual([
      '/auth/login',
      '/exports/station/listener-hearts',
      '/exports/station/listener-hearts',
    ]);
    expect(blyxa.calls[1].auth).toMatch(/^Bearer h\./);
  });

  it('shares one sign-in between requests that start together', async () => {
    const { blyxa, session } = setup();
    await Promise.all([session.get('/a'), session.get('/b')]);
    expect(blyxa.paths().filter((p) => p === '/auth/login')).toHaveLength(1);
  });

  it('refreshes before the access token runs out', async () => {
    const { blyxa, session, advance } = setup();
    await session.get('/a');
    advance(14.5 * 60_000); // inside the last minute of 15
    await session.get('/a');
    expect(blyxa.paths()).toEqual(['/auth/login', '/a', '/auth/refresh', '/a']);
  });

  it('signs in again when the refresh token was already used', async () => {
    const { blyxa, session, advance } = setup();
    await session.get('/a');
    blyxa.forgetRefresh();
    advance(15 * 60_000);
    await session.get('/a');
    expect(blyxa.paths()).toEqual(['/auth/login', '/a', '/auth/refresh', '/auth/login', '/a']);
  });

  it('renews once on a 401 and retries the request', async () => {
    const { blyxa, session } = setup();
    await session.get('/a');
    blyxa.revokeAll();
    await session.get('/a');
    expect(blyxa.paths()).toEqual(['/auth/login', '/a', '/a', '/auth/refresh', '/a']);
  });

  it('reports refused credentials as denied, an unreachable blyxa as offline', async () => {
    const { blyxa, session } = setup();
    blyxa.setPassword('changed1');
    await expect(session.get('/a')).rejects.toMatchObject({ kind: 'denied' });
    blyxa.setDown(true);
    const err = await session.get('/a').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BlyxaError);
    expect((err as BlyxaError).kind).toBe('offline');
  });

  it('only ever GETs outside of signing in', async () => {
    const { blyxa, session } = setup();
    await session.get('/a');
    const writes = blyxa.calls.filter((c) => c.method !== 'GET' && !c.url.startsWith('/auth/'));
    expect(writes).toEqual([]);
  });

  it('reports a sign-in that asks for a second factor as denied, with the reason', async () => {
    const { blyxa, session } = setup();
    blyxa.setOtp(true);
    const err = (await session.get('/a').catch((e: unknown) => e)) as BlyxaError;
    expect(err.kind).toBe('denied');
    expect(err.message).toMatch(/two-factor/);
  });

  it('reads the rows of an export, and says so when an answer has none', async () => {
    const { blyxa, session } = setup();
    await expect(
      session.exportRows('station', 'schedule-rules', { since: undefined })
    ).resolves.toEqual([{ slug: 'x' }]);
    expect(blyxa.paths()).toContain('/exports/station/schedule-rules');
    await expect(session.exportRows('station', 'broken')).rejects.toMatchObject({
      kind: 'offline',
    });
  });
});

describe('exportPath', () => {
  it('puts the parameters in the query and leaves empty ones out', () => {
    expect(
      exportPath('station', 'listener-hearts', { since: '2026-10-28T14:00:00+01:00', x: '' })
    ).toBe('/exports/station/listener-hearts?since=2026-10-28T14%3A00%3A00%2B01%3A00');
    expect(exportPath('station', 'episodes')).toBe('/exports/station/episodes');
  });
});
