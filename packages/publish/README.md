# @freieradios/publish

Publishing a station's recordings, shared by the radiobox autopilot and the
studiobox boxes.

- `NextcloudClient` — WebDAV: `upload(localPath, dir)`, `download`, `exists`;
  a missing folder is created. Streams the file (a multi-hour FLAC never
  sits in memory).
- `WelocalClient` — the WeLocal CMMS: `prepare` → `put` → `finalize`, or
  `upload(localPath, post)` for all three; `setMediaStatus`, `setPostStatus`,
  `encode`.
- `FtpClient` — one file to an FTP(S) server.
- `PublishQueue` — a persisted list of files, each to one or more targets.
  Every target is tried on its own and retried with back-off (1, 5, 15 min,
  then hourly) until it succeeds, so WeLocal and Nextcloud run side by side
  and one failing never holds back the other; `afterDone` (copy the repeat,
  delete the source) runs once every target has the file; a file that
  vanished is marked `lost` and stays visible. `JsonFileStore` keeps the
  list across restarts (written whole, renamed into place).
- Errors are `PublishError`s with a `kind`: `offline` (no answer),
  `refused` (401/403: fix the credentials), `failed` (worth a retry).

All HTTP goes through an injectable `fetch`, so the tests run without a
server.
