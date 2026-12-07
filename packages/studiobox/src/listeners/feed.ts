import * as fs from 'node:fs';
import * as path from 'node:path';
import { io } from 'socket.io-client';
import {
  Airing,
  BlyxaError,
  BlyxaSession,
  FetchLike,
  ScheduleRule,
  airingsBetween,
  nowAndNext,
  parseRules,
} from '@freieradios/programme';
import { BlyxaConfig } from '../config/schema';
import { Log } from '../util/log';
import { EpisodeGuide, EpisodeRow, buildGuide, parseEpisodes, pickEpisode } from './episode';
import { PlaylistFiles, checkTracks, parseTracks } from './playlist';
import {
  ProgrammeStatus,
  liveAt,
  nextBoundary,
  programmeOf,
  recordingShowAt,
  toProgrammeAiring,
} from './programme';

/**
 * studiobox's connection to blyxa: listener feedback for the show on air,
 * the episode guide, and the programme (now and next).
 *
 * Listeners send comments and hearts to a show on blyxa's public page; a
 * comment waits there until somebody who is not at the microphone releases
 * it. studiobox reads what was released and how many hearts came in, for the
 * show its own clock says is on air, from the start of that slot on — so the
 * screen starts empty at every broadcast. It signs in as a read-only device
 * and writes nothing to blyxa.
 *
 * Alongside, the episode on air and its conversation guide (opening and
 * closing, topics, must-ask questions — see `episode.ts`) and its playlist
 * (`playlist.ts`: each track checked against the show's folder on this box,
 * again every 30 s), for the host. It is fetched when the show changes, when
 * blyxa announces an edit, and every few minutes; a blyxa without those
 * exports costs the feedback nothing.
 *
 * The programme — what is on now and what comes next, repeats included — is
 * expanded from the same schedule rules (`programme.ts`) and pushed to every
 * page, not only the operators'; it is recomputed at the next airing boundary
 * and at least every 30 s, and sent only when it changed.
 *
 * blyxa announces changes over Socket.IO (`element:changed`,
 * `relation:changed`, notifications without data); each one triggers a
 * debounced refetch of the small exports. A slow poll covers a socket that is
 * down.
 *
 * The last schedule rules and episodes are kept in a cache file
 * (`blyxa.cacheFile`), so a box that starts without blyxa — or without any
 * network — still knows the programme: now and next, the show a recording
 * belongs to, and the repeats it has to play. The programme is then
 * `offline` with the cache's `rulesAt` until blyxa answers. The guides and
 * playlists of those episodes are kept too, so the host still has the
 * playlist of a show prepared while the network was there.
 */

export interface ListenerComment {
  id: string;
  text: string;
  receivedAtMs: number;
}

export interface ListenerShow {
  slug: string;
  name: string;
  /** The slot on air; null for a pinned show the plan has not on air now. */
  startMs: number | null;
  endMs: number | null;
}

/** `nologin`: no password configured, the box runs on its cache and never
 *  signs in (the desk stays quiet about it; the health page says so). */
export type ListenerState = 'connecting' | 'ok' | 'offline' | 'denied' | 'nologin';

/** `none`: blyxa has no episode for the show on air. `unavailable`: blyxa could
 *  not say (the exports are missing, or it is away) — `episode` is then the
 *  last one it served for this broadcast, if any. */
export type GuideState = 'pending' | 'ok' | 'none' | 'unavailable';

/** What the operators' page gets (pushed on change, and on connect). */
export interface ListenerStatus {
  /** What the station calls its blyxa; the page says that. */
  name: string;
  /** The show on air, or null when the plan has nothing now. */
  show: ListenerShow | null;
  /** The show was pinned in the config rather than read from the plan. */
  pinned: boolean;
  hearts: number;
  /** Released comments, newest first. */
  comments: ListenerComment[];
  /** The episode on air and its conversation guide. */
  episode: EpisodeGuide | null;
  guide: GuideState;
  /** `offline`/`denied`: what is shown is the last thing blyxa said (if any). */
  state: ListenerState;
  /** When blyxa last answered, ms. */
  updatedMs: number | null;
}

/** The guide of a show picked on a page (`guideOfShow`), which need not be the
 *  one on air: its airing on now or next (`startMs`/`endMs` null without
 *  one within a day and a half), its episode and the guide's state. */
