import * as fs from 'node:fs';
import { PublishError } from './http';
import { QueueStore } from './store';

export type TargetStatus = 'pending' | 'done' | 'failed';

export interface TargetState {
  status: TargetStatus;
  attempts: number;
  /** Epoch ms from which the next attempt may run. */
  nextAt: number;
  lastTriedAt?: number;
  lastError?: string;
  /** Why the last attempt failed, by kind (see PublishError). */
  lastErrorKind?: PublishError['kind'];
  doneAt?: number;
  /** What the target returned (a URL, a media id). */
  result?: unknown;
}

export type JobStatus = 'open' | 'done' | 'lost';

export interface PublishJob {
  id: string;
  /** The local file to publish. */
  file: string;
  /** For people: what this is. */
  title: string;
  createdAt: number;
  /** Whatever the targets need (post title, status, categories, show, slot). */
  meta: Record<string, unknown>;
  targets: Record<string, TargetState>;
  status: JobStatus;
  doneAt?: number;
  /** A lost file, or a failed afterDone. */
  error?: string;
}

/** Something a job goes to. `publish` resolves with what to remember, or
 *  throws (a PublishError says whether a retry can help). */
export interface PublishTarget {
  readonly name: string;
  publish(job: PublishJob): Promise<unknown>;
}

export interface PublishQueueOptions {
  store: QueueStore;
  targets: PublishTarget[];
  now?: () => number;
  /** Wait before attempt n+1 after n failed attempts (default 1, 5, 15 min, then an hour). */
  backoffMs?: (attempts: number) => number;
  /** Runs once every target of a job is done (copy the repeat, delete the source). */
  afterDone?: (job: PublishJob) => Promise<void> | void;
  /** Called with the whole list after every change (the page, the health file). */
  onChange?: (jobs: PublishJob[]) => void;
  log?: (message: string) => void;
  /** How long a finished job stays in the list (default 7 days). */
  keepDoneMs?: number;
  /** Tests: the file check (default fs.existsSync). */
  exists?: (file: string) => boolean;
}

const DEFAULT_BACKOFF = [60_000, 300_000, 900_000];
export const defaultBackoffMs = (attempts: number): number =>
  DEFAULT_BACKOFF[attempts - 1] ?? 3_600_000;

/**
 * A persisted list of files to publish, each to one or more targets. Every
 * target is tried on its own: WeLocal failing never holds back Nextcloud,
 * and a failed target is retried with back-off until it succeeds — the
 * file is never given up on, and `afterDone` (copying the repeat, deleting
 * the source) runs only once every target has it. A file that vanished is
 * marked `lost` and left in the list for somebody to see.
 *
 * One upload at a time: `tick()` processes what is due and returns; a
 * timer (`start`) or the caller drives it.
 */
export class PublishQueue {
  private jobs: PublishJob[];
  private readonly targets = new Map<string, PublishTarget>();
  private readonly now: () => number;
  private readonly backoffMs: (attempts: number) => number;
  private readonly keepDoneMs: number;
  private readonly exists: (file: string) => boolean;
  private readonly log: (message: string) => void;
  private busy = false;
  private timer: NodeJS.Timeout | null = null;
  private seq = 0;

  constructor(private readonly opts: PublishQueueOptions) {
    this.now = opts.now ?? Date.now;
    this.backoffMs = opts.backoffMs ?? defaultBackoffMs;
    this.keepDoneMs = opts.keepDoneMs ?? 7 * 24 * 3_600_000;
    this.exists = opts.exists ?? ((file) => fs.existsSync(file));
    this.log = opts.log ?? (() => {});
    for (const t of opts.targets) this.targets.set(t.name, t);
    this.jobs = opts.store.load();
  }

  /** The list, oldest first. */
  list(): PublishJob[] {
    return this.jobs.map((j) => JSON.parse(JSON.stringify(j)) as PublishJob);
  }

  get(id: string): PublishJob | undefined {
    const job = this.jobs.find((j) => j.id === id);
    return job && (JSON.parse(JSON.stringify(job)) as PublishJob);
  }

  /** The names of the targets this queue publishes to. */
  targetNames(): string[] {
    return [...this.targets.keys()];
  }

