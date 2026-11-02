import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  JsonFileStore,
  MemoryStore,
  PublishError,
  PublishJob,
  PublishQueue,
  PublishTarget,
} from '../src';

/** A target that fails the first `failures` times, then remembers the job. */
function target(
  name: string,
  failures = 0,
  kind: PublishError['kind'] = 'offline'
): PublishTarget & {
  seen: string[];
} {
  let left = failures;
  const seen: string[] = [];
  return {
    name,
    seen,
    async publish(job: PublishJob) {
      if (left-- > 0) throw new PublishError(`${name} down`, kind);
      seen.push(job.file);
      return { url: `${name}://${path.basename(job.file)}` };
    },
  };
}

describe('PublishQueue', () => {
  let t = 1_000_000;
  const now = () => t;
  const backoffMs = (attempts: number) => attempts * 1000;
  const exists = (file: string) => !file.includes('gone');

  beforeEach(() => {
    t = 1_000_000;
  });

  test('every target on its own: one failing never holds back the other', async () => {
    const welocal = target('welocal', 2);
    const nextcloud = target('nextcloud');
    const done: string[] = [];
    const q = new PublishQueue({
      store: new MemoryStore(),
      targets: [welocal, nextcloud],
      now,
      backoffMs,
      exists,
      afterDone: (job) => {
        done.push(job.file);
      },
    });
    q.add({ file: '/rec/a.flac', title: 'A' });

    expect(await q.tick()).toBe(2);
    let job = q.list()[0];
    expect(job.targets.nextcloud.status).toBe('done');
    expect(job.targets.nextcloud.result).toEqual({ url: 'nextcloud://a.flac' });
    expect(job.targets.welocal).toMatchObject({
      status: 'failed',
      attempts: 1,
      lastError: 'welocal down',
      lastErrorKind: 'offline',
      nextAt: 1_001_000,
    });
    expect(job.status).toBe('open');
    expect(done).toEqual([]);

    // Not due yet: nothing runs.
    expect(await q.tick()).toBe(0);
    expect(q.nextDueAt()).toBe(1_001_000);

    t = 1_001_000;
    expect(await q.tick()).toBe(1);
    job = q.list()[0];
    expect(job.targets.welocal).toMatchObject({ status: 'failed', attempts: 2, nextAt: 1_003_000 });
    // Nextcloud is not uploaded twice.
    expect(nextcloud.seen).toEqual(['/rec/a.flac']);

    t = 1_003_000;
    await q.drain();
    job = q.list()[0];
    expect(job.targets.welocal.status).toBe('done');
    expect(job.status).toBe('done');
    expect(done).toEqual(['/rec/a.flac']);
    expect(welocal.seen).toEqual(['/rec/a.flac']);
  });

  test('retry runs a failed target now; a refused one still waits for the retry', async () => {
    const welocal = target('welocal', 1, 'refused');
    const q = new PublishQueue({
      store: new MemoryStore(),
      targets: [welocal],
      now,
      backoffMs,
      exists,
    });
    const { id } = q.add({ file: '/rec/b.flac', title: 'B' });
    await q.tick();
    expect(q.get(id)!.targets.welocal).toMatchObject({
      status: 'failed',
      lastErrorKind: 'refused',
    });
    expect(await q.tick()).toBe(0);
    expect(q.retry(id)).toBe(true);
    expect(await q.tick()).toBe(1);
    expect(q.get(id)!.status).toBe('done');
  });

  test('a file that vanished is lost, stays listed, and comes back with retry when it is there again', async () => {
    const files = new Set(['/rec/c.flac']);
    const q = new PublishQueue({
      store: new MemoryStore(),
      targets: [target('nextcloud')],
      now,
      backoffMs,
      exists: (f) => files.has(f),
    });
    const { id } = q.add({ file: '/rec/c.flac', title: 'C' });
    files.delete('/rec/c.flac');
    expect(await q.tick()).toBe(0);
    expect(q.get(id)).toMatchObject({ status: 'lost', error: 'file missing' });
    expect(q.retry(id)).toBe(false);
    files.add('/rec/c.flac');
    expect(q.retry(id)).toBe(true);
    await q.tick();
    expect(q.get(id)!.status).toBe('done');
  });

  test('the list survives a restart, with its states, and done jobs are pruned later', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
    const file = path.join(dir, 'state', 'queue.json');
    const first = new PublishQueue({
      store: new JsonFileStore(file),
      targets: [target('welocal', 5), target('nextcloud')],
      now,
      backoffMs,
      exists,
      keepDoneMs: 10_000,
    });
    first.add({ file: '/rec/d.flac', title: 'D', meta: { show: 'Abendmusik' } });
    first.add({ file: '/rec/e.flac', title: 'E', targets: ['nextcloud'] });
    await first.tick();

    const second = new PublishQueue({
      store: new JsonFileStore(file),
      targets: [target('welocal'), target('nextcloud')],
      now,
      backoffMs,
      exists,
      keepDoneMs: 10_000,
    });
    const [d, e] = second.list();
    expect(d.meta).toEqual({ show: 'Abendmusik' });
    expect(d.targets.welocal).toMatchObject({ status: 'failed', attempts: 1 });
    expect(d.targets.nextcloud.status).toBe('done');
    expect(e.status).toBe('done');
    expect(Object.keys(e.targets)).toEqual(['nextcloud']);

    t = 1_001_000;
    await second.drain();
    expect(second.get(d.id)!.status).toBe('done');
    expect(second.list()).toHaveLength(2);
    t = 1_020_000;
    await second.tick();
    expect(second.list()).toHaveLength(0);

    // A corrupt file is kept aside and the queue starts empty.
    fs.writeFileSync(file, '{not json');
    const messages: string[] = [];
    expect(new JsonFileStore(file, (m) => messages.push(m)).load()).toEqual([]);
    expect(messages[0]).toContain('unreadable');
    expect(fs.readdirSync(path.dirname(file)).some((n) => n.includes('corrupt'))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('afterDone failing is recorded and the job still counts as done', async () => {
    const q = new PublishQueue({
      store: new MemoryStore(),
      targets: [target('nextcloud')],
      now,
      backoffMs,
      exists,
      afterDone: () => {
        throw new Error('copy failed');
      },
    });
    const { id } = q.add({ file: '/rec/f.flac', title: 'F' });
    await q.tick();
    expect(q.get(id)).toMatchObject({ status: 'done', error: 'afterDone: copy failed' });
  });

  test('an unknown target is refused at add', () => {
    const q = new PublishQueue({ store: new MemoryStore(), targets: [target('nextcloud')], now });
    expect(() => q.add({ file: '/x', title: 'x', targets: ['ftp'] })).toThrow('no such target ftp');
  });
});
