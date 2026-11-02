# radiobox

### A box of tools for community radio stations

One repository, three packages, one installer:

| Package | What it is |
| --- | --- |
| [`packages/radiobox`](packages/radiobox/README.md) | The classic library and the **autopilot**: the programme (an xlsx sheet or blyxa) as a slot grid, the stream recorder, the schedule exporter, publishing to WeLocal, Nextcloud and FTP. |
| [`packages/studiobox`](packages/studiobox/README.md) | **studiobox**, the live multichannel auto-mixer with a buffered on-air chain, recordings, streams and the web views for technician, host, guests and listeners — and its other roles: `mode: playout` (repeats and jingles on a Pi at the desk) and `mode: recorder` (the station's recorder and publisher: one file per airing, MP3, WeLocal and Nextcloud). |
| [`packages/programme`](packages/programme/README.md) | `@freieradios/programme`: the station's programme as blyxa serves it, the schedule rules and what airs when. Shared by the other two. |
| [`packages/publish`](packages/publish/README.md) | `@freieradios/publish`: Nextcloud, WeLocal and FTP clients and a persisted queue that retries every target on its own. Shared. |
| [`station/`](station/README.md) | Turns a machine into a studiobox station: systemd, studio WLAN, Icecast, Nextcloud sync, health page, kiosk, relay box. |

A station runs several boxes from this repository, each one role of
studiobox (`studio`, `playout`, `recorder`), set up by the installer. The
earlier Liquidsoap/Icecast container stack is kept under
[`contrib/liquidsoap-stack/`](contrib/liquidsoap-stack/README.md); the plan
in [`docs/analysis/architecture-2026-10-28.md`](docs/analysis/architecture-2026-10-28.md)
says why and what replaced it.

## Setup

Node.js 20+, Yarn 1 (`yarn@1.22.22`), `ffmpeg` on `PATH`.

```bash
git clone https://github.com/FreieRadios/radiobox.git
cd radiobox
yarn install            # every workspace; builds packages/programme
yarn build              # all packages
yarn test               # all Jest suites
```

Per package: `yarn workspace @freieradios/radiobox autopilot`,
`yarn workspace @freieradios/studiobox dev`, and so on — see each README.
Agents read `AGENTS.md` (root and `packages/studiobox/AGENTS.md`).
