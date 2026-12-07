/** Configuration types for studiobox. The YAML is parsed and normalized
 *  into these fully-resolved shapes (profiles merged into each channel). */

export type Role = 'mic' | 'music' | 'line' | 'unused';
/** `stream`: ffmpeg decodes a URL (the station's stream) instead of a card;
 *  `device` is then the URL. For the recorder role. */
export type CaptureBackend = 'alsa' | 'pulse' | 'stream';
export type OutputFormat = 'ogg-flac' | 'mp3';

export type EqType = 'highpass' | 'lowpass' | 'peaking' | 'lowshelf' | 'highshelf';

export interface EqBand {
  type: EqType;
  freq: number;
  gainDb: number;
  q: number;
}

export interface GateParams {
  enabled: boolean;
  thresholdDb: number;
  rangeDb: number; // attenuation applied when closed (negative dB)
  attackMs: number;
  holdMs: number;
  releaseMs: number;
}

export interface CompressorParams {
  enabled: boolean;
  thresholdDb: number;
  ratio: number;
  kneeDb: number;
  attackMs: number;
  releaseMs: number;
  makeupDb: number;
}

export interface DeesserParams {
  enabled: boolean;
  freq: number;
  thresholdDb: number;
  ratio: number;
}

export interface LevelerParams {
  enabled: boolean;
  targetLufs: number;
  maxGainDb: number;
  rangeDb: number;
  /** Mics: the phrase window, centred on the audio as far as the look-ahead
   *  reaches (±responseMs/2). Music: the AGC's time constant. */
  responseMs: number;
  /** Mics only: limit of the fast "rider" stage that follows a talker turning
   *  away from the mic mid-sentence (dB, 0 = off). 6 when omitted. */
  riderDb?: number;
  /** Mics only: the boost stops where the mic's noise floor (after the trim)
   *  would rise above this (dBFS). Unlimited when omitted. */
  noiseCeilingDb?: number;
}

/** Fully-resolved per-channel processing chain. */
export interface ChannelProcessing {
  /** Digital input trim (dB) applied before everything else. The setup
   *  assistant sets it so speech sits at a common reference level ahead of the
   *  gate and compressor, whatever the mic's sensitivity. Optional: 0 when
   *  omitted. */
  trimDb?: number;
  hpfHz: number;
  gate: GateParams;
  eq: EqBand[];
  deesser: DeesserParams;
  compressor: CompressorParams;
  leveler: LevelerParams;
  gainDb: number;
  /** Guest level indicator: the speech level (dBFS RMS after the trim, before
   *  gate, compressor and leveler — so it follows mouth distance, not the
   *  processed output) that counts as "passt", and how far either side of it
   *  still does. Optional: -20 dB +/- 6 dB when omitted. */
  zone?: { centerDb: number; widthDb: number };
}

export interface ChannelConfig {
  /** 1-based capture channel index; a [L,R] pair for stereo sources. */
  source: number | [number, number];
  role: Role;
  label: string;
  /** Marker colour on the page (CSS hex), e.g. the colour of the mic's cable,
   *  so a row maps to the hardware at a glance. Accepts a name (`red`/`rot`,
   *  `blue`/`blau`, …) or `#rgb`/`#rrggbb` in the YAML; the loader normalises
   *  names to hex. Always shown next to the label, never instead of it. */
  color?: string;
  profile?: string;
  processing: ChannelProcessing;
  /** Mic only: an atmosphere mic (audience, room). On air like any mic, but
   *  what it hears is never talk: it neither ducks the music nor keys the
   *  headphone return. Leave it out of `automix.members`. */
  ambience?: boolean;
  /** Music only: false keeps the source out of the Flow 8 return (a live
   *  source the room already hears directly, e.g. a DJ controller, would
   *  come back late as an echo). Default true. */
  return?: boolean;
}

