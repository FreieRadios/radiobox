import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import {
  FetchInit,
  FetchResponse,
  FtpClient,
  NextcloudClient,
  PublishError,
  WelocalClient,
} from '../src';

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  duplex?: string;
}

/** A fetch that records every request and answers from a script. */
function fakeFetch(answer: (seen: Seen, n: number) => Partial<FetchResponse> | Error): {
  fetch: (url: string, init?: FetchInit) => Promise<FetchResponse>;
  seen: Seen[];
} {
  const seen: Seen[] = [];
  return {
    seen,
    fetch: async (url, init) => {
      const s: Seen = {
        url,
        method: init?.method ?? 'GET',
        headers: init?.headers ?? {},
        body: init?.body,
        duplex: init?.duplex,
      };
      seen.push(s);
      const a = answer(s, seen.length);
      if (a instanceof Error) throw a;
      return {
        ok: (a.status ?? 200) < 300,
        status: a.status ?? 200,
        headers: { get: (k) => (a.headers as { get(k: string): string | null })?.get(k) ?? null },
        json: async () => ({}),
        text: async () => '',
        ...a,
      } as FetchResponse;
    },
  };
}

/** The streamed body, read back. */
async function readBody(body: unknown): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of Readable.fromWeb(body as import('node:stream/web').ReadableStream))
    chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString();
}

let dir: string;
let file: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-clients-'));
  file = path.join(dir, 'show 20261102-200000.flac');
  fs.writeFileSync(file, 'flac bytes');
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('NextcloudClient', () => {
  const opts = { url: 'https://cloud.example.net/', username: 'rec box', password: 'app-pw' };

  test('uploads by PUT with basic auth, the length and a streamed body', async () => {
    const { fetch, seen } = fakeFetch(() => ({ status: 201 }));
    const nc = new NextcloudClient({ ...opts, fetch });
    const url = await nc.upload(file, 'Aufnahmen/2026');
    expect(url).toBe(
      'https://cloud.example.net/remote.php/dav/files/rec%20box/Aufnahmen/2026/show%2020261102-200000.flac'
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: 'PUT',
      duplex: 'half',
      headers: {
        Authorization: 'Basic ' + Buffer.from('rec box:app-pw').toString('base64'),
        'Content-Length': '10',
      },
    });
    expect(await readBody(seen[0].body)).toBe('flac bytes');
  });

  test('creates a missing folder (every level) and puts again', async () => {
    const { fetch, seen } = fakeFetch((s, n) =>
      s.method === 'MKCOL'
        ? { status: s.url.endsWith('Aufnahmen') ? 405 : 201 }
        : { status: n === 1 ? 409 : 201 }
    );
    await new NextcloudClient({ ...opts, fetch }).upload(file, 'Aufnahmen/2026', 'a.flac');
    expect(seen.map((s) => `${s.method} ${s.url.split('/files/rec%20box/')[1]}`)).toEqual([
      'PUT Aufnahmen/2026/a.flac',
      'MKCOL Aufnahmen',
      'MKCOL Aufnahmen/2026',
      'PUT Aufnahmen/2026/a.flac',
    ]);
  });

  test('says refused on 401 and offline when nothing answers', async () => {
    const refused = new NextcloudClient({
      ...opts,
      fetch: fakeFetch(() => ({ status: 401 })).fetch,
    });
    await expect(refused.upload(file, 'x')).rejects.toMatchObject({ kind: 'refused', status: 401 });
    const offline = new NextcloudClient({
      ...opts,
      fetch: fakeFetch(() => new Error('ECONNREFUSED')).fetch,
    });
    const err = await offline.upload(file, 'x').catch((e) => e);
    expect(err).toBeInstanceOf(PublishError);
    expect(err.kind).toBe('offline');
  });

  test('downloads to a file and answers exists', async () => {
    const { fetch } = fakeFetch((s) =>
      s.method === 'GET'
        ? { status: 200, body: Readable.toWeb(Readable.from([Buffer.from('sheet')])) }
        : { status: s.url.endsWith('missing.xlsx') ? 404 : 200 }
    );
    const nc = new NextcloudClient({ ...opts, fetch });
    const target = path.join(dir, 'schema.xlsx');
    await nc.download('Programm', 'schema.xlsx', target);
    expect(fs.readFileSync(target, 'utf8')).toBe('sheet');
    expect(await nc.exists('Programm', 'schema.xlsx')).toBe(true);
    expect(await nc.exists('Programm', 'missing.xlsx')).toBe(false);
  });
});

