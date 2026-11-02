import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { Airing } from '@freieradios/programme';
import { MemoryStore, PublishJob, PublishQueue, PublishTarget } from '@freieradios/publish';
import { RecorderLike, RecorderPipeline, localDay } from '../src/recorder';
import { RecordingStart, recordingBase } from '../src/audio/recorder';
import { StudioboxConfig } from '../src/config/schema';
import { config } from '../test-support/config';

/** The private surface these tests drive. */
interface Internals {
  check(): void;
  onCommand(type: string, value?: unknown): void;
}

const H = 3_600_000;
// Monday 2026-11-02, 20:00 local.
const T0 = new Date(2026, 10, 2, 20).getTime();

const airing = (
  slug: string,
  name: string,
  startMs: number,
  hours: number,
  isRepeat = false
): Airing =>
  ({ slug, name, caption: null, startMs, endMs: startMs + hours * H, isRepeat }) as Airing;

/** A programme of fixed airings. */
const programme = (airings: Airing[]) => ({
  onAir: (t: number, repeats: boolean) => {
    const wanted = airings.filter((a) => repeats || !a.isRepeat);
    const now = wanted.find((a) => a.startMs <= t && t < a.endMs) ?? null;
    const next = wanted.find((a) => a.startMs > t) ?? null;
    return {
      now,
      next,
      episode: now?.slug === 'abendmusik' ? { id: 'ep-1', title: 'Herbstlieder' } : null,
      hasRules: true,
    };
  },
});

interface FakeRec extends RecorderLike {
  started: RecordingStart | null;
  bytes: number;
  stopped: boolean;
  fail(code: number): void;
}

function build(
  over: Partial<StudioboxConfig['recorder']> = {},
  prog: ReturnType<typeof programme> | null = programme([])
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-recorder-'));
  const base = config([], {});
  const cfg: StudioboxConfig = {
    ...base,
    mode: 'recorder',
    channels: [],
    capture: {
      backend: 'alsa',
      device: 'plughw:CARD=Line',
      sampleRate: 48000,
      channels: 2,
      blockSize: 480,
    },
    output: {
      ...base.output,
      backup: { enabled: true, dir, segmentSeconds: 0, station: 'Testradio' },
    },
    recorder: {
      repeats: false,
      padSeconds: 0,
      fallbackMinutes: 60,
      mp3: { enabled: true, kbps: 128 },
      ...over,
    },
    meters: { ...base.meters, enabled: false },
  };
  let t = T0 + 10 * 60_000;
  const capture = Object.assign(new EventEmitter(), {
    started: 0,
    start() {
      this.started++;
    },
    stop() {},
  });
  const recs: FakeRec[] = [];
  const makeRecorder = (): RecorderLike => {
    const em = new EventEmitter();
    let file: string | null = null;
    const rec: FakeRec = {
      started: null,
      bytes: 0,
      stopped: false,
      get active() {
        return file !== null && !this.stopped;
      },
      get currentFile() {
        return this.stopped ? null : file;
      },
      start(s: RecordingStart) {
        this.started = s;
        file = path.join(dir, `${recordingBase(s.startMs ?? 0, s.slug)}.flac`);
        fs.writeFileSync(file, 'flac');
      },
      write(b: Buffer) {
        this.bytes += b.length;
        return true;
      },
      stop() {
        this.stopped = true;
        setImmediate(() => em.emit('exit', 0));
      },
      fail(code: number) {
        setImmediate(() => em.emit('exit', code));
      },
      once: (ev: 'exit', fn: (code: number | null) => void) => em.once(ev, fn),
    };
    recs.push(rec);
    return rec;
  };
  const published: PublishJob[] = [];
  const target: PublishTarget = {
    name: 'nextcloud',
    async publish(job) {
      published.push(job);
      return { ok: true };
    },
  };
  const queue = new PublishQueue({ store: new MemoryStore(), targets: [target], now: () => t });
  const encoded: string[][] = [];
  const encode = async (args: string[]) => {
    encoded.push(args);
    fs.writeFileSync(args[args.length - 1], 'mp3');
    return { code: 0, stderr: '' };
  };
  const pipeline = new RecorderPipeline(cfg, {
    capture,
    makeRecorder,
    programme: prog,
    publish: queue,
    encode,
    now: () => t,
  });
  const p = pipeline as unknown as Internals;
  const block = () =>
    capture.emit('block', [new Float32Array(480).fill(0.5), new Float32Array(480).fill(-0.25)]);
  const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));
  return {
    cfg,
    dir,
    pipeline,
    p,
    recs,
    queue,
    published,
    encoded,
    block,
    settle,
    setClock: (ms: number) => (t = ms),
    capture,
  };
}

const SHOWS = [
  airing('abendmusik', 'Abendmusik', T0, 2),
  airing('nachtwiederholung', 'Nachtwiederholung', T0 + 2 * H, 1, true),
  airing('morgenmagazin', 'Morgenmagazin', T0 + 3 * H, 1),
];

afterEach(() => jest.useRealTimers());

