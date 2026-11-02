import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Airing } from '@freieradios/programme';
import { PublishJob, PublishQueue } from '@freieradios/publish';
import { RecorderConfig, StudioboxConfig } from './config/schema';
import { Capture } from './audio/capture';
import { Recorder, RecordingStart, fileSlug, recordingBase, stamp } from './audio/recorder';
import { interleaveStereo } from './audio/format';
import { ListenEncoder, ListenHub } from './audio/listen';
import { Runner, runFfmpeg } from './audio/music-free';
import { MeterSnapshot } from './dsp/graph';
import { MeterServer } from './meters/server';
import { ListenerFeed, OnAir } from './listeners/feed';
import {
  PublishSummary,
  RecordingMeta,
  buildPublish,
  enqueueRecording,
  summarize,
} from './publish';
import { makeLog } from './util/log';

const log = makeLog('recorder');

/**
 * The recorder role (`mode: recorder`): the classic radiobox autopilot as a
 * studiobox box. A line input (the desk) or the station's stream is
 * captured — no DSP, no outputs — and written to one FLAC per airing of
 * the programme, with the show's name and episode in the file name and the
 * tags (blyxa's rules, cached on disk, so it works without a network); an
 * MP3 is encoded beside it, and both go into the publish queue (WeLocal
 * and Nextcloud side by side, retried until they succeed). The files are
 * rotated at the airing boundaries at block granularity (~20 ms): a new
 * recorder starts on the block that begins the next show, the old one
 * closes on it. Without any programme, one file per `fallbackMinutes`.
 *
 * The page shows the recording chip (what is being recorded, what comes
 * next), the publish queue on Einstellungen, and "Abhören" of the input.
 * The `recording` command arms and disarms the box.
 */

/** What the capture gives this pipeline (so tests feed blocks by hand). */
export interface CaptureLike extends EventEmitter {
  start(): void;
  stop(): void;
}

/** The recorder this pipeline writes to (so tests need no ffmpeg). */
export interface RecorderLike {
  readonly active: boolean;
  readonly currentFile: string | null;
  start(start: RecordingStart): void;
  write(buf: Buffer): boolean;
  stop(): void;
  once(event: 'exit', fn: (code: number | null) => void): unknown;
}

/** The programme this pipeline records by (the blyxa feed, or a test's). */
export interface ProgrammeSource {
  onAir(atMs: number, repeats: boolean): OnAir;
}

/** One file to write: an airing, or a fallback hour. */
export interface Segment {
  key: string;
  slug: string;
  name: string | null;
  startMs: number;
  endMs: number;
  episode: { id: string; title: string } | null;
  isRepeat: boolean;
}

interface Active {
  seg: Segment;
  rec: RecorderLike;
  file: string | null;
  startedMs: number;
}

export interface RecorderPipelineOptions {
  capture?: CaptureLike;
  makeRecorder?: () => RecorderLike;
  /** null: no programme (fallback files only); undefined: from the config. */
  programme?: ProgrammeSource | null;
  /** null: no publishing; undefined: from the config. */
  publish?: PublishQueue | null;
  /** Runs ffmpeg for the MP3. */
  encode?: Runner;
  now?: () => number;
  listenSpawn?: (args: string[]) => ListenEncoder;
}

const DEFAULTS: RecorderConfig = {
  repeats: false,
  padSeconds: 0,
  fallbackMinutes: 60,
  mp3: { enabled: true, kbps: 192 },
};
/** How often the clock is compared with the programme. */
const CHECK_MS = 1000;
/** A capture that ended is started again after this long. */
const CAPTURE_RESTART_MS = 2000;

/** `YYYY-MM-DD` in the box's time zone. */
export function localDay(ms: number): string {
  return stamp(ms)
    .slice(0, 8)
    .replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
}

