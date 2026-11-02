# AGENTS.md

Guidance for AI agents (Claude Code, Codex, Copilot, …) working
in this repository. Human-facing overviews live in the `README.md` files; this
file is the operational source of truth for agents. Keep it current.

## What this repo is

**radiobox** — a TypeScript toolbox for community radio stations. A single
deployment can act as a schedule manager/exporter, a recorder, an
autopilot/publisher, or (via the bundled `liquidsoap/` container) the on-air
streaming brain. Most behaviour is toggled through `.env` flags rather than code
changes; see `README.md` for the role presets.

It is a **Yarn 1 workspaces monorepo** (`packages/*`); the root is only the
workspace. `packages/radiobox` is the classic radiobox library and autopilot,
`packages/studiobox` the live multichannel auto-mixer that shares the stack
but runs as its own long-lived service, `packages/programme` the shared
programme package (blyxa client, schedule rules, now/next) and
`packages/publish` the shared publishing package (Nextcloud, WeLocal, FTP,
retry queue). studiobox also
has a low-footprint `mode: playout` (file player + web UI +
timestamp-scheduled auto-play, no capture/DSP) that replaces the liquidsoap
play-by-filename container on machines too small for the docker stack — see
`packages/studiobox/AGENTS.md`. The architecture plan (roles per box, the
retirement of the Liquidsoap stack) is `docs/analysis/architecture-2026-10-28.md`.

## Setup

- **Node.js 20+** (developed on v20.20.x). **Yarn 1.x** (`yarn@1.22.22`,
  pinned via `packageManager`). Do **not** use npm to install.
- `ffmpeg` must be on `PATH`, built with FLAC + ALSA/PulseAudio support.
- Install once at the repo root: `yarn install` (hydrates all workspaces and
  builds `packages/programme` via `postinstall`).

## Commands

Root (all workspaces):

| Task | Command |
|------|---------|
| Build | `yarn build` (`packages/programme`, radiobox, studiobox) |
| Typecheck | `yarn typecheck` |
| Tests | `yarn test` (Jest, every workspace) · coverage: `yarn test-coverage` |
| Format | `yarn format` (write) · `yarn format:check` |
| Autopilot | `yarn autopilot` (= `yarn workspace @freieradios/radiobox autopilot`) |
| Schedule parity | `yarn schedule:parity [--weeks=8] [--out=report.md]` (sheet vs. blyxa) |

`packages/radiobox` (`@freieradios/radiobox`) also has `dev`,
`dev:autopilot`, `record`, `schedule`, `sync`, `start:autopilot`; its `.env`
lives in that folder (copy from `.env.example` there), as do its data folders
(`schema/`, `mp3/`, `repeat/`, `json/`).

`packages/programme` (`@freieradios/programme`) and `packages/publish`
(`@freieradios/publish`: Nextcloud/WeLocal/FTP clients and the persisted
publish queue, every target retried on its own so WeLocal and Nextcloud run
side by side) are built by `postinstall` and `yarn build`
(`yarn build:programme` / `yarn build:publish` alone); the code imports
their `dist/`, while the root Jest config maps them to their `src`, so tests
need no build.

Target a specific workspace with `yarn workspace <name> <script>`, e.g.
`yarn workspace @freieradios/studiobox test`. See
`packages/studiobox/AGENTS.md` for studiobox-specific commands and runtime
details. CI (`.github/workflows/ci.yml`) runs typecheck, format check and
the tests on every push and pull request.

## Conventions

- **Language:** TypeScript throughout. Match the style of surrounding code.
- **Formatting:** Prettier. Run `yarn format` before finishing; don't hand-format.
- **Tests:** Jest. DSP and pure-logic changes should come with/keep unit tests
  green. Run the relevant workspace's `test` script before declaring done.
- **Commits:** Conventional Commits with a scope, e.g.
  `feat(studiobox): …`, `fix(studiobox): …`. Co-authored commits append the
  trailer `Co-Authored-By: Claude Opus 4.8 <noreply@anthropic.com>`.
  Only commit/push when the user asks; branch first if on `main`.

## Layout

```
radiobox/
├── packages/radiobox/       classic radiobox library (schema, schedule, recorder, autopilot); .env and data folders
├── packages/programme/      the programme from blyxa: device client, schedule rules, airings (shared)
├── packages/publish/        Nextcloud, WeLocal and FTP clients + the persisted publish queue (shared)
├── packages/studiobox/      live multichannel auto-mixer and playout (see its own AGENTS.md)
├── station/                 installer: a machine becomes a studiobox station (systemd, WLAN, Icecast, Nextcloud, health)
├── liquidsoap/, icecast/    the earlier on-air stack (.liq presets, mounts) — being retired, see the plan
├── docs/analysis/           dated analyses and the checks behind them (AURA comparison, parity, architecture plan)
└── docker-compose.yml       the earlier container stack (liquidsoap, icecast2, radiobox autopilot)
```

## Roles of a box

A station runs several boxes from this one repository, each a studiobox
`mode`: `live` (the studio mixer), `playout` (repeats and jingles at the
desk), `recorder` (the station's recorder and publisher, the classic
autopilot's job). The plan in `docs/analysis/architecture-2026-10-28.md`
says where this is going (installer roles, the repeat source from the
programme, retiring the Liquidsoap stack).

## Gotchas

- All roles share one root `.env`; switching behaviour usually means flipping
  flags, not editing code. Don't hardcode what belongs in `.env`.
- The programme comes from a `BroadcastSource`: the xlsx sheet
  (`BroadcastSchema`) or blyxa's exports (`BroadcastSourceBlyxa`), chosen by
  `SCHEDULE_SOURCE=xlsx|blyxa` (default `xlsx`; `BLYXA_URL`, `BLYXA_USERNAME`,
  `BLYXA_PASSWORD` and `BLYXA_APP`, which has no default). Both have to expand
  to the same grid — `yarn schedule:parity` diffs them,
  `packages/radiobox/__tests__/broadcast-source-blyxa.test.ts` pins the mapping, and
  `docs/analysis/schedule-parity-*.md` holds the dated runs. A change to how
  the sheet is read belongs in the blyxa source too. The blyxa rows are read
  with `@freieradios/programme` (`BlyxaSession`, `parseRule`), whose
  `airingsBetween` is what studiobox shows; `__tests__/programme-parity.test.ts`
  pins that `BroadcastSchedule` gives the same airings (outside clock
  changes, where radiobox counts repeat offsets in real hours and the package
  in wall-clock hours; both count wall-clock hours since 2026-11-02).
- Server-side only — this code assumes a Node environment with ffmpeg, not a
  browser.
- studiobox runs at **48 kHz** by design (loudness coefficients are calibrated
  for it) — see its AGENTS.md before touching sample-rate assumptions.
