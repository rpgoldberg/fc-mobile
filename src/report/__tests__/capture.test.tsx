// LGMOB-2 U3a capture: M1 (each of the 5 sources drafts once, repeats and the daily cap), M1b (the classify gate
// through the real transport and the engine: offline never drafts), M7 (no report of a report), M9 (capture never
// throws into the app) and M11 (a build without the flag installs nothing).
import { createClient } from '@connectrpc/connect';
import { CompareService, CurationService, ReportErrorClass, ReportKind, ReportRoute, ReportService, SyncService } from '@figurecollecting/fc-api-contract';
import { render } from '@testing-library/preact';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createCoordinatorTransport } from '../../api/transport';
import { NetworkError } from '../../auth/errors';
import { ErrorBoundary } from '../../components/ui/ErrorBoundary';
import { openLocalDb, type LocalDb } from '../../storage/localDb';
import { rig } from '../../sync/__tests__/engineSupport';
import {
  captureFailure,
  captureStats,
  configureReportCapture,
  installWindowCapture,
  markReported,
  CURATION_SERVICE,
  REPORT_DAILY_CAP,
  REPORT_DEFERRED_CAP,
  REPORT_SERVICE,
  resetReportCapture,
} from '../capture';
import { listDrafts, REPORT_REPEAT_WINDOW_MS } from '../drafts';
import { draftReport, KINDS } from '../keep';
import { clearTraces, noteTrace, recentTraces } from '../traces';
import { lazy, Suspense } from 'preact/compat';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';

const ORIGIN = window.location.origin;
const T0 = Date.UTC(2026, 8, 26, 12, 0, 0);

let db: LocalDb;
let now = T0;
let drafted: Mock<() => void>;

const connectError = (code: string, status = 500) =>
  new Response(JSON.stringify({ code, message: 'server text with rem wedding' }), { status, headers: { 'content-type': 'application/json' } });

beforeEach(async () => {
  vi.stubEnv('VITE_ERROR_REPORTS', 'true');
  vi.stubEnv('VITE_BUILD_ID', 'sha-e774239');
  localStorage.clear();
  now = T0;
  db = await openLocalDb({ factory: new IDBFactory() });
  drafted = vi.fn();
  configureReportCapture({ db: async () => db, sub: () => 'user-a', now: () => now, onDraft: drafted, storage: localStorage });
});

afterEach(() => {
  resetReportCapture();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  db.close();
});

const kinds = async () => (await listDrafts(db)).map((d) => draftReport(d).kind);