export class RecorderPipeline extends EventEmitter {
  private readonly rc: RecorderConfig;
  private readonly capture: CaptureLike;
  private readonly makeRecorder: () => RecorderLike;
  private readonly programme: ProgrammeSource | null;
  private readonly feed: ListenerFeed | null = null;
  private readonly publish: PublishQueue | null;
  private readonly encode: Runner;
  private readonly now: () => number;
  private readonly meters: MeterServer | null;
  private listen: ListenHub | null = null;
  private active: Active[] = [];
  private armed = true;
  private peak = 0;
  private peakDb = -Infinity;
  private peakBlocks = 0;
  private stopping = false;
  private checkTimer: NodeJS.Timeout | null = null;
  private metersTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly cfg: StudioboxConfig,
    opts: RecorderPipelineOptions = {}
  ) {
    super();
    this.rc = cfg.recorder ?? DEFAULTS;
    this.now = opts.now ?? Date.now;
    this.encode = opts.encode ?? runFfmpeg;
    this.capture = opts.capture ?? new Capture(cfg.capture, makeLog('capture'));
    this.makeRecorder =
      opts.makeRecorder ?? (() => new Recorder(cfg.output.backup, cfg.capture, makeLog('flac')));
    this.meters = cfg.meters.enabled
      ? new MeterServer(
          cfg.meters.port,
          makeLog('meters'),
          cfg.meters.roles,
          { logo: cfg.meters.logo, logoAlt: cfg.meters.logoAlt ?? 'studiobox' },
          cfg.meters.healthPort
        )
      : null;
    if (opts.programme !== undefined) {
      this.programme = opts.programme;
    } else if (cfg.blyxa.enabled) {
      const feed = new ListenerFeed({
        cfg: cfg.blyxa,
        clock: this.now,
        onChange: (s) => this.meters?.broadcastListeners(s),
        onProgramme: (p) => this.meters?.broadcastProgramme(p),
        log: makeLog('blyxa'),
      });
      this.feed = feed;
      this.programme = { onAir: (t, repeats) => feed.onAir(t, repeats) };
      this.meters?.onListListeners(() => feed.status());
      this.meters?.onListProgramme(() => feed.programmeStatus());
    } else {
      this.programme = null;
    }
    this.publish =
      opts.publish !== undefined
        ? opts.publish
        : buildPublish(cfg.publish, makeLog('publish'), {
            onChange: (jobs) => this.meters?.broadcastPublish(jobs),
          });
    if (this.meters) {
      const hub = new ListenHub({
        sampleRate: cfg.capture.sampleRate,
        mics: [],
        sources: ['air'],
        log: makeLog('listen'),
        spawn: opts.listenSpawn,
      });
      this.listen = hub;
      this.meters.onListen((id, src, res) => hub.attach(id, src, res));
      this.meters.onCommand((cmd) => this.onCommand(cmd.type, cmd.value));
      if (this.publish) {
        const queue = this.publish;
        this.meters.onListPublish(() => queue.list());
      }
    }
    this.capture.on('block', (chs: Float32Array[]) => this.onBlock(chs));
    this.capture.on('error', (err: Error) => log.error(`capture: ${err.message}`));
    this.capture.on('exit', (code: number | null) => {
      if (this.stopping) return;
      log.warn(`capture ended (code ${code}); starting it again in ${CAPTURE_RESTART_MS} ms`);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (!this.stopping) this.capture.start();
      }, CAPTURE_RESTART_MS);
    });
  }

  /** Whether files are written (the `recording` command). */
  get isArmed(): boolean {
    return this.armed;
  }

  /** What is being written right now. */
  get recording(): Segment[] {
    return this.active.map((a) => a.seg);
  }

  start(): void {
    log.info(
      `recorder: ${this.cfg.capture.backend} ${this.cfg.capture.device} -> ${this.cfg.output.backup.dir}` +
        (this.programme
          ? ', one file per airing'
          : `, one file per ${this.rc.fallbackMinutes} min`) +
        (this.rc.mp3.enabled ? `, MP3 ${this.rc.mp3.kbps} kbit/s` : '') +
        (this.publish ? `, publish: ${this.publish.targetNames().join(' + ')}` : '')
    );
    this.feed?.start();
    this.capture.start();
    this.publish?.start();
    this.checkTimer = setInterval(() => this.check(), CHECK_MS);
    this.checkTimer.unref?.();
    this.check();
    if (this.meters) {
      this.meters.start();
      const interval = Math.max(1, Math.round(1000 / this.cfg.meters.fps));
      this.metersTimer = setInterval(() => this.meters!.broadcast(this.snapshot()), interval);
    }
  }

  stop(): void {
    this.stopping = true;
    if (this.checkTimer) clearInterval(this.checkTimer);
    if (this.metersTimer) clearInterval(this.metersTimer);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    for (const a of [...this.active]) this.close(a);
    this.capture.stop();
    this.publish?.stop();
    this.feed?.stop();
    this.listen?.stopAll();
    this.meters?.stop();
  }

  /** The files wanted at `t` (and `pad` later), by the programme or the
   *  fallback clock. */
  private wanted(t: number): Segment[] {
    if (!this.armed) return [];
    const pad = this.rc.padSeconds * 1000;
    const out: Segment[] = [];
    for (const at of pad ? [t, t + pad] : [t]) {
      const seg = this.segmentAt(at);
      if (seg && !out.some((w) => w.key === seg.key)) out.push(seg);
    }
    return out;
  }

  private segmentAt(t: number): Segment | null {
    const p = this.programme?.onAir(t, this.rc.repeats) ?? null;
    if (p?.hasRules) {
      const a = p.now;
      if (!a) return null;
      return {
        key: `${a.slug}@${a.startMs}`,
        slug: fileSlug(a.slug || a.name),
        name: a.name,
        startMs: a.startMs,
        endMs: a.endMs,
        episode: p.episode,
        isRepeat: a.isRepeat,
      };
    }
    const len = this.rc.fallbackMinutes * 60_000;
    if (len <= 0) return null;
    const start = Math.floor(t / len) * len;
    return {
      key: `fallback@${start}`,
      slug: '',
      name: null,
      startMs: start,
      endMs: start + len,
      episode: null,
      isRepeat: false,
    };
  }

  /** The next airing after `t`, for the page. */
  private nextAiring(t: number): Airing | null {
    return this.programme?.onAir(t, this.rc.repeats).next ?? null;
  }

  /** Open the files that are due, close the ones that are over. */
  private check(): void {
    if (this.stopping) return;
    const t = this.now();
    const pad = this.rc.padSeconds * 1000;
    for (const seg of this.wanted(t)) {
      if (!this.active.some((a) => a.seg.key === seg.key)) this.open(seg, seg.startMs);
    }
    for (const a of [...this.active]) {
      if (!this.armed || t >= a.seg.endMs + pad) this.close(a);
    }
  }

  private tagsFor(seg: Segment, startMs: number): Record<string, string> {
    const b = this.cfg.output.backup;
    const title =
      seg.episode?.title ||
      (seg.name ? `${seg.name} ${localDay(seg.startMs)}` : `Aufnahme ${stamp(startMs)}`);
    return {
      TITLE: title,
      ...(seg.name ? { ALBUM: seg.name } : {}),
      DATE: localDay(startMs),
      ORGANIZATION: b.station ?? '',
      COMMENT: 'recorded by studiobox',
      ...(seg.slug ? { BLYXA_SHOW: seg.slug } : {}),
      ...(seg.episode ? { BLYXA_EPISODE: seg.episode.id } : {}),
    };
  }

  private open(seg: Segment, startMs: number): void {
    // A file of that name exists (the box was disarmed and armed again, or
    // restarted, during the show): the new one is named by now, so what was
    // written before is kept and published on its own.
    const dir = this.cfg.output.backup.dir;
    if (fs.existsSync(path.join(dir, `${recordingBase(startMs, seg.slug)}.flac`))) {
      startMs = this.now();
    }
    const rec = this.makeRecorder();
    rec.start({ startMs, slug: seg.slug, tags: this.tagsFor(seg, startMs) });
    const a: Active = { seg, rec, file: rec.currentFile, startedMs: startMs };
    this.active.push(a);
    rec.once('exit', (code) => this.closed(a, code));
    log.info(
      `recording ${seg.name ? `"${seg.name}"` : 'the fallback hour'}` +
        (seg.episode ? ` – ${seg.episode.title}` : '') +
        ` until ${new Date(seg.endMs).toLocaleTimeString()} -> ${a.file ?? '?'}`
    );
  }

  private close(a: Active): void {
    this.active = this.active.filter((x) => x !== a);
    a.rec.stop();
  }

  /** ffmpeg ended: after `close` that is the file finalised; otherwise it
   *  died (disk full, a bad path) and the segment is opened again under a
   *  new name, so what was written is kept. */
  private closed(a: Active, code: number | null): void {
    const unexpected = this.active.includes(a);
    if (unexpected) {
      this.active = this.active.filter((x) => x !== a);
      log.error(`recorder for ${a.file ?? a.seg.key} exited (code ${code})`);
    } else if (code !== 0 && code !== null) {
      log.warn(`recorder for ${a.file ?? a.seg.key} closed with code ${code}`);
    }
    void this.finalize(a);
    if (unexpected && !this.stopping && this.wanted(this.now()).some((w) => w.key === a.seg.key)) {
      this.open(a.seg, this.now());
    }
  }

  /** The MP3 beside the FLAC, then both into the publish queue. */
  private async finalize(a: Active): Promise<void> {
    const flac = a.file;
    if (!flac) return;
    const files: RecordingMeta['files'] = { flac };
    if (this.rc.mp3.enabled) {
      const mp3 = flac.replace(/\.flac$/i, '') + '.mp3';
      const r = await this.encode([
        '-hide_banner',
        '-nostats',
        '-loglevel',
        'error',
        '-y',
        '-i',
        flac,
        '-map_metadata',
        '0',
        '-id3v2_version',
        '3',
        '-c:a',
        'libmp3lame',
        '-b:a',
        `${this.rc.mp3.kbps}k`,
        mp3,
      ]);
      if (r.code === 0) files.mp3 = mp3;
      else log.error(`mp3 of ${path.basename(flac)} failed (code ${r.code}): ${r.stderr.trim()}`);
    }
    const seg = a.seg;
    const m: RecordingMeta = {
      slug: seg.slug || null,
      name: seg.name,
      title: this.tagsFor(seg, a.startedMs).TITLE,
      startMs: a.startedMs,
      endMs: seg.endMs,
      episodeId: seg.episode?.id ?? null,
      episodeTitle: seg.episode?.title ?? null,
      files,
    };
    if (this.publish) enqueueRecording(this.publish, m);
    this.emit('recorded', m);
  }

  private onBlock(chs: Float32Array[]): void {
    const l = chs[0];
    const r = chs[1] ?? chs[0];
    const frames = l.length;
    let peak = this.peak;
    for (let i = 0; i < frames; i++) {
      const a = Math.abs(l[i]);
      const b = Math.abs(r[i]);
      if (a > peak) peak = a;
      if (b > peak) peak = b;
    }
    this.peak = peak;
    // The peak of the last second or so, for the page and the health file.
    if (++this.peakBlocks * frames >= this.cfg.capture.sampleRate) {
      this.peakDb = this.peak > 0 ? 20 * Math.log10(this.peak) : -Infinity;
      this.peak = 0;
      this.peakBlocks = 0;
    }
    if (!this.active.length && !this.listen) return;
    const buf = interleaveStereo(l, r, frames);
    for (const a of this.active) a.rec.write(buf);
    this.listen?.air(buf);
  }

  private onCommand(type: string, value?: unknown): void {
    if (type === 'recording') {
      const on = value === true;
      if (on === this.armed) return;
      this.armed = on;
      log.info(on ? 'recording armed' : 'recording disarmed');
      this.check();
    } else if (type === 'listen' && this.listen) {
      const req = (value ?? {}) as { id?: unknown; src?: unknown };
      this.listen.select(String(req.id ?? ''), req.src);
    } else if (type === 'publishRetry' && this.publish) {
      const id = String((value as { id?: unknown })?.id ?? '');
      if (this.publish.retry(id)) void this.publish.tick();
    } else if (type === 'publishRemove' && this.publish) {
      this.publish.remove(String((value as { id?: unknown })?.id ?? ''));
    }
  }

  /** The publish queue's counts. */
  publishSummary(): PublishSummary | null {
    return this.publish ? summarize(this.publish.list(), this.publish.targetNames()) : null;
  }

  /** The queue as the page lists it. */
  publishJobs(): PublishJob[] {
    return this.publish?.list() ?? [];
  }

  snapshot(): MeterSnapshot {
    const t = this.now();
    const first = this.active[0] ?? null;
    const next = this.nextAiring(t);
    return {
      channels: [],
      duckDepthDb: 0,
      limiterGrDb: 0,
      momentaryLufs: -Infinity,
      shortTermLufs: -Infinity,
      outPeakDb: this.peakDb,
      micsMuted: false,
      filePlaying: null,
      filePlayingAt: null,
      filePosition: null,
      fileDuration: null,
      recording: this.active.length > 0,
      streaming: null,
      monitor: null,
      nextScheduled: null,
      serverNowMs: t,
      listen: this.listen ? { sources: this.listen.sources } : null,
      recorder: {
        armed: this.armed,
        show: first ? (first.seg.name ?? 'Aufnahme') : null,
        since: first ? first.startedMs : null,
        file: first?.file ? path.basename(first.file) : null,
        next: next ? { name: next.name, startMs: next.startMs } : null,
        peakDb: this.peakDb,
      },
      publish: this.publishSummary(),
    };
  }
}