export interface CaptureConfig {
  backend: CaptureBackend;
  device: string;
  sampleRate: number;
  channels: number;
  blockSize: number;
  /** Time from a sound at the mic until its samples reach studiobox, in ms
   *  (USB + the ALSA reader). Part of the air-delay measurement. Default 20. */
  latencyMs?: number;
  /** ALSA capture buffer in ms (`arecord --buffer-time`). How long studiobox
   *  may be held up (a busy machine) before samples are lost. Unset keeps
   *  arecord's default (~500 ms). Adds no latency. */
  bufferMs?: number;
  /** ALSA capture period in ms (`arecord --period-time`): how much audio
   *  arrives at once. Unset keeps arecord's default, a quarter of the buffer
   *  (~125 ms) — coarse for the meters and for the music return; 20 is good. */
  periodMs?: number;
}

/** Look-ahead of the mic processing. The audio runs this far behind its own
 *  analysis, so every automatic gain can act *before* the sound it reacts to:
 *  the gate is open on the first consonant, the leveler has the right gain on
 *  the first word, music ducks just before speech starts. The cost is delay,
 *  which the buffered design spends freely (see AirDelayConfig). */
export interface LookaheadConfig {
  /** Leveler look-ahead in seconds (0 = causal leveler, still voice-keyed).
   *  The duck plan sees this far ahead too: talk is confirmed in room time
   *  and the music goes down when it reaches the programme. */
  seconds: number;
  /** Gate look-ahead in ms: the gate opens this long before speech onset. */
  gateMs: number;
  /** Mix look-ahead in ms: automix shares and host priority move this long
   *  before the speech that triggers them. */
  mixMs: number;
}

/** Air delay: the programme leaves studiobox a fixed time behind the room.
 *  Nobody monitors studiobox's output while talking (headphones hang on the
 *  mixer), so latency is a resource: it pays for the look-ahead and is
 *  reported as the on-air clock ("Sendezeit" = wall clock + measured delay). */
export interface AirDelayConfig {
  /** Target delay D between the room and the output, in seconds (0..60).
   *  Values below the look-ahead are raised to it (nothing to buffer then). */
  seconds: number;
  /** Deviation of the measured delay from D, in seconds, beyond which the
   *  FIFO is re-centred in one step (audible; only happens after a device
   *  stall). Smaller drifts are corrected during silence. */
  toleranceSeconds: number;
}

/** Host priority: while the priority mic talks, the listed mics are turned
 *  down by `depthDb` — gently, never muted. */
export interface PriorityConfig {
  enabled: boolean;
  /** Label of the mic that has priority (the host). */
  label: string;
  /** Labels of the mics that give way. */
  attenuate: string[];
  /** Attenuation while the priority mic talks (negative dB). */
  depthDb: number;
  thresholdDb: number;
  attackMs: number;
  holdMs: number;
  releaseMs: number;
}

export interface AutomixConfig {
  enabled: boolean;
  members: string[];
  responseMs: number;
  floorDb: number;
  /** Optional host priority (see PriorityConfig). */
  priority: PriorityConfig;
}

export interface DuckConfig {
  enabled: boolean;
  targets: string[];
  /** Level of the mic bus (after the leveler) that ducks the **music return**
   *  in the headphones, which has no look-ahead. The programme ducks on
   *  confirmed talk instead (see `minSpeechMs`). */
  thresholdDb: number;
  /** Programme: talk has to go on this long (ms, in any one mic) before the
   *  music ducks — a bump, a click or a short laugh doesn't. Decided with the
   *  look-ahead, so the music is still down before the first word. 300 when
   *  omitted. */
  minSpeechMs?: number;
  musicPresentDb: number;
  depthDb: number;
  attackMs: number;
  holdMs: number;
  releaseMs: number;
}

export interface MasterConfig {
  /** Loudness of the talk on air (LUFS). The master leveler learns it from
   *  confirmed talk only; music airs at its own leveler's target relative to
   *  it (default 1 LU over), see MasterLeveler. */
  targetLufs: number;
  truePeakDb: number;
  limiterLookaheadMs: number;
  limiterReleaseMs: number;
}