export interface ShowGuide {
  show: ListenerShow;
  episode: EpisodeGuide | null;
  guide: GuideState;
}

/** The part of a socket.io client this uses. */
export interface SocketLike {
  on(event: string, fn: (...args: never[]) => void): unknown;
  connect(): unknown;
  disconnect(): unknown;
  readonly active: boolean;
}

export type SocketFactory = (url: string, auth: (cb: (data: object) => void) => void) => SocketLike;

const defaultSocket: SocketFactory = (url, auth) =>
  io(url, { auth, reconnectionDelayMax: 30_000 }) as unknown as SocketLike;

/** What is on air at a moment, for the recorder role: the airing (live
 *  only, unless repeats are wanted), the next one, its episode, and whether
 *  there is a programme at all. */
export interface OnAir {
  now: Airing | null;
  next: Airing | null;
  episode: { id: string; title: string } | null;
  hasRules: boolean;
}

/** The show a recording belongs to (see `ListenerFeed.recordingShow`). */
export interface RecordingShow {
  airing: Airing;
  /** Its episode in blyxa, when there is one. */
  episode: { id: string; title: string } | null;
}

export interface ListenerFeedOptions {
  cfg: BlyxaConfig;
  /** Sendezeit: the clock the schedule is read on. */
  clock: () => number;
  onChange: (status: ListenerStatus) => void;
  /** The programme changed (pushed to every page). */
  onProgramme?: (status: ProgrammeStatus) => void;
  log: Log;
  fetch?: FetchLike;
  /** null: no socket, poll only. */
  socket?: SocketFactory | null;
  /** The folders playlists are checked against; without, every track with
   *  a file reads `nofolder`. */
  files?: PlaylistFiles | null;
}

/** An episode's guide exports as blyxa served them (what the cache keeps). */
interface GuideDocs {
  topics: unknown;
  questions: unknown;
  tracks: unknown;
}

/** Collapse a burst of change events (a release is several writes). */
const DEBOUNCE_MS = 1_000;
/** How often the clock is compared with the plan. */
const SLOT_CHECK_MS = 5_000;
/** The programme is recomputed at least this often (and at its boundaries). */
const PROGRAMME_CHECK_MS = 30_000;
/** Schedule rules are refetched this often… */
const RULES_MAX_AGE_MS = 5 * 60_000;
/** …and after a change event, if older than this. */
const RULES_MIN_AGE_MS = 30_000;
/** The guide is refetched this often… */
const GUIDE_MAX_AGE_MS = 5 * 60_000;
/** …and after a change event that may concern it, if older than this (hearts
 *  arrive as edits too, and must not refetch the guide one by one). */
const GUIDE_MIN_AGE_MS = 10_000;
/** A picked show's guide is fetched again after this (or after an edit). */
const PICKED_MAX_AGE_MS = 15_000;
/** How far ahead a picked show's airing is looked for. */
const PICKED_HORIZON_MS = 36 * 3_600_000;
/** Back-off when blyxa refuses the socket handshake. */
const SOCKET_RETRY_MS = [5_000, 15_000, 60_000];

/** Pick this show's rows out of the two exports. */
export function selectFeedback(
  slug: string,
  comments: unknown,
  hearts: unknown
): { comments: ListenerComment[]; hearts: number } {
  const rows = (d: unknown): Record<string, unknown>[] => {
    const r = (d as { rows?: unknown } | null)?.rows;
    return Array.isArray(r) ? (r as Record<string, unknown>[]) : [];
  };
  const list = rows(comments)
    .filter((r) => r.slug === slug && typeof r.text === 'string')
    .map((r) => ({
      id: String(r.id ?? ''),
      text: String(r.text),
      receivedAtMs: Date.parse(String(r.receivedAt ?? '')),
    }))
    .map((c) => ({ ...c, receivedAtMs: Number.isFinite(c.receivedAtMs) ? c.receivedAtMs : 0 }))
    .sort((a, b) => b.receivedAtMs - a.receivedAtMs);
  const h = rows(hearts).find((r) => r.slug === slug);
  const n = Number(h?.hearts ?? 0);
  return { comments: list, hearts: Number.isFinite(n) && n > 0 ? Math.floor(n) : 0 };
}

