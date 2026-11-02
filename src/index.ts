import 'dotenv/config';

import BroadcastSchema from './classes/broadcast-schema';
import BroadcastSchedule from './classes/broadcast-schedule';
import BroadcastSourceBlyxa from './classes/broadcast-source-blyxa';
import ScheduleExport from './classes/schedule-export';
import BroadcastRecorder from './classes/broadcast-recorder';
import ApiConnectorNextcloud from './classes/api-connector-nextcloud';
import ApiConnectorWelocal from './classes/api-connector-welocal';
import {
  BroadcastRecorderProps,
  BroadcastSource,
  DateTimeInput,
  ScheduleExportProps,
} from './types/types';
import { getPath } from './helper/files';
import { DateTime } from 'luxon';
import { Client } from 'node-osc';
import { midnight } from './helper/date-time';

export const getNextcloud = () => {
  return new ApiConnectorNextcloud({
    baseUrl: process.env.NEXTCLOUD_WEBDAV_URL,
    username: process.env.NEXTCLOUD_WEBDAV_USER,
    password: process.env.NEXTCLOUD_WEBDAV_PASSWORD,
    targetDirectory: process.env.NEXTCLOUD_WEBDAV_DIRECTORY,
  });
};

export const getWelocal = (schedule) => {
  return new ApiConnectorWelocal({
    token: process.env.WELOCAL_API_TOKEN,
    baseUrl: process.env.WELOCAL_API_URL,
    uploadFilePath: process.env.MP3_PATH,
    logFile: 'upload-welocal',
    filePrefix: process.env.FILENAME_PREFIX,
    fileSuffix: '.mp3',
    schedule,
  });
};

export const getSchema = () => {
  return new BroadcastSchema({
    schemaFile: process.env.BROADCAST_SCHEMA_FILE,
    stationName: process.env.STATION_NAME,
  });
};

export type ScheduleSourceKind = 'xlsx' | 'blyxa';

/*
 * SCHEDULE_SOURCE decides where the programme comes from: the xlsx sheet
 * (the default and the way back) or blyxa's schedule-rules export.
 */
export const scheduleSource = (): ScheduleSourceKind => {
  const value = (process.env.SCHEDULE_SOURCE || 'xlsx').trim().toLowerCase();
  if (value !== 'xlsx' && value !== 'blyxa') {
    throw new Error(`SCHEDULE_SOURCE must be "xlsx" or "blyxa", not "${value}"`);
  }
  return value;
};

/*
 * The blyxa source from BLYXA_* in .env. The app has no default: which app
 * holds the station's programme is the station's setting.
 */
export const getBlyxaSource = () => {
  const missing = ['BLYXA_URL', 'BLYXA_USERNAME', 'BLYXA_APP'].filter(
    (name) => !process.env[name]?.trim()
  );
  if (missing.length) {
    throw new Error(`[blyxa] reading the programme from blyxa needs ${missing.join(', ')} in .env`);
  }
  return new BroadcastSourceBlyxa({
    baseUrl: process.env.BLYXA_URL,
    username: process.env.BLYXA_USERNAME,
    password: process.env.BLYXA_PASSWORD,
    app: process.env.BLYXA_APP.trim(),
    stationName: process.env.STATION_NAME,
    cacheFile: getPath(process.env.BLYXA_SCHEDULE_CACHE_FILE || 'schema/blyxa-schedule.json'),
  });
};

// The programme source SCHEDULE_SOURCE names, ready to use (blyxa is read here).
export const getSource = async (): Promise<BroadcastSource> => {
  if (scheduleSource() === 'blyxa') {
    return getBlyxaSource().load();
  }
  return getSchema();
};

export const getSchedule = (
  schema: BroadcastSource,
  dateStart: DateTimeInput,
  dateEnd: DateTimeInput
) => {
  const schedule = new BroadcastSchedule({
    dateStart,
    dateEnd,
    schema,
    repeatPadding: 1,
    locale: process.env.SCHEDULE_LOCALE,
    repeatShort: process.env.REPEAT_SHORT,
    repeatLong: process.env.REPEAT_LONG,
    strings: {
      each: process.env.SCHEDULE_INFO_EACH,
      last: process.env.SCHEDULE_INFO_LAST,
      and: process.env.SCHEDULE_INFO_AND,
      monthly: process.env.SCHEDULE_INFO_MONTHLY,
      always: process.env.SCHEDULE_INFO_ALWAYS,
      from: process.env.SCHEDULE_INFO_FROM,
      oclock: process.env.SCHEDULE_INFO_HOUR,
    },
  });
  dumpScheduleErrors(schedule);
  return schedule;
};

export const dumpScheduleErrors = (schedule: BroadcastSchedule) => {
  const errors = schedule.checkIntegrity(true);
  if (errors.length) {
    console.error('[schedule] BroadcastSchedule has errors: ');
    console.error(errors.map((error) => error.reason));
  }
};

