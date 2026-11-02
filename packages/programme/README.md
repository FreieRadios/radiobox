# @freieradios/programme

The station's programme as blyxa serves it, and what airs
when. Shared by the radiobox autopilot (root workspace) and studiobox, so the
transmitter's schedule and the studio's "now and next" come from one
expansion.

blyxa stores the schedule as rules (one row per Sendeplatz in the
`schedule-rules` export of the programme app, at Radio Z `radioz-programm`)
and computes nothing. This package:

- `BlyxaSession`: a read-only device login (`/auth/login`, single-use
  `/auth/refresh`) and `exportRows(app, name, params)`. Never writes. A device
  account must have two-factor sign-in off; otherwise the session reports
  `denied` with that reason.
- `parseRules(rows)`: the export's rows as `ScheduleRule`s; unreadable rows
  are skipped.
- `wallAiringsBetween(rules, fromDay, toDay)`: the airings on the wall clock,
  with the station grid's semantics (n-th and last weekday of the month,
  `overrides`, repeats `repeatOffset` hours later, adjacent hours of one show
  merged unless `noMerge`). The same expansion as blyxa's own
  `packages/shared/src/schedule.ts`, which the website's "on air now" uses.
- `airingsBetween`, `airingAt`, `nowAndNext(rules, atMs, { zone, liveOnly })`:
  the same with instants in the station's time zone (default: luxon's default
  zone). `liveOnly` leaves the repeats out — nobody is at the microphone then.

Repeat offsets count wall-clock hours: a show on Saturday at 13:00 repeated
24 hours later airs on Sunday at 13:00 also on the night the clocks change.
In autumn the repeated 02:00 hour lasts two real hours; in spring an airing of
only the skipped hour has no air time and is left out.

```bash
yarn build:programme                                # tsc (also run by postinstall)
npx jest --config jest.config.ts packages/programme  # tests, from the repo root
```

Consumers import `@freieradios/programme` (built `dist/`); Jest maps it to
`src/`, so tests need no build.
