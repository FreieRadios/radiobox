import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  FetchLike,
  JsonFileStore,
  NextcloudClient,
  PublishJob,
  PublishQueue,
  PublishTarget,
  WelocalClient,
} from '@freieradios/publish';
import { PublishConfig } from './config/schema';
import { Log } from './util/log';

/**
 * Where a closed recording goes: the `publish` block of the YAML as a
 * `PublishQueue` (packages/publish) with a Nextcloud and/or a WeLocal target.
 * Every target is tried on its own and retried until it succeeds, so the
 * two run side by side and one failing never holds back the other. The
 * queue lives in a file beside the state, so a restart loses nothing.
 */

/** What a job carries about its recording (`job.meta`). */
export interface RecordingMeta {
  /** The show's slug and name (null without a programme). */
  slug: string | null;
  name: string | null;
  /** For people and for WeLocal's post: the episode title, or show + day. */
  title: string;
  startMs: number;
  endMs: number | null;
  episodeId: string | null;
  episodeTitle: string | null;
  /** The files written for it. */
  files: { flac?: string; mp3?: string };
}

export interface PublishSummary {
  open: number;
  failed: number;
  lost: number;
  done: number;
  targets: string[];
}

const meta = (job: PublishJob): RecordingMeta => job.meta as unknown as RecordingMeta;

/** The file a target takes: the wanted format, else whatever there is. */
function fileFor(job: PublishJob, want: 'flac' | 'mp3'): string {
  const files = meta(job).files ?? {};
  const file = files[want] ?? files.flac ?? files.mp3 ?? job.file;
  return file;
}

export function nextcloudTarget(cfg: PublishConfig['nextcloud'], fetch?: FetchLike): PublishTarget {
  const client = new NextcloudClient({
    url: cfg.url,
    username: cfg.username,
    password: cfg.password,
    fetch,
  });
  return {
    name: 'nextcloud',
    async publish(job) {
      const file = fileFor(job, cfg.format);
      const url = await client.upload(file, cfg.dir);
      return { url, file: path.basename(file) };
    },
  };
}

export function welocalTarget(cfg: PublishConfig['welocal'], fetch?: FetchLike): PublishTarget {
  const client = new WelocalClient({ url: cfg.url, token: cfg.token, fetch });
  return {
    name: 'welocal',
    async publish(job) {
      const m = meta(job);
      const file = fileFor(job, 'mp3');
      const ext = path.extname(file).toLowerCase();
      const result = await client.upload(file, {
        fileName: path.basename(file),
        postTitle: m.title.replace(/&/g, '+'),
        postStatus: cfg.status,
        categories: [m.name ?? ''].filter((c) => c.length > 0),
        contentType: ext === '.flac' ? 'audio/flac' : 'audio/mpeg',
      });
      return { mediaId: result.mediaId, uploadedAt: result.uploadedAt, file: path.basename(file) };
    },
  };
}

/** The queue for this box, or null when publishing is off. */
export function buildPublish(
  cfg: PublishConfig | undefined,
  log: Log,
  opts: {
    fetch?: FetchLike;
    onChange?: (jobs: PublishJob[]) => void;
    /** Tests: these instead of the configured ones. */
    targets?: PublishTarget[];
  } = {}
): PublishQueue | null {
  if (!cfg?.enabled) return null;
  const targets =
    opts.targets ??
    [
      cfg.nextcloud.enabled ? nextcloudTarget(cfg.nextcloud, opts.fetch) : null,
      cfg.welocal.enabled ? welocalTarget(cfg.welocal, opts.fetch) : null,
    ].filter((t): t is PublishTarget => t !== null);
  if (!targets.length) return null;
  const queue = new PublishQueue({
    store: new JsonFileStore(cfg.queueFile, (m) => log.warn(m)),
    targets,
    log: (m) => log.info(m),
    onChange: opts.onChange,
    afterDone: cfg.deleteAfter
      ? (job) => {
          for (const file of Object.values(meta(job).files ?? {})) {
            try {
              fs.unlinkSync(file);
              log.info(`publish: deleted ${file} (every target has it)`);
            } catch (err) {
              log.warn(`publish: could not delete ${file}: ${(err as Error).message}`);
            }
          }
        }
      : undefined,
  });
  log.info(
    `publish: ${targets.map((t) => t.name).join(' + ')}, queue ${cfg.queueFile}` +
      (queue.list().length ? ` (${queue.list().length} jobs from last time)` : '')
  );
  return queue;
}

/** Put a closed recording in the queue. */
export function enqueueRecording(queue: PublishQueue, m: RecordingMeta): PublishJob {
  const file = m.files.flac ?? m.files.mp3 ?? '';
  return queue.add({
    file,
    title: m.title,
    meta: m as unknown as Record<string, unknown>,
  });
}

/** The counts a page or the health file shows. */
export function summarize(jobs: PublishJob[], targets: string[]): PublishSummary {
  const s: PublishSummary = { open: 0, failed: 0, lost: 0, done: 0, targets };
  for (const j of jobs) {
    if (j.status === 'lost') s.lost++;
    else if (j.status === 'done') s.done++;
    else {
      s.open++;
      if (Object.values(j.targets).some((t) => t.status === 'failed')) s.failed++;
    }
  }
  return s;
}