export class ListenerFeed {
  private readonly session: BlyxaSession;
  private readonly base: string;
  private rules: ScheduleRule[] = [];
  private rulesAt = 0;
  private rulesStale = false;
  /** The rules as blyxa served them (what the cache file keeps). */
  private rulesRows: unknown[] = [];
  /** The rules are the cache's; blyxa has not answered since the start. */
  private fromCache = false;
  private cacheWarned = false;
  private slot: Airing | null = null;
  /** The `episodes` export as last read (yesterday to tomorrow), and when. */
  private episodes: EpisodeRow[] = [];
  private episodesAt = 0;
  private episodesDoc: unknown = null;
  private programme: ProgrammeStatus = {
    state: 'pending',
    now: null,
    next: null,
    episodeTitle: null,
    rulesAt: null,
  };
  private lastProgramme = '';
  private boundaryTimer: NodeJS.Timeout | null = null;
  private state: ListenerStatus = {
    name: 'blyxa',
    show: null,
    pinned: false,
    hearts: 0,
    comments: [],
    episode: null,
    guide: 'pending',
    state: 'connecting',
    updatedMs: null,
  };
  /** Which broadcast (`slug@start`) the guide was fetched for, and when. */
  private guideFor = '';
  private guideAt = 0;
  private guideStale = false;
  /** After blyxa answered the guide with an error: not before then. */
  private guideRetryAt = 0;
  private guideWarned = false;
  private tracksWarned = false;
  /** The guide exports per episode id, for the episodes read last. */
  private guideDocs = new Map<string, GuideDocs>();
  /** A check of the playlist's files is running. */
  private checkingTracks = false;
  /** Guides of picked shows, per slug, with when they were asked for. */
  private picked = new Map<string, { at: number; result: Promise<ShowGuide> }>();
  private lastSent = '';
  private socket: SocketLike | null = null;
  private socketRetry = 0;
  /** Why the last token for the socket's handshake could not be had (blyxa
   *  refused the sign-in or was unreachable); null when it was handed one. */
  private socketTokenError: Error | null = null;
  /** The last refusal logged, so a retry every minute does not repeat it. */
  private socketWarned: string | null = null;
  private timers: NodeJS.Timeout[] = [];
  private debounce: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(private opts: ListenerFeedOptions) {
    this.session = new BlyxaSession({
      url: opts.cfg.url,
      username: opts.cfg.username,
      password: opts.cfg.password,
      fetch: opts.fetch,
    });
    this.base = `/exports/${encodeURIComponent(opts.cfg.app)}`;
    this.state.pinned = !!opts.cfg.show;
    this.state.name = opts.cfg.name || 'blyxa';
    this.loadCache();
  }

  /** A password to sign in with; without one only the cache is read. */
  private get signIn(): boolean {
    return !!this.opts.cfg.password;
  }