describe('WelocalClient', () => {
  test('prepare, put, finalize with the API key on every request', async () => {
    const { fetch, seen } = fakeFetch((s) => {
      if (s.url.endsWith('/media/upload/prepare/'))
        return {
          status: 200,
          json: async () => ({ upload_url: 'https://up.example.net/x', media_id: 42 }),
        };
      if (s.url.endsWith('/media/upload/finalize/'))
        return {
          status: 200,
          headers: { get: (k: string) => (k === 'date' ? 'Mon, 02 Nov 2026 21:00:00 GMT' : null) },
        };
      return { status: 200 };
    });
    const wl = new WelocalClient({ url: 'https://cms.example.net/api/', token: 'secret', fetch });
    const result = await wl.upload(file, {
      fileName: 'station-20261102-200000-Abendmusik.mp3',
      postTitle: 'Abendmusik 2026-11-02',
      postStatus: 'draft',
      categories: ['Musik', 'Abendmusik'],
    });
    expect(result).toEqual({
      uploadUrl: 'https://up.example.net/x',
      mediaId: '42',
      uploadedAt: 'Mon, 02 Nov 2026 21:00:00 GMT',
    });
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'POST https://cms.example.net/api/media/upload/prepare/',
      'PUT https://up.example.net/x',
      'POST https://cms.example.net/api/media/upload/finalize/',
    ]);
    expect(seen.every((s) => s.headers['X-CMMS-API-AUTH-KEY'] === 'secret')).toBe(true);
    expect(JSON.parse(seen[0].body as string)).toEqual({
      file_name: 'station-20261102-200000-Abendmusik.mp3',
      post_title: 'Abendmusik 2026-11-02',
      post_status: 'draft',
      metadata: { categories: ['Musik', 'Abendmusik'] },
    });
    expect(seen[1].headers['Content-Type']).toBe('audio/mpeg');
    expect(seen[1].headers['Content-Length']).toBe('10');
    expect(JSON.parse(seen[2].body as string)).toEqual({ media_id: '42' });
  });

  test('a prepare without an upload URL fails, a 403 is refused', async () => {
    const noUrl = new WelocalClient({
      url: 'https://cms.example.net/api',
      token: 't',
      fetch: fakeFetch(() => ({ status: 200, json: async () => ({}) })).fetch,
    });
    await expect(
      noUrl.prepare({ fileName: 'a', postTitle: 'a', postStatus: 'publish', categories: [] })
    ).rejects.toMatchObject({ kind: 'failed' });
    const refused = new WelocalClient({
      url: 'https://cms.example.net/api',
      token: 't',
      fetch: fakeFetch(() => ({ status: 403 })).fetch,
    });
    await expect(refused.setPostStatus(7)).rejects.toMatchObject({ kind: 'refused', status: 403 });
  });
});

describe('FtpClient', () => {
  test('connects, uploads, closes — also when the upload fails', async () => {
    const calls: string[] = [];
    const client = (fail: boolean) => () => ({
      ftp: { verbose: false },
      async access(o: { host: string; secure: boolean }) {
        calls.push(`access ${o.host} secure=${o.secure}`);
      },
      async uploadFrom(local: string, remote: string) {
        calls.push(`upload ${path.basename(local)} -> ${remote}`);
        if (fail) throw new Error('550 no such dir');
      },
      close() {
        calls.push('close');
      },
    });
    await new FtpClient({
      host: 'ftp.example.net',
      user: 'u',
      password: 'p',
      secure: true,
      client: client(false),
    }).upload(file, '/schema/program.json');
    await expect(
      new FtpClient({
        host: 'ftp.example.net',
        user: 'u',
        password: 'p',
        client: client(true),
      }).upload(file, '/x')
    ).rejects.toMatchObject({ kind: 'offline' });
    expect(calls).toEqual([
      'access ftp.example.net secure=true',
      'upload show 20261102-200000.flac -> /schema/program.json',
      'close',
      'access ftp.example.net secure=false',
      'upload show 20261102-200000.flac -> /x',
      'close',
    ]);
  });
});