describe('RecorderPipeline', () => {
  it('writes one file per live airing, named and tagged by the show, and publishes it with an MP3', async () => {
    const b = build({}, programme(SHOWS));
    b.pipeline.start();
    expect(b.capture.started).toBe(1);
    expect(b.recs).toHaveLength(1);
    expect(b.recs[0].started).toMatchObject({
      startMs: T0,
      slug: 'abendmusik',
      tags: {
        TITLE: 'Herbstlieder',
        ALBUM: 'Abendmusik',
        DATE: '2026-11-02',
        ORGANIZATION: 'Testradio',
        BLYXA_SHOW: 'abendmusik',
        BLYXA_EPISODE: 'ep-1',
      },
    });
    b.block();
    b.block();
    expect(b.recs[0].bytes).toBe(2 * 480 * 2 * 4);
    expect(b.pipeline.snapshot()).toMatchObject({
      recording: true,
      recorder: {
        armed: true,
        show: 'Abendmusik',
        since: T0,
        file: `${recordingBase(T0, 'abendmusik')}.flac`,
        next: { name: 'Morgenmagazin', startMs: T0 + 3 * H },
      },
      publish: { open: 0, targets: ['nextcloud'] },
    });

    // 22:00: the show is over; the next hour is a rerun, so nothing is recorded.
    b.setClock(T0 + 2 * H);
    b.p.check();
    expect(b.recs[0].stopped).toBe(true);
    expect(b.recs).toHaveLength(1);
    await b.settle();
    expect(b.encoded).toHaveLength(1);
    expect(b.encoded[0].slice(-1)[0]).toBe(
      path.join(b.dir, `${recordingBase(T0, 'abendmusik')}.mp3`)
    );
    expect(b.encoded[0]).toContain('-b:a');
    expect(b.encoded[0]).toContain('128k');
    const jobs = b.queue.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      title: 'Herbstlieder',
      meta: {
        slug: 'abendmusik',
        name: 'Abendmusik',
        startMs: T0,
        endMs: T0 + 2 * H,
        episodeId: 'ep-1',
        files: {
          flac: path.join(b.dir, `${recordingBase(T0, 'abendmusik')}.flac`),
          mp3: path.join(b.dir, `${recordingBase(T0, 'abendmusik')}.mp3`),
        },
      },
    });
    await b.queue.tick();
    expect(b.published.map((j) => j.title)).toEqual(['Herbstlieder']);
    expect(b.pipeline.snapshot().recorder).toMatchObject({
      show: null,
      next: { name: 'Morgenmagazin' },
    });

    // 23:00: the morning show (a live one) opens a new file.
    b.setClock(T0 + 3 * H + 1000);
    b.p.check();
    expect(b.recs).toHaveLength(2);
    expect(b.recs[1].started).toMatchObject({
      startMs: T0 + 3 * H,
      slug: 'morgenmagazin',
      tags: { TITLE: 'Morgenmagazin 2026-11-02' },
    });
    b.pipeline.stop();
    expect(b.recs[1].stopped).toBe(true);
  });

  it('records repeats too when asked', () => {
    const b = build({ repeats: true }, programme(SHOWS));
    b.setClock(T0 + 2 * H + 1000);
    b.pipeline.start();
    expect(b.recs[0].started).toMatchObject({ slug: 'nachtwiederholung' });
    b.pipeline.stop();
  });

  it('pads: two files overlap around a boundary', () => {
    const b = build(
      { padSeconds: 60 },
      programme([airing('a', 'A', T0, 1), airing('b', 'B', T0 + H, 1)])
    );
    b.setClock(T0 + H - 30_000);
    b.pipeline.start();
    expect(b.recs.map((r) => r.started!.slug)).toEqual(['a', 'b']);
    b.setClock(T0 + H + 30_000);
    b.p.check();
    expect(b.recs.map((r) => r.stopped)).toEqual([false, false]);
    b.setClock(T0 + H + 61_000);
    b.p.check();
    expect(b.recs.map((r) => r.stopped)).toEqual([true, false]);
    b.pipeline.stop();
  });

  it('without a programme writes one file per fallback hour', () => {
    const b = build({ fallbackMinutes: 60 }, null);
    b.setClock(T0 + 10 * 60_000);
    b.pipeline.start();
    expect(b.recs[0].started).toMatchObject({
      startMs: T0,
      slug: '',
      tags: { TITLE: 'Aufnahme 20261102-200000' },
    });
    b.setClock(T0 + H + 5);
    b.p.check();
    expect(b.recs[0].stopped).toBe(true);
    expect(b.recs[1].started).toMatchObject({ startMs: T0 + H });
    expect(b.pipeline.snapshot().recorder).toMatchObject({ show: 'Aufnahme', next: null });
    b.pipeline.stop();
  });

  it('the recording command disarms and arms; a dead recorder is opened again under a new name', async () => {
    const b = build({}, programme(SHOWS));
    b.pipeline.start();
    b.p.onCommand('recording', false);
    expect(b.recs[0].stopped).toBe(true);
    expect(b.pipeline.snapshot()).toMatchObject({ recording: false, recorder: { armed: false } });
    b.setClock(T0 + 20 * 60_000);
    b.p.check();
    expect(b.recs).toHaveLength(1);
    b.p.onCommand('recording', true);
    expect(b.recs).toHaveLength(2);
    // The first file keeps its name; the second is named by now.
    expect(b.recs[1].started).toMatchObject({ startMs: T0 + 20 * 60_000, slug: 'abendmusik' });

    // ffmpeg dies mid-show (disk full): what it wrote is published, a new
    // file (named by now, so the first is not overwritten) takes over.
    b.setClock(T0 + 30 * 60_000);
    b.recs[1].fail(1);
    await b.settle();
    expect(b.recs).toHaveLength(3);
    expect(b.recs[2].started).toMatchObject({ startMs: T0 + 30 * 60_000, slug: 'abendmusik' });
    expect(b.queue.list().map((j) => j.meta.startMs)).toEqual([T0, T0 + 20 * 60_000]);
    b.pipeline.stop();
  });

  it("the day of a timestamp is the box's local day", () => {
    expect(localDay(T0)).toBe('2026-11-02');
  });
});
