import { NextcloudClient } from '@freieradios/publish';
import { AudioUploadNextcloudProps, UploadFile } from '../types/types';

/**
 * The autopilot's Nextcloud uploader: a thin face on the shared
 * `NextcloudClient` (packages/publish), kept for the autopilot's
 * `NextcloudLike` shape and the schema download.
 */
export default class ApiConnectorNextcloud {
  readonly client: NextcloudClient;
  targetDirectory: string;

  constructor(props: AudioUploadNextcloudProps) {
    this.client = new NextcloudClient({
      url: props.baseUrl,
      username: props.username,
      password: props.password,
    });
    this.targetDirectory = props.targetDirectory;
  }

  getUploadFileInfo(sourceFile: string): UploadFile {
    return { sourceFile } as UploadFile;
  }

  /** Throws when the upload fails, so the autopilot keeps the file. */
  async upload(file: UploadFile) {
    console.log('[nextcloud] Upload started: ' + file.sourceFile);
    await this.uploadToNextcloud(file.sourceFile);
    console.log('[nextcloud] Upload finished: ' + file.sourceFile);
  }

  uploadToNextcloud(filePath: string) {
    return this.client.upload(filePath, this.targetDirectory);
  }

  downloadFileFromNextcloud(dirName: string, fileName: string, savePath: string) {
    return this.client.download(dirName, fileName, savePath);
  }

  getFileUrl(directoryName: string, fileName: string) {
    return this.client.fileUrl(directoryName, fileName);
  }
}