  /** Enqueue a file for every target (or the ones named). Nothing is
   *  uploaded until the next tick. */
  add(input: {
    file: string;
    title: string;
    meta?: Record<string, unknown>;
    targets?: string[];
  }): PublishJob {
    const names = input.targets ?? this.targetNames();
    const unknown = names.filter((n) => !this.targets.has(n));
    if (unknown.length) throw new Error(`publish queue: no such target ${unknown.join(', ')}`);
    const at = this.now();
    const job: PublishJob = {
      id: `${at.toString(36)}-${(++this.seq).toString(36)}`,
      file: input.file,
      title: input.title,
      createdAt: at,
      meta: input.meta ?? {},
      targets: Object.fromEntries(
        names.map((n) => [n, { status: 'pending', attempts: 0, nextAt: at } as TargetState])
      ),
      status: 'open',
    };
    this.jobs.push(job);
    this.persist();
    return JSON.parse(JSON.stringify(job));
  }

  /** Try the failed targets of a job now, not after the back-off. */
  retry(id: string): boolean {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return false;
    if (job.status === 'lost') {
      if (!this.exists(job.file)) return false;
      job.status = 'open';
      delete job.error;
    }
    for (const t of Object.values(job.targets)) {
      if (t.status !== 'done') t.nextAt = this.now();
    }
    this.persist();
    return true;
  }

  remove(id: string): boolean {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter((j) => j.id !== id);
    if (this.jobs.length === before) return false;
    this.persist();
    return true;
  }

  /** The earliest moment anything is due, or null. */
  nextDueAt(): number | null {
    let next: number | null = null;
    for (const job of this.jobs) {
      if (job.status !== 'open') continue;
      for (const [name, t] of Object.entries(job.targets)) {
        if (t.status === 'done' || !this.targets.has(name)) continue;
        if (next === null || t.nextAt < next) next = t.nextAt;
      }
    }
    return next;
  }

  /** Run every attempt that is due, one after the other. Returns how many
   *  attempts ran. A tick that overlaps a running one does nothing. */
  async tick(): Promise<number> {
    if (this.busy) return 0;
    this.busy = true;
    let attempts = 0;
    try {
      for (const job of [...this.jobs]) {
        if (job.status !== 'open') continue;
        if (!this.exists(job.file)) {
          job.status = 'lost';
          job.error = 'file missing';
          this.log(`publish: ${job.title}: file missing (${job.file})`);
          this.persist();
          continue;
        }
        for (const [name, state] of Object.entries(job.targets)) {
          if (state.status === 'done' || state.nextAt > this.now()) continue;
          const target = this.targets.get(name);
          if (!target) continue;
          attempts++;
          await this.attempt(job, name, state, target);
        }
        if (Object.values(job.targets).every((t) => t.status === 'done')) {
          await this.finish(job);
        }
      }
      this.prune();
    } finally {
      this.busy = false;
    }
    return attempts;
  }

  private async attempt(
    job: PublishJob,
    name: string,
    state: TargetState,
    target: PublishTarget
  ): Promise<void> {
    state.attempts++;
    state.lastTriedAt = this.now();
    try {
      const result = await target.publish(job);
      state.status = 'done';
      state.doneAt = this.now();
      state.result = result ?? null;
      delete state.lastError;
      delete state.lastErrorKind;
      this.log(`publish: ${job.title} -> ${name}: done`);
    } catch (err) {
      state.status = 'failed';
      state.lastError = err instanceof Error ? err.message : String(err);
      state.lastErrorKind = err instanceof PublishError ? err.kind : 'failed';
      state.nextAt = this.now() + this.backoffMs(state.attempts);
      this.log(
        `publish: ${job.title} -> ${name}: ${state.lastError} (attempt ${state.attempts}, next in ${Math.round((state.nextAt - this.now()) / 60000)} min)`
      );
    }
    this.persist();
  }

  private async finish(job: PublishJob): Promise<void> {
    try {
      await this.opts.afterDone?.(job);
    } catch (err) {
      job.error = `afterDone: ${err instanceof Error ? err.message : String(err)}`;
      this.log(`publish: ${job.title}: ${job.error}`);
    }
    job.status = 'done';
    job.doneAt = this.now();
    this.persist();
  }

  private prune(): void {
    const cutoff = this.now() - this.keepDoneMs;
    const kept = this.jobs.filter((j) => j.status !== 'done' || (j.doneAt ?? 0) > cutoff);
    if (kept.length !== this.jobs.length) {
      this.jobs = kept;
      this.persist();
    }
  }

  /** Ticks until nothing is due right now (tests, and a process that ends). */
  async drain(): Promise<void> {
    for (;;) {
      const due = this.nextDueAt();
      if (due === null || due > this.now()) return;
      if ((await this.tick()) === 0) return;
    }
  }

  /** Tick on a timer. */
  start(intervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private persist(): void {
    this.opts.store.save(this.jobs);
    this.opts.onChange?.(this.list());
  }
}
