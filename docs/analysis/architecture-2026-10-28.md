# radiobox, studiobox and blyxa — architecture review and refactoring plan (2026-10-28)

Written from the repository at `feat/schedule-source-eve` (62 uncommitted
files, the blyxa migration among them), the station installer, the blyxa
checkout (`docs/writing-a-plugin.md`, ROADMAP, the Radio Z apps) and the
notes on the two boxes in service. What the two boxes actually run was taken
from those notes and the dev `.env`; their own `.env` files were not read.

## 1. What the two halves do today

**radiobox (repository root, ~3 500 lines, 6 test suites)** is the classic
toolbox: a `BroadcastSource` (the xlsx sheet or blyxa's `schedule-rules`)
expanded by `BroadcastSchedule` into a slot grid, and an **autopilot** that
runs one 12 h cycle per start: fetch the sheet from Nextcloud, export the
programme as WeLocal JSON to FTP, send the show's name as ICY metadata to
Liquidsoap over OSC, record the station stream (or an ALSA device) with one
ffmpeg per slot, and after each slot upload the file to WeLocal and/or
Nextcloud, copy it as `repeat-<stamp>` into `repeat/` and delete it. The
bundled **Liquidsoap** container (794 lines of `.liq`) relays a main stream,
takes a harbor input, plays the `repeat/` folder by filename timestamp
(`play_by_filename.liq`) and publishes MP3/FLAC mounts to **Icecast**; two
systemd units move audio between a sound card and Icecast with ffmpeg.

**studiobox (`packages/studiobox`, ~17 500 lines, ~12 000 lines of tests)**
is the live mixer and, in `mode: playout`, the file player: capture, DSP,
automix, air delay with Sendezeit, a continuous show-aware recording (named
and tagged from blyxa), a scheduler that is already a port of
`play_by_filename.liq` (`src/schedule.ts`, cueing on Sendezeit), crossfade,
bed and Havarie, a stream player with fallback, `/stream` out, Ogg/FLAC to a
harbor, four role views, Einstellungen/Einmessen, doctor, the station
installer (systemd, studio WLAN, Icecast, one-way Nextcloud sync, health
page, kiosk, relay box), and the blyxa feed (now/next, feedback, guide).

**`packages/programme`** (new, uncommitted) is the shared piece: blyxa
session, rule parser, the grid expansion with wall-clock repeat offsets,
`nowAndNext`. Root and studiobox both use it; a parity test pins it against
`BroadcastSchedule`.

### Where they overlap

| Function | radiobox | studiobox |
| --- | --- | --- |
| Schedule expansion | `BroadcastSchedule` (repeats in absolute hours: the DST bug of 2026-10-25) | `@freieradios/programme` (wall clock, DST-correct) |
| Timestamp playout | Liquidsoap `play_by_filename.liq` (prefetch queue, today/tomorrow only) | `schedule.ts` (full dates, Sendezeit cue, preemption, crossfade, bed) |
| Recording | one ffmpeg per slot from a stream URL or ALSA, MP3/FLAC 44.1 k | continuous 24 bit FLAC + multitrack from the graph, show-aware names, MP3 derivative (`exportMusicFree`) |
| Stream out | Liquidsoap → Icecast mounts, ICY metadata via OSC | `output.serve` (`/stream` flac/mp3), `output.harbor` |
| Stream in | Liquidsoap `input.http`, harbor | `filePlayer.streams` (`StreamPlayer`, servo resampling, fallback bed) — no harbor *input* |
| Nextcloud | WebDAV PUT/GET with axios | rclone one-way sync down (installer), file browser |
| Publishing | WeLocal API, FTP, Nextcloud | none |
| Config | one `.env` for Node, Liquidsoap and Icecast | YAML template + `station.env` + `session-state.json` (UI-set values) |

Everything Liquidsoap does for Radio Z, studiobox does too, except accepting
an Icecast-source push (harbor input) and ICY titles on a public mount.

## 2. The five questions

### 2.1 Replace repeat-by-filename in Liquidsoap with studiobox playout — yes

studiobox's scheduler already is the port, it runs on the Pi 3, and it adds
what the `.liq` never had: on-air-time cueing, a web list of what is coming
(`/scheduled`), crossfade, the Havarie bed, auto-arm, a stream fallback.
What is missing for repeat duty:

1. **A repeat source that needs no timestamp files.** With blyxa's rules the
   box knows every repeat airing (`nowAndNext` marks `repeat`). A
   `RepeatSource` maps a repeat airing to the recording of its original
   airing (`studiobox-<stamp>-<slug>` is already the name) in the local
   recordings folder or the synced Nextcloud folder, and cues it on the
   airing's start. Filename timestamps stay as the manual override and as
   the way to air a pre-produced file. The page's "Geplante Sendungen" lists
   repeats with their source state, and warns hours ahead when the original
   is missing.
2. **A rules cache on disk.** `ListenerFeed` keeps the rules in memory; a box
   that boots offline has no programme. Persist the last rules (and the
   expanded airings for the coming days) next to `session-state.json`, as
   `BLYXA_SCHEDULE_CACHE_FILE` does for the root autopilot. That is the
   offline guarantee the user asks for: rules cached, recordings local,
   mapping local, nothing fetched at air time.
3. **The live/repeat switch.** At Radio Z the DCF timer switch does the
   12 h/12 h physically and the repeat box runs with
   `LIQ_LIVE_SOURCE_KIND=silence`, i.e. Liquidsoap there is a repeat-only
   player. Nothing to port; the later Sendeweiche box is the place for a
   software switch.
4. **The root grid's DST bug** stops mattering once the playout box uses the
   programme package. Until the z-radiobox is replaced, the fix in
   `BroadcastSchedule.addRepeats` (wall-clock offsets, as the package does)
   and the guard in `updateStreamMeta` still have to be deployed before
   2027-03-28.

### 2.2 Capture, recording, slicing and upload in studiobox — yes, as a role

studiobox records what passes through it, so a **recorder role** is a
capture-only pipeline (2 channels from the desk's line input or a stream,
no DSP or a passthrough strip) feeding the existing recorder, with:

- **Rotation at airing boundaries** instead of a continuous file: the blocks
  are sample-aligned, so a new ffmpeg per airing starting on the boundary
  block is gap-free. The airing and its show come from blyxa
  (`recordingShow` exists), with lead/trail seconds configurable. The
  per-show MP3 for the Mediathek is the `exportMusicFree` path with the
  cuts switched off.
- **A publish queue** (new, shared package): Nextcloud (WebDAV PUT, resumable
  retry, or `rclone copy` spawned like ffmpeg), WeLocal (the existing
  connector), FTP for the schedule export if the station still needs it.
  Persisted on disk, retried with back-off, never deleting a source before
  every target has it (the autopilot's rule, kept).
- **Einstellungen → "Aufnahme & Veröffentlichung"**: source, slicing on/off,
  targets with their last result, the queue with retry state. Credentials
  stay in `/etc/studiobox/*.env` (root-only, as the installer does for
  Nextcloud), never in the YAML; the page shows only whether a login works.
- The health page shows the queue, so a stuck upload is visible on the kiosk.

The Pi 3 can carry this: no DSP, one ffmpeg, one upload at a time at idle
priority.

### 2.3 Liquidsoap and Icecast at the two boxes — retire Liquidsoap and Docker, keep Icecast as an optional step

- **z-radiobox** (repeat playout, detached checkout e0229cd): Docker stack
  with Liquidsoap in repeat-only shape (harbor on, live source silence,
  lossless mount, 24/7 repeat branch), Icecast as the transport from
  Liquidsoap to the sound card on the same machine (`ffmpeg-playout.service`)
  and from the capture card into a mount (`ffmpeg-capture.service`), and the
  radiobox container for the autopilot (metadata, recording, repeat copies).
  The public station stream does not come from this box (the −9 dB finding
  of 2026-10-28), so the ICY metadata and the MP3 mounts serve nobody.
- **rz-studio / the playout Pi** (station installer): no Liquidsoap. Icecast
  only as the `/studiobox` mount for the Pi's relay and for tablets; since
  `output.serve` that is optional too.

So the stack buys the station one thing studiobox lacks: a harbor for an
external live source. An `apt icecast2` (already `step_icecast`) covers that
as a source push target, and studiobox plays the mount with
`filePlayer.streams` and its fallback. Hence:

- Remove `docker-compose.yml`, `Dockerfile`, `liquidsoap/`, `icecast/`,
  `scripts/ffmpeg-*.service` from the default path. Keep them under
  `contrib/liquidsoap/` for one release with a README pointing at the
  installer, then delete (history keeps them).
- The installer picks the **flavour**: `--role studio | playout | recorder |
  relay` (and `stream-server` = Icecast only). Each role is a config
  template plus the steps it needs; a box may take two roles (recorder +
  playout on the z-radiobox hardware).
- ICY titles on the box's own MP3 stream, if any station needs them, are a
  small feature in `serve.ts` (the programme is known), not a reason to keep
  Liquidsoap.

### 2.4 Dotted folders — done

`.idea/` was tracked although `.gitignore` excludes it: untracked with
`git rm --cached`, kept on disk (WebStorm uses it). `.junie/` deleted; the
Junie mention in `AGENTS.md` removed. `.claude/settings.local.json` is
untracked and stays.

### 2.5 Further issues

1. **The migration is uncommitted.** 62 files, the programme package and the
   blyxa sources among them, plus a duplicate stash. Commit before anything
   below.
2. **Two schedule expansions.** Keep `@freieradios/programme` as the one;
   turn `BroadcastSchedule` into a thin adapter for the xlsx source (or fold
   the xlsx reader into the package as a second `RuleSource`) and delete the
   duplicate grid logic once the parity test has run on a year.
3. **Lopsided monorepo.** The library is the repository root (package name
   `zapi`), studiobox a package beneath it, Jest configured with
   `--rootDir ../..`. Move the root to `packages/radiobox`, make the root a
   pure workspace, rename.
4. **Three Nextcloud code paths** (axios WebDAV, rclone, file browser). One
   `packages/publish` with a Nextcloud client used by the recorder role and
   the autopilot's successor; the installer's rclone sync stays for the
   download direction.
5. **`meters/server.ts` is 2 864 lines**, most of it the page in a template
   string (roadmap M2.1). The Einstellungen tab of 2.2 should not be added
   to that string.
6. **No CI.** One workflow: install, typecheck, test, format check.
7. **The Icecast password in history** (`363907f`): change it if it was real.
8. **`updateStreamMeta` crashes on an empty slot**; fix even if the feature
   goes, the z-radiobox runs it.
9. **Secrets in `.env` next to behaviour flags**: a station box should hold
   secrets in root-only files (the installer's pattern) and behaviour in
   the template/state file. `.env` is the Docker era.

## 3. blyxa: what it is and what it will not be

blyxa has **no plugin system, by decision** (`docs/writing-a-plugin.md`,
ROADMAP "Out of scope"): an integration is an external process with its own
account and role that reads declared exports (`GET
/exports/:app/:name`), listens on Socket.IO for change notifications (no
payloads, no replay) and writes only through declared actions (`POST
/actions/run`) with a write-scoped account or agent token; every write lands
in the journal with run, tool and intent headers. The `studiodevice` role is
read-only and the ROADMAP (§30) wants it that way for a device in a shared
room. There is no file storage for audio (`file` aspects are small images;
documents live in Nextcloud and are linked), no recording or Mediathek
entity, no scheduler and no webhooks. The radioz-technik app has no signal
path entity any more (removed 2026-08-18, routes are to be computed).

So "radiobox as a blyxa plugin providing API functionality" should be read
as: **radiobox is blyxa's device layer and its computing layer.** blyxa
holds the rules, the shows, the Ausgaben and the people; radiobox expands,
airs, records and publishes, and offers its own small read-only HTTP API per
box. Writing back is possible later through declared actions (e.g.
`ausgabeGesendet`, a recording's name and length on the Ausgabe) from a
server-side box with a write-scoped account; not from a shared-room device.

A **micro-blyxa** is not needed: the public programme pages (on-air bar,
day pages, show pages) are already the `radioz-web` site on blyxa, computed
by the same expansion; a box's screens come from the box's API.

## 4. Target architecture

```
                        blyxa (central: rules, Sendungen, Ausgaben, people, feedback)
                                 ▲ exports / socket          ▲ actions (write-scoped, server-side only)
                                 │                            │
   Nextcloud (audio in/out) ◄──rclone/WebDAV──┐              │
                                              │              │
   ┌──────────────┐  ┌──────────────┐  ┌──────┴───────┐  ┌───┴──────────┐
   │ studio box   │  │ playout box  │  │ recorder box │  │ (later)      │
   │ role: studio │  │ role: playout│  │ role: recorder│ │ Sendeweiche  │
   │ mics→DSP→air │  │ repeats,     │  │ line/stream → │ │ M4, bypass   │
   │ rec, stream  │  │ jingles, bed │  │ per-airing    │ │ relay        │
   └──────┬───────┘  └──────┬───────┘  └──────┬────────┘ └──────────────┘
          └── every box: studiobox binary · web UI (roles) · health :4446 ·
              /api (read-only JSON) · rules cache on disk · doctor · installer
```

One binary, one installer, roles as presets. Shared between the roles:
the blyxa feed with a disk cache, the Nextcloud sync, the publish queue, the
UI shell, health, doctor. What differs is the pipeline (`pipeline.ts`,
`playout.ts`, a new `recorder.ts`) and the Einstellungen tabs shown.

**Offline rule:** a box must start and air with no network: rules and the
coming days' airings cached on disk, recordings and repeat sources local
(Nextcloud sync is a copy, not a mount), uploads queued, the clock from NTP
with the RTC as fallback (doctor already checks NTP).

## 5. Plan, in order

| # | Step | Where | Done when |
| --- | --- | --- | --- |
| 0 | Commit the blyxa migration; drop the duplicate stash | branch `feat/schedule-source-eve` | `main` builds and tests green with the programme package |
| 1 | Fix the root DST repeat offset and the metadata guard; deploy to z-radiobox | `broadcast-schedule.ts`, `index.ts` | parity test with a clock change passes; box restarted on the fix |
| 2 | Monorepo symmetry: root → `packages/radiobox`, rename `zapi`, plain Jest config, CI workflow | root, `jest.config.ts`, `.github/workflows` | `yarn test` at root runs every workspace; CI green |
| 3 | `packages/publish`: Nextcloud, WeLocal, FTP clients + a persisted retry queue, extracted from the root classes with tests | new package | root autopilot uses it with no behaviour change |
| 4 | Rules cache on disk in studiobox; airings precomputed for N days; `pending` only on a first-ever start | `listeners/feed.ts`, `setup/state.ts` | a box booted without network shows now/next and arms repeats |
| 5 | Recorder role: capture-only pipeline, rotation per airing, MP3 derivative, publish queue, Einstellungen tab, health | `src/recorder.ts`, `meters/`, `station/` | replaces the autopilot on the z-radiobox hardware for a week with no lost show |
| 6 | Repeat source from airings (originals by slug + start), timestamp files as override, warnings for missing originals | `schedule.ts`, `audio/file-dirs.ts` | repeats of a week air from local recordings with Liquidsoap off |
| 7 | Installer flavours `--role …`, per-role templates; move Docker/Liquidsoap/Icecast to `contrib/`, Icecast stays a step | `station/` | a blank Pi becomes a playout or recorder box with one command |
| 8 | Per-box read-only `/api` (programme, airings, recordings, status) and a fleet page reading every box's `/health.json` | `meters/server.ts` (after M2.1) | the station sees all boxes on one screen |
| 9 | Later: blyxa write-back through declared actions from the recorder box; harbor input natively; Sendeweiche/M4 | — | station decision first |

Steps 0–2 are a few days and unblock the rest; 3–6 are the substance (two
to three weeks of focused work with tests); 7 and 8 are what makes the
result usable by others. The page refactoring (roadmap M2.1) belongs before
step 5's UI, not after.

## 6. Open points for the station

- The sheet's duplicate rows per show have no counterpart in blyxa
  (`schedule-parity-2026-10-09.md`); the switch of the transmitter's
  schedule waits on that decision.
- Whether the WeLocal JSON export to FTP is still consumed.
- Whether the public stream should ever come from a box again (then ICY
  titles and a 24/7 stream role matter; today it is the station's stream
  PC).
- Who holds a write-scoped blyxa account for a server-side box.

## 7. Status (2026-11-02)

Steps 0 to 8 are done on `feat/schedule-source-eve` (one commit each):

- 0 — the blyxa migration committed; the `.idea`/`.junie` cleanup.
- 1 — repeats count wall-clock hours; the metadata loop survives an empty
  slot; the root tests run without station data. **Still to deploy on the
  z-radiobox** (or retire that box, see 7) before 2027-03-28.
- 2 — `packages/radiobox`, the root a plain workspace, CI workflow.
- 3 — `@freieradios/publish`: Nextcloud, WeLocal, FTP, the retry queue;
  the radiobox connectors delegate to it. WeLocal stays a target beside
  Nextcloud (the station still consumes it).
- 4 — the rules and episodes cached on disk (`blyxa.cacheFile`).
- 5 — `mode: recorder` with the MP3 and the publish queue; the live mixer
  publishes its stereo file too; "Veröffentlichung" on Einstellungen.
- 6 — `filePlayer.repeats`: the programme's repeats from the recordings,
  timestamp files as the override, missing ones reported.
- 7 — the installer's `ROLE` (studio | playout | recorder), the `publish`
  step, `RECORDER_INPUT`, `REPEATS_ENABLED`; the Liquidsoap/Icecast/Docker
  stack and the old scripts under `contrib/`.
- 8 is open: the per-box read-only `/api` and the fleet page, after the
  page refactoring (roadmap M2.1). Also open: step 9 (write-back to blyxa
  through declared actions, a native harbor input, the Sendeweiche).

Not yet run on hardware: the recorder role against a real line input or
stream, the playout role's repeats on the Pi, the installer's new steps on
a blank machine. The tests cover the pipelines with fake captures and
recorders, the queue with fake targets, and every example config.
