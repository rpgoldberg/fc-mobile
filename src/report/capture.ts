// LGMOB-2: where failures are caught for an error report, and the one gate they all pass. Five sources:
// the window's "error" and "unhandledrejection", the ErrorBoundary's componentDidCatch, the sync engine's catch, and
// reportInterceptor on the coordinator transport. A draft is made only for a failure classify() calls an error, the
// gate the engine's own warning uses, so offline, paused and sign-in states never draft. The one exception: a plain
// TypeError thrown on the window or in a render is drafted, because there it is a code bug ("Cannot read properties of
// undefined"), never a failed fetch, which classify() reads every TypeError as. One failure seen by two sources (an RPC
// error the engine catches too) is drafted once (a WeakSet of what was drafted). A ReportService call, and anything the
// sender marks, is never drafted, so a report cannot cause another. Nothing here ever throws into the app: a failure
// to build or keep a draft is swallowed and counted in memory (captureStats).
// This module is light (it is in the app's start): it takes the page's state at the failure, and the report is built
// and kept by the lazy keep.ts. None of it runs in a build without VITE_ERROR_REPORTS: no listener, no interceptor,
// no draft, and keep.ts is never loaded.
import { Code, ConnectError, type Interceptor } from '@connectrpc/connect';
import { errorReportsEnabled } from '../config/features';
import type { LocalDb } from '../storage/localDb';
import { classify } from '../sync/classify';
import { loadedScripts } from './chunks';
import type { PageState } from './keep';
import { recentTraces } from './traces';

/** What raised the failure (keep.ts KINDS maps each to the contract's ReportKind). */
export type CaptureKind = 'window' | 'rejection' | 'render' | 'sync' | 'rpc';

/** At most this many new drafts a day (UTC), whatever their kind; a repeat is not a new draft. */
export const REPORT_DAILY_CAP = 20;
/** ReportService's full name (the contract's ReportService.typeName; capture.test pins them equal). */
export const REPORT_SERVICE = 'coordinator.v1.ReportService';
/**
 * CurationService's full name, and the answers of it that are no fault: nobody is asked to report that they may not correct a
 * height, that a product is gone, or that the server does not have the service yet (asked at every start).
 */
export const CURATION_SERVICE = 'coordinator.v1.CurationService';
const CURATION_ANSWERS: ReadonlySet<Code> = new Set([Code.PermissionDenied, Code.NotFound, Code.Unimplemented]);
const DAY_KEY = 'fc-report-day';
const DAY_MS = 86_400_000;

export interface CaptureDeps {
  db: () => Promise<LocalDb>;
  /**
   * The signed-in account, undefined when none is. A promise while the session is still starting: the capture waits
   * for it (held in memory), so a failure at boot is never drafted as nobody's while an account is signed in; if it
   * rejects, the capture is dropped.
   */
  sub: () => string | undefined | Promise<string | undefined>;
  now?: () => number;
  /** A new draft was kept (the sender may send it, U3b may ask about it). */
  onDraft?: () => void;
  /** Where the day's count is kept: the page's localStorage. */
  storage?: Storage;
}

interface Stats {
  drafts: number;
  repeats: number;
  capped: number;
  invalid: number;
  failed: number;
  /** Dropped because REPORT_DEFERRED_CAP captures were already waiting for the session to start. */
  overflow: number;
}

/** At most this many captures wait in memory for the session to start; any more are dropped (counted). */
export const REPORT_DEFERRED_CAP = 20;
/** Captures now waiting for their owner. */
let deferred = 0;

let deps: CaptureDeps | undefined;
const seen = new WeakSet<object>();
let stats: Stats = { drafts: 0, repeats: 0, capped: 0, invalid: 0, failed: 0, overflow: 0 };
/** The day's count when storage refuses it. */
let memoryDay: { day: number; count: number } | undefined;

export function configureReportCapture(next: CaptureDeps): void {
  deps = next;
}

/** Tests: no sink, counts zeroed. */
export function resetReportCapture(): void {
  deps = undefined;
  stats = { drafts: 0, repeats: 0, capped: 0, invalid: 0, failed: 0, overflow: 0 };
  deferred = 0;
  memoryDay = undefined;
}

export function captureStats(): Readonly<Stats> {
  return { ...stats };
}

/** The sender's own failures (and a Submit's): never drafted, by any source. */
export function markReported(err: unknown): void {
  if (typeof err === 'object' && err !== null) seen.add(err);
}

/**
 * A chunk the browser could not fetch: a failed dynamic import (Chromium, WebKit, Firefox wording) or Vite's preload
 * helper. Offline it is the network; online it is a deploy the page is older than. Never a draft, on any source. The
 * message is read here for this test alone and never kept. Anchored at the start: an error that only quotes one of
 * these inside a longer message is a real failure and is drafted.
 */
const FAILED_IMPORT = /^(Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS)/;

export function failedImport(err: unknown): boolean {
  const message = (err as { message?: unknown } | null)?.message;
  return err instanceof Error && typeof message === 'string' && FAILED_IMPORT.test(message);
}

