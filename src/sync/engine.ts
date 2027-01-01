// The client sync engine (WK-13): hydrate, drain, reachability.
//
// One pass, in the order sync.proto rule 6 asks for (push before pull):
//   1. a Status probe bounded at 3 s: the reachability test (never navigator.onLine) and the clock
//      sample the store anchors its HLC to, taken at the midpoint of the round trip;
//   2. drain: frozen Push batches of at most 100 events, each under one client_id the store keeps,
//      so a batch whose answer was lost goes again byte for byte and is answered DUPLICATE (while the
//      Diagnostic ids switch is off it goes without its origin_trace ids, which replay identity leaves out);
//   3. pull: Delta from the stored cursor in pages of 500 until has_more is false, applying a server
//      transaction only once the event carrying its commit_cursor has arrived (rule 7), and parking
//      the cursor at that commit. An unreadable cursor (INVALID_ARGUMENT) replays from '' onto an
//      empty replica, the outbox untouched;
//   4. GetProducts, in batches of 200, for the figures the user holds (occ/*/head and uf/* rows):
//      every one with no card, under the load bar; then, quietly, at most one batch of those whose card is past its
//      jittered TTL (cardTtlMs: 24 h to 36 h) or stored under an older CARD_SCHEMA_VERSION, oldest first (SC-CARDS-QUIET).
//      A pull-to-refresh (refreshCards) makes every card due in that pass, at most once per FORCE_REFRESH_MIN_MS.
// Passes run one at a time on: start, online, offline (so the status reads unreachable at once),
// visibilitychange to visible, pageshow, 1 s after a local write, a full-jitter backoff (cap 2 s
// doubling to 1 min) while the page is visible, and, when pollMs is set, every pollMs while the page
// is visible and in sync (an idle session hears other devices' edits).
// A local write commits to the store (facets and outbox, one IndexedDB transaction) before any
// network and never waits for it; the outbox is the store's, so a restart replays it.
// While the session needs a sign-in or a reload, nothing goes out and nothing is lost: edits stay
// in the outbox. The engine reads facet rows only through the store's index fields (family,
// head_id), never parsing a key, and never writes the auth status.
import { batch, signal, type ReadonlySignal } from '@preact/signals';
import { Code, ConnectError, createContextValues, type CallOptions, type Client } from '@connectrpc/connect';
import {
  isCanonicalVersion,
  type CatalogService,
  type HlcClock,
  type SyncEvent,
  type SyncService,
} from '@figurecollecting/fc-api-contract';
import { diagIdsClearDone, diagIdsClearPending } from '../auth/diagIds';
import { originTracesMayLeave, withoutOriginTraces } from '../auth/originTraceGate';
import { kActionTrace, newTraceId } from '../auth/trace';
import { isPlaceholderHead } from '../local/placeholder';
import type { LocalDb } from '../storage/localDb';
import { clearOriginTraces } from '../storage/originTraces';
import { CARD_SCHEMA_VERSION } from '../storage/records';
import type { OutboxEntry } from '../storage/records';
import { isHeld, type UserStore } from '../storage/userStore';
import type { ShownPeers } from './shownPeers';
import { classify, type FailureKind } from './classify';
import { captureFailure } from '../report/capture';
import { noteTrace } from '../report/traces';

export const DELTA_PAGE = 500;
export const PRODUCT_BATCH = 200;
export const PUSH_BATCH = 100;
export const PROBE_TIMEOUT_MS = 3_000;
/** Any other call that has not answered by then counts as unreachable; its batch is retried as sent. */
export const CALL_TIMEOUT_MS = 30_000;
export const PRODUCT_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * SC-CARDS-QUIET: up to this much is added to each card's TTL, by a hash of its head (cardTtlMs), so the cards one load
 * fetched together fall due over 12 h instead of all at once.
 */
export const PRODUCT_TTL_JITTER_MS = 12 * 60 * 60 * 1000;
/**
 * How long a labelled head (uf/label: a figure no store lists) the catalogue answered `unresolved` is left alone
 * (GK2-IMPORT-2): asking every pass finds nothing new. Long, since such a head rarely gains a product; a pull-to-refresh
 * asks anyway.
 */
