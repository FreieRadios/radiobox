/*
 * The sheet's "last weekday of the month" (`D:[-1]`) and an override on the
 * fifth weekday (`D:[5], O:true`). The sheet is built here, so the test
 * needs no station data and no .env.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DateTime } from 'luxon';
import nodeXlsx from 'node-xlsx';
import BroadcastSchedule from '../src/classes/broadcast-schedule';
import BroadcastSchema from '../src/classes/broadcast-schema';

const HEADER = [
  'Broadcast Title',
  'Caption',
  'Genre',
  'Status',
  'Mon',
  'Tue',
  'Wed',
  'Thu',
  'Fri',
  'Sat',
  'Sun',
];
const row = (name: string, monday: string) => [name, '', '', '', monday, '', '', '', '', '', ''];

let schemaFile: string;
let basedir: string | undefined;

beforeAll(() => {
  basedir = process.env.RADIOBOX_BASEDIR;
  delete process.env.RADIOBOX_BASEDIR;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radiobox-sheet-'));
  schemaFile = path.join(dir, 'last-of-month.xlsx');
  fs.writeFileSync(
    schemaFile,
    nodeXlsx.build([
      {
        name: 'Programm',
        data: [
          HEADER,
          row('MyBroadcast 1', 'M:[1-12], D:[-1], H:[22]'),
          row('MyBroadcast 1b', 'M:[1-12], D:[5], H:[22], O:true'),
        ],
        options: {},
      },
    ])
  );
});

afterAll(() => {
  if (basedir !== undefined) process.env.RADIOBOX_BASEDIR = basedir;
  fs.rmSync(path.dirname(schemaFile), { recursive: true, force: true });
});

const showAt = (iso: string) => {
  const dateStart = DateTime.fromISO(iso);
  const schedule = new BroadcastSchedule({
    dateStart,
    dateEnd: dateStart.plus({ hours: 1 }),
    schema: new BroadcastSchema({ schemaFile }),
    locale: 'de',
  });
  return schedule.getGrid()[0].broadcast?.name;
};

test('the last Monday of a month with four Mondays', () => {
  // 2024-08-26 is the fourth and last Monday of August.
  expect(showAt('2024-08-26T22:00:00')).toBe('MyBroadcast 1');
});

test('the fifth Monday overrides the last one', () => {
  // 2024-09-30 is the fifth and last Monday of September.
  expect(showAt('2024-09-30T22:00:00')).toBe('MyBroadcast 1b');
});

test('an ordinary Monday has neither', () => {
  expect(showAt('2024-09-09T22:00:00')).toBeUndefined();
});
