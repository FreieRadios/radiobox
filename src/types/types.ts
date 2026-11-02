import { DateTime } from 'luxon';
import BroadcastSchedule from '../classes/broadcast-schedule';
import BroadcastRecorder from '../classes/broadcast-recorder';

export type DateTimeInput = string | DateTime;

export type BroadcastRecorderProps = {
  schedule: BroadcastSchedule;
  // skip to record all scheduled
  dateStart?: DateTimeInput;
  // skip to record all scheduled
  dateEnd?: DateTimeInput;
  streamUrl?: string;
  streamDevice?: string;
  outDir?: string;
  filenamePrefix?: string;
  filenameSuffix?: '.mp3' | '.flac' | string;
  ignoreRepeats?: boolean;
  delay?: number;
  bitrate?: number;
};

export type BroadcastRecorderEventListener = (
  outputFile: string,
  currentSlot: TimeSlot,
  startedAt: DateTime,
  seconds: number,
  parent: BroadcastRecorder
) => Promise<void> | void;
export type BroadcastRecorderEvents = {
  startup: BroadcastRecorderEventListener[];
  finished: BroadcastRecorderEventListener[];
  startRecording: BroadcastRecorderEventListener[];
};

export type BroadcastSchemaProps = {
  schemaFile: string;
  stationName?: string;
  weekdayColNames?: string[];
};

export type BroadcastArchiveProps = {
  inputFile: string;
  outDir: string;
  fallbackStrip: string;
  parserMapping: BroadcastArchiveMapping;
  skip: string[];
};

export type BroadcastArchiveRecord = {
  id: string | number;
  title: string;
  description: string;
  date: string;
  time: string;
  broadcast: string;
  category: string;
  url: string[];
  body: string[];
};

export type BroadcastArchiveMapping = {
  primaryId: string;
  url: string;
  title: string;
  description: string;
  body: string;
  date: string;
  time: string;
  broadcast: string;
  category: string;
  forename: string;
  surname: string;
};

/*
 * Where the programme comes from. `BroadcastSchema` reads the station's
 * xlsx sheet, `BroadcastSourceBlyxa` the schedule-rules export of blyxa; the
 * schedule builder takes either and does not know which.
 */
export interface BroadcastSource {
  stationName: string;
  getBroadcasts(): Broadcast[];
}

export type BroadcastScheduleProps = {
  schema: BroadcastSource;
  dateStart: DateTimeInput;
  dateEnd: DateTimeInput;
  locale?: string;
  repeatShort?: string;
  repeatLong?: string;
  repeatPadding?: number;
  strings?: {
    each: string;
    last: string;
    and: string;
    monthly: string;
    always: string;
    from: string;
    oclock: string;
  };
};

export type ScheduleExportProps = {
  schedule: BroadcastSchedule;
  mode: 'welocal-json' | 'm3u';
  outDir?: string;
  filenamePrefix?: string;
  mp3Prefix?: string;
  mp3Suffix?: string;
  basePath?: string;
  repeatFolder?: string;
};

export type AudioUploadProps = {
  baseUrl: string;
  token: string;
  uploadFilePath: string;
  filePrefix: string;
  fileSuffix?: string;
  schedule: BroadcastSchedule;
  logFile: string;
};

export type AudioUploadNextcloudProps = {
  baseUrl: string;
  targetDirectory: string;
  username: string;
  password: string;
};

export type UploadConfig = {
  headers: Record<string, string>;
};

export type UploadFile = {
  sourceFile: string;
  targetName: string;
  postTitle: string;
  postStatus: 'draft' | 'publish';
  uploadCategories: string[];
  broadcast: Broadcast;
  slot: TimeSlot;
};

export type UploadLogEntry = {
  sourceFile: string;
  targetFile: string;
  postTitle: string;
  broadcastName: string;
  uploadDateTime: string;
  broadcastDateTime: string;
  mediaId: string;
};

export type UploadSlot = {
  uploadUrl: string;
  mediaId: string;
};

export type Broadcast = {
  name: string;
  info: string[];
  getTitle: (slot?: TimeSlot, schema?: string[], glue?: string) => string;
  schedules: Schedule[];
};

export type Schedule = {
  name: string;
  info?: string;
  overrides?: boolean;
  noMerge?: boolean;
  weekday: number;
  monthsOfYear: number[];
  nthWeekdaysOfMonth: number[];
  hoursOfDay: number[];
  // The hours of a slot that runs past midnight, on the next weekday: the
  // slot began this many days earlier, and its week of the month and month
  // are that day's (blyxa's reading). The sheet never sets it.
  dayOffset?: number;
  repeatOffset: number;
  isRepeat: boolean;
  repeatAt: TimeSlot;
};

export type TimeSlot = {
  start: DateTime;
  end: DateTime;
  broadcast?: Broadcast;
  matches: Schedule[];
  wasMerged?: boolean;
  // number of slots (1h default) after merging
  duration: number;
  // slot count in duration (e.g. 1 of 2h means 'first hour of two hours')
  nOfmax: number;
  repeatFrom?: TimeSlot;
};

export type TimeGrid = TimeSlot[];

export type TimeGridError = {
  timeSlot: TimeSlot;
  reason: string;
};

export type TimeGridPlaylist = {
  filename: string;
  repeatFrom?: string;
}[];

export type TimeGridJsonWelocal = {
  day: string;
  block: string;
  start: string;
  end: string;
  short: string;
  long: string;
}[];

export type FilenamePattern = {
  mode: 'DateTime' | 'string' | 'number';
  param: string | number;
};
