/*
 * The recorder's side of a slot without ffmpeg: the file it names and the
 * arguments it hands to ffmpeg for a stream URL and for an ALSA device. The
 * old version of this test recorded a real stream for two minutes at 12:34
 * and asserted nothing.
 */
import { DateTime } from 'luxon';
import BroadcastSchedule from '../src/classes/broadcast-schedule';
import BroadcastRecorder from '../src/classes/broadcast-recorder';
import BroadcastSourceBlyxa from '../src/classes/broadcast-source-blyxa';
import { getFilename } from '../src/helper/files';

const ZONE = 'Europe/Berlin';

const rule = (name: string, weekday: number, startHour: number, durationHours: number) => ({
  id: `rule-${name}`,
  name,
  slug: name.toLowerCase(),
  caption: 'Eine Stunde Musik',
  info: null,
  weekday,
  startHour,
  durationHours,
  weeksOfMonth: '1-5',
  monthsOfYear: '1-12',
  repeatOffset: null,
  overrides: false,
  noMerge: false,
});

const scheduleFor = async (iso: string, hours: number) => {
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  const source = await new BroadcastSourceBlyxa({
    app: 'station',
    stationName: 'Testradio',
    connector: {
      exportRows: async (name) => (name === 'schedule-rules' ? [rule('Abendmusik', 1, 20, 2)] : []),
    },
  }).load();
  log.mockRestore();
  const dateStart = DateTime.fromISO(iso, { zone: ZONE });
  return new BroadcastSchedule({
    schema: source,
    dateStart,
    dateEnd: dateStart.plus({ hours }),
    repeatPadding: 1,
    locale: 'de',
  });
};

describe('BroadcastRecorder', () => {
  let basedir: string | undefined;
  beforeAll(() => {
    basedir = process.env.RADIOBOX_BASEDIR;
    delete process.env.RADIOBOX_BASEDIR;
  });
  afterAll(() => {
    if (basedir !== undefined) process.env.RADIOBOX_BASEDIR = basedir;
  });

  test('names the file after the slot and merges the hours of one show', async () => {
    // Monday 2026-11-02, 20:00 for two hours.
    const schedule = await scheduleFor('2026-11-02T19:00:00', 4);
    const recorder = new BroadcastRecorder({
      schedule,
      outDir: 'mp3/',
      streamUrl: 'http://stream.example.net/live',
      filenamePrefix: 'station-stream',
      filenameSuffix: '.mp3',
    });
    const slot = recorder.schedule.findByDateStart(
      DateTime.fromISO('2026-11-02T20:30:00', { zone: ZONE })
    );
    expect(slot).toBeDefined();
    expect(slot.end.diff(slot.start, 'hours').hours).toBe(2);
    expect(
      getFilename(recorder.outDir, recorder.filenamePrefix, slot, recorder.filenameSuffix)
    ).toBe('mp3/station-stream-20261102-200000-Abendmusik.mp3');
  });

  test('ffmpeg arguments for a stream URL and for a sound card', async () => {
    const schedule = await scheduleFor('2026-11-02T19:00:00', 4);
    const fromUrl = new BroadcastRecorder({
      schedule,
      streamUrl: 'http://stream.example.net/live',
      filenamePrefix: 'station-stream',
      filenameSuffix: '.mp3',
      delay: 5,
      bitrate: 192,
    });
    const args = {
      delay: 5,
      seconds: 7200,
      title: 'Abendmusik - 20:00-22:00 - Eine Stunde Musik',
      album: 'Eine Stunde Musik 2026-11-02',
      genre: '',
      date: '2026-11-02',
      artist: 'Testradio',
      targetFile: 'mp3/station-stream-20261102-200000-Abendmusik.mp3',
      partSuffix: '-part.mp3',
    };
    const url = fromUrl.getUrlArgs(args);
    expect(url.slice(0, 6)).toEqual([
      '-i',
      'http://stream.example.net/live',
      '-ss',
      '5',
      '-t',
      '7200',
    ]);
    expect(url).toContain('192k');
    expect(url).toContain('title=Abendmusik - 20:00-22:00 - Eine Stunde Musik');
    expect(url[url.length - 1]).toBe('mp3/station-stream-20261102-200000-Abendmusik.mp3-part.mp3');

    const fromCard = new BroadcastRecorder({
      schedule,
      streamDevice: 'plughw:CARD=UGM96,DEV=0',
      filenamePrefix: 'station-line',
      filenameSuffix: '.flac',
    });
    const card = fromCard.getDeviceArgs(args);
    expect(card.slice(0, 4)).toEqual(['-f', 'alsa', '-i', 'plughw:CARD=UGM96,DEV=0']);
    expect(card).toContain('flac');
  });
});
