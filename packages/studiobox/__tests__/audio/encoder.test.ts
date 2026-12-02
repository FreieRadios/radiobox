import { EventEmitter } from 'node:events';
import { Encoder, EncoderProcess, STALL_SECONDS } from '../../src/audio/encoder';
import { CaptureConfig, OutputConfig } from '../../src/config/schema';

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;

/** The stdin of a fake ffmpeg: takes nothing while `hung` (a socket that hangs). */
class FakeStdin extends EventEmitter {
  writable = true;
  hung = false;
  queued = 0;
  get writableLength(): number {
    return this.queued;
  }
  write(buf: Buffer): boolean {
    if (this.hung) this.queued += buf.length;
    return !this.hung;
  }
  end(): void {}
  destroy(): void {
    this.writable = false;
  }
}

class FakeFfmpeg extends EventEmitter {
  killed: string | null = null;
  stderr = new EventEmitter();
  stdin = new FakeStdin();
  kill(sig: string): boolean {
    this.killed = sig;
    setImmediate(() => this.emit('close', null));
    return true;
  }
}

function setup() {
  const procs: FakeFfmpeg[] = [];
  const out = {
    harbor: { enabled: true, url: 'icecast://x', format: 'mp3', contentType: 'audio/mpeg' },
  } as unknown as OutputConfig;
  const capture = { sampleRate: 48000 } as CaptureConfig;
  const enc = new Encoder(out, capture, quiet, () => {
    const p = new FakeFfmpeg();
    procs.push(p);
    return p as unknown as EncoderProcess;
  });
  return { enc, procs };
}

/** One 20 ms stereo f32 block at 48 kHz. */
const block = Buffer.alloc(960 * 8);
const blocksPerSec = 50;

describe('Encoder', () => {
  it('passes blocks through while the harbor takes them', () => {
    const { enc, procs } = setup();
    enc.start();
    for (let i = 0; i < 20 * blocksPerSec; i++) expect(enc.write(block)).toBe(true);
    expect(procs[0].killed).toBeNull();
    expect(enc.active).toBe(true);
  });

  it(`ends a connection that has taken nothing for ${STALL_SECONDS} s, so it reconnects`, async () => {
    const { enc, procs } = setup();
    const exits: unknown[] = [];
    enc.on('exit', (c) => exits.push(c));
    enc.start();
    procs[0].stdin.hung = true;
    // Up to the limit: still waiting.
    for (let i = 0; i <= STALL_SECONDS * blocksPerSec; i++) enc.write(block);
    expect(procs[0].killed).toBeNull();
    // Past it: killed, nothing more queued.
    enc.write(block);
    expect(procs[0].killed).toBe('SIGKILL');
    const queued = procs[0].stdin.queued;
    expect(enc.write(block)).toBe(false);
    expect(procs[0].stdin.queued).toBe(queued);
    await new Promise((r) => setImmediate(r));
    expect(exits).toEqual([null]);
    expect(enc.active).toBe(false);
    // The pipeline's restart gets a fresh connection that is watched anew.
    enc.start();
    expect(procs).toHaveLength(2);
    expect(enc.write(block)).toBe(true);
  });

  it('is not killed twice while the kill takes effect', () => {
    const { enc, procs } = setup();
    enc.start();
    procs[0].stdin.hung = true;
    for (let i = 0; i <= STALL_SECONDS * blocksPerSec + 5; i++) enc.write(block);
    expect(procs[0].killed).toBe('SIGKILL');
    procs[0].killed = null;
    procs[0].stdin.writable = true;
    enc.write(block);
    expect(procs[0].killed).toBeNull();
  });
});