export const UNRESOLVED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * SC-CARDS-QUIET: how long an UNLABELLED head the catalogue answered `unresolved` is left alone. Short: such a head may be
 * a real product whose card is not served yet, so its card should land soon, but not by asking on every pass. A
 * placeholder head (IMPORT-FILL U6a: an imported MFC row being looked up) waits this long too, even with a label. Asks
 * again go one batch of PRODUCT_BATCH a pass, oldest first, so a member with 5,000 placeholders costs each open tab
 * at most 25 GetProducts an hour, spread over its passes (each tab's engine keeps its own ask times).
 */
export const UNKNOWN_RETRY_MS = 60 * 60 * 1000;

/** A card's TTL: PRODUCT_TTL_MS plus a jitter in [0, PRODUCT_TTL_JITTER_MS) from an FNV-1a hash of its head, the same on every pass. */
export function cardTtlMs(headId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < headId.length; i++) {
    hash ^= headId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return PRODUCT_TTL_MS + Math.floor((hash / 2 ** 32) * PRODUCT_TTL_JITTER_MS);
}
/** CARD-REFRESH-1: a pull-to-refresh refetches every card at most this often; a pull inside it is a plain sync. */
export const FORCE_REFRESH_MIN_MS = 5 * 60 * 1000;
export const WRITE_DELAY_MS = 1_000;
/** OFFLINE-BANNER-1: how long a cold launch waits to retry its first failed probe (the backoff is for the next failures). */
export const COLD_RETRY_MS = 1_500;
export const BACKOFF_MIN_MS = 2_000;
/** The backoff's cap by default (the error-report sender's, src/report/sender.ts, whose timer runs hidden too). */
export const BACKOFF_MAX_MS = 5 * 60 * 1000;
/**
 * OFFLINE-O7: the sync engine's own cap, 1 min (it was BACKOFF_MAX_MS). With no online event, no request and no network
 * change (a phone whose browser never said offline, left alone), the retry is the only way back; a hidden page
 * schedules none, so this caps it while visible.
 */
export const SYNC_RETRY_MAX_MS = 60 * 1000;
/** OFFLINE-O7: while unreachable, a request that succeeded elsewhere probes at once, at most once in this long. */
export const HINT_MIN_MS = 5_000;
/** Push rounds in one pass, a guard against a store that never empties. */
const MAX_ROUNDS = 10_000;
/** Delta pages in one walk (5 M events), a guard against a feed that never ends; the next pass resumes from the commit. */
const MAX_DELTA_PAGES = 10_000;
/** GetProducts pages for one batch of 200 refs, a guard against a token that never ends. */
const MAX_PRODUCT_PAGES = 1_000;

export type SyncCalls = Pick<Client<typeof SyncService>, 'status' | 'delta' | 'push'>;
export type CatalogCalls = Pick<Client<typeof CatalogService>, 'getProducts'>;
/** hide: the page is hiding with a held preference queued; that pass flushes it (PREF_HOLD_MS). */
export type SyncTrigger = 'start' | 'online' | 'offline' | 'visible' | 'pageshow' | 'write' | 'retry' | 'poll' | 'auth' | 'manual' | 'hide' | 'hint';
/** connecting: the first probe of a launch failed and its one short retry is pending (OFFLINE-BANNER-1); not yet unreachable. */
export type Reachability = 'unknown' | 'connecting' | 'reachable' | 'unreachable';
export { classify, type FailureKind };

export interface RejectedEdit {
  id: number;
  facet_key: string;
  reason: string;
}

/**
 * LOADBAR (Ross 11-03): what of the catalogue a pass is loading, for the app to show while it loads on a weak link: the
 * pull's pages walked so far (how many are to come is not known), then the cards fetched of those due.
 */
export type CatalogueLoading = { step: 'pull'; pages: number } | { step: 'cards'; done: number; total: number };

export interface SyncState {
  reachability: Reachability;
  phase: 'idle' | 'syncing' | 'paused';
  /** Changes not yet answered by the server (pending, in flight, or owed a re-mint), one per intent. */
  pending: number;
  /** REJECTED edits the server would not take and the user has not dismissed. */
  rejected: RejectedEdit[];
  /** Facets whose value from this device another device replaced. */
  overwritten: number;
  lastSyncedAt: number | null;
  lastError: string | null;
  /**
   * LOADBAR: set while a pass loads the catalogue: a first load or a replay (the pull from no cursor), a pull past its
   * first page, the cards due. Null otherwise: a pass that pulls one page and has no card due loads nothing to show, and
   * every pass ends with it null, however it ends.
   */
  loading: CatalogueLoading | null;
}

interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}

export interface SyncEngineDeps {
  /** The signed-in user's store; asked for on every pass, so a new connection or user is picked up. */
  store: () => Promise<UserStore>;
  /** This device's local database, every account's rows, signed in or not: the Diagnostic ids clear reaches it here. */
  localDb?: () => Promise<LocalDb>;
  sync: SyncCalls;
  catalog: CatalogCalls;
  /**
   * ACCT-SWITCH: the calls bound to one account (src/auth/dpopFetch.ts account): every call of a pass goes only as the
   * account whose store it opened, so its edits never go, and another account's rows never land in it, with another
   * account's token. Absent: sync and catalog as given.
   */
  as?: (sub: string) => { sync: SyncCalls; catalog: CatalogCalls };
  /** True while the session cannot sync (sign in to sync, reload required): nothing goes out. */
  blocked?: () => boolean;
  clock?: HlcClock;
  timers?: Timers;
  random?: () => number;
  /** AbortSignal.timeout by default. */
  timeoutSignal?: (ms: number) => AbortSignal;
  /** Where online, offline and pageshow fire; none in tests that drive trigger() by hand. */
  window?: EventTarget;
  /** Pull every pollMs while the page is visible and the last pass succeeded; none when unset. */
  pollMs?: number;
  /**
   * A cold launch's first failed probe reads 'connecting' and is retried once after COLD_RETRY_MS before the engine
   * says 'unreachable' (OFFLINE-BANNER-1: the radio, DNS and TLS are still warming). The app sets it; the engine
   * tests that fail the first probe by hand leave it off.
   */
  coldRetry?: boolean;
  document?: EventTarget & { visibilityState: DocumentVisibilityState };
  /**
   * Runs after every complete pull (Delta to has_more false, or the replay that replaced the replica), never after one cut
   * off: SC-MOBILE-PREFS PR-4's one-time push (src/local/legacyPush.ts). When it queued anything, the pass pushes again,
   * then runs it once more (the push answered, it removes what it carried).
   */
  afterPull?: (store: UserStore) => Promise<boolean>;
  /**
   * SC-PASS-QUIET: the other open documents of the app on this device, which share the store (src/sync/shownPeers.ts). A
   * shown change is told to them, and one they tell for this engine's account moves shownChanges here.
   */
  peers?: ShownPeers;
  /** No peers can be told or heard (the browser has no BroadcastChannel): every pass is a shown change, as before SC-PASS-QUIET. */
  everyPassShown?: boolean;
  /**
   * OFFLINE-O7: told when a request outside the engine got an answer (src/net/reachHints.ts). While unreachable or
   * connecting, that probes at once (at most once per HINT_MIN_MS): a phone whose browser never said offline sends no
   * 'online' event when the network comes back, and the backoff alone can be minutes away.
   */
  hints?: { listen(fn: () => void): () => void };
}

