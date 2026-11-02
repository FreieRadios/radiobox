import { DateTime } from 'luxon';
import { DateTimeInput } from '../types/types';

export const toDateTime = (arg: DateTimeInput, round?: boolean): DateTime => {
  const dateTime = typeof arg === 'string' ? DateTime.fromISO(arg) : arg;
  if (round) {
    return dateTime.minus({ minutes: dateTime.minute }).minus({ seconds: dateTime.second });
  }
  return dateTime;
};

export const midnight = {
  hour: 0,
  minute: 0,
  second: 0,
  millisecond: 0,
};

export const getDateStartEnd = (startDay: string, startTime: string, hours: number) => {
  const dataStartString = [startDay, 'T', startTime].join('');
  const dateStart = DateTime.fromISO(dataStartString);
  const dateEnd = dateStart.plus({
    hours,
  });
  return { dateStart, dateEnd };
};

/*
 * A time `hours` wall-clock hours after `start`, the way the programme
 * package (and blyxa's website) count a repeat offset: 24 hours later is the
 * same time of day, also on the night the clocks change. In autumn that is
 * the first of the two 02:00 hours; an hour the clocks skip in spring has
 * no air time, so the result is null then.
 */
export const plusWallClockHours = (start: DateTime, hours: number): DateTime | null => {
  const total = start.hour + hours;
  const days = Math.floor(total / 24);
  const hour = ((total % 24) + 24) % 24;
  const target = start.plus({ days }).set({ hour });
  return target.hour === hour ? target : null;
};