export interface HarborConfig {
  enabled: boolean;
  url: string;
  format: OutputFormat;
  contentType: string;
}

export interface BackupConfig {
  enabled: boolean;
  dir: string;
  /** Length of one file in seconds. 0 (the default) writes **one continuous
   *  file per recording** — the form a session is handed out in; a positive
   *  value restores the rolling segments of an always-on safety copy. */
  segmentSeconds: number;
  /** Optional Vorbis comments written into the file. */
  station?: string;
  title?: string;
  /** Arm the recording by itself when a scheduled file (the show's opening
   *  jingle, `hasScheduled` folders) starts and nobody has armed it yet.
   *  On unless set to `false`; live mode only. */
  autoArm?: boolean;
}

/** A second version of every recording without the music, for platforms
 *  that may carry no music (podcast hosters, GEMA): the talk is recorded on
 *  its own (mics after leveler, automix and master, plus files from
 *  `musicFree` folders such as the show's own jingles), and when the
 *  recording stops the stretches where only music played are cut out and the
 *  rest is normalised and encoded to `<recording>.ohne-musik.mp3`. */
export interface MusicFreeConfig {
  enabled: boolean;
  /** Loudness of the export (LUFS integrated). */
  targetLufs: number;
  /** True-peak ceiling of the export (dBTP). */
  truePeakDb: number;
  /** MP3 bit rate of the export (kbit/s). */
  mp3Kbps: number;
  /** Music-only stretches at least this long are cut (seconds). */
  minCutSec: number;
}

/** Multitrack recording next to the processed stereo file: one FLAC holding
 *  every mic and every stereo music source (and, with `programme`, the
 *  programme), sample-aligned with the stereo recording (both are written
 *  from the same block). FLAC carries at most 8 channels. */
export interface MultitrackConfig {
  enabled: boolean;
  /** `dry`: the raw mic capture and the undecorated music, delayed to line up
   *  with the programme — the material to remix from. `processed`: each mic
   *  as it enters the mix bus (strip, leveler, automix, priority) and the
   *  music after leveling and ducking. */
  source: 'dry' | 'processed';
  /** Also write the programme as the last two channels (default false). It
   *  is the stereo file, sample for sample, so it costs two of the eight
   *  channels for nothing — off, six mics and a file player fit. */
  programme: boolean;
}

/** Direct local hardware playout: the finished program stream is sent to a
 *  locally plugged audio device (sound card / USB interface) for monitoring or
 *  to feed a transmitter/PA. Independent of the harbor stream and FLAC backup. */
export interface MonitorConfig {
  enabled: boolean;
  /** Output driver: `alsa` (via aplay) or `pulse` (PulseAudio/PipeWire via ffmpeg). */
  backend: CaptureBackend;
  /** Device name: an ALSA PCM (e.g. `hw:CARD=USB`) or a PulseAudio sink name
   *  (empty selects the default sink). */
  device: string;
  /** Channels the device is opened with. The stereo programme goes to the
   *  first two; any further ones carry silence. Default 2. */
  channels?: number;
  /** ALSA buffer length in ms (`aplay --buffer-time`). Unset keeps aplay's
   *  own default (~500 ms), which is what the playout box has always run.
   *  Behind the air delay a long buffer costs nothing (its latency is part of
   *  D) and is what keeps the output from running dry when the machine is
   *  busy: 2000 for the programme output of a live session. */
  bufferMs?: number;
  /** ALSA period in ms (`aplay --period-time`). Unset: a quarter of the buffer. */
  periodMs?: number;
  /** Time from a block being handed to the output process until it is heard,
   *  in ms: the pipe and the device buffer. Feeds the air-delay measurement;
   *  calibrate it in the rehearsal against a reference clock. */
  latencyMs?: number;
  /** Fixed level of the music return in dB (`output.return` only; -60..+12,
   *  default 0). The return arrives at the mixer leveled like the programme
   *  music, usually far hotter than the direct mics in the headphones; this
   *  pulls it down without touching the programme. */
  gainDb?: number;
}