class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

/** Full jitter: uniform in [0, min(maxMs, 2 s * 2^attempt)); maxMs is 5 min unless given (the engine gives 1 min). */
export function backoffDelay(attempt: number, random: () => number, maxMs: number = BACKOFF_MAX_MS): number {
  const cap = Math.min(maxMs, BACKOFF_MIN_MS * 2 ** Math.min(attempt, 30));
  return Math.floor(random() * cap);
}

/** A thrown value's class name alone, never its message: safe to log. */
const errorName = (err: unknown): string => {
  const name: unknown = Object(err).name;
  return typeof name === 'string' ? name : 'unknown';
};

// A DOMException is not always an Error (jsdom, some engines): read any message it carries.
const message = (err: unknown): string => {
  const text = (err as { message?: unknown } | null)?.message;
  return typeof text === 'string' ? text : String(err);
};

/** The call, and a rejection when its signal aborts even if the call ignores it. */
function bounded<T>(signal: AbortSignal, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    call(signal).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** The first PRODUCT_BATCH heads, oldest first; a tie by head id (each head is listed once). */
function oldestFirst(due: Array<{ head: string; at: number }>): string[] {
  due.sort((a, b) => (a.at !== b.at ? (a.at < b.at ? -1 : 1) : a.head < b.head ? -1 : 1));
  return due.slice(0, PRODUCT_BATCH).map((d) => d.head);
}

const systemClock: HlcClock ={ wallMs: () => Date.now(), monoMs: () => performance.now() };
const systemTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof globalThis.setTimeout>),
};