  /** The cache file's rules and episodes, if there is one and it reads. */
  private loadCache(): void {
    const file = this.opts.cfg.cacheFile;
    if (!file || !fs.existsSync(file)) return;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      this.opts.log.warn(`blyxa: cache ${file} unreadable (${(err as Error).message}); ignored`);
      return;
    }
    const c = raw as {
      version?: unknown;
      rulesAt?: unknown;
      rules?: unknown;
      episodes?: unknown;
      guides?: unknown;
    };
    if (!c || c.version !== 1 || !Array.isArray(c.rules)) {
      this.opts.log.warn(`blyxa: cache ${file} has no rules; ignored`);
      return;
    }
    this.rulesRows = c.rules;
    this.rules = parseRules(c.rules);
    this.rulesAt = typeof c.rulesAt === 'number' && Number.isFinite(c.rulesAt) ? c.rulesAt : 0;
    this.rulesStale = true;
    this.fromCache = this.rules.length > 0;
    if (c.episodes) {
      this.episodesDoc = c.episodes;
      this.episodes = parseEpisodes(c.episodes);
      // Old enough to be read again at the first chance.
      this.episodesAt = 0;
    }
    if (c.guides && typeof c.guides === 'object') {
      for (const [id, d] of Object.entries(c.guides as Record<string, unknown>)) {
        if (d && typeof d === 'object') this.guideDocs.set(id, d as GuideDocs);
      }
    }
    this.opts.log.info(
      `blyxa: programme from the cache of ${new Date(this.rulesAt).toISOString()} ` +
        `(${this.rules.length} rules) until blyxa answers`
    );
  }

  /** Keep what blyxa served, whole and renamed into place. */
  private saveCache(): void {
    const file = this.opts.cfg.cacheFile;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify(
          {
            version: 1,
            rulesAt: this.rulesAt,
            rules: this.rulesRows,
            episodesAt: this.episodesAt,
            episodes: this.episodesDoc,
            guides: Object.fromEntries(this.guideDocs),
          },
          null,
          2
        )
      );
      fs.renameSync(tmp, file);
      this.cacheWarned = false;
    } catch (err) {
      if (!this.cacheWarned) {
        this.cacheWarned = true;
        this.opts.log.warn(`blyxa: cannot write the cache ${file}: ${(err as Error).message}`);
      }
    }
  }

  status(): ListenerStatus {
    return this.state;
  }

  /** What is on now and next, for every page. */
  programmeStatus(): ProgrammeStatus {
    return this.programme;
  }

  /**
   * The show a recording that starts on air at `atMs` belongs to: the live
   * airing then, else one that begins within 30 minutes; null without one
   * (or before the rules arrived). Its episode when blyxa served one.
   */
  recordingShow(atMs: number): RecordingShow | null {
    const airing = recordingShowAt(this.rules, atMs);
    if (!airing) return null;
    const ep = pickEpisode(this.episodes, airing.slug, airing, atMs);
    return { airing, episode: ep ? { id: ep.id, title: ep.title } : null };
  }

  /** Every repeat airing that begins in [fromMs, toMs), from the rules read
   *  last (the cache's when blyxa is away). */
  repeatsBetween(fromMs: number, toMs: number): Airing[] {
    return airingsBetween(this.rules, fromMs, toMs).filter(
      (a) => a.isRepeat && a.startMs >= fromMs && a.startMs < toMs
    );
  }

  /** The airing on at `atMs` (and the next), from the rules read last. */
  onAir(atMs: number, repeats = false): OnAir {
    const p = nowAndNext(this.rules, atMs, { liveOnly: !repeats });
    const ep = p.now ? pickEpisode(this.episodes, p.now.slug, p.now, atMs) : null;
    return {
      now: p.now,
      next: p.next,
      episode: ep ? { id: ep.id, title: ep.title } : null,
      hasRules: this.rules.length > 0,
    };
  }

  start(): void {
    this.stopped = false;
    const { cfg, log } = this.opts;
    log.info(
      `blyxa: programme and listener feedback from ${this.session.url} (${cfg.app})` +
        (cfg.show ? `, show pinned to "${cfg.show}"` : ', show from the schedule')
    );
    // With cached rules the pages get a programme before blyxa answers.
    if (this.rules.length) {
      this.pickSlot();
      this.updateProgramme();
    }
    const every = (ms: number, fn: () => void) => {
      const t = setInterval(fn, ms);
      t.unref?.();
      this.timers.push(t);
    };
    every(SLOT_CHECK_MS, () => this.checkSlot());
    every(PROGRAMME_CHECK_MS, () => this.updateProgramme());
    every(PROGRAMME_CHECK_MS, () => void this.recheckTracks());
    // Without a password there is no sign-in to try: the box runs on the
    // cache (the programme, the guides) and the page says the sign-in is
    // missing, rather than refusing to start.
    if (!this.signIn) {
      log.warn(
        'blyxa: no password (blyxa.password or STUDIOBOX_BLYXA_PASSWORD), no sign-in: ' +
          (this.rules.length
            ? `programme from the cache of ${new Date(this.rulesAt).toISOString()}`
            : 'no programme (no cache either)')
      );
      this.update({ state: 'nologin' });
      return;
    }
    void this.refresh();
    every(cfg.pollSeconds * 1000, () => this.request());
    const make = this.opts.socket === undefined ? defaultSocket : this.opts.socket;
    if (make) this.openSocket(make);
  }

  stop(): void {
    this.stopped = true;
    this.timers.forEach((t) => clearInterval(t));
    this.timers = [];
    if (this.debounce) clearTimeout(this.debounce);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.boundaryTimer) clearTimeout(this.boundaryTimer);
    this.boundaryTimer = null;
    this.socket?.disconnect();
    this.socket = null;
  }

  /** Refetch soon, once, however many times this is called meanwhile. */
  request(): void {
    if (this.stopped || this.debounce) return;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.refresh();
    }, DEBOUNCE_MS);
    this.debounce.unref?.();
  }

  /** Fetch now (queued behind a fetch that is still running). */
  refresh(): Promise<void> {
    if (!this.signIn) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.fetchAll()
      .catch((err: unknown) => this.failed(err))
      .finally(() => {
        this.running = null;
        if (this.again && !this.stopped) {
          this.again = false;
          void this.refresh();
        }
      });
    return this.running;
  }

  private openSocket(make: SocketFactory): void {
    const { log } = this.opts;
    const socket = make(this.session.url, (cb) => {
      this.session.token().then(
        (token) => {
          this.socketTokenError = null;
          cb({ token });
        },
        (err: unknown) => {
          // Without a token blyxa answers "No token"; the reason worth
          // telling is why there is none.
          this.socketTokenError = err instanceof Error ? err : new Error(String(err));
          cb({});
        }
      );
    });
    this.socket = socket;
    socket.on('connect', () => {
      this.socketRetry = 0;
      this.socketWarned = null;
      log.info('blyxa: listening for changes');
      // Whatever happened while the socket was down was not announced.
      this.request();
    });
    socket.on('element:changed', ((n: { aspects?: unknown }) => {
      // New comments and hearts, releases and dismissals carry `status`; an
      // event without aspects might be anything. Schedule edits come as
      // other aspects, so those refresh the rules too.
      const aspects = Array.isArray(n?.aspects) ? (n.aspects as string[]) : null;
      if (!aspects || aspects.some((a) => a !== 'status')) {
        this.rulesStale = true;
        this.guideStale = true;
        this.picked.clear();
      }
      // An edit of the episode on air is shown at once.
      if (n && (n as { id?: unknown }).id === this.state.episode?.id) this.guideAt = 0;
      this.request();
    }) as never);
    // Links: a topic or question added to or moved in the episode, a new
    // episode for a show, a slot moved to another show.
    socket.on('relation:changed', ((n: { fromElementId?: unknown }) => {
      this.rulesStale = true;
      this.guideStale = true;
      this.picked.clear();
      if (n?.fromElementId === undefined || n.fromElementId === this.state.episode?.id) {
        this.guideAt = 0;
      }
      this.request();
    }) as never);
    socket.on('connect_error', ((err: Error) => {
      if (socket.active) return; // a network error: socket.io retries by itself
      // blyxa refused the handshake (token expired or revoked): renew the token
      // and knock again, slower each time.
      this.session.invalidate();
      const ms = SOCKET_RETRY_MS[Math.min(this.socketRetry++, SOCKET_RETRY_MS.length - 1)];
      const why = this.socketTokenError
        ? `no sign-in: ${this.socketTokenError.message}`
        : (err?.message ?? 'unknown');
      // Said once per reason: a sign-in refused for hours is one line, not
      // one a minute.
      if (why !== this.socketWarned) {
        this.socketWarned = why;
        log.warn(`blyxa socket refused (${why}); retrying every ${ms / 1000} s or less`);
      }
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (!this.stopped) socket.connect();
      }, ms);
      this.retryTimer.unref?.();
    }) as never);
  }

  /** The plan may have moved on to the next show: switch at once. */
  private checkSlot(): void {
    if (this.pickSlot()) void this.refresh();
  }

  /**
   * Recompute now and next against the clock and push them when they
   * changed. A timer waits for the next airing boundary, so the page turns
   * over on the hour rather than up to 30 s late.
   */
  private updateProgramme(): void {
    if (this.stopped) return;
    const t = this.opts.clock();
    const p = programmeOf(this.rules, t);
    const live = p.now && !p.now.isRepeat ? p.now : null;
    const ep = live ? pickEpisode(this.episodes, live.slug, live, t) : null;
    // Before blyxa's first answer: `pending` without rules, `offline` with
    // the cache's (what is shown is the last thing blyxa said).
    // Without a password the cache is the plan, as intended: `local`.
    const state: ProgrammeStatus['state'] =
      this.state.state === 'connecting'
        ? this.fromCache
          ? 'offline'
          : 'pending'
        : this.state.state === 'nologin'
          ? 'local'
          : this.state.state;
    this.programme = {
      state,
      now: toProgrammeAiring(p.now),
      next: toProgrammeAiring(p.next),
      episodeTitle: ep?.title || null,
      rulesAt: this.rulesAt || null,
    };
    if (this.boundaryTimer) clearTimeout(this.boundaryTimer);
    this.boundaryTimer = null;
    const at = nextBoundary(p);
    if (at !== null && at - t < PROGRAMME_CHECK_MS) {
      this.boundaryTimer = setTimeout(
        () => {
          this.boundaryTimer = null;
          this.updateProgramme();
        },
        Math.max(0, at - t) + 50
      );
      this.boundaryTimer.unref?.();
    }
    const json = JSON.stringify(this.programme);
    if (json === this.lastProgramme) return;
    this.lastProgramme = json;
    this.opts.onProgramme?.(this.programme);
  }

  /** Re-read the plan against the clock; true when the show changed. */
  private pickSlot(): boolean {
    const now = this.opts.clock();
    const pinned = this.opts.cfg.show;
    let slot = liveAt(this.rules, now);
    if (pinned && slot?.slug !== pinned) slot = null;
    const show: ListenerShow | null = slot
      ? { slug: slot.slug, name: slot.name, startMs: slot.startMs, endMs: slot.endMs }
      : pinned
        ? {
            slug: pinned,
            name: this.rules.find((r) => r.slug === pinned)?.name ?? pinned,
            startMs: null,
            endMs: null,
          }
        : null;
    this.slot = slot;
    const key = (s: ListenerShow | null) => (s ? `${s.slug}@${s.startMs}` : '');
    if (key(show) === key(this.state.show)) {
      // Same broadcast; the name may have been edited.
      if (show && this.state.show && show.name !== this.state.show.name) {
        this.update({ show });
      }
      return false;
    }
    // A new broadcast starts with an empty screen.
    this.update({ show, comments: [], hearts: 0, episode: null, guide: 'pending' });
    return true;
  }

  private async fetchAll(): Promise<void> {
    const t = Date.now();
    const age = t - this.rulesAt;
    let rulesError: unknown = null;
    if (age > RULES_MAX_AGE_MS || (this.rulesStale && age > RULES_MIN_AGE_MS)) {
      try {
        const rows = await this.session.exportRows(this.opts.cfg.app, 'schedule-rules');
        this.rulesRows = rows;
        this.rules = parseRules(rows);
        this.rulesAt = t;
        this.rulesStale = false;
        this.fromCache = false;
        this.saveCache();
      } catch (err) {
        // With the cache's rules the show on air is still picked below; the
        // error then says that blyxa is away.
        if (!this.rules.length) throw err;
        rulesError = err;
      }
    }
    this.pickSlot();
    if (rulesError) {
      // blyxa is away: the guide prepared while it was there, if any.
      const show = this.state.show;
      if (show && !this.state.episode) {
        const slot = this.slot && this.slot.slug === show.slug ? this.slot : null;
        const cached = await this.cachedGuide(show.slug, slot);
        if (cached && this.state.show === show && !this.state.episode) {
          this.update({ episode: cached, guide: 'unavailable' });
        }
      }
      throw rulesError;
    }
    const show = this.state.show;
    if (!show) {
      // A recording armed a few minutes early wants the coming episode.
      if (recordingShowAt(this.rules, this.opts.clock())) await this.fetchEpisodes();
      this.update({ state: 'ok', updatedMs: Date.now() });
      return;
    }
    // From the start of the slot on air; a pinned show off the plan gets
    // blyxa's default window (yesterday and today).
    const since = this.slot
      ? `?since=${encodeURIComponent(new Date(this.slot.startMs).toISOString())}`
      : '';
    const [comments, hearts] = await Promise.all([
      this.session.get(`${this.base}/listener-comments${since}`),
      this.session.get(`${this.base}/listener-hearts${since}`),
      this.fetchGuide(show),
    ]);
    // The show may have changed while we waited; that answer is not for it.
    if (this.state.show?.slug !== show.slug || this.state.show.startMs !== show.startMs) return;
    this.update({
      ...selectFeedback(show.slug, comments, hearts),
      state: 'ok',
      updatedMs: Date.now(),
    });
  }

  /**
   * The episode of the broadcast on air, when it is due. Never throws: the
   * guide is an extra, and a blyxa without its exports (or one that fails on
   * them) must not turn the listener feedback into "unreachable".
   */
  private async fetchGuide(show: ListenerShow): Promise<void> {
    const key = `${show.slug}@${show.startMs}`;
    const age = Date.now() - this.guideAt;
    const due =
      key !== this.guideFor ||
      (Date.now() >= this.guideRetryAt &&
        (age > GUIDE_MAX_AGE_MS || (this.guideStale && age > GUIDE_MIN_AGE_MS)));
    if (!due) return;
    this.guideFor = key;
    this.guideAt = Date.now();
    this.guideStale = false;
    const current = () =>
      this.state.show?.slug === show.slug && this.state.show.startMs === show.startMs;
    try {
      this.setEpisodes(await this.session.get(`${this.base}/episodes`));
      const slot = this.slot && this.slot.slug === show.slug ? this.slot : null;
      const ep = pickEpisode(this.episodes, show.slug, slot, this.opts.clock());
      const guide = ep ? await this.loadGuide(ep) : null;
      this.saveCache();
      this.guideWarned = false;
      this.guideRetryAt = 0;
      if (current()) this.update({ episode: guide, guide: guide ? 'ok' : 'none' });
    } catch (err) {
      // No answer: again with the next fetch. An answer (a blyxa without these
      // exports, or one refusing them): again in a few minutes.
      const answered = err instanceof BlyxaError && err.status !== undefined;
      this.guideAt = answered ? Date.now() : 0;
      this.guideRetryAt = answered ? Date.now() + GUIDE_MAX_AGE_MS : 0;
      if (!this.guideWarned) {
        this.guideWarned = true;
        this.opts.log.warn(`blyxa: no episode guide (${(err as Error).message})`);
      }
      if (!current()) return;
      // Nothing shown yet for this broadcast: what blyxa served before, if
      // the cache has it.
      const slot = this.slot && this.slot.slug === show.slug ? this.slot : null;
      const cached = this.state.episode ? null : await this.cachedGuide(show.slug, slot);
      if (current()) this.update({ ...(cached ? { episode: cached } : {}), guide: 'unavailable' });
    }
  }

  /** The playlist export of an episode. A blyxa without it has no playlist
   *  (said once); one that fails on it keeps the last one it served, so a
   *  hiccup does not empty the list on the host's screen. */
  private async fetchTracks(episodeId: string, q: string): Promise<unknown> {
    try {
      const doc = await this.session.get(`${this.base}/episode-tracks${q}`);
      this.tracksWarned = false;
      return doc;
    } catch (err) {
      if (!this.tracksWarned) {
        this.tracksWarned = true;
        this.opts.log.warn(`blyxa: no playlist (${(err as Error).message})`);
      }
      const answered = err instanceof BlyxaError && err.status !== undefined;
      return answered ? null : (this.guideDocs.get(episodeId)?.tracks ?? null);
    }
  }

  private checkedTracks(doc: unknown, slug: string) {
    return checkTracks(parseTracks(doc), slug, this.opts.files ?? null);
  }

  /** The `episodes` export as read: kept, and only the guides of the
   *  episodes blyxa still serves with it. */
  private setEpisodes(doc: unknown): void {
    const rows = parseEpisodes(doc);
    this.episodes = rows;
    this.episodesDoc = doc;
    this.episodesAt = Date.now();
    const ids = new Set(rows.map((r) => r.id));
    for (const id of [...this.guideDocs.keys()]) if (!ids.has(id)) this.guideDocs.delete(id);
  }

  /** An episode's topics, questions and playlist from blyxa, kept for the
   *  cache. Throws when blyxa fails on the topics or questions. */
  private async loadGuide(ep: EpisodeRow): Promise<EpisodeGuide> {
    const q = `?episode=${encodeURIComponent(ep.id)}`;
    const [topics, questions, tracks] = await Promise.all([
      this.session.get(`${this.base}/episode-topics${q}`),
      this.session.get(`${this.base}/episode-questions${q}`),
      this.fetchTracks(ep.id, q),
    ]);
    this.guideDocs.set(ep.id, { topics, questions, tracks });
    return buildGuide(ep, topics, questions, await this.checkedTracks(tracks, ep.slug));
  }

  /**
   * The guide of the show `slug` for a page that picked it — to prepare a
   * show before its slot, or to look at another one. The show on air is
   * answered from what is pushed anyway; another one is fetched (at most
   * every 15 s, sooner after an edit in blyxa) for its airing on now or
   * next, and comes from the cache while blyxa is away. Never throws.
   */
  guideOfShow(slug: string): Promise<ShowGuide> {
    const on = this.state.show;
    if (on && on.slug === slug) {
      return Promise.resolve({ show: on, episode: this.state.episode, guide: this.state.guide });
    }
    const memo = this.picked.get(slug);
    if (memo && Date.now() - memo.at < PICKED_MAX_AGE_MS) return memo.result;
    // Slugs come from the page: a few are worth keeping, not any number.
    if (this.picked.size > 20) this.picked.clear();
    const result = this.loadPicked(slug);
    this.picked.set(slug, { at: Date.now(), result });
    return result;
  }

  private async loadPicked(slug: string): Promise<ShowGuide> {
    const now = this.opts.clock();
    // Its live airing on now, else the next one.
    const airing =
      airingsBetween(this.rules, now - 86_400_000, now + PICKED_HORIZON_MS)
        .filter((a) => a.slug === slug && !a.isRepeat && a.endMs > now)
        .sort((a, b) => a.startMs - b.startMs)[0] ?? null;
    const show: ListenerShow = {
      slug,
      name: airing?.name ?? this.rules.find((r) => r.slug === slug)?.name ?? slug,
      startMs: airing?.startMs ?? null,
      endMs: airing?.endMs ?? null,
    };
    try {
      if (!this.signIn) throw new Error('no sign-in');
      if (Date.now() - this.episodesAt > GUIDE_MIN_AGE_MS) {
        this.setEpisodes(await this.session.get(`${this.base}/episodes`));
      }
      const ep = pickEpisode(this.episodes, slug, airing, now);
      const episode = ep ? await this.loadGuide(ep) : null;
      this.saveCache();
      return { show, episode, guide: episode ? 'ok' : 'none' };
    } catch {
      this.picked.delete(slug);
      return { show, episode: await this.cachedGuide(slug, airing), guide: 'unavailable' };
    }
  }

  /** The guide of a show's episode from the exports kept last, or null. */
  private async cachedGuide(
    slug: string,
    slot: { startMs: number; endMs: number } | null
  ): Promise<EpisodeGuide | null> {
    const ep = pickEpisode(this.episodes, slug, slot, this.opts.clock());
    const docs = ep ? this.guideDocs.get(ep.id) : undefined;
    if (!ep || !docs) return null;
    const tracks = await this.checkedTracks(docs.tracks, ep.slug);
    return buildGuide(ep, docs.topics, docs.questions, tracks);
  }

  /** Look at the playlist's files again: one renamed or copied in since the
   *  last fetch shows within 30 s. Pushed only when a state changed. */
  private async recheckTracks(): Promise<void> {
    const ep = this.state.episode;
    const slug = this.state.show?.slug;
    if (!ep || !slug || !ep.tracks.length || this.checkingTracks || this.stopped) return;
    this.checkingTracks = true;
    try {
      const tracks = await checkTracks(ep.tracks, slug, this.opts.files ?? null);
      if (this.state.episode === ep && !this.stopped) this.update({ episode: { ...ep, tracks } });
    } finally {
      this.checkingTracks = false;
    }
  }

  /** The `episodes` export alone, when older than the guide's maximum age —
   *  for a recording armed before its show. Never throws. */
  private async fetchEpisodes(): Promise<void> {
    const t = Date.now();
    if (t - this.episodesAt <= GUIDE_MAX_AGE_MS || t < this.guideRetryAt) return;
    this.episodesAt = t;
    try {
      this.setEpisodes(await this.session.get(`${this.base}/episodes`));
      this.saveCache();
    } catch {
      // A blyxa without the export: the recording is named by its show alone.
    }
  }

  private failed(err: unknown): void {
    const kind = err instanceof BlyxaError ? err.kind : 'offline';
    if (kind !== this.state.state) {
      this.opts.log.warn(
        `blyxa ${kind === 'denied' ? 'refused access' : 'unreachable'}: ${(err as Error).message}`
      );
    }
    this.update({ state: kind });
  }

  private update(patch: Partial<ListenerStatus>): void {
    const prev = this.state.state;
    this.state = { ...this.state, ...patch };
    if (prev !== 'ok' && this.state.state === 'ok' && prev !== 'connecting') {
      this.opts.log.info('blyxa reachable again');
    }
    // The programme's state follows the connection, and a new episode may
    // have brought its title.
    this.updateProgramme();
    // Only a change the page can see is sent (updatedMs alone is not one).
    const { updatedMs: _t, ...visible } = this.state;
    const json = JSON.stringify(visible);
    if (json === this.lastSent) return;
    this.lastSent = json;
    this.opts.onChange(this.state);
  }
}