/** The programme as a stream from studiobox itself (`/stream` on the meters
 *  port): what leaves the box, behind the air delay, as Ogg/FLAC or MP3, for
 *  a Pi at the desk or a player on the LAN. Off by default; when enabled it
 *  starts with the box and is switched live from the page. */
export interface ServeConfig {
  enabled: boolean;
  /** MP3 bitrate for browsers (default 320). */
  mp3Kbps: number;
  /** Block handed to the stream -> heard at the desk, ms: the box at the
   *  desk's jitter buffer (2000 by default), the network and its sound card.
   *  Calibration, like `output.monitor.latencyMs`; default 2600. Sendezeit
   *  uses it while the stream alone feeds the desk. */
  latencyMs: number;
}

/** Which output feeds the desk (roadmap M1c.3): the USB sound card
 *  (`monitor`), the box's own stream (`serve`), or both. */
export type OutputTarget = 'usb' | 'stream' | 'both';

export interface OutputConfig {
  harbor: HarborConfig;
  serve: ServeConfig;
  /** With both a monitor and `serve` configured: which runs at start
   *  (default `both`); switched live on the page. Ignored otherwise. */
  target?: OutputTarget;
  backup: BackupConfig;
  multitrack: MultitrackConfig;
  /** Talk-only export of every recording; see MusicFreeConfig. */
  musicFree?: MusicFreeConfig;
  monitor: MonitorConfig;
  /** Music return to the room: the music/jingle/bed mix, ducked as on air but
   *  **without the mics**, in room time (no look-ahead, no air delay). Sent
   *  to the mixer's USB playback so the room hears the music in the
   *  headphones next to the direct mics. Same shape as the monitor. */
  return: MonitorConfig;
}

/** Role tokens for the web views. With `enabled`, a connection may only send
 *  the commands of the role its token stands for (`?k=<token>` in the URL);
 *  without a token it is read-only. Off by default: every connection may do
 *  everything, as on a playout box in a trusted network. */
export interface RolesConfig {
  enabled: boolean;
  /** Fixed tokens; any left out is generated at start and printed. */
  tokens: { tech?: string; host?: string; guest?: string; stream?: string };
}

export interface MetersConfig {
  enabled: boolean;
  port: number;
  fps: number;
  roles: RolesConfig;
  /** The station's logo in the header instead of the word "studiobox":
   *  an .svg, .png, .webp or .jpg, resolved next to the config file. */
  logo?: string;
  /** What the logo says to a screen reader (default "studiobox"). */
  logoAlt?: string;
  /** Port of the box's health page (the kiosk screen, `station/bin/health.js`)
   *  on the same host; the technician's menu links it. Unset = no link. On a
   *  station box `prestart.js` sets it from HEALTH_ENABLED / HEALTH_PORT. */
  healthPort?: number;
}

/** One browsable folder exposed by the file player. The meters page shows a
 *  dropdown of these and lists only the audio files directly inside the
 *  selected one (no traversal). */
export interface FilePlayerDir {
  /** Filesystem path of the browsable directory. */
  path: string;
  /** Human-friendly name shown in the folder dropdown. */
  label: string;
  /** Whether this directory is scanned (recursively) for timestamped
   *  auto-play files. Off by default: a music library full of arbitrary
   *  filenames should never be able to preempt the program. */
  hasScheduled: boolean;
  /** Hide subfolders that contain no audio anywhere beneath them (bounded
   *  probe), so the browser only shows folders with useful contents. On by
   *  default; set `false` to list every subfolder unconditionally (e.g. on a
   *  pathological network share where the probe is too costly). */
  hideEmpty?: boolean;
  /** Emoji shown for this folder in the ⋮ menu and on the welcome tiles.
   *  The loader always fills this in (guessed from the label/path when the
   *  config omits it — see `guessDirIcon`); optional so callers constructing a
   *  dir directly, e.g. tests, don't have to. */
  icon?: string;
  /** Files from this folder carry no third-party music (the show's own
   *  jingles): they stay in the music-free export. Off by default. */
  musicFree?: boolean;
  /** This folder is the show's (its slug in blyxa, e.g. `frau-korn`): the
   *  paths of an episode's playlist are relative to it. One folder per show. */
  show?: string;
}

