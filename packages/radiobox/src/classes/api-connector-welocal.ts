import * as fs from 'node:fs';
import { WelocalClient } from '@freieradios/publish';
import {
  AudioUploadProps,
  TimeSlot,
  UploadConfig,
  UploadFile,
  UploadLogEntry,
  UploadSlot,
} from '../types/types';
import BroadcastSchedule from './broadcast-schedule';
import { fileExistsSync, getFilename, getPath, writeJsonFile } from '../helper/files';
import { DateTime } from 'luxon';
import crypto from 'crypto';
import { vd } from '../helper/helper';

export default class ApiConnectorWelocal {
  token: string;
  baseUrl: string;
  prepareUploadRoute = '/media/upload/prepare/';
  finalizeUploadRoute = '/media/upload/finalize/';
  setMediaStatusRoute = '/media/status/set/:public_media_id/';
  setPostStatusRoute = '/post/status/set/:post_id/';
  encodeRoute = '/media/encode/:kind/:post_id/';

  uploadFilePath: string;
  config: UploadConfig;
  /** The CMMS calls themselves (packages/publish); this class adds the
   *  schedule, the file names and the upload log. */
  readonly client: WelocalClient;
  schedule: BroadcastSchedule;
  logs: UploadLogEntry[];
  logPath = 'logs';
  logFile: string;
  filePrefix: string;
  fileSuffix: string;

  constructor(props: AudioUploadProps) {
    this.baseUrl = props.baseUrl;
    this.schedule = props.schedule;
    this.uploadFilePath = props.uploadFilePath;
    this.filePrefix = props.filePrefix;
    this.fileSuffix = props.fileSuffix || '.mp3';
    this.config = {
      headers: {
        'X-CMMS-API-AUTH-KEY': props.token,
      },
    };
    this.client = new WelocalClient({ url: this.baseUrl, token: props.token });

    this.logFile = props.logFile;
    this.logPath = getPath(this.logPath);
    this.logs = [];
    this.linkLogfile();
  }

  linkLogfile() {
    const logFilePath = this.logPath + '/' + this.logFile + '.json';
    if (fileExistsSync(logFilePath)) {
      try {
        this.logs = JSON.parse(fs.readFileSync(logFilePath).toString());
      } catch {
        fs.copyFileSync(logFilePath, logFilePath + '.corrupted-' + crypto.randomUUID());
        console.error("Can't read logfile.");
      }
    } else {
      writeJsonFile(this.logPath, this.logFile, []);
    }
  }

  updateLogs() {
    writeJsonFile(this.logPath, this.logFile, this.logs);
  }

  getTargetStartDateTimeString(slot: TimeSlot) {
    return getFilename(this.uploadFilePath, this.filePrefix, slot, this.fileSuffix);
  }

  async uploadNewFiles() {
    const files = this.getFileList();
    for (const file of files) {
      // Keep the batch resilient: one file failing must not abort the
      // uploads that follow it.
      try {
        await this.upload(file);
      } catch (e) {
        console.error('[welocal] Upload failed: ' + file.sourceFile, e);
      }
    }
  }

  getFileList() {
    const grid = this.schedule.getGrid();
    const uploadFiles = <UploadFile[]>[];
    for (const slot of grid) {
      const sourceFile = this.getTargetStartDateTimeString(slot);
      const doUpload = this.checkUpload(sourceFile);
      if (doUpload) {
        uploadFiles.push(this.getUploadFileInfo(sourceFile, slot));
      }
    }
    return uploadFiles;
  }

  getUploadFileInfo(sourceFile: string, slot: TimeSlot): UploadFile {
    return {
      sourceFile: sourceFile,
      targetName: this.getTargetName(sourceFile),
      postTitle: this.getPostTitle(slot),
      postStatus: this.getPostStatus(slot),
      uploadCategories: [...slot.broadcast.info[1].split(' '), slot.broadcast.name],
      broadcast: slot.broadcast,
      slot: slot,
    };
  }

  async upload(file: UploadFile) {
    const doUpload = this.checkUpload(file.sourceFile);
    if (!doUpload) {
      return;
    }

    const uploadSlot = await this.prepareUpload(
      file.targetName,
      file.postTitle,
      file.postStatus,
      file.uploadCategories
    );
    console.log('[welocal] Upload started: ' + file.sourceFile);
    // Let failures propagate: the caller must be able to tell a failed
    // upload apart from a successful one so it can keep the source file
    // for a later retry. We only record the log entry on success.
    const response = await this.doUpload(file.sourceFile, uploadSlot);
    console.log('[welocal] Upload finished: ' + file.sourceFile);
    this.logs.push({
      sourceFile: file.sourceFile,
      targetFile: file.targetName,
      postTitle: file.postTitle,
      broadcastName: file.broadcast.name,
      uploadDateTime: response.headers?.date,
      broadcastDateTime: file.slot.start.toString(),
      mediaId: uploadSlot.mediaId,
    });
    this.updateLogs();
  }

  getPostTitle(slot: TimeSlot) {
    const title = slot.broadcast.getTitle(slot);
    return title.replaceAll('&', '+');
  }

  getPostStatus(slot: TimeSlot) {
    if (slot.broadcast.info[2]?.length) {
      return 'draft';
    }
    return 'publish';
  }

  getTargetName(sourceFile: string) {
    return sourceFile.replaceAll(this.uploadFilePath, '');
  }

  checkUpload(sourceFile: string) {
    if (!fileExistsSync(sourceFile)) {
      return false;
    }
    if (this.logs.find((log) => log.sourceFile === sourceFile)) {
      console.log('Already uploaded: ' + sourceFile);
      return false;
    }
    return true;
  }

  doUpload = async (sourceFile: string, uploadSlot: UploadSlot) => {
    await this.uploadFileToUrl(sourceFile, uploadSlot.uploadUrl);
    return this.finalizeUpload(uploadSlot.mediaId);
  };

  prepareUpload = (
    targetFile: string,
    postTitle: string,
    postStatus: 'draft' | 'publish',
    uploadCategories: string[]
  ): Promise<UploadSlot> =>
    this.client.prepare({
      fileName: targetFile,
      postTitle,
      postStatus,
      categories: uploadCategories,
    });

  uploadFileToUrl = (sourceFile: string, uploadUrl: string) =>
    this.client.put(sourceFile, uploadUrl);

  /** Resolves with the finalize answer's headers, as the log wants them. */
  finalizeUpload = async (mediaId: string) => {
    console.log('[welocal] Finalize media id' + mediaId);
    const { uploadedAt } = await this.client.finalize(mediaId);
    return { headers: { date: uploadedAt } };
  };

  updateMediaStatus = (public_media_id: number) => this.client.setMediaStatus(public_media_id);

  updatePostStatus = (post_id: number) => this.client.setPostStatus(post_id);

  encodePost = (kind: string, post_id: number) => this.client.encode(kind, post_id);
}
