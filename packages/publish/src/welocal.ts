import {
  asPublishError,
  defaultFetch,
  errorFromStatus,
  FetchLike,
  FetchResponse,
  fileBody,
  PublishError,
} from './http';

export interface WelocalOptions {
  /** The CMMS API base, e.g. https://cms.example.net/api */
  url: string;
  token: string;
  fetch?: FetchLike;
}

export interface WelocalPost {
  /** The file's name in the CMMS. */
  fileName: string;
  postTitle: string;
  postStatus: 'draft' | 'publish';
  categories: string[];
  /** Default audio/mpeg. */
  contentType?: string;
}

export interface WelocalUploadSlot {
  uploadUrl: string;
  mediaId: string;
}

export interface WelocalUploaded extends WelocalUploadSlot {
  /** The server's Date header of the finalize answer. */
  uploadedAt: string | null;
}

/**
 * WeLocal's CMMS: prepare an upload (a media id and a URL to PUT to), PUT
 * the file, finalize. The three steps are separate so a caller can log the
 * media id before the long PUT; `upload` runs all three.
 */
export class WelocalClient {
  private readonly base: string;
  private readonly fetch: FetchLike;
  private readonly headers: Record<string, string>;

  constructor(opts: WelocalOptions) {
    this.base = opts.url.replace(/\/+$/, '');
    this.fetch = opts.fetch ?? defaultFetch();
    this.headers = { 'X-CMMS-API-AUTH-KEY': opts.token };
  }

  async prepare(post: WelocalPost): Promise<WelocalUploadSlot> {
    const res = await this.post('/media/upload/prepare/', {
      file_name: post.fileName,
      post_title: post.postTitle,
      post_status: post.postStatus,
      metadata: { categories: post.categories },
    });
    const data = (await res.json()) as { upload_url?: string; media_id?: string | number };
    if (!data.upload_url) throw new PublishError('welocal prepare: no upload_url', 'failed');
    return { uploadUrl: data.upload_url, mediaId: String(data.media_id) };
  }

  async put(localPath: string, uploadUrl: string, contentType = 'audio/mpeg'): Promise<void> {
    const { body, length } = fileBody(localPath);
    let res: FetchResponse;
    try {
      res = await this.fetch(uploadUrl, {
        method: 'PUT',
        headers: { ...this.headers, 'Content-Type': contentType, 'Content-Length': String(length) },
        body,
        duplex: 'half',
      });
    } catch (err) {
      throw asPublishError(err, 'welocal put');
    }
    if (!res.ok) throw errorFromStatus(res.status, 'welocal put');
  }

  async finalize(mediaId: string): Promise<{ uploadedAt: string | null }> {
    const res = await this.post('/media/upload/finalize/', { media_id: mediaId });
    return { uploadedAt: res.headers.get('date') };
  }

  async upload(localPath: string, post: WelocalPost): Promise<WelocalUploaded> {
    const slot = await this.prepare(post);
    await this.put(localPath, slot.uploadUrl, post.contentType);
    const { uploadedAt } = await this.finalize(slot.mediaId);
    return { ...slot, uploadedAt };
  }

  setMediaStatus(publicMediaId: number | string, status = 'publish'): Promise<FetchResponse> {
    return this.post(`/media/status/set/${publicMediaId}/`, { status });
  }

  setPostStatus(postId: number | string, status = 'publish'): Promise<FetchResponse> {
    return this.post(`/post/status/set/${postId}/`, { status });
  }

  async encode(kind: string, postId: number | string): Promise<FetchResponse> {
    return this.request(`/media/encode/${kind}/${postId}/`, { method: 'GET' });
  }

  private post(route: string, data: unknown): Promise<FetchResponse> {
    return this.request(route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  }

  private async request(
    route: string,
    init: { method: string; headers?: Record<string, string>; body?: string }
  ): Promise<FetchResponse> {
    let res: FetchResponse;
    try {
      res = await this.fetch(this.base + route, {
        ...init,
        headers: { ...this.headers, ...(init.headers ?? {}) },
      });
    } catch (err) {
      throw asPublishError(err, `welocal ${route}`);
    }
    if (!res.ok) throw errorFromStatus(res.status, `welocal ${route}`);
    return res;
  }
}