/** Scheduled auto-play by filename timestamp. Files named `*YYYYMMDD-HHMMSS*`
 *  in the file-player folders start playing automatically when their embedded
 *  wallclock time arrives (TypeScript port of the liquidsoap
 *  `play_by_filename.liq` repeat scheduling, minus the prefetch machinery —
 *  local files decode instantly, so there is nothing to prefetch). */
export interface AutoPlayConfig {
  enabled: boolean;
  /** How often the folders are rescanned for due/new files, in seconds. */
  scanSeconds: number;
  /** How long after its timestamp a file still auto-starts, in seconds.
   *  Covers scan-tick granularity and late daemon starts; a file older than
   *  this never auto-plays (matching the liquidsoap lead-window semantics
   *  where past targets are skipped). */
  graceSeconds: number;
}

/** Audio bed ("Bett"): a second deck that loops one file under the talk, for
 *  the host to switch on at any moment — the emergency fallback when a track
 *  fails or a pause needs filling. It is summed into the file-player source,
 *  so it is leveled and ducked with it and needs no channel of its own. */
export interface BedConfig {
  enabled: boolean;
  /** Label of the `filePlayer.dirs` entry that holds the bed; its first audio
   *  file is the bed until another one is selected. */
  dir: string;
  /** Level of the bed relative to the player's other material (dB). */
  gainDb: number;
  fadeInMs: number;
  fadeOutMs: number;
  /** Havarie: the bed switches itself on after silence (see HavarieConfig). */
  havarie: HavarieConfig;
}

/** "Havarie" (dead-air fallback): when nothing but silence comes in for
 *  `afterSeconds` — no open mic gate, no file, stream or music above
 *  `belowDb` — the bed fades in by itself and the page says "Havarie". Any
 *  sound switches it off again. On a live box only while a recording runs
 *  (the show is on), on a playout box always. Off by default. */
export interface HavarieConfig {
  enabled: boolean;
  afterSeconds: number;
  /** Peak level (dBFS) below which files, streams and music count as silent. */
  belowDb: number;
}

/** Optional local audio file player exposed on the meters page. Files from the
 *  configured `dirs` are decoded to 48 kHz stereo and routed into the music
 *  path so they share the music AGC loudness normalization and sidechain
 *  ducking. */
/** A network stream the file player can play like a file (roadmap M1c.2):
 *  another studiobox's `/stream`, or an Icecast mount. */
export interface StreamSourceConfig {
  /** Row name in the "Streams" folder. */
  label: string;
  /** http(s) URL; for a studiobox `/stream?format=flac&k=<stream token>`. */
  url: string;
  /** Jitter buffer, ms (default 2000): played this far behind the sender. */
  bufferMs: number;
  /** While the stream is gone: the bed plays (`bed`, default) or nothing. */
  fallback: 'bed' | 'silence';
  /** Start playing at boot, so a box at the desk needs no tablet. */
  autoStart: boolean;
  /** The container (ffmpeg input format): `mp3`, `ogg`, `flac` or `aac`.
   *  Unset: taken from the URL (`/stream?format=flac` → ogg, `.mp3` → mp3,
   *  …), else ffmpeg probes, which on a Pi takes several seconds. */
  format?: StreamFormatName;
}

export type StreamFormatName = 'mp3' | 'ogg' | 'flac' | 'aac';

