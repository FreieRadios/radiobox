import { configPathOf, editedFrom, loadConfig } from './config/load';
import { Pipeline } from './pipeline';
import { PlayoutPipeline } from './playout';
import { RecorderPipeline } from './recorder';
import { blyxaChecks, formatDoctor, runDoctor, systemEnv } from './doctor';
import { makeLog } from './util/log';

const log = makeLog('studiobox');

function main(): void {
  // Allow `--config path` / `--profiles path` overrides, and the `doctor`
  // subcommand.
  const argv = process.argv.slice(2);
  const getArg = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };

  const opts = { configPath: getArg('--config'), profilesPath: getArg('--profiles') };
  const file = configPathOf(opts);
  const from = editedFrom(file);
  // Which file this is, and — when it is generated — the one to edit.
  if (!argv.includes('doctor'))
    log.info(`config: ${file}${from ? ` (generated from ${from})` : ''}`);
  let cfg;
  try {
    cfg = loadConfig(opts);
  } catch (err) {
    // The health page shows this line while the service can't start.
    throw new Error(`cannot start: ${(err as Error).message}${from ? ` (edit ${from})` : ''}`);
  }

  // `studiobox doctor`: the preflight. Checks the machine against this config
  // and exits; nothing is started.
  if (argv.includes('doctor')) {
    const env = systemEnv();
    const doctorCfg = cfg;
    void blyxaChecks(doctorCfg, env).then((blyxa) => {
      const { text, code } = formatDoctor([...runDoctor(doctorCfg, env), ...blyxa]);
      console.log(text);
      process.exit(code);
    });
    return;
  }

  // `playout` skips capture/DSP entirely — file player -> local hardware only;
  // `recorder` captures into one file per airing and publishes them.
  const pipeline =
    cfg.mode === 'playout'
      ? (log.info('mode: playout (no capture/DSP)'), new PlayoutPipeline(cfg))
      : cfg.mode === 'recorder'
        ? (log.info('mode: recorder (capture -> one file per airing -> publish)'),
          new RecorderPipeline(cfg))
        : (log.info(
            `loaded config: ${cfg.channels.map((c) => `${c.label}(${c.role})`).join(', ')}`
          ),
          new Pipeline(cfg));
  pipeline.start();

  const shutdown = (sig: string) => {
    log.info(`received ${sig}, shutting down`);
    pipeline.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

try {
  main();
} catch (err) {
  log.error((err as Error).message);
  process.exit(1);
}