describe('M1 each source drafts exactly once for a failure classify() calls an error', () => {
  it('window "error"', async () => {
    const stop = installWindowCapture(window);
    const err = new RangeError('bad index 4549660123456');
    window.dispatchEvent(new ErrorEvent('error', { error: err, message: err.message }));
    await vi.waitFor(async () => expect(await kinds()).toEqual([ReportKind.WINDOW_ERROR]));
    stop();
    // (handled here, so jsdom does not report it as uncaught)
    const handled = (e: Event) => e.preventDefault();
    window.addEventListener('error', handled);
    window.dispatchEvent(new ErrorEvent('error', { error: new RangeError('after stop'), cancelable: true }));
    window.removeEventListener('error', handled);
    await new Promise((r) => setTimeout(r, 20));
    expect(await kinds()).toEqual([ReportKind.WINDOW_ERROR]);
    expect(drafted).toHaveBeenCalledTimes(1);
  });

  it('window "error" with no error object (a cross-origin "Script error.") drafts nothing', async () => {
    const stop = installWindowCapture(window);
    window.dispatchEvent(new ErrorEvent('error', { message: 'Script error.' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(await kinds()).toEqual([]);
    stop();
  });

  it('"unhandledrejection"', async () => {
    const stop = installWindowCapture(window);
    const event = Object.assign(new Event('unhandledrejection'), { reason: new Error('x'), promise: Promise.resolve() });
    window.dispatchEvent(event);
    await vi.waitFor(async () => expect(await kinds()).toEqual([ReportKind.UNHANDLED_REJECTION]));
    stop();
  });

  it('a render error the ErrorBoundary catches', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const Bomb = (): never => {
      throw new Error('render failed for Hatsune Miku 1/7 Scale Figure');
    };
    render(<ErrorBoundary><Bomb /></ErrorBoundary>);
    await vi.waitFor(async () => expect(await kinds()).toEqual([ReportKind.RENDER]));
  });

  it('a sync pass that ends in an error (the engine catch)', async () => {
    const { server } = await rig();
    const r = await rig({ server, deps: { sync: { ...server.sync, status: async () => ({ serverNowIso: 'not an instant', cursor: '' }) as never } } });
    await r.engine.trigger('manual');
    expect(r.engine.state.value.lastError).toMatch(/server_now_iso/);
    await vi.waitFor(async () => expect(await kinds()).toEqual([ReportKind.SYNC_PASS]));
    expect(draftReport((await listDrafts(db))[0]!).errorClass).toBe(ReportErrorClass.PROTOCOL_ERROR);
  });

  it('an RPC that fails, through the real transport (reportInterceptor)', async () => {
    const client = createClient(CompareService, createCoordinatorTransport(async () => connectError('internal')));
    await expect(client.compare({})).rejects.toThrow();
    await vi.waitFor(async () => expect(await kinds()).toEqual([ReportKind.RPC]));
  });

  it('the same class, kind and route within 10 min bumps repeats; after 10 min it drafts again', async () => {
    await captureFailure(new Error('a'), 'window');
    now += REPORT_REPEAT_WINDOW_MS - 1;
    await captureFailure(new Error('b'), 'window');
    expect((await listDrafts(db)).map((d) => draftReport(d).repeats)).toEqual([1]);
    now += 1;
    await captureFailure(new Error('c'), 'window');
    expect(await listDrafts(db)).toHaveLength(2);
    // a repeat is not a new draft to prompt for
    expect(drafted).toHaveBeenCalledTimes(2);
  });

  it('a 21st new draft in a day makes no draft; the next day drafts again', async () => {
    for (let i = 0; i < REPORT_DAILY_CAP; i++) {
      await captureFailure(new Error(`e${i}`), 'window');
      now += REPORT_REPEAT_WINDOW_MS;
    }
    expect(await listDrafts(db)).toHaveLength(REPORT_DAILY_CAP);
    const day = Math.floor(now / 86_400_000);
    // still the same UTC day? move to its last minute if not past it
    if (Math.floor(now / 86_400_000) !== day) throw new Error('test crossed a day');
    await captureFailure(new Error('21st'), 'render');
    expect(await listDrafts(db)).toHaveLength(REPORT_DAILY_CAP);
    expect(captureStats().capped).toBe(1);
    now = (day + 1) * 86_400_000;
    await captureFailure(new Error('next day'), 'render');
    expect((await listDrafts(db)).some((d) => draftReport(d).kind === ReportKind.RENDER)).toBe(true);
  });

  it('a signed-out failure drafts with no owner and no traces, though the ring holds an id; signed in, it carries it', async () => {
    // ids on (a diag build, a region that defaults them on, the choice stored on) and one id in the ring
    vi.stubEnv('VITE_DIAG_IDS', 'true');
    localStorage.setItem('fc-diag-ids', 'on');
    noteTrace(TRACE);
    expect(recentTraces()).toEqual([TRACE]);
    configureReportCapture({ db: async () => db, sub: () => undefined, now: () => now, storage: localStorage });
    await captureFailure(new Error('x'), 'window');
    const [d] = await listDrafts(db);
    expect(d!.owner).toBeNull();
    expect(draftReport(d!).traces).toEqual([]);
    configureReportCapture({ db: async () => db, sub: () => 'user-a', now: () => now, storage: localStorage });
    await captureFailure(new Error('y'), 'render');
    const signedIn = (await listDrafts(db)).find((x) => x.owner === 'user-a')!;
    expect(draftReport(signedIn).traces).toEqual([TRACE]);
    clearTraces();
  });

  it('S1: an owner known only later (the session still starting) is awaited; the draft is never owner null meanwhile', async () => {
    let resolve!: (sub: string | undefined) => void;
    const known = new Promise<string | undefined>((r) => (resolve = r));
    configureReportCapture({ db: async () => db, sub: () => known, now: () => now, storage: localStorage });
    const kept = captureFailure(new RangeError('boot'), 'window');
    await new Promise((r) => setTimeout(r, 20));
    expect(await listDrafts(db)).toEqual([]);
    resolve('user-a');
    await kept;
    expect((await listDrafts(db)).map((d) => d.owner)).toEqual(['user-a']);
  });

  it('F-1: while the owner is pending, at most 20 captures are held; the rest are dropped, counted', async () => {
    let resolve!: (sub: string | undefined) => void;
    const known = new Promise<string | undefined>((r) => (resolve = r));
    configureReportCapture({ db: async () => db, sub: () => known, now: () => now, storage: localStorage });
    const kinds = ['window', 'rejection', 'render', 'sync', 'rpc'] as const;
    const held = Array.from({ length: 30 }, (_, i) => captureFailure(new RangeError(`boot ${i}`), kinds[i % 5]!));
    expect(REPORT_DEFERRED_CAP).toBe(20);
    expect(captureStats().overflow).toBe(10);
    resolve('user-a');
    await Promise.all(held);
    const s = captureStats();
    expect(s.drafts + s.repeats + s.capped).toBe(20);
    // released: the next pending capture is held again
    configureReportCapture({ db: async () => db, sub: () => Promise.resolve('user-a'), now: () => now, storage: localStorage });
    await captureFailure(new RangeError('after'), 'window');
    expect(captureStats().overflow).toBe(10);
  });

  it('S1: an owner that cannot be known (the session would not start) drops the capture, counted', async () => {
    configureReportCapture({ db: async () => db, sub: () => Promise.reject(new Error('no store')), now: () => now, storage: localStorage });
    await captureFailure(new RangeError('boot'), 'window');
    expect(await listDrafts(db)).toEqual([]);
    expect(captureStats().failed).toBe(1);
  });
});

describe('B1 a chunk the browser could not fetch is never drafted, on any source', () => {
  // fresh objects each time: one already drafted would be skipped as seen, which proves nothing
  const failedImports = () => [
    new TypeError('Failed to fetch dynamically imported module: https://app/assets/FigureDetail-AbCdEf12.js'), // Chromium
    new TypeError('Importing a module script failed.'), // WebKit
    new TypeError('error loading dynamically imported module: https://app/assets/x-AbCdEf12.js'), // Firefox
    new Error('Unable to preload CSS for /assets/FigureDetail-AbCdEf12.css'), // Vite's preload helper
  ];

  it.each(['window', 'rejection', 'render', 'sync', 'rpc'] as const)('online, source %s: 0 drafts', async (kind) => {
    for (const err of failedImports()) await captureFailure(err, kind);
    expect(await listDrafts(db)).toEqual([]);
  });

  it('offline: a lazy() route whose chunk cannot be fetched makes no draft', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const Detail = lazy(() => Promise.reject(failedImports()[0]) as Promise<{ default: () => null }>);
    render(
      <ErrorBoundary>
        <Suspense fallback={<p>loading</p>}>
          <Detail />
        </Suspense>
      </ErrorBoundary>,
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(await listDrafts(db)).toEqual([]);
  });

  it("offline: D2's TypeError exception is off (a code bug's TypeError waits for a failure seen online)", async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await captureFailure(new TypeError("Cannot read properties of undefined (reading 'x')"), 'window');
    await captureFailure(new TypeError('x is not a function'), 'render');
    expect(await listDrafts(db)).toEqual([]);
    // an Error that is not a TypeError is still drafted offline (classify calls it an error)
    await captureFailure(new RangeError('bad'), 'render');
    expect(await listDrafts(db)).toHaveLength(1);
  });

  it('F-3: an error that only QUOTES a failed-import message inside a longer one is a real failure, drafted', async () => {
    await captureFailure(new Error('retry gave up after: Failed to fetch dynamically imported module: x'), 'window');
    await captureFailure(new RangeError('cache said "Importing a module script failed."'), 'render');
    expect(await listDrafts(db)).toHaveLength(2);
  });

  it('online: a TypeError subclass with its own name is not taken for a code bug (only a plain TypeError is)', async () => {
    await captureFailure(Object.assign(new TypeError('x'), { name: 'FetchFailed' }), 'window');
    expect(await listDrafts(db)).toEqual([]);
  });
});

describe('M1b the gate: only what classify() calls an error, through the real transport and the engine', () => {
  async function engineOver(fetch: () => Promise<Response>) {
    const transport = createCoordinatorTransport(fetch);
    const base = await rig();
    return rig({ deps: { sync: createClient(SyncService, transport) } }).then((r) => ({ ...r, base }));
  }

  it('a NetworkError through the transport and the engine makes 0 drafts', async () => {
    const r = await engineOver(async () => {
      throw new NetworkError(new TypeError('Failed to fetch'));
    });
    await r.engine.trigger('manual');
    expect(r.engine.state.value.reachability).toBe('unreachable');
    await new Promise((res) => setTimeout(res, 20));
    expect(await listDrafts(db)).toEqual([]);
  });

  it('a Code.Internal through the transport and the engine makes exactly 1 draft (the RPC one)', async () => {
    const r = await engineOver(async () => connectError('internal'));
    await r.engine.trigger('manual');
    expect(r.engine.state.value.lastError).not.toBeNull();
    expect(r.engine.state.value.reachability).not.toBe('unreachable');
    await vi.waitFor(async () => expect(await kinds()).toEqual([ReportKind.RPC]));
    await new Promise((res) => setTimeout(res, 20));
    expect(await kinds()).toEqual([ReportKind.RPC]);
  });

  it('paused (Unauthenticated) makes 0 drafts', async () => {
    const r = await engineOver(async () => connectError('unauthenticated', 401));
    await r.engine.trigger('manual');
    expect(r.engine.state.value.lastError).not.toBeNull();
    await new Promise((res) => setTimeout(res, 20));
    expect(await listDrafts(db)).toEqual([]);
  });

  it('30 min of offline passes on the backoff (fake clock) make 0 drafts and 0 prompts', async () => {
    const r = await engineOver(async () => {
      throw new NetworkError(new TypeError('Failed to fetch'));
    });
    let elapsed = 0;
    let passes = 0;
    while (elapsed < 30 * 60_000 && passes < 500) {
      await r.engine.trigger('retry');
      expect(r.engine.state.value.reachability).toBe('unreachable');
      passes++;
      elapsed += Math.max(1_000, ...r.timers.delays());
    }
    expect(elapsed).toBeGreaterThanOrEqual(30 * 60_000);
    await new Promise((res) => setTimeout(res, 20));
    expect(await listDrafts(db)).toEqual([]);
    expect(drafted).not.toHaveBeenCalled();
  });

  it.each([
    ['an unhandled TypeError: Failed to fetch', 'rejection' as const, new TypeError('Failed to fetch'), 0],
    ['an AbortError', 'rejection' as const, new DOMException('aborted', 'AbortError'), 0],
    ['an AuthRequiredError', 'window' as const, Object.assign(new Error('x'), { name: 'AuthRequiredError' }), 0],
    // a TypeError thrown synchronously or in a render is a code bug, never a fetch failure
    ['a TypeError thrown on the window', 'window' as const, new TypeError("Cannot read properties of undefined (reading 'x')"), 1],
    ['a TypeError in a render', 'render' as const, new TypeError('x is not a function'), 1],
    ['a TypeError from a sync pass', 'sync' as const, new TypeError('Failed to fetch'), 0],
  ])('%s (source %s)', async (_name, kind, err, n) => {
    await captureFailure(err, kind);
    expect(await listDrafts(db)).toHaveLength(n);
  });
});

describe('M7 no report of a report', () => {
  it("the interceptor's ReportService name is the contract's, and every source maps to its ReportKind", () => {
    expect(REPORT_SERVICE).toBe(ReportService.typeName);
    expect(KINDS).toEqual({
      window: ReportKind.WINDOW_ERROR,
      rejection: ReportKind.UNHANDLED_REJECTION,
      render: ReportKind.RENDER,
      sync: ReportKind.SYNC_PASS,
      rpc: ReportKind.RPC,
    });
  });

  it('a failed ReportService call through the transport makes no draft', async () => {
    const client = createClient(ReportService, createCoordinatorTransport(async () => connectError('internal')));
    await expect(client.submit({})).rejects.toThrow();
    await new Promise((res) => setTimeout(res, 20));
    expect(await listDrafts(db)).toEqual([]);
  });

  it.each([
    ['permission_denied', 403],
    ['not_found', 404],
    ['unimplemented', 501],
  ])('correcting heights: the answer %s is no fault and makes no draft, by whatever way it comes', async (code, status) => {
    const client = createClient(CurationService, createCoordinatorTransport(async () => connectError(code, status)));
    for (const call of [() => client.getCapabilities({}), () => client.getHeight({}), () => client.setHeight({}), () => client.undoHeight({})]) {
      const err = await call().then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      await captureFailure(err, 'rejection');
    }
    await new Promise((res) => setTimeout(res, 20));
    expect(await listDrafts(db)).toEqual([]);
  });

  it('the same answers of another service still draft', async () => {
    const client = createClient(CompareService, createCoordinatorTransport(async () => connectError('permission_denied', 403)));
    await expect(client.compare({})).rejects.toThrow();
    await vi.waitFor(async () => expect(await kinds()).toEqual([ReportKind.RPC]));
  });

  it('correcting heights: an internal error drafts, and the report holds no height, state or id of the change', async () => {
    const client = createClient(CurationService, createCoordinatorTransport(async () => connectError('internal')));
    const sent = { headId: 'b0000001-0000-4000-8000-000000000001', heightMm: 2317, expectedState: 'state-abc', requestId: 'c0000001-0000-4000-8000-000000000001' };
    await expect(client.setHeight(sent)).rejects.toThrow();
    await vi.waitFor(async () => expect(await kinds()).toEqual([ReportKind.RPC]));
    const kept = JSON.stringify(await listDrafts(db));
    for (const value of Object.values(sent)) expect(kept).not.toContain(String(value));
    expect(CURATION_SERVICE).toBe(CurationService.typeName);
  });

  it('an error the sender marked makes no draft from any source', async () => {
    const stop = installWindowCapture(window);
    const err = new Error('send path');
    markReported(err);
    window.dispatchEvent(new ErrorEvent('error', { error: err }));
    await captureFailure(err, 'sync');
    await new Promise((res) => setTimeout(res, 20));
    expect(await listDrafts(db)).toEqual([]);
    stop();
  });

  it('one error seen by two sources drafts once', async () => {
    const err = new Error('twice');
    await captureFailure(err, 'rpc');
    await captureFailure(err, 'sync');
    expect(await kinds()).toEqual([ReportKind.RPC]);
  });
});

describe('M9 capture never throws into the app', () => {
  it('a store that will not open, a full store and a closed one are swallowed and counted', async () => {
    configureReportCapture({ db: () => Promise.reject(new Error('blocked')), sub: () => 'user-a', now: () => now, storage: localStorage });
    await expect(captureFailure(new Error('a'), 'window')).resolves.toBeUndefined();
    db.close();
    configureReportCapture({ db: async () => db, sub: () => 'user-a', now: () => now, storage: localStorage });
    await expect(captureFailure(new Error('b'), 'window')).resolves.toBeUndefined();
    const quota = await openLocalDb({ factory: new IDBFactory() });
    vi.spyOn(quota, 'transaction').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    configureReportCapture({ db: async () => quota, sub: () => 'user-a', now: () => now, storage: localStorage });
    await expect(captureFailure(new Error('c'), 'window')).resolves.toBeUndefined();
    expect(captureStats().failed).toBe(3);
  });

  it('a page context that throws, a sub that throws and a blocked localStorage are swallowed', async () => {
    const refusing = { getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); } } as unknown as Storage;
    configureReportCapture({ db: async () => db, sub: () => { throw new Error('sub'); }, now: () => now, storage: refusing });
    await expect(captureFailure(new Error('a'), 'window')).resolves.toBeUndefined();
    configureReportCapture({ db: async () => db, sub: () => 'user-a', now: () => now, storage: refusing, onDraft: () => { throw new Error('listener'); } });
    await expect(captureFailure(new Error('b'), 'render')).resolves.toBeUndefined();
    expect((await listDrafts(db)).length).toBe(1);
  });

  it('the window listeners never throw out of a handler', () => {
    configureReportCapture({ db: () => { throw new Error('sync throw'); }, sub: () => 'user-a', now: () => now, storage: localStorage });
    const stop = installWindowCapture(window);
    expect(() => window.dispatchEvent(new ErrorEvent('error', { error: new Error('x') }))).not.toThrow();
    stop();
  });
});

