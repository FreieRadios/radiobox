# The Liquidsoap / Icecast stack (retired)

This is the on-air stack radiobox shipped until 2026-11: a Liquidsoap
container (`liquidsoap/`, relay of a main stream, a harbor input, repeat
playout of `repeat/` by filename timestamp, MP3 and FLAC mounts), an Icecast
container (`icecast/`), the radiobox autopilot container (`Dockerfile`), and
the ffmpeg units that moved audio between a sound card and Icecast
(`../scripts/ffmpeg-*.service`).

**It is replaced by studiobox roles** (see `docs/analysis/architecture-2026-10-28.md`
and `station/README.md`): the `playout` role plays the programme's repeats
from the recordings themselves, the `recorder` role records per airing and
publishes to WeLocal and Nextcloud, and the `studio` role streams. An
Icecast is still an installer step (`station/install.sh … icecast`) where a
station wants a harbor for an external live source or a mount for tablets.

Kept here for a station that still runs it, unchanged apart from the paths
(the autopilot's `.env` and data folders live in `packages/radiobox/`):

```bash
cp packages/radiobox/.env.example packages/radiobox/.env   # and edit
docker compose -f contrib/liquidsoap-stack/docker-compose.yml up -d
```

Flags: `LIQ_*`, `INTERVAL_LIVE_*`, `ICECAST_*`, `HARBOR_*` in
`packages/radiobox/.env.example`. Nothing here is covered by tests or CI;
the history before 2026-11-02 has the last state it was run in.