/** Repeats from the programme (`filePlayer.repeats`): every repeat airing
 *  in blyxa's rules within `horizonHours` is scheduled like a timestamped
 *  file, playing the recording of its original airing found in `dirs` by
 *  the original's `YYYYMMDD-HHMMSS` stamp (the recorder role's names,
 *  `studiobox-<stamp>-<slug>.flac`). A timestamped file within a minute of
 *  the repeat's start is the override. Needs `blyxa` (the rules come from
 *  it, cached on disk, so this works without a network). */
export interface RepeatsConfig {
  enabled: boolean;
  /** Labels of `filePlayer.dirs` to look for recordings in (the recordings
   *  folder, the Nextcloud folder). Empty: every folder. */
  dirs: string[];
  /** How far ahead repeats are scheduled and missing recordings reported. */
  horizonHours: number;
}

export interface FilePlayerConfig {
  enabled: boolean;
  /** Browsable root directories; only audio files directly inside are exposed. */
  dirs: FilePlayerDir[];
  /** Meter/label shown for the virtual music source. */
  label: string;
  /** Whether the player is a ducking target (pulled under live speech). */
  ducked: boolean;
  /** Fade-out duration (ms) applied when the operator stops playback so the
   *  audio is ramped to silence instead of cut abruptly; also the crossfade
   *  when a file takes over from another (a scheduled one, or ▶ while one
   *  plays): the old one fades out under the new one over this time. */
  fadeOutMs: number;
  /** Jitter-buffer depth (ms) filled before playout starts. Higher values
   *  resist startup/underrun crackle on slow hardware at the cost of more
   *  start latency. */
  prebufferMs: number;
  /** Scheduled auto-play of timestamped files (see AutoPlayConfig). */
  autoPlay: AutoPlayConfig;
  /** Audio bed: a second, looping deck next to the player (see BedConfig). */
  bed: BedConfig;
  /** Network streams, listed as a folder "Streams" (see StreamSourceConfig). */
  streams: StreamSourceConfig[];
  /** Repeats from the programme: a rerun in blyxa's rules plays the
   *  recording of its original airing (see `src/repeats.ts`). Off when
   *  absent (tests build configs by hand); the loader fills it. */
  repeats?: RepeatsConfig;
  /** Music-style processing (leveler/gain) applied to the decoded audio. */
  processing: ChannelProcessing;
}

/** The connection to blyxa, the station's database: the programme (what is
 *  on now and next, from the schedule rules), listener feedback for the show
 *  on air (the comments a moderator released and its heart count), the
 *  episode guide, and the show a recording belongs to. studiobox signs in as
 *  a read-only device account and writes nothing to blyxa; moderation happens
 *  there. */
export interface BlyxaConfig {
  enabled: boolean;
  /** What the station calls its blyxa, in the views (default `blyxa`). */
  name?: string;
  /** blyxa's API, e.g. `https://blyxa.example.org` (Socket.IO on the same host). */
  url: string;
  /** The programme app the exports belong to (`/exports/<app>/…`), e.g.
   *  `radioz-programm`. Required: there is no sensible default. */
  app: string;
  username: string;
  /** From the YAML, or the `STUDIOBOX_BLYXA_PASSWORD` environment variable. */
  password: string;
  /** Fallback poll when the change socket is down, seconds (30–300). */
  pollSeconds: number;
  /** Pin a show slug for the feedback and the guide instead of reading it
   *  from the schedule and the clock — for a rehearsal outside the show's
   *  slot. Unset in a real session. The programme display is never pinned. */
  show?: string;
  /** Where the last schedule rules and episodes are kept, so a box that
   *  starts without blyxa (or without a network) still knows the programme.
   *  Default: `blyxa-cache.json` beside the state file. */
  cacheFile?: string;
}

