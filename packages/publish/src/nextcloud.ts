import * as path from 'node:path';
import {
  asPublishError,
  basicAuth,
  bodyToFile,
  defaultFetch,
  errorFromStatus,
  FetchLike,
  fileBody,
} from './http';

export interface NextcloudOptions {
  /** The Nextcloud's address, e.g. https://cloud.example.net */
  url: string;
  username: string;
  /** An app password (Personal settings > Security > Devices & sessions). */
  password: string;
  fetch?: FetchLike;
}

/**
 * Nextcloud over WebDAV: upload a file into a folder (creating the folder
 * when it is missing), download one, ask whether one exists. Paths are the
 * folder as the user sees it ("Aufnahmen/2026"), not URLs.
 */
export class NextcloudClient {
  private readonly base: string;
  private readonly fetch: FetchLike;
  private readonly auth: string;

  constructor(private readonly opts: NextcloudOptions) {
    this.base = opts.url.replace(/\/+$/, '');
    this.fetch = opts.fetch ?? defaultFetch();
    this.auth = basicAuth(opts.username, opts.password);
  }

  /** The WebDAV URL of a file (or, with an empty name, a folder). */
  fileUrl(dir: string, name = ''): string {
    const segments = [...dir.split('/'), name].filter((s) => s.length > 0);
    return [
      this.base,
      'remote.php/dav/files',
      encodeURIComponent(this.opts.username),
      ...segments.map(encodeURIComponent),
    ].join('/');
  }

  /** PUT the file as `dir/name` (default: its own name). A missing folder is
   *  created once and the PUT repeated. */
  async upload(localPath: string, dir: string, name = path.basename(localPath)): Promise<string> {
    const url = this.fileUrl(dir, name);
    let res = await this.put(localPath, url);
    if (res === 404 || res === 409) {
      await this.mkcol(dir);
      res = await this.put(localPath, url);
    }
    if (res >= 200 && res < 300) return url;
    throw errorFromStatus(res, `nextcloud upload ${dir}/${name}`);
  }

  private async put(localPath: string, url: string): Promise<number> {
    const { body, length } = fileBody(localPath);
    try {
      const res = await this.fetch(url, {
        method: 'PUT',
        headers: {
          Authorization: this.auth,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(length),
        },
        body,
        duplex: 'half',
      });
      return res.status;
    } catch (err) {
      throw asPublishError(err, `nextcloud upload ${url}`);
    }
  }

  /** Create the folder and every missing parent (405 = already there). */
  async mkcol(dir: string): Promise<void> {
    const parts = dir.split('/').filter((s) => s.length > 0);
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i).join('/');
      let status: number;
      try {
        status = (
          await this.fetch(this.fileUrl(sub), {
            method: 'MKCOL',
            headers: { Authorization: this.auth },
          })
        ).status;
      } catch (err) {
        throw asPublishError(err, `nextcloud mkcol ${sub}`);
      }
      if (status === 405 || (status >= 200 && status < 300)) continue;
      throw errorFromStatus(status, `nextcloud mkcol ${sub}`);
    }
  }

  async download(dir: string, name: string, localPath: string): Promise<void> {
    const url = this.fileUrl(dir, name);
    let res;
    try {
      res = await this.fetch(url, { method: 'GET', headers: { Authorization: this.auth } });
    } catch (err) {
      throw asPublishError(err, `nextcloud download ${dir}/${name}`);
    }
    if (!res.ok) throw errorFromStatus(res.status, `nextcloud download ${dir}/${name}`);
    await bodyToFile(res, localPath);
  }

  async exists(dir: string, name: string): Promise<boolean> {
    let res;
    try {
      res = await this.fetch(this.fileUrl(dir, name), {
        method: 'HEAD',
        headers: { Authorization: this.auth },
      });
    } catch (err) {
      throw asPublishError(err, `nextcloud head ${dir}/${name}`);
    }
    if (res.status === 404) return false;
    if (!res.ok) throw errorFromStatus(res.status, `nextcloud head ${dir}/${name}`);
    return true;
  }
}
