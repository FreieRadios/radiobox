import * as fs from 'node:fs';
import { Readable } from 'node:stream';

/** The part of `fetch` the clients use, so tests can hand in their own. */
export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  /** A string, or a web ReadableStream (then `duplex` is 'half'). */
  body?: unknown;
  duplex?: 'half';
  signal?: AbortSignal;
}

export interface FetchResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
  /** A web ReadableStream of the body, where the response has one. */
  body?: unknown;
}

export type FetchLike = (url: string, init?: FetchInit) => Promise<FetchResponse>;

export const defaultFetch = (): FetchLike => globalThis.fetch as unknown as FetchLike;

/**
 * Why a publish step failed. `offline`: the server did not answer (a retry
 * later may work). `refused`: it answered that we may not (401/403 — a retry
 * changes nothing until somebody fixes the credentials). `failed`: anything
 * else (a 5xx, a broken answer), worth a retry.
 */
export class PublishError extends Error {
  constructor(
    message: string,
    readonly kind: 'offline' | 'refused' | 'failed',
    readonly status?: number
  ) {
    super(message);
  }
}

export function errorFromStatus(status: number, what: string): PublishError {
  const kind = status === 401 || status === 403 ? 'refused' : 'failed';
  return new PublishError(`${what}: HTTP ${status}`, kind, status);
}

/** A thrown fetch error (DNS, refused connection, timeout) as `offline`;
 *  a PublishError passes through. */
export function asPublishError(err: unknown, what: string): PublishError {
  if (err instanceof PublishError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new PublishError(`${what}: ${message}`, 'offline');
}

/** A file as a request body: a stream with its length, so a multi-hour
 *  FLAC never sits in memory. */
export function fileBody(path: string): { body: unknown; length: number } {
  const length = fs.statSync(path).size;
  return { body: Readable.toWeb(fs.createReadStream(path)), length };
}

/** A response body written to a file. */
export async function bodyToFile(res: FetchResponse, path: string): Promise<void> {
  if (res.body) {
    const { pipeline } = await import('node:stream/promises');
    await pipeline(
      Readable.fromWeb(res.body as import('node:stream/web').ReadableStream),
      fs.createWriteStream(path)
    );
    return;
  }
  fs.writeFileSync(path, await res.text());
}

/** Basic authentication header value. */
export const basicAuth = (user: string, password: string): string =>
  'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
