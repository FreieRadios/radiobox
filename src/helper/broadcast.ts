import { DateTime } from 'luxon';
import { Broadcast, Schedule, TimeSlot } from '../types/types';

/*
 * One Broadcast as every source hands it out: the xlsx reader and the blyxa
 * source build theirs here, so a title reads the same whichever one the
 * programme came from.
 */
export const makeBroadcast = (
  name: string,
  info: string[],
  schedules: Schedule[],
  stationName: string
): Broadcast => {
  const broadcast: Broadcast = {
    name,
    info,
    schedules,
    getTitle: (slot?: TimeSlot, schema?: string[], glue?: string) => {
      glue = glue || ' - ';
      return titleParts(broadcast, stationName, slot, schema)
        .filter((part) => part?.length > 0)
        .join(glue);
    },
  };
  return broadcast;
};

/*
 * The parts of a title, by key: 'name', 'startEndTime', 'info_0' is the
 * default; unknown keys are taken literally, which is how a fixed word gets
 * into a title.
 */
export const titleParts = (
  broadcast: Broadcast,
  stationName: string,
  slot?: TimeSlot,
  schema?: string[]
): string[] => {
  const parts = [];
  schema = schema || ['name', 'startEndTime', 'info_0'];
  schema.forEach((schemaKey) => {
    let part = '';
    switch (schemaKey) {
      case 'name':
        part = broadcast.name;
        break;
      case 'startTime':
        part = slot?.start.toLocaleString(DateTime.TIME_24_SIMPLE);
        break;
      case 'startEndTime':
        part =
          slot?.start.toLocaleString(DateTime.TIME_24_SIMPLE) +
          '-' +
          slot?.end.toLocaleString(DateTime.TIME_24_SIMPLE);
        break;
      case 'endTime':
        part = slot?.end.toLocaleString(DateTime.TIME_24_SIMPLE);
        break;
      case 'startDate':
        part = slot?.start
          .setLocale(process.env.SCHEDULE_LOCALE)
          .toLocaleString(DateTime.DATE_SHORT);
        break;
      case 'endDate':
        part = slot?.end.setLocale(process.env.SCHEDULE_LOCALE).toLocaleString(DateTime.DATE_SHORT);
        break;
      case 'date':
        part = slot?.start.toFormat('yyyy-MM-dd');
        break;
      case 'info_0':
        part = broadcast.info[0];
        break;
      case 'info_1':
        part = broadcast.info[1];
        break;
      case 'info_2':
        part = broadcast.info[2];
        break;
      case 'station':
        part = stationName;
        break;
      default:
        part = schemaKey;
        break;
    }
    parts.push(part);
  });

  return parts;
};