describe('M11 a build without VITE_ERROR_REPORTS: nothing', () => {
  it('installs 0 listeners, drafts nothing and adds no interceptor', async () => {
    vi.stubEnv('VITE_ERROR_REPORTS', '');
    const add = vi.spyOn(window, 'addEventListener');
    const stop = installWindowCapture(window);
    expect(add).not.toHaveBeenCalled();
    stop();
    await captureFailure(new Error('x'), 'window');
    const client = createClient(CompareService, createCoordinatorTransport(async () => connectError('internal')));
    await expect(client.compare({})).rejects.toThrow();
    await new Promise((res) => setTimeout(res, 20));
    expect(await listDrafts(db)).toEqual([]);
  });

  it('with no sink configured a capture is a no-op', async () => {
    resetReportCapture();
    await expect(captureFailure(new Error('x'), 'window')).resolves.toBeUndefined();
    expect(await listDrafts(db)).toEqual([]);
  });
});

describe('the draft is built from the page as it is at the failure', () => {
  it('route, origin and build id from the page; frames of its loaded scripts only', async () => {
    window.history.pushState({}, '', '/settings?q=rem');
    const s = document.createElement('script');
    s.src = `${ORIGIN}/assets/index-CytBImef.js`;
    document.head.append(s);
    const err = new Error('x');
    Object.defineProperty(err, 'stack', { value: `Error: x\n    at a (${ORIGIN}/assets/index-CytBImef.js:1:2)\n    at b (${ORIGIN}/assets/other-AAAAAAAA.js:3:4)` });
    await captureFailure(err, 'window');
    const r = draftReport((await listDrafts(db))[0]!);
    expect(r.route).toBe(ReportRoute.SETTINGS);
    expect(r.frames.map((f) => f.asset)).toEqual(['assets/index-CytBImef.js']);
    expect(r.buildId).toBe('sha-e774239');
    s.remove();
    window.history.pushState({}, '', '/');
  });

  it('a build id that does not fit the contract makes no draft (never a made-up one)', async () => {
    vi.stubEnv('VITE_BUILD_ID', 'local-build');
    await captureFailure(new Error('x'), 'window');
    expect(await listDrafts(db)).toEqual([]);
    expect(captureStats().invalid).toBe(1);
  });
});
