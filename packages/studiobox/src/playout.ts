import * as path from 'node:path';
import { StudioboxConfig } from './config/schema';
import { Monitor } from './audio/monitor';
import { FilePlayer } from './audio/file-player';
import { FileDirs } from './audio/file-dirs';
import { QueuePlayer } from './audio/play-queue';
import { BedDeck, BedStatus } from './audio/bed';
import { setupStreams } from './audio/stream-fallback';
import { ListenEncoder, ListenHub } from './audio/listen';
import { StreamPlayerOptions } from './audio/stream-player';
import { interleaveStereo } from './audio/format';
import { MeterSnapshot } from './dsp/graph';
import { MeterServer } from './meters/server';
import { ListenerFeed } from './listeners/feed';
import { ScheduleEntry, Scheduler } from './schedule';
import { RepeatSource, mergeSchedule } from './repeats';
import { makeLog } from './util/log';

const log = makeLog('playout');

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Playout-only pipeline (`mode: playout`): no capture, no DSP graph, no
 * encoder/recorder. The file player decodes straight into the local hardware
 * output, the web UI shows the file list plus playback state (no metering),
 * and the filename-timestamp scheduler starts files automatically.
 *
 * Pacing: the pump is pull-driven by the monitor process — each block is
 * written to aplay/ffmpeg stdin and the next one is produced when the stream
 * drains, so the sound card clocks playback. When idle the pump emits
 * silence, keeping the device open and the clock running (a scheduled start
 * is then at most one block away). CPU cost is a couple of buffer copies per
 * ~85 ms block; memory stays at the node baseline — this is the
 * whole point of the mode on a thermally constrained Pi.
 */
export class PlayoutPipeline {
  private monitor: Monitor;
  private filePlayer: FilePlayer;
  /** The bed: the host's fallback, and what fills a stream's dropout. */
  private bedPlayer: FilePlayer | null = null;
  private bed: BedDeck | null = null;
  private autoStartStream: (() => void) | null = null;
  /** "Abhören": what this box plays (file, bed or stream), to a tablet. */
  private listen: ListenHub | null = null;
  private fileDirs: FileDirs;
  private playQueue: QueuePlayer;
  private meters: MeterServer | null;
  /** The connection to blyxa: programme, listener feedback, episode guide
   *  (see ListenerFeed). */
  private blyxa: ListenerFeed | null = null;
  private scheduler: Scheduler | null;
  private repeats: RepeatSource | null = null;
  private stopTimer: NodeJS.Timeout | null = null;
  private outL: Float32Array;
  private outR: Float32Array;
  private metersTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private monitorArmed = false;

