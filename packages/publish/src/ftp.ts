import { Client } from 'basic-ftp';
import { asPublishError } from './http';

export interface FtpOptions {
  host: string;
  user: string;
  password: string;
  /** FTPS (explicit TLS). */
  secure?: boolean;
  verbose?: boolean;
  /** For tests: the client to use instead of basic-ftp's. */
  client?: () => FtpClientLike;
}

/** The part of basic-ftp's Client this uses. */
export interface FtpClientLike {
  ftp: { verbose: boolean };
  access(options: {
    host: string;
    user: string;
    password: string;
    secure: boolean;
  }): Promise<unknown>;
  uploadFrom(localPath: string, remotePath: string): Promise<unknown>;
  close(): void;
}

/** One file to an FTP server, a fresh connection per upload. */
export class FtpClient {
  constructor(private readonly opts: FtpOptions) {}

  async upload(localPath: string, remotePath: string): Promise<void> {
    const client = this.opts.client ? this.opts.client() : (new Client() as FtpClientLike);
    client.ftp.verbose = this.opts.verbose ?? false;
    try {
      await client.access({
        host: this.opts.host,
        user: this.opts.user,
        password: this.opts.password,
        secure: this.opts.secure ?? false,
      });
      await client.uploadFrom(localPath, remotePath);
    } catch (err) {
      throw asPublishError(err, `ftp upload ${remotePath}`);
    } finally {
      client.close();
    }
  }
}