export const getRecorder = (schedule: BroadcastSchedule) => {
  return new BroadcastRecorder({
    schedule,
    outDir: process.env.MP3_PATH,
    streamUrl: process.env.RECORDER_STREAM_URL,
    streamDevice: process.env.RECORDER_STREAM_DEVICE,
    delay: Number(process.env.RECORDER_STREAM_DELAY),
    bitrate: Number(process.env.RECORDER_BITRATE),
    filenamePrefix: process.env.FILENAME_PREFIX,
    filenameSuffix: process.env.FILENAME_SUFFIX as BroadcastRecorderProps['filenameSuffix'],
  });
};

export const getExporter = (
  schedule: BroadcastSchedule,
  mode: ScheduleExportProps['mode'],
  outDir: string,
  fileExt?: string
) => {
  return new ScheduleExport({
    schedule,
    mode,
    outDir,
    filenamePrefix: process.env.EXPORTER_FILENAME_PREFIX,
    mp3Prefix: process.env.FILENAME_PREFIX,
    mp3Suffix: fileExt || '.mp3',
    basePath: process.env.EXPORTER_BASE_PATH,
    repeatFolder: process.env.EXPORTER_REPEAT_FOLDER,
  });
};

export const fetchSchemaFromNextcloud = async () => {
  console.log(
    '[nextcloud] Fetching schema.... ' +
      process.env.NEXTCLOUD_WEBDAV_SCHEMA_FILE +
      ' from ' +
      process.env.NEXTCLOUD_WEBDAV_SCHEMA_DIRECTORY
  );
  return getNextcloud()
    .downloadFileFromNextcloud(
      process.env.NEXTCLOUD_WEBDAV_SCHEMA_DIRECTORY,
      process.env.NEXTCLOUD_WEBDAV_SCHEMA_FILE,
      getPath(process.env.BROADCAST_SCHEMA_FILE)
    )
    .then((resp) => {
      console.log('[nextcloud] Fetched schema file ' + process.env.BROADCAST_SCHEMA_FILE);
    })
    .catch((e) => {
      console.error(e);
      console.error('[nextcloud] Error fetching schema!');
    });
};

export const putSchemaToFTP = (schema: BroadcastSource, now: DateTime, week: number) => {
  const startDay = week * 7;
  const endDay = startDay + 7;
  const schedule = getSchedule(
    schema,
    now.plus({ days: startDay }).set(midnight),
    now.plus({ days: endDay }).set(midnight)
  );
  getExporter(schedule, 'welocal-json', 'json')
    .write()
    .toFTP()
    .then((response) => {
      console.log('[Export] exported to FTP');
    });
};

// Create a m3u file with repeat mp3 files for today
export const writeRepeatsPlaylist = (
  schema: BroadcastSource,
  now: DateTime,
  days: number,
  fileExt?: string
) => {
  console.log('[autopilot] Create mp3 repeats .m3u file ...');
  getExporter(
    getSchedule(
      schema,
      now.plus({ days: days }).set(midnight),
      now.plus({ days: days + 1 }).set(midnight)
    ).mergeSlots(),
    'm3u',
    'repeat',
    fileExt
  ).toM3U(true);
};

/*
 * Updates stream meta text by interval
 * Use current broadcast name and caption and sends an ocs request
 * to liquidsoap
 */
export const updateStreamMeta = (schema: BroadcastSource, interval: number, dateEnd: DateTime) => {
  const client = new Client('liquidsoap', 44444);

  let count = -1;
  const claim = process.env.META_STATION_CLAIM;
  const staticText = [...claim.split(' | '), 'dyn:Title'];
  const max = staticText.length;

  const updateInterval = setInterval(() => {
    const now = DateTime.now();

    if (now >= dateEnd) {
      clearInterval(updateInterval);
      console.log('[autopilot] Stopped OSC update stream meta.');
      return;
    }

    const nowPlaying = getSchedule(schema, now, now.plus({ hours: 1 }));
    const nowGrid = nowPlaying.getGrid();

    // An empty slot (a gap in the programme, or a repeat without a source)
    // has no broadcast; the titles then keep their last text. This loop
    // once took the whole autopilot down on such a slot.
    const nowBroadcast = nowGrid[0]?.broadcast;
    if (nowBroadcast) {
      count++;

      const nowTitle = nowBroadcast.name ?? '';
      const nowCaption = nowBroadcast.info?.[0] ?? '';

      staticText[max - 1] = nowTitle.replaceAll('-', ' ');
      staticText[max] = nowCaption.replaceAll('-', ' ');

      const useString = staticText[count];

      if (count === max) {
        count = -1;
      }

      client.send(
        {
          address: '/metadata',
          args: [
            { type: 'string', value: 'title' },
            {
              type: 'string',
              value: useString,
            },
          ],
        },
        (err) => {
          if (err) console.error(err);
        }
      );
    }
  }, interval);
};