  constructor(
    private cfg: StudioboxConfig,
    opts: { stream?: StreamPlayerOptions; listenSpawn?: (args: string[]) => ListenEncoder } = {}
  ) {
    if (!cfg.filePlayer?.enabled) {
      throw new Error('mode "playout" requires filePlayer.enabled');
    }
    this.filePlayer = new FilePlayer(
      cfg.capture.sampleRate,
      makeLog('fileplayer'),
      cfg.filePlayer.prebufferMs,
      cfg.filePlayer.fadeOutMs
    );
    this.fileDirs = new FileDirs(cfg.filePlayer.dirs, log, cfg.filePlayer.streams);
    if (cfg.filePlayer.bed.enabled) {
      this.bedPlayer = new FilePlayer(
        cfg.capture.sampleRate,
        makeLog('bed'),
        cfg.filePlayer.prebufferMs,
        cfg.filePlayer.fadeOutMs
      );
      this.bed = new BedDeck(this.bedPlayer, this.fileDirs, cfg.filePlayer.bed, makeLog('bed'));
    }
    // Network streams play like files (a Pi at the desk playing another
    // room's studiobox); while one is gone, the bed plays.
    if (cfg.filePlayer.streams.length) {
      this.autoStartStream = setupStreams({
        player: this.filePlayer,
        dirs: this.fileDirs,
        streams: cfg.filePlayer.streams,
        bed: this.bed,
        log: makeLog('stream'),
        opts: opts.stream,
      }).autoStart;
    }
    this.monitor = new Monitor(cfg.output.monitor, cfg.capture, makeLog('monitor'));
    this.meters = cfg.meters.enabled
      ? new MeterServer(
          cfg.meters.port,
          makeLog('meters'),
          cfg.meters.roles,
          { logo: cfg.meters.logo, logoAlt: cfg.meters.logoAlt ?? 'studiobox' },
          cfg.meters.healthPort
        )
      : null;
    // Listening in: the box relays what goes to its sound card, so a tablet
    // hears a stream without being handed its URL (and the sender's token).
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
    }
    // Pending play list: chains the next file when one ends by itself. Never
    // starts audio on its own (see QueuePlayer).
    this.playQueue = new QueuePlayer({
      player: this.filePlayer,
      resolve: (folder, name) => this.fileDirs.resolve(folder, name),
      onChange: () => this.meters?.broadcastQueue(this.playQueue.list()),
      log,
    });
    this.meters?.onCommand((cmd) => this.onCommand(cmd.type, cmd.value));
    this.meters?.onListQueue(() => this.playQueue.list());
    this.meters?.onListFolders(() => this.fileDirs.folders());
    this.meters?.onListFiles((folder, sub) => this.fileDirs.list(folder, sub));
    this.meters?.onListScheduled(() => this.scheduler?.upcoming() ?? []);
    this.meters?.onResolveFile((folder, name) => this.fileDirs.resolve(folder, name));
    // blyxa: the programme for every page, listener feedback and the episode
    // guide for the host, the show a recording belongs to. Read-only.
    // No air delay here: the wall clock is the on-air clock.
    if (cfg.blyxa.enabled) {
      const feed = new ListenerFeed({
        cfg: cfg.blyxa,
        clock: Date.now,
        onChange: (s) => this.meters?.broadcastListeners(s),
        onProgramme: (p) => this.meters?.broadcastProgramme(p),
        log: makeLog('blyxa'),
        files: this.fileDirs,
      });
      this.blyxa = feed;
      this.meters?.onListListeners(() => feed.status());
      this.meters?.onListProgramme(() => feed.programmeStatus());
      this.meters?.onShowGuide((slug) => feed.guideOfShow(slug));
    }
    // Repeats from the programme: the recording of the original airing,
    // scheduled beside the timestamped files (see repeats.ts).
    const rp = cfg.filePlayer.repeats;
    if (rp?.enabled && this.blyxa) {
      const feed = this.blyxa;
      const all = cfg.filePlayer.dirs.map((_, i) => i);
      const folders = rp.dirs.length
        ? rp.dirs
            .map((l) => cfg.filePlayer!.dirs.findIndex((d) => d.label === l))
            .filter((i) => i >= 0)
        : all;
      this.repeats = new RepeatSource({
        airings: (from, to) => feed.repeatsBetween(from, to),
        dirs: this.fileDirs,
        folders,
        horizonMs: rp.horizonHours * 3_600_000,
        log: makeLog('repeats'),
      });
      this.meters?.onListMissingRepeats(() => this.repeats!.missing());
    }
    this.scheduler = cfg.filePlayer.autoPlay.enabled
      ? new Scheduler(
          cfg.filePlayer.autoPlay,
          () =>
            this.repeats
              ? mergeSchedule(this.fileDirs.scheduled(), this.repeats.entries())
              : this.fileDirs.scheduled(),
          (e) => this.playScheduled(e),
          log
        )
      : null;
    this.outL = new Float32Array(cfg.capture.blockSize);
    this.outR = new Float32Array(cfg.capture.blockSize);
  }

  private playScheduled(e: ScheduleEntry): void {
    const resolved = this.fileDirs.resolve(e.folder, e.name);
    if (!resolved) {
      log.warn(`scheduled file vanished before start: ${e.name}`);
      return;
    }
    this.filePlayer.play(resolved);
    this.stopAt(e, resolved, Date.now());
  }

  /** A repeat ends on its slot: stop the file then, unless something else
   *  plays by that time. */
  private stopAt(e: ScheduleEntry, resolved: string, nowMs: number): void {
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = null;
    if (!e.endMs) return;
    this.stopTimer = setTimeout(
      () => {
        this.stopTimer = null;
        if (this.filePlayer.playing !== resolved) return;
        log.info(`repeat of ${e.show ?? e.name} ends with its slot`);
        this.playQueue.stop(this.cfg.filePlayer?.fadeOutMs ?? 0);
      },
      Math.max(0, e.endMs - nowMs)
    );
    this.stopTimer.unref?.();
  }

  /** Handle a control message from the web UI. */
  private onCommand(type: string, value: unknown): void {
    if (type === 'playFile') {
      const req = isObj(value) ? value : {};
      const folder = Number((req as { folder?: unknown }).folder ?? 0);
      const name = String((req as { name?: unknown }).name ?? '');
      const resolved = this.fileDirs.resolve(folder, name);
      if (!resolved) {
        log.warn(`rejected file request: folder ${folder} / ${name}`);
        return;
      }
      log.info(`playing file: ${path.basename(resolved)}`);
      this.filePlayer.play(resolved);
    } else if (type === 'stopFile') {
      const fadeMs = this.cfg.filePlayer?.fadeOutMs ?? 0;
      log.info(`stopping file playback${fadeMs > 0 ? ` (fade ${fadeMs}ms)` : ''}`);
      // Through the queue player: an operator stop must not roll into the
      // next pending item (the list itself is kept).
      this.playQueue.stop(fadeMs);
    } else if (type === 'listen' && this.listen) {
      const req = isObj(value) ? value : {};
      this.listen.select(String(req.id ?? ''), req.src);
    } else if (type === 'bed' && this.bed) {
      this.bed.set(!!value);
    } else if (type === 'havarie' && this.bed) {
      this.bed.setHavarieWatch(!!value);
    } else if (type === 'bedSelect' && this.bed) {
      const req = isObj(value) ? value : {};
      if (!this.bed.select(Number(req.folder ?? 0) || 0, String(req.name ?? ''))) {
        log.warn(`rejected bed file: folder ${req.folder} / ${req.name}`);
      }
    } else if (this.playQueue.handleCommand(type, value)) {
      // queue* command, handled there.
    }
    // recording / streaming / mute / monitor commands don't exist in playout
    // mode; the UI hides those controls (their snapshot state is null /
    // channels empty). Monitor in particular: it is the *only* output here,
    // so a stop control would just be a way to silence the station.
  }

  /** UI snapshot: playback + schedule state, no metering (channels: []). */
  snapshot(): MeterSnapshot & { bed: BedStatus | null } {
    const playing = this.filePlayer.playing;
    const next = this.scheduler?.next() ?? null;
    return {
      channels: [],
      duckDepthDb: 0,
      limiterGrDb: 0,
      momentaryLufs: -Infinity,
      shortTermLufs: -Infinity,
      outPeakDb: -Infinity,
      micsMuted: false,
      filePlaying: playing ? this.fileDirs.displayName(playing) : null,
      filePlayingAt: playing ? this.fileDirs.locate(playing) : null,
      filePosition: playing ? this.filePlayer.position : null,
      fileDuration: playing ? this.filePlayer.duration : null,
      recording: null,
      streaming: null,
      // Deliberately not exposed as a toggle: in playout-only mode the
      // monitor *is* the program output.
      monitor: null,
      nextScheduled: next ? { name: next.name, playAtMs: next.playAtMs } : null,
      serverNowMs: Date.now(),
      stream: this.filePlayer.streamStatus,
      bed: this.bed ? this.bed.status() : null,
      listen: this.listen ? { sources: this.listen.sources } : null,
    };
  }

  /** Produce one block (file audio or silence) and hand it to the monitor;
   *  re-armed by the monitor's drain so the sound card paces the loop. */
  private pump = (): void => {
    if (this.stopping) return;
    const frames = this.cfg.capture.blockSize;
    this.filePlayer.read(this.outL, this.outR, frames);
    if (this.bed) {
      // Havarie: the player (file or stream) silent; no show here, so armed.
      let peak = 0;
      for (let i = 0; i < frames; i++) {
        peak = Math.max(peak, Math.abs(this.outL[i]), Math.abs(this.outR[i]));
      }
      const floor = Math.pow(10, this.cfg.filePlayer!.bed.havarie.belowDb / 20);
      this.bed.watch(peak > floor, true, (frames / this.cfg.capture.sampleRate) * 1000);
    }
    this.bed?.mixInto(this.outL, this.outR, frames);
    const buf = interleaveStereo(this.outL, this.outR, frames);
    this.monitor.write(buf);
    this.listen?.air(buf);
    // Watchdog a little above the block duration: long enough to normally be
    // beaten by 'drain', short enough to keep near-real-time consumption when
    // the device is gone.
    const blockMs = (frames / this.cfg.capture.sampleRate) * 1000;
    this.monitor.waitWritable(this.pump, Math.ceil(blockMs * 4));
  };

  start(): void {
    log.info(
      `starting playout-only: ${this.cfg.filePlayer!.dirs.map((d) => d.label).join(', ')} ` +
        `-> ${this.cfg.output.monitor.backend}:${this.cfg.output.monitor.device}`
    );
    this.monitorArmed = true;
    this.monitor.start();
    this.monitor.on('exit', (code) => {
      if (this.stopping || !this.monitorArmed) return;
      log.warn(`monitor exited (code ${code}); restarting in 1s`);
      setTimeout(() => {
        if (this.stopping || !this.monitorArmed) return;
        this.monitor.start();
      }, 1000);
    });
    this.pump();
    this.scheduler?.start();
    this.autoStartStream?.();
    this.blyxa?.start();

    if (this.meters) {
      this.meters.start();
      const interval = Math.max(1, Math.round(1000 / this.cfg.meters.fps));
      this.metersTimer = setInterval(() => this.meters!.broadcast(this.snapshot()), interval);
    }
  }

  stop(): void {
    this.stopping = true;
    if (this.metersTimer) clearInterval(this.metersTimer);
    this.scheduler?.stop();
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.blyxa?.stop();
    this.meters?.stop();
    this.filePlayer.shutdown();
    this.bedPlayer?.shutdown();
    this.listen?.stopAll();
    this.monitor.stop();
    log.info('stopped');
  }
}
