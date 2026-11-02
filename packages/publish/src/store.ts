import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PublishJob } from './queue';

/** Where the queue keeps its jobs between runs. */
export interface QueueStore {
  load(): PublishJob[];
  save(jobs: PublishJob[]): void;
}

export class MemoryStore implements QueueStore {
  constructor(private jobs: PublishJob[] = []) {}
  load(): PublishJob[] {
    return JSON.parse(JSON.stringify(this.jobs));
  }
  save(jobs: PublishJob[]): void {
    this.jobs = JSON.parse(JSON.stringify(jobs));
  }
}

/** A JSON file, written whole and renamed into place, so a crash mid-write
 *  leaves the last good list. An unreadable file is kept aside and the
 *  queue starts empty. */
export class JsonFileStore implements QueueStore {
  constructor(
    private readonly file: string,
    private readonly log: (message: string) => void = () => {}
  ) {}

  load(): PublishJob[] {
    if (!fs.existsSync(this.file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { jobs?: PublishJob[] };
      return Array.isArray(parsed.jobs) ? parsed.jobs : [];
    } catch (err) {
      const aside = `${this.file}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.file, aside);
      } catch {
        /* nothing to keep */
      }
      this.log(`publish queue: ${this.file} unreadable (${String(err)}), moved to ${aside}`);
      return [];
    }
  }

  save(jobs: PublishJob[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, jobs }, null, 2));
    fs.renameSync(tmp, this.file);
  }
}