export class SyncEngine {
  private readonly deps: SyncEngineDeps;
  private readonly clock: HlcClock;
  private readonly timers: Timers;
  private readonly random: () => number;
  private readonly timeoutSignal: (ms: number) => AbortSignal;
  readonly #state = signal<SyncState>({
    reachability: 'unknown',
    phase: 'idle',
    pending: 0,
    rejected: [],
    overwritten: 0,
    lastSyncedAt: null,
    lastError: null,
    loading: null,
  });
  readonly state: ReadonlySignal<SyncState> = this.#state;
  readonly #changes = signal(0);
  /**
   * Moves whenever what the local store shows may have changed: every pass, whatever it came to, a write, a dismissal. The
   * readers that retry a failed read or correct an optimistic value on the next pass follow it (account prefs and picks).
   */
  readonly changes: ReadonlySignal<number> = this.#changes;
  readonly #shownChanges = signal(0);
  /**
   * SC-PASS-QUIET: moves only when the screens' data changed: a write, a dismissal, or a pass that applied events, had an
   * edit answered or re-minted, stored cards, or changed the counts of what waits. The whole-store snapshot follows it, so an
   * idle poll rebuilds nothing.
   */
  readonly shownChanges: ReadonlySignal<number> = this.#shownChanges;
  private running: Promise<void> | undefined;
  private again = false;
  /** CARD-REFRESH-1: when a pull-to-refresh last forced the cards (the rate limit), and, while one is owed, when it was asked for. */
  private forcedAt: number | undefined;
  private cardsSince: number | undefined;
  private attempt = 0;
  /** OFFLINE-BANNER-1: the server has answered a probe this session; the one cold retry is spent; the retry scheduled next is that one. */
  private reached = false;
  private coldSpent = false;
  private coldRetryNext = false;
  private retryTimer: unknown;
  private writeTimer: unknown;
  /** The pass due when the oldest held preference edit reaches PREF_HOLD_MS. */
  private holdTimer: unknown;
  /** The next pass sends held preference edits at once (a page hide). */
  private flushNext = false;
  private started = false;
  private stopped = false;
  /** The pass's random trace id: its Status, Push, Delta and GetProducts calls share it, each on its own span. */
  private passTrace: string | undefined;
  private clearFailureSaid = false;
  /** SC-PASS-QUIET: the pass under way changed what the screens read (events applied, an edit answered, cards stored). */
  private passChanged = false;
  /** SC-PASS-QUIET: the last pass could not open the store (storeOpened). */
  private storeLost = false;
  /** The account of the store this engine last opened; undefined while it will not open. Peers' posts are heard for it alone. */
  private shownSub: string | undefined;
  private unlistenPeers: (() => void) | undefined;
  private unlistenHints: (() => void) | undefined;
  /** OFFLINE-O7: when a hint last started a pass. */
  private hintAt = Number.NEGATIVE_INFINITY;
  /** SC-CARDS-QUIET: when this engine last had a head answered `unresolved`: an unlabelled one waits UNKNOWN_RETRY_MS from it. */
  private readonly unknownAskedAt = new Map<string, number>();

  constructor(deps: SyncEngineDeps) {
    this.deps = deps;
    this.clock = deps.clock ?? systemClock;
    this.timers = deps.timers ?? systemTimers;
    this.random = deps.random ?? Math.random;
    this.timeoutSignal = deps.timeoutSignal ?? ((ms) => AbortSignal.timeout(ms));
    this.unlistenPeers = deps.peers?.listen(this.onPeer);
    this.unlistenHints = deps.hints?.listen(this.onHint);
  }

  // ------------------------------------------------------------ triggers

  /** Listen for the triggers and run the first pass. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.deps.window?.addEventListener('online', this.onOnline);
    this.deps.window?.addEventListener('offline', this.onOffline);
    this.deps.window?.addEventListener('pageshow', this.onPageShow);
    this.deps.window?.addEventListener('pagehide', this.onPageHide);
    this.deps.document?.addEventListener('visibilitychange', this.onVisibility);
    // An off whose clear never committed (Settings before this engine was published, the app closed mid-clear,
    // a failed write) is completed at every start, signed in or not, and before every drain (below), whatever
    // the switch says by then: its marker stays until a clear commits.
    if (!originTracesMayLeave()) void this.clearOriginTraces().catch(() => undefined);
    void this.trigger('start');
  }

  stop(): void {
    this.stopped = true;
    this.deps.window?.removeEventListener('online', this.onOnline);
    this.deps.window?.removeEventListener('offline', this.onOffline);
    this.deps.window?.removeEventListener('pageshow', this.onPageShow);
    this.deps.window?.removeEventListener('pagehide', this.onPageHide);
    this.deps.document?.removeEventListener('visibilitychange', this.onVisibility);
    this.clearRetry();
    this.timers.clearTimeout(this.writeTimer);
    this.timers.clearTimeout(this.holdTimer);
    this.unlistenPeers?.();
    this.unlistenPeers = undefined;
    this.unlistenHints?.();
    this.unlistenHints = undefined;
  }

  // Another open document changed what the screens read in this engine's account's store: re-read it here, never told on.
  private readonly onPeer = (sub: string): void => {
    if (!this.stopped && sub === this.shownSub) this.changed(true, false);
  };

  // OFFLINE-O7: the network is back, so the backoff starts again from its shortest step (a first probe may still fail)
  private readonly onOnline = (): void => {
    this.attempt = 0;
    void this.trigger('online');
  };
  // OFFLINE-O7: something else reached the network; only a session that cannot reach the server probes for it
  private readonly onHint = (): void => {
    const { reachability, phase } = this.#state.peek();
    if (this.stopped || phase === 'syncing' || (reachability !== 'unreachable' && reachability !== 'connecting')) return;
    // the monotonic clock: a wall clock set back on reconnect must not stall the hints (S6)
    const now = this.clock.monoMs();
    if (now - this.hintAt < HINT_MIN_MS) return;
    this.hintAt = now;
    this.attempt = 0;
    void this.trigger('hint');
  };
  private readonly onOffline = (): void => void this.trigger('offline');
  private readonly onPageShow = (): void => void this.trigger('pageshow');
  private readonly onPageHide = (): void => void this.flushHeld();
  private readonly onVisibility = (): void => {
    if (this.visible()) void this.trigger('visible');
    else {
      this.clearRetry();
      void this.flushHeld();
    }
  };

  // The page may not come back: a held preference edit goes now. Nothing held, no pass.
  private async flushHeld(): Promise<void> {
    try {
      if (!(await (await this.deps.store()).holdsHeld())) return;
    } catch {
      return; // no store (signed out, closed): nothing of this user's to send
    }
    this.flushNext = true;
    await this.trigger('hide');
  }

  /** Run a pass now; one already running takes one more pass after it. Resolves when the passes end. */
  trigger(reason: SyncTrigger): Promise<void> {
    if (this.stopped) return Promise.resolve();
    // the browser itself says there is no network: that is no cold launch to wait out
    if (reason === 'offline') this.coldSpent = true;
    this.clearRetry();
    if (this.running !== undefined) {
      this.again = true;
      return this.running;
    }
    this.set({ phase: 'syncing' });
    this.running = this.loop().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  /**
   * Pull-to-refresh (CARD-REFRESH-1): a pass that refetches the card of every figure held, whatever its age, not only
   * those past the 24 h TTL. At most once per FORCE_REFRESH_MIN_MS: a pull inside that is a plain pass. A pass the
   * network cuts short leaves the rest owed, and the retry fetches only the cards not fetched since the pull.
   */
  refreshCards(): Promise<void> {
    const now = this.clock.wallMs();
    if (this.forcedAt === undefined || now - this.forcedAt >= FORCE_REFRESH_MIN_MS) {
      this.forcedAt = now;
      this.cardsSince = now;
    }
    return this.trigger('manual');
  }

  /** A local write happened: show it as pending now, sync 1 s later (once for a burst). */
  notifyWrite(): void {
    this.timers.clearTimeout(this.writeTimer);
    this.writeTimer = this.timers.setTimeout(() => void this.trigger('write'), WRITE_DELAY_MS);
  }

  /**
   * Make a local edit through the store, then schedule its sync. One call is one user action: every edit
   * it mints, in every group, carries one fresh random origin_trace (the store stamps it while diagIdsOn()).
   */
  async write<T>(fn: (store: UserStore) => Promise<T>): Promise<T> {
    const store = await this.deps.store();
    const out = await fn(store.withAction(newTraceId()));
    this.notifyWrite();
    await this.refresh(store);
    this.shownSub = store.sub;
    this.changed();
    return out;
  }

  /**
   * The Diagnostic ids switch went off: every outbox row on this device, of any account and in any state, a frozen
   * batch included, drops its origin_trace (storage/originTraces.ts). Needs no signed-in user or enrolled store.
   * Once the clear has committed, the off it was owed for is done (its marker goes); a newer off keeps its own.
   */
  async clearOriginTraces(): Promise<void> {
    if (this.deps.localDb === undefined) throw new Error('no local database to clear diagnostic ids from');
    const mark = diagIdsClearPending();
    try {
      await clearOriginTraces(await this.deps.localDb());
    } catch (err) {
      // Not silent, and said once: the marker stays and no id goes out until a clear commits.
      if (!this.clearFailureSaid) {
        this.clearFailureSaid = true;
        console.warn(`[sync] the diagnostic ids clear failed (${errorName(err)}); no diagnostic id is sent until it succeeds`);
      }
      throw err;
    }
    if (mark !== undefined) diagIdsClearDone(mark);
  }

  /** Read through the signed-in user's store. */
  async read<T>(fn: (store: UserStore) => Promise<T>): Promise<T> {
    return fn(await this.deps.store());
  }

  /** The user has read the REJECTED edits shown; they stay in the store, marked seen. */
  async dismissRejected(): Promise<void> {
    const store = await this.deps.store();
    await store.dismissRejected(this.#state.peek().rejected.map((r) => r.id));
    await this.refresh(store);
    this.shownSub = store.sub;
    this.changed();
  }

  /** `changes` moves; `shownChanges` too when `shown`, and the other open documents are told unless `tell` is false (a peer's own). */
  private changed(shown = true, tell = true): void {
    batch(() => {
      this.#changes.value += 1;
      if (shown) this.#shownChanges.value += 1;
    });
    if (shown && tell && this.shownSub !== undefined) this.deps.peers?.post(this.shownSub);
  }

  private visible(): boolean {
    return this.deps.document === undefined || this.deps.document.visibilityState === 'visible';
  }

  private clearRetry(): void {
    if (this.retryTimer === undefined) return;
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private set(patch: Partial<SyncState>): void {
    this.#state.value = { ...this.#state.peek(), ...patch };
  }

  // ------------------------------------------------------------ one pass

  private async loop(): Promise<void> {
    let outcome: 'ok' | FailureKind;
    // A trigger during a pass gets one more pass whatever this one came to: a sign-in that lands
    // while boot still held sync, or 'online' during a pass that found the network down.
    do {
      this.again = false;
      outcome = await this.pass();
    } while (this.again && !this.stopped);
    // Only the session holds sync. A refusal it did not turn into a held status (a proof the
    // browser replayed on its own and the server refused as a replay) is retried like any failure.
    if (outcome === 'paused' && this.deps.blocked?.() !== true) outcome = 'error';
    this.set({ phase: outcome === 'paused' ? 'paused' : 'idle' });
    if (outcome === 'ok') {
      this.attempt = 0;
      this.schedulePoll();
    } else if (outcome !== 'paused') this.scheduleRetry();
  }

  // The next pull of an idle session; any trigger before it clears it, as it clears a retry.
  private schedulePoll(): void {
    const { pollMs } = this.deps;
    if (pollMs === undefined || this.stopped || !this.visible()) return;
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = undefined;
      void this.trigger('poll');
    }, pollMs);
  }

  // One pass when the oldest held preference edit is due; a later hold replaces an earlier timer.
  private scheduleHold(until: number): void {
    this.timers.clearTimeout(this.holdTimer);
    this.holdTimer = this.timers.setTimeout(() => {
      this.holdTimer = undefined;
      void this.trigger('write');
    }, Math.max(0, until - this.clock.wallMs()));
  }

  private scheduleRetry(): void {
    // the retry after a cold launch's first failure is the short one, and does not count toward the backoff
    const cold = this.coldRetryNext;
    this.coldRetryNext = false;
    if (this.stopped || !this.visible()) return;
    const delay = cold ? COLD_RETRY_MS : backoffDelay(this.attempt, this.random, SYNC_RETRY_MAX_MS);
    if (!cold) this.attempt += 1;
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = undefined;
      void this.trigger('retry');
    }, delay);
  }

  private async pass(): Promise<'ok' | FailureKind> {
    if (this.deps.blocked?.() === true) {
      // Nothing goes out, but what waits is still shown (after a reload into 'sign in to sync'): counts in the state, and a
      // paused phase re-keys the snapshot by itself, so the store's data is not re-read for it (SC-PASS-QUIET), unless the
      // store would not open or has just opened again (storeOpened).
      const shown = await this.deps.store().then(
        async (store) => {
          await this.refresh(store).catch(() => undefined);
          return this.storeOpened(store);
        },
        () => this.storeOpened(undefined),
      );
      this.changed(this.deps.everyPassShown === true || shown);
      return 'paused';
    }
    let store: UserStore | undefined;
    this.passTrace = newTraceId();
    // Taken by this pass: a pass that fails before its drain leaves the held edits to the hold timer or the next hide.
    const flush = this.flushNext;
    this.flushNext = false;
    this.passChanged = false;
    const shownBefore = this.shownCounts();
    try {
      store = await this.deps.store().catch((err: unknown) => {
        this.passChanged = this.storeOpened(undefined);
        throw err;
      });
      if (this.storeOpened(store)) this.passChanged = true;
      // What waits is counted before the probe: a boot into a dead network shows it at once.
      await this.refresh(store);
      await this.probe(store);
      await this.drain(store, flush);
      await this.pull(store);
      const after = this.deps.afterPull;
      if (after !== undefined && (await after(store))) {
        this.passChanged = true;
        await this.drain(store, flush);
        await after(store);
      }
      await this.hydrateProducts(store);
      this.set({ lastSyncedAt: this.clock.wallMs(), lastError: null });
      return 'ok';
    } catch (err) {
      const kind = classify(err);
      if (kind === 'error') {
        console.warn('[sync] pass failed:', message(err));
        // LGMOB-2: a draft of the failure, never its message (one RPC failure already drafted is not drafted again)
        void captureFailure(err, 'sync');
      }
      // OFFLINE-BANNER-1: a launch's first failed probe is 'connecting', and gets one short retry before 'unreachable'
      const cold = kind === 'unreachable' && this.deps.coldRetry === true && !this.reached && !this.coldSpent;
      if (cold) {
        this.coldSpent = true;
        this.coldRetryNext = true;
      }
      this.set({ lastError: message(err), ...(kind === 'unreachable' ? { reachability: cold ? ('connecting' as const) : ('unreachable' as const) } : {}) });
      return kind;
    } finally {
      this.set({ loading: null });
      if (store !== undefined) await this.refresh(store).catch(() => undefined);
      // SC-PASS-QUIET: the screens re-read the whole store on a shown change, so a pass that changed nothing they read (an
      // idle poll) moves `changes` only. Reachability turning stale needs neither: it is part of the snapshot's key.
      // A change another open document made is told by it (peers); with no channel to hear it on, every pass re-reads.
      this.changed(this.deps.everyPassShown === true || this.passChanged || this.shownCounts() !== shownBefore);
    }
  }

  /**
   * Whether the screens must re-read now that a pass opened the store (`opened`) or could not (undefined). The screens read through the
   * same store: while it will not open (the device not enrolled yet, signed out) their read fails too and each such pass is
   * their retry; the first pass that opens it after one that could not is the one that lets them read it.
   */
  private storeOpened(opened: UserStore | undefined): boolean {
    // the account peers are heard for: none while no store opens (signed out, not enrolled)
    this.shownSub = opened?.sub;
    if (opened === undefined) {
      this.storeLost = true;
      return true;
    }
    const was = this.storeLost;
    this.storeLost = false;
    return was;
  }

  /** What refresh() shows of the outbox and the replaced facets, as one comparable value. */
  private shownCounts(): string {
    const { pending, rejected, overwritten } = this.#state.peek();
    return JSON.stringify([pending, overwritten, rejected.map((r) => r.id)]);
  }

  // The Status probe: reachability, and the HLC's clock sample with its round trip clamped
  // into [0, the probe's bound] (a monotonic glitch or a stalled tab must not skew the offset).
  private async probe(store: UserStore): Promise<void> {
    const sent = this.clock.monoMs();
    const status = await bounded(this.timeoutSignal(PROBE_TIMEOUT_MS), (signal) => this.calls(store).sync.status({}, this.options(signal)));
    const rtt = Math.min(Math.max(this.clock.monoMs() - sent, 0), PROBE_TIMEOUT_MS);
    if (!isCanonicalVersion(status.serverNowIso)) throw new ProtocolError(`unreadable server_now_iso: ${JSON.stringify(status.serverNowIso)}`);
    this.reached = true;
    this.set({ reachability: 'reachable' });
    // a REJECTED version_future edit re-minted here writes a new value the screens show
    if ((await store.onStatus(status, rtt)).reminted > 0) this.passChanged = true;
  }

  private call<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return bounded(this.timeoutSignal(CALL_TIMEOUT_MS), fn);
  }

  /** The coordinator calls of a pass on `store`: as its account (deps.as) where the page binds them. */
  private calls(store: UserStore): { sync: SyncCalls; catalog: CatalogCalls } {
    return this.deps.as?.(store.sub) ?? this.deps;
  }

  private options(signal: AbortSignal): CallOptions {
    return { signal, contextValues: createContextValues().set(kActionTrace, this.passTrace) };
  }

  private async drain(store: UserStore, flush = false): Promise<void> {
    // While off, or while an off's clear is owed, the idempotent clear runs first. If it fails the drain goes on,
    // and no Push below carries an id: one may still be on a row from before the off.
    const cleared = originTracesMayLeave() || (await this.clearOriginTraces().then(() => true, () => false));
    const strip = () => !cleared || !originTracesMayLeave();
    let probed = false;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const next = await store.nextBatch(PUSH_BATCH, { flush });
      if (next.kind === 'empty') return;
      if (next.kind === 'held') {
        this.scheduleHold(next.until);
        return;
      }
      if (next.kind === 'status_required') {
        if (probed) throw new ProtocolError('the store keeps asking for a Status');
        await this.probe(store);
        probed = true;
        continue;
      }
      probed = false;
      // Read again at the send: an off after the batch was frozen still sends no id, and the batch without them
      // is the same batch to the coordinator (C3 leaves origin_trace out of replay identity).
      const answer = await this.call((signal) => {
        const request = strip() ? withoutOriginTraces(next.batch.request) : next.batch.request;
        // the ids this Push sends are this account's own: an error report may name them (report/traces.ts)
        for (const event of request.events) noteTrace(event.originTrace);
        return this.calls(store).sync.push(request, this.options(signal));
      });
      await store.recordPush(next.batch.clientId, answer);
      this.passChanged = true;
      // A REJECTED edit owes a fresh Status before the next mint (rule 5); a version_future one is re-minted by it.
      if ((await store.getMeta()).rejected_past !== null) {
        await this.probe(store);
        probed = true;
      }
    }
  }

  private async pull(store: UserStore): Promise<void> {
    const { cursor, replay_owed: replayOwed } = await store.getMeta();
    // SC-MOBILE-PREFS B2: erased recents (a sign-out) owe the account a replay: the cursor is already past its list.
    if (replayOwed !== true) {
      try {
        await this.walk(store, cursor, async (events, commit) => {
          if ((await store.apply(events, { cursor: commit })).applied > 0) this.passChanged = true;
        });
        return;
      } catch (err) {
        if (!(err instanceof ConnectError) || err.code !== Code.InvalidArgument) throw err;
      }
    }
    // The cursor is unreadable here (a restored server), or a replay is owed: replay the whole feed onto an empty replica.
    const all: SyncEvent[] = [];
    let last = '';
    await this.walk(store, '', async (events, commit) => {
      all.push(...events);
      last = commit;
    });
    await store.replaceReplica(all, last);
    this.passChanged = true;
  }

  // Delta from `from` until has_more is false. Each page's complete transactions go to `take` with
  // the commit_cursor of the last; events after it stay staged and are fetched again next time.
  private async walk(store: UserStore, from: string, take: (events: SyncEvent[], commit: string) => Promise<void>): Promise<void> {
    const { sync } = this.calls(store);
    let cursor = from;
    let staged: SyncEvent[] = [];
    const sent = new Set<string>();
    for (;;) {
      if (sent.size === MAX_DELTA_PAGES) throw new ProtocolError(`Delta still has_more after ${MAX_DELTA_PAGES} pages`);
      if (from === '' || sent.size > 0) this.set({ loading: { step: 'pull', pages: sent.size } });
      sent.add(cursor);
      const page = await this.call((signal) => sync.delta({ cursor, limit: DELTA_PAGE }, this.options(signal)));
      const complete: SyncEvent[] = [];
      let commit: string | undefined;
      for (const event of page.events) {
        staged.push(event);
        if (event.commitCursor !== '') {
          complete.push(...staged);
          staged = [];
          commit = event.commitCursor;
        }
      }
      if (commit !== undefined) await take(complete, commit);
      if (!page.hasMore) return;
      if (sent.has(page.nextCursor)) throw new ProtocolError(`Delta has_more on an already walked next_cursor ${JSON.stringify(page.nextCursor)}`);
      cursor = page.nextCursor;
    }
  }

  private async hydrateProducts(store: UserStore): Promise<void> {
    const heads = new Set<string>();
    // heads under a live uf/label: minted by the writer for a figure the catalogue is expected not to know
    const labelled = new Set<string>();
    for (const rec of await store.listFacets()) {
      if (rec.head_id !== undefined && (rec.family === 'occ/head' || rec.family?.startsWith('uf/') === true)) heads.add(rec.head_id);
      if (rec.head_id !== undefined && rec.family === 'uf/label' && rec.value?.op === 'upsert') labelled.add(rec.head_id);
    }
    // per head: the newest fetch of a card at the current schema; else whether a card under an older schema answers for it
    const fetched = new Map<string, number>();
    const older = new Set<string>();
    for (const p of await store.listProducts()) {
      const ids = [p.head_id, ...p.card.requestedAs.flatMap((r) => (r.ref.case === 'headId' ? [r.ref.value] : []))];
      if ((p.card_schema ?? 1) < CARD_SCHEMA_VERSION) for (const id of ids) older.add(id);
      else for (const id of ids) fetched.set(id, Math.max(fetched.get(id) ?? -Infinity, p.fetched_at));
    }
    const now = this.clock.wallMs();
    const since = this.cardsSince;
    const remembered = (await store.getMeta()).unresolved ?? {};
    const answeredUnresolved = new Set<string>();
    if (since !== undefined) {
      // CARD-REFRESH-1 pull-to-refresh, unchanged: every head whose card (or the catalogue's "no product") is from before the
      // pull, all in this pass, with the load bar
      const due = [...heads].filter((h) => (fetched.get(h) ?? remembered[h] ?? -Infinity) < since).sort();
      await this.fetchCards(store, due, true, answeredUnresolved);
    } else {
      // SC-CARDS-QUIET (stale-while-revalidate): a card the screens can show is refreshed in the background, one batch a
      // pass, oldest first; only a head with no card at all, and no "no product" answer, is loaded with the bar.
      const missing: string[] = [];
      const stale: Array<{ head: string; at: number }> = [];
      // heads whose latest answer was the catalogue's "no product", card or none: asked again only past their back-off, in
      // a batch of their own, so held heads the catalogue lost never take the stale cards' slots
      const reask: Array<{ head: string; at: number }> = [];
      for (const h of heads) {
        const at = fetched.get(h);
        const said = remembered[h];
        if (said !== undefined && (at === undefined || said >= at)) {
          // asked before: what the screens show meanwhile (a kept card or none) stays, so the ask is quiet
          // a placeholder head (IMPORT-FILL U6a) is being looked up, so it is asked like an unlabelled one, label or not
          if (labelled.has(h) && !isPlaceholderHead(h) ? now - said >= UNRESOLVED_TTL_MS : this.unknownDue(h, now)) reask.push({ head: h, at: said });
        } else if (at !== undefined) {
          // an expired price (HL-APP) does not make its card due: the server recomputes hourly, so one runs out only when no store has shown it for weeks
          if (now - at >= cardTtlMs(h)) stale.push({ head: h, at });
        } else if (older.has(h)) {
          // a card stored under an older schema (CARD-REFRESH-1) is still drawn: first of the background batch
          stale.push({ head: h, at: -Infinity });
        } else {
          missing.push(h);
        }
      }
      await this.fetchCards(store, missing.sort(), true, answeredUnresolved);
      await this.fetchCards(store, oldestFirst(stale), false, answeredUnresolved);
      await this.fetchCards(store, oldestFirst(reask), false, answeredUnresolved);
    }
    // What the catalogue has no product for is remembered in the store: a labelled head is left alone for UNRESOLVED_TTL_MS.
    // Any other may be a real product whose card is not served yet (Ross 10-18): this engine asks it again UNKNOWN_RETRY_MS
    // after its last answer here, and a new launch once at its first pass, quietly. A head no longer held is forgotten: one
    // write, after the cards.
    const unknown = [...answeredUnresolved];
    for (const h of unknown) this.unknownAskedAt.set(h, now);
    if (unknown.length > 0 || Object.keys(remembered).some((h) => !heads.has(h))) await store.rememberUnresolved(unknown, heads);
    // every card asked for is in: the pull is served, unless a newer one came in meanwhile
    if (this.cardsSince === since) this.cardsSince = undefined;
  }

  /** An unlabelled head the catalogue does not know: due when this engine has not asked it, or asked it UNKNOWN_RETRY_MS ago. */
  private unknownDue(head: string, now: number): boolean {
    const asked = this.unknownAskedAt.get(head);
    return asked === undefined || now - asked >= UNKNOWN_RETRY_MS;
  }

  /** GetProducts for `due`, in batches of PRODUCT_BATCH; `loud` says so in `loading` (the load bar). Notes what came back unresolved. */
  private async fetchCards(store: UserStore, due: readonly string[], loud: boolean, answeredUnresolved: Set<string>): Promise<void> {
    for (let i = 0; i < due.length; i += PRODUCT_BATCH) {
      if (loud) this.set({ loading: { step: 'cards', done: i, total: due.length } });
      const refs = due.slice(i, i + PRODUCT_BATCH).map((value) => ({ ref: { case: 'headId' as const, value } }));
      let pageToken = '';
      const sent = new Set<string>();
      do {
        if (sent.size === MAX_PRODUCT_PAGES) throw new ProtocolError(`GetProducts still paging after ${MAX_PRODUCT_PAGES} pages`);
        sent.add(pageToken);
        const askedAt = this.clock.wallMs();
        const page = await this.call((signal) => this.calls(store).catalog.getProducts({ refs, pageToken }, this.options(signal)));
        await store.putProducts(page.products, askedAt);
        if (page.products.length > 0) this.passChanged = true;
        for (const u of page.unresolved) if (u.ref.case === 'headId') answeredUnresolved.add(u.ref.value);
        pageToken = page.nextPageToken;
        if (pageToken !== '' && sent.has(pageToken)) throw new ProtocolError(`GetProducts repeated next_page_token ${JSON.stringify(pageToken)}`);
      } while (pageToken !== '');
    }
    if (loud && due.length > 0) this.set({ loading: null });
  }

  // ------------------------------------------------------------ what the UI shows

  private async refresh(store: UserStore): Promise<void> {
    const outbox = await store.listOutbox();
    const facets = await store.listFacets();
    const now = this.clock.wallMs();
    // A held preference edit (a search, a look change) is not yet waiting: it goes by design within PREF_HOLD_MS.
    const waiting = (e: OutboxEntry) => (e.state === 'PENDING' && !isHeld(e, now)) || e.state === 'IN_FLIGHT' || e.remint === 'awaiting';
    this.set({
      // One change the user made is one intent (its group), however many facets it wrote.
      pending: new Set(outbox.filter(waiting).map((e) => e.group ?? e.id)).size,
      rejected: outbox
        .filter((e) => e.state === 'REJECTED' && e.remint === undefined && e.dismissed !== true)
        .map((e) => ({ id: e.id!, facet_key: e.facet_key, reason: e.reason ?? '' })),
      overwritten: facets.filter((f) => f.overwritten !== null).length,
    });
  }
}
