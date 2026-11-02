import 'dotenv/config';
import * as fs from 'node:fs';
import { DateTime, Settings } from 'luxon';
import BroadcastSchedule from '../classes/broadcast-schedule';
import { getBlyxaSource, getSchema } from '../index';
import { diffGrids, textsByShow } from '../helper/schedule-diff';
import { BroadcastSource } from '../types/types';

/*
 * Parity report: the sheet against blyxa, expanded over the coming weeks and
 * compared slot by slot. The switch to SCHEDULE_SOURCE=blyxa happens at zero
 * schedule differences.
 *
 *   yarn schedule:parity [--weeks=8] [--from=YYYY-MM-DD] [--out=report.md]
 *
 * Reads BROADCAST_SCHEMA_FILE and BLYXA_* from .env. Exit code 1 while the
 * schedules differ; text differences (caption, genre tags, draft marker) are
 * listed but do not fail the run.
 */

const args = process.argv.slice(2);
const option = (name: string, fallback: string | null) => {
  const found = args.find((arg) => arg.startsWith(`--${name}=`));
  return found ? found.slice(name.length + 3) : fallback;
};

Settings.defaultZone = process.env.SCHEDULE_ZONE || 'Europe/Berlin';

const weeks = Number(option('weeks', '8'));
const fromArg = option('from', null);
const out = option('out', null);

// From the coming Monday, so the weeks line up with the station's week.
const dateStart = fromArg
  ? DateTime.fromISO(fromArg).startOf('day')
  : DateTime.now().startOf('week').plus({ weeks: 1 });
const dateEnd = dateStart.plus({ weeks });

const build = (source: BroadcastSource) =>
  new BroadcastSchedule({ schema: source, dateStart, dateEnd, repeatPadding: 1 });

const normName = (name: string) => name.normalize('NFC').replace(/\s+/g, ' ').trim();

const names = (source: BroadcastSource) =>
  new Set(source.getBroadcasts().map((b) => normName(b.name)));

// How many slot rules a show has — a show on one side only with none is a
// row without cells, one with some runs in weeks the report does not cover.
const ruleCounts = (source: BroadcastSource) =>
  new Map(source.getBroadcasts().map((b) => [normName(b.name), b.schedules.length]));

const main = async () => {
  const xlsx = getSchema();
  const blyxa = await getBlyxaSource().load();

  const xlsxSchedule = build(xlsx);
  const blyxaSchedule = build(blyxa);
  const diff = diffGrids(xlsxSchedule.getGrid(), blyxaSchedule.getGrid());
  const texts = textsByShow(xlsxSchedule.getGrid(), blyxaSchedule.getGrid());

  const xlsxNames = names(xlsx);
  const blyxaNames = names(blyxa);
  const onlyXlsx = [...xlsxNames].filter((n) => !blyxaNames.has(n)).sort();
  const onlyBlyxa = [...blyxaNames].filter((n) => !xlsxNames.has(n)).sort();

  const integrity = (schedule: BroadcastSchedule) => {
    const errors = schedule.checkIntegrity(false);
    return {
      empty: errors.filter((e) => e.reason.startsWith('No broadcasting')).length,
      multiple: errors.filter((e) => e.reason.startsWith('Multiple')).length,
    };
  };
  const xlsxIntegrity = integrity(xlsxSchedule);
  const blyxaIntegrity = integrity(blyxaSchedule);

  const lines: string[] = [];
  lines.push(`# Schedule parity: ${process.env.BROADCAST_SCHEMA_FILE} vs. blyxa (${blyxa.app})`);
  lines.push('');
  lines.push(
    `${dateStart.toFormat('yyyy-MM-dd')} to ${dateEnd.toFormat('yyyy-MM-dd')} (${weeks} weeks, ${diff.slots} hourly slots), ` +
      `blyxa programme of ${blyxa.fetchedAt}${blyxa.fromCache ? ' (cached copy)' : ''}, ` +
      `report of ${DateTime.now().toFormat('yyyy-MM-dd HH:mm')}.`
  );
  lines.push('');
  lines.push('| | xlsx | blyxa |');
  lines.push('|---|---|---|');
  lines.push(`| broadcasts | ${xlsxNames.size} | ${blyxaNames.size} |`);
  lines.push(`| slots without a broadcast | ${xlsxIntegrity.empty} | ${blyxaIntegrity.empty} |`);
  lines.push(
    `| slots with several matches | ${xlsxIntegrity.multiple} | ${blyxaIntegrity.multiple} |`
  );
  lines.push('');
  lines.push(`**Schedule differences: ${diff.schedule.length}** (who airs when, repeats, matches)`);
  lines.push(`Text differences: ${texts.length} shows (caption, genre tags, draft marker)`);
  lines.push('');

  if (onlyXlsx.length || onlyBlyxa.length) {
    lines.push('## Broadcasts on one side only');
    lines.push('');
    const xlsxRules = ruleCounts(xlsx);
    const blyxaRules = ruleCounts(blyxa);
    const withRules = (n: number) => (n ? `${n} slot rule${n === 1 ? '' : 's'}` : 'no slot rules');
    onlyXlsx.forEach((n) => lines.push(`- only in xlsx: ${n} (${withRules(xlsxRules.get(n))})`));
    onlyBlyxa.forEach((n) => lines.push(`- only in blyxa: ${n} (${withRules(blyxaRules.get(n))})`));
    lines.push('');
  }

  if (diff.schedule.length) {
    lines.push('## Schedule differences');
    lines.push('');
    lines.push('| slot | xlsx | blyxa |');
    lines.push('|---|---|---|');
    const shown = diff.schedule.slice(0, 400);
    shown.forEach((d) =>
      lines.push(
        `| ${DateTime.fromISO(d.start).toFormat('ccc yyyy-MM-dd HH:mm')} | ${d.left} | ${d.right} |`
      )
    );
    if (diff.schedule.length > shown.length) {
      lines.push(`| … | ${diff.schedule.length - shown.length} more | |`);
    }
    lines.push('');
  }

  if (texts.length) {
    lines.push('## Text differences (one line per show)');
    lines.push('');
    lines.push('| show | xlsx | blyxa |');
    lines.push('|---|---|---|');
    texts.forEach((t) => lines.push(`| ${t.name} | ${t.left} | ${t.right} |`));
    lines.push('');
  }

  const report = lines.join('\n');
  if (out) {
    fs.writeFileSync(out, report + '\n');
    console.log(`[parity] report written to ${out}`);
    console.log(
      `[parity] ${diff.schedule.length} schedule differences, ${texts.length} shows with text differences`
    );
  } else {
    console.log(report);
  }
  process.exitCode = diff.schedule.length ? 1 : 0;
};

main().catch((e) => {
  console.error(e);
  process.exitCode = 2;
});