/** Top-level operating mode.
 *  - `live` (default): the full capture -> DSP -> outputs pipeline.
 *  - `playout`: no capture, no DSP graph, no encoder/recorder — only the file
 *    player feeding the local hardware output, plus the web UI and the
 *    filename-timestamp scheduler. Built for low-memory machines (Pi) that
 *    only need scheduled playout.
 *  - `recorder`: capture (a line input or a stream), no DSP; one file per
 *    airing of the programme, an MP3 beside it, published through the
 *    `publish` queue. The classic radiobox autopilot as a studiobox role. */
export type Mode = 'live' | 'playout' | 'recorder';

/** `mode: recorder` (see `src/recorder.ts`). */
export interface RecorderConfig {
  /** Record repeats too. Default false: a rerun is a copy of a file the
   *  station already has. */
  repeats: boolean;
  /** Seconds a file begins before and ends after its airing, so a show that
   *  starts early or runs over is whole (two files overlap for that long).
   *  Default 0. */
  padSeconds: number;
  /** Without any programme (no blyxa and no cache): one file per this many
   *  minutes, named by its start. 0 records nothing then. Default 60. */
  fallbackMinutes: number;
  /** An MP3 beside every FLAC (what WeLocal gets, what a listener downloads). */
  mp3: { enabled: boolean; kbps: number };
}

export interface PublishNextcloudConfig {
  enabled: boolean;
  url: string;
  username: string;
  /** From the YAML, or `STUDIOBOX_NEXTCLOUD_PASSWORD` (an app password). */
  password: string;
  /** The folder on the server the files go to. */
  dir: string;
  /** Which file: the FLAC (default) or the MP3. */
  format: 'flac' | 'mp3';
}

export interface PublishWelocalConfig {
  enabled: boolean;
  url: string;
  /** From the YAML, or `STUDIOBOX_WELOCAL_TOKEN`. */
  token: string;
  /** The post's status after the upload. */
  status: 'publish' | 'draft';
}

/** Where recordings go once they are closed: every target on its own, with
 *  retries, through `@freieradios/publish`'s queue. Both modes with a
 *  recorder (`live`, `recorder`). */
export interface PublishConfig {
  enabled: boolean;
  /** The queue file (default `publish-queue.json` beside the state file). */
  queueFile: string;
  nextcloud: PublishNextcloudConfig;
  welocal: PublishWelocalConfig;
  /** Delete the local files once every target has them. Default false. */
  deleteAfter: boolean;
}

/** "Auto-Pegel": the mic trims follow the speakers during the show, so a
 *  session can start without the setup assistant (see `dsp/auto-trim.ts`). */
export interface AutoTrimConfig {
  enabled: boolean;
  /** Speech level every mic is trimmed to (dBFS RMS; the setup assistant's). */
  targetDb: number;
  /** Trim limits (dB). */
  minDb: number;
  maxDb: number;
  /** How fast a trim glides once it knows better (dB per second). */
  rateDbPerSec: number;
  /** Farthest two mics apart, as a delay (ms; 10 ms ≈ 3.4 m). */
  maxLagMs: number;
}

export interface StudioboxConfig {
  mode: Mode;
  capture: CaptureConfig;
  lookahead: LookaheadConfig;
  airDelay: AirDelayConfig;
  channels: ChannelConfig[];
  automix: AutomixConfig;
  /** Off when absent (tests build configs by hand); the loader turns it on. */
  autoTrim?: AutoTrimConfig;
  duck: DuckConfig;
  master: MasterConfig;
  output: OutputConfig;
  meters: MetersConfig;
  filePlayer?: FilePlayerConfig;
  blyxa: BlyxaConfig;
  /** `mode: recorder` only; the loader fills it with defaults. */
  recorder?: RecorderConfig;
  /** Off when absent (tests build configs by hand); the loader fills it. */
  publish?: PublishConfig;
  /** Where live settings (setup-assistant results, trims) are kept between
   *  restarts. Never the YAML: that stays the hand-written baseline. */
  stateFile: string;
}