function drafts(err: unknown, kind: CaptureKind): boolean {
  if (failedImport(err)) return false;
  if (classify(err) === 'error') return true;
  // D2: a plain TypeError thrown on the window or in a render is a code bug, but only while the browser says it is
  // online; offline it may be the network after all, so it waits for a failure seen online.
  return (kind === 'window' || kind === 'render') && err instanceof TypeError && err.name === 'TypeError' && navigator.onLine;
}

/** Today's count of new drafts, from storage (or this page's memory when storage refuses). */
function dayCount(storage: Storage | undefined, day: number): number {
  try {
    const [d, n] = (storage?.getItem(DAY_KEY) ?? '').split(':');
    if (storage !== undefined) return Number(d) === day ? Number(n) || 0 : 0;
  } catch {
    // refused: this page's memory
  }
  return memoryDay?.day === day ? memoryDay.count : 0;
}

function countDraft(storage: Storage | undefined, day: number): void {
  const count = dayCount(storage, day) + 1;
  memoryDay = { day, count };
  try {
    storage?.setItem(DAY_KEY, `${day}:${count}`);
  } catch {
    // kept in memory
  }
}

/**
 * Draft `err` as a report of `kind`, if the gate lets it. Never rejects and never throws. The page's state is taken at
 * once (its route, its loaded chunks, its trace ids); building and keeping the report is asynchronous.
 */
export function captureFailure(err: unknown, kind: CaptureKind): Promise<void> {
  try {
    const sink = deps;
    if (sink === undefined || !errorReportsEnabled()) return Promise.resolve();
    const object = typeof err === 'object' && err !== null;
    if ((object && seen.has(err)) || !drafts(err, kind)) return Promise.resolve();
    if (object) seen.add(err);
    const now = (sink.now ?? Date.now)();
    const sub = sink.sub();
    // F-1: an owner still pending (the session starting) holds the capture in memory: a bounded number of them
    const pending = sub instanceof Promise;
    if (pending && deferred >= REPORT_DEFERRED_CAP) {
      stats.overflow++;
      return Promise.resolve();
    }
    if (pending) deferred++;
    const page: PageState = {
      kind,
      owner: null,
      now,
      pathname: location.pathname,
      origin: location.origin,
      loaded: loadedScripts(document, typeof performance === 'undefined' ? undefined : performance, location.origin),
      // taken now; dropped below if the draft turns out to be nobody's
      traces: recentTraces(),
      buildId: String(import.meta.env.VITE_BUILD_ID ?? ''),
      online: navigator.onLine,
      userAgent: navigator.userAgent,
      maxTouchPoints: navigator.maxTouchPoints ?? 0,
    };
    return Promise.resolve(sub)
      .finally(() => {
        if (pending) deferred--;
      })
      .then((owner) => {
        page.owner = owner ?? null;
        // A signed-out draft never carries ids: none of them was minted for an account that will answer it.
        if (page.owner === null) page.traces = [];
        return keep(sink, err, page);
      })
      .catch(() => {
        stats.failed++;
      });
  } catch {
    stats.failed++;
    return Promise.resolve();
  }
}

async function keep(sink: CaptureDeps, err: unknown, page: PageState): Promise<void> {
  const { keepFailure } = await import('./keep');
  const day = Math.floor(page.now / DAY_MS);
  // the daily cap counts new drafts; a repeat is let through to bump its draft
  const outcome = await keepFailure(err, page, sink.db, dayCount(sink.storage, day) < REPORT_DAILY_CAP);
  if (outcome !== 'added') {
    stats[outcome === 'repeat' ? 'repeats' : outcome]++;
    return;
  }
  stats.drafts++;
  countDraft(sink.storage, day);
  try {
    sink.onDraft?.();
  } catch {
    // a listener's failure is not the capture's
  }
}

/** The window's uncaught errors and unhandled rejections. Returns the uninstall; installs nothing without the flag. */
export function installWindowCapture(win: Window): () => void {
  if (!errorReportsEnabled()) return () => {};
  const onError = (e: ErrorEvent) => {
    // A cross-origin "Script error." has no error object: nothing to draft.
    if (e.error !== undefined && e.error !== null) void captureFailure(e.error, 'window');
  };
  const onRejection = (e: PromiseRejectionEvent) => {
    void captureFailure(e.reason, 'rejection');
  };
  win.addEventListener('error', onError);
  win.addEventListener('unhandledrejection', onRejection);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    win.removeEventListener('error', onError);
    win.removeEventListener('unhandledrejection', onRejection);
  };
}

/** Every failed coordinator call but a ReportService one and CurationService's plain answers, drafted as RPC, then rethrown unchanged. */
export function reportInterceptor(): Interceptor {
  return (next) => async (req) => {
    try {
      return await next(req);
    } catch (err) {
      const service = req.service.typeName;
      if (service === REPORT_SERVICE || (service === CURATION_SERVICE && CURATION_ANSWERS.has(ConnectError.from(err).code))) markReported(err);
      else void captureFailure(err, 'rpc');
      throw err;
    }
  };
}
