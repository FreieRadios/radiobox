/*
 * Every shipped example config loads: the generic one, the Flow 8 session
 * preset, and the role presets the station installer starts from. The
 * secrets they leave empty come from the environment here.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { loadConfig } from '../../src/config/load';

const dir = path.resolve(__dirname, '../../config');
const examples = fs.readdirSync(dir).filter((f) => f.endsWith('.example.yaml'));

const SECRETS = {
  STUDIOBOX_BLYXA_PASSWORD: 'blyxa-pw',
  STUDIOBOX_NEXTCLOUD_PASSWORD: 'nc-pw',
  STUDIOBOX_WELOCAL_TOKEN: 'wl-token',
};
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(SECRETS)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const k of Object.keys(SECRETS)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('the example configs load', () => {
  it.each(examples)('%s', (file) => {
    const cfg = loadConfig({ configPath: path.join(dir, file) });
    expect(['live', 'playout', 'recorder']).toContain(cfg.mode);
    expect(cfg.blyxa.cacheFile).toMatch(/blyxa-cache\.json$/);
  });

  it('the recorder preset records the station and publishes to both targets', () => {
    const cfg = loadConfig({ configPath: path.join(dir, 'studiobox.recorder.example.yaml') });
    expect(cfg.mode).toBe('recorder');
    expect(cfg.recorder).toMatchObject({ repeats: false, mp3: { enabled: true, kbps: 192 } });
    expect(cfg.publish).toMatchObject({
      enabled: true,
      nextcloud: { enabled: true, password: 'nc-pw', format: 'flac' },
      welocal: { enabled: true, token: 'wl-token', status: 'publish' },
    });
    expect(cfg.publish!.queueFile).toMatch(/publish-queue\.json$/);
  });

  it('the playout preset plays the programme repeats from the Nextcloud folder', () => {
    const cfg = loadConfig({ configPath: path.join(dir, 'studiobox.playout.example.yaml') });
    expect(cfg.mode).toBe('playout');
    expect(cfg.filePlayer!.repeats).toEqual({
      enabled: true,
      dirs: ['Nextcloud'],
      horizonHours: 36,
    });
    expect(cfg.filePlayer!.bed.havarie.enabled).toBe(true);
  });
});
