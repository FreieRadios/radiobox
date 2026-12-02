import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { CaptureConfig, OutputConfig } from '../config/schema';
import { Log } from '../util/log';

/**
 * Encodes the finished stereo float stream and streams it to a Liquidsoap
 * harbor via the Icecast source protocol. The rolling local FLAC backup runs
 * in its own process (see `Recorder`) so it can be toggled independently.
 *
 * Events: 'exit' (code). The pipeline restarts the encoder on unexpected exit
 * (e.g. harbor connection drop).
 *
 * A connection that hangs instead of dropping (a WLAN that hands over to
 * mobile data, a router that changes its public address) never ends ffmpeg:
 * the socket waits for minutes while our writes pile up in front of it. So
 * once the harbor has not taken `STALL_SECONDS` of audio, ffmpeg is killed
 * and the pipeline's restart connects anew.
 */
export const STALL_SECONDS = 3;

/** The part of a child process the encoder uses (a fake one in tests). */
export type EncoderProcess = Pick<
  ChildProcessWithoutNullStreams,
  'stdin' | 'stderr' | 'on' | 'kill'
>;

export class Encoder extends EventEmitter {
  private proc: EncoderProcess | null = null;
  private stalled = false;

  constructor(
    private out: OutputConfig,
    private capture: CaptureConfig,
    private log: Log,
    private spawnFn: (args: string[]) => EncoderProcess = (args) => spawn('ffmpeg', args)
  ) {
    super();
  }

  /** Bytes of input that make `STALL_SECONDS` (stereo f32). */
  private get stallBytes(): number {
    return STALL_SECONDS * this.capture.sampleRate * 2 * 4;
  }

  /** True while the harbor encoder ffmpeg process is running. */
  get active(): boolean {
    return this.proc !== null;
  }

  private args(): string[] {
    const a: string[] = [
      '-hide_banner',
      '-loglevel',
      'error',
      // input: raw stereo float from our DSP graph
      '-f',
      'f32le',
      '-ar',
      String(this.capture.sampleRate),
      '-ac',
      '2',
      '-i',
      'pipe:0',
    ];

    if (this.out.harbor.enabled) {
      // Flush every packet so the stream isn't held back in ffmpeg's ~512 KB
      // avio buffer — critical for live latency, especially on quiet content
      // where FLAC compresses small and the buffer would take minutes to fill.
      a.push('-flush_packets', '1');
      if (this.out.harbor.format === 'ogg-flac') {
        a.push('-map', '0:a', '-c:a', 'flac', '-f', 'ogg');
      } else {
        a.push('-map', '0:a', '-c:a', 'libmp3lame', '-b:a', '320k', '-f', 'mp3');
      }
      a.push('-content_type', this.out.harbor.contentType, this.out.harbor.url);
    }

    return a;
  }

  start(): void {
    if (!this.out.harbor.enabled) return;
    const args = this.args();
    this.log.info('ffmpeg encoder:', 'ffmpeg', args.join(' ').replace(/\/\/[^@]*@/, '//***@'));
    const proc = this.spawnFn(args);
    this.proc = proc;
    this.stalled = false;

    proc.stderr.on('data', (d: Buffer) => {
      const s = d.toString().trim();
      if (s) this.log.error('encoder ffmpeg:', s);
    });
    // A dropped harbor connection kills ffmpeg; the next write then races the
    // 'close' event and the pipe emits EPIPE on stdin. Unhandled, that 'error'
    // would take the whole service down; 'close' -> 'exit' drives the restart.
    proc.stdin.on('error', (err) => this.log.warn('encoder ffmpeg stdin:', err.message));
    proc.on('error', (err) => this.log.error('encoder spawn error:', err.message));
    proc.on('close', (code) => {
      if (this.proc === proc) this.proc = null;
      this.emit('exit', code);
    });
  }

  /** Feed one encoded stereo block. Returns false on backpressure. */
  write(buf: Buffer): boolean {
    const proc = this.proc;
    if (!proc || !proc.stdin.writable || this.stalled) return false;
    if (proc.stdin.writableLength > this.stallBytes) {
      this.stalled = true;
      this.log.warn(`harbor took no audio for ${STALL_SECONDS} s (connection hangs); reconnecting`);
      proc.kill('SIGKILL');
      // Drop what is queued, so 'close' (and the restart) need not wait for it.
      proc.stdin.destroy();
      return false;
    }
    return proc.stdin.write(buf);
  }

  stop(): void {
    if (this.proc) {
      this.proc.stdin.end();
      this.proc.kill('SIGTERM');
      this.proc = null;
    }
  }
}
