// VERSION-SKEW (PWA-464): a lazy chunk that failed because the server now serves a newer build reloads the page once;
// an unreachable server (offline, a timeout, a 5xx), the same build, or input that would be lost never reloads it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PAGE_LOCK,
  holdPageLock,
  inputSeen,
  otherPagesOpen,
  skewFound,
  startSkewRecoveryIn,
  startVersionSkewRecovery,
  workerTakesOver,
  type SkewDeps,
} from '../versionSkew';

const KEY = 'fc-skew-reload';
const page = (build: string) => `<!doctype html><html><head><meta name="fc-build" content="${build}" /></head><body></body></html>`;

function memoryStorage(seed: Record<string, string> = {}) {
  const m = new Map(Object.entries(seed));
  return {
    getItem: vi.fn((k: string) => m.get(k) ?? null),
    setItem: vi.fn((k: string, v: string) => void m.set(k, v)),
    removeItem: vi.fn((k: string) => void m.delete(k)),
    has: (k: string) => m.has(k),
  };
}

function rig(over: Partial<SkewDeps> & { serverBuild?: string; storage?: SkewDeps['storage'] } = {}) {
  const events = new EventTarget();
  const reload = vi.fn();
  const storage = 'storage' in over ? over.storage : memoryStorage();
  const fetch =
    over.fetch ?? vi.fn(async () => new Response(page(over.serverBuild ?? 'sha-next'), { status: 200, headers: { 'content-type': 'text/html' } }));
  const recovery = startVersionSkewRecovery({
    window: events,
    storage,
    fetch,
    reload,
    pageBuild: () => 'sha-now',
    holds: over.holds ?? (() => false),
    workerUpdate: over.workerUpdate ?? (async () => false),
    timeoutMs: over.timeoutMs ?? 50,
  });
  /** A lazy chunk failed to load, as Vite's preload helper reports it. */
  const chunkFails = async () => {
    const e = new Event('vite:preloadError', { cancelable: true });
    (e as Event & { payload: unknown }).payload = new TypeError('Failed to fetch dynamically imported module: http://x/assets/a.js');
    events.dispatchEvent(e);
    await recovery.idle();
    return e;
  };
  return { reload, fetch, storage, chunkFails, recovery };
}

beforeEach(() => {
  skewFound.value = false;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('VERSION-SKEW: a chunk failure while the server serves a newer build', () => {
  it('reloads once, noting the reload for the next page life, and never cancels the error', async () => {
    const r = rig();
    const e = await r.chunkFails();
    expect(r.reload).toHaveBeenCalledTimes(1);
    expect(r.storage?.setItem).toHaveBeenCalledWith(KEY, expect.any(String));
    expect(e.defaultPrevented).toBe(false);
    expect(r.fetch).toHaveBeenCalledWith('/index.html', expect.objectContaining({ cache: 'no-store' }));
  });

  it('a second failure in the same page life does not reload again; the prompt offers it instead', async () => {
    const r = rig();
    await r.chunkFails();
    await r.chunkFails();
    expect(r.reload).toHaveBeenCalledTimes(1);
    expect(skewFound.value).toBe(true);
  });

  it('right after its reload (the note is there at start), a failure does not reload; the note is cleared', async () => {
    const storage = memoryStorage({ [KEY]: '1' });
    const r = rig({ storage });
    expect(storage.has(KEY)).toBe(false);
    await r.chunkFails();
    expect(r.reload).not.toHaveBeenCalled();
    expect(skewFound.value).toBe(true);
  });

  it('with no timeout given, the check still carries one (the default) and reloads', async () => {
    const events = new EventTarget();
    const reload = vi.fn();
    const fetch = vi.fn(async (_: string, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(page('sha-next'), { status: 200 });
    });
    const r = startVersionSkewRecovery({ window: events, storage: memoryStorage(), fetch, reload, pageBuild: () => 'sha-now', holds: () => false, workerUpdate: async () => false });
    events.dispatchEvent(new Event('vite:preloadError'));
    await r.idle();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('chunks failing together ask the server once and reload once', async () => {
    const r = rig();
    await Promise.all([r.chunkFails(), r.chunkFails(), r.chunkFails()]);
    expect(r.fetch).toHaveBeenCalledTimes(1);
    expect(r.reload).toHaveBeenCalledTimes(1);
  });
});

describe('VERSION-SKEW: no reload where it could lose a page that works', () => {
  it.each<[string, SkewDeps['fetch']]>([
    ['offline (the fetch fails)', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch')))],
    // even a body that names another build: only a 200 is the server's answer
    ['a 5xx', vi.fn(async () => new Response(page('sha-next'), { status: 503 }))],
    ['a 404 for the page itself', vi.fn(async () => new Response(page('sha-next'), { status: 404 }))],
    ['a redirect (a login in front)', vi.fn(async () => Object.defineProperty(new Response(page('sha-next')), 'redirected', { value: true }))],
    ['the holding page (no build named)', vi.fn(async () => new Response('<!doctype html><title>soon</title>', { status: 200 }))],
    ['a page naming an empty build', vi.fn(async () => new Response(page(''), { status: 200 }))],
  ])('%s: no reload, no prompt', async (_, fetch) => {
    const r = rig({ fetch });
    await r.chunkFails();
    expect(r.reload).not.toHaveBeenCalled();
    expect(skewFound.value).toBe(false);
  });

  it('a timeout: the check gives up and nothing reloads', async () => {
    const fetch = vi.fn(
      (_: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))),
    );
    const r = rig({ fetch, timeoutMs: 20 });
    await r.chunkFails();
    expect(r.reload).not.toHaveBeenCalled();
    expect(skewFound.value).toBe(false);
  });

  it('the same build served (a chunk missing from this very build): no reload, so no loop', async () => {
    const r = rig({ serverBuild: 'sha-now' });
    await r.chunkFails();
    expect(r.reload).not.toHaveBeenCalled();
    expect(skewFound.value).toBe(false);
  });

  it('held: no reload; the prompt offers it, and a failure once not held still may', async () => {
    let held = true;
    const r = rig({ holds: () => held });
    await r.chunkFails();
    expect(r.reload).not.toHaveBeenCalled();
    expect(skewFound.value).toBe(true);
    held = false;
    await r.chunkFails();
    expect(r.reload).toHaveBeenCalledTimes(1);
  });

  it('no sessionStorage to note the reload in (absent, or throwing): never reloads, so it cannot loop', async () => {
    const none = rig({ storage: undefined });
    await none.chunkFails();
    expect(none.reload).not.toHaveBeenCalled();
    const throwing = memoryStorage();
    throwing.setItem.mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    const t = rig({ storage: throwing });
    await t.chunkFails();
    expect(t.reload).not.toHaveBeenCalled();
    expect(skewFound.value).toBe(true);
    const unreadable = memoryStorage();
    unreadable.getItem.mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    const u = rig({ storage: unreadable });
    await u.chunkFails();
    expect(u.reload).not.toHaveBeenCalled();
  });
});

// The app has no app-wide unsaved-input signal, so (the orchestrator's rule) the reload is automatic only while the page
// boots: before the person's first input in this page life nothing can have been typed. Every later failure keeps the
// page and offers Reload (the prompt, and the error screen's Reload first).
describe('VERSION-SKEW: automatic only before the first input', () => {
  it.each(['pointerdown', 'touchstart', 'keydown', 'input'])('after a %s: no automatic reload, the prompt offers it', async (kind) => {
    const page = new EventTarget();
    const sawInput = inputSeen(page);
    expect(sawInput()).toBe(false);
    page.dispatchEvent(new Event(kind));
    expect(sawInput()).toBe(true);
    const r = rig({ holds: sawInput });
    await r.chunkFails();
    expect(r.reload).not.toHaveBeenCalled();
    expect(skewFound.value).toBe(true);
  });

  it('a control that stops its events from bubbling still counts (watched in the capture phase)', () => {
    const sawInput = inputSeen(window);
    const button = document.createElement('button');
    button.addEventListener('pointerdown', (e) => e.stopPropagation());
    document.body.append(button);
    button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(sawInput()).toBe(true);
    button.remove();
  });

  it('other events (a scroll, a resize, focus) are not input: the boot reload still happens', async () => {
    const page = new EventTarget();
    const sawInput = inputSeen(page);
    for (const kind of ['scroll', 'resize', 'focus', 'visibilitychange']) page.dispatchEvent(new Event(kind));
    expect(sawInput()).toBe(false);
    const r = rig({ holds: sawInput });
    await r.chunkFails();
    expect(r.reload).toHaveBeenCalledTimes(1);
  });
});

// A page no worker controls while the new build's worker installs. With no other app page open (none holds N), that
// worker activates and claims this page (it then runs N+1): a reload of ours would race it, be claimed by N's worker
// first, and hold N+1 back. So we leave the page to it. With another page open, the new worker waits: our reload into N
// is the consistent build, and the plugin's prompt then offers N+1.
describe('VERSION-SKEW: a new worker that will activate takes the page', () => {
  it('no reload, no note, no skew prompt while the worker takes the page; a later failure without one still reloads', async () => {
    let worker = true;
    const r = rig({ workerUpdate: async () => worker });
    await r.chunkFails();
    expect(r.reload).not.toHaveBeenCalled();
    expect(r.storage?.setItem).not.toHaveBeenCalled();
    expect(skewFound.value).toBe(false);
    worker = false;
    await r.chunkFails();
    expect(r.reload).toHaveBeenCalledTimes(1);
    expect(skewFound.value).toBe(true);
  });

  type Reg = { active: object | null; installing: object | null; waiting: object | null; update: () => Promise<unknown> };
  const container = (reg: Reg | undefined, controller: object | null = null) => ({
    controller,
    getRegistration: vi.fn(async () => reg),
  });
  const reg = (over: Partial<Reg> = {}): Reg => ({ active: {}, installing: null, waiting: null, update: vi.fn(async () => undefined), ...over });
  /** A registration whose update finds the new build's worker installing. */
  const updating = () => {
    const r = reg();
    r.update = vi.fn(async () => {
      r.installing = {};
    });
    return r;
  };
  const alone = async () => false;

  it('alone (no other app page holds N) and the update finds the new build: the worker takes the page', async () => {
    const r = updating();
    expect(await workerTakesOver(container(r) as never, alone, 50)).toBe(true);
    expect(r.update).toHaveBeenCalledTimes(1);
    expect(await workerTakesOver(container(reg({ waiting: {} })) as never, alone, 50)).toBe(true);
  });

  it('another app page open (it holds N, so the new worker waits), or not known: we reload into N', async () => {
    const r = updating();
    expect(await workerTakesOver(container(r) as never, async () => true, 50)).toBe(false);
    expect(await workerTakesOver(container(updating()) as never, async () => undefined, 50)).toBe(false);
    expect(r.update).not.toHaveBeenCalled();
  });

  it('no worker support, a controlled page, no registration, none active yet, or nothing new: we reload', async () => {
    expect(await workerTakesOver(undefined, alone, 50)).toBe(false);
    const controlled = reg();
    expect(await workerTakesOver(container(controlled, {}) as never, alone, 50)).toBe(false);
    expect(controlled.update).not.toHaveBeenCalled();
    expect(await workerTakesOver(container(undefined) as never, alone, 50)).toBe(false);
    expect(await workerTakesOver(container(reg({ active: null, installing: {} })) as never, alone, 50)).toBe(false);
    expect(await workerTakesOver(container(reg()) as never, alone, 50)).toBe(false);
  });

  it('an update or a lookup that fails or never answers: we reload (after the timeout at most)', async () => {
    const failing = reg({ update: vi.fn(async () => Promise.reject(new TypeError('sw.js 404'))) });
    expect(await workerTakesOver(container(failing) as never, alone, 50)).toBe(false);
    const lookupFails = { controller: null, getRegistration: vi.fn(async () => Promise.reject(new DOMException('no', 'SecurityError'))) };
    expect(await workerTakesOver(lookupFails as never, alone, 50)).toBe(false);
    const started = Date.now();
    expect(await workerTakesOver(container(reg({ update: () => new Promise(() => undefined) })) as never, alone, 50)).toBe(false);
    expect(await workerTakesOver(container(updating()) as never, () => new Promise(() => undefined), 50)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

// Every app page holds a shared Web Lock while it lives; the lock manager's snapshot shows every page of the origin.
describe('VERSION-SKEW: other app pages open', () => {
  const locks = (names: string[]) => ({ query: vi.fn(async () => ({ held: names.map((name) => ({ name, mode: 'shared' })), pending: [] })) });

  it('counts the held page locks: this page alone is false, two or more is true; other locks do not count', async () => {
    expect(await otherPagesOpen(locks([PAGE_LOCK]) as never)).toBe(false);
    expect(await otherPagesOpen(locks([PAGE_LOCK, 'fc-sync', 'other']) as never)).toBe(false);
    expect(await otherPagesOpen(locks([PAGE_LOCK, PAGE_LOCK]) as never)).toBe(true);
  });

  it('no lock manager, a failed query, or none held at all (this page could not take its own): not known', async () => {
    expect(await otherPagesOpen(undefined)).toBeUndefined();
    expect(await otherPagesOpen({ query: vi.fn(async () => Promise.reject(new DOMException('no', 'SecurityError'))) } as never)).toBeUndefined();
    expect(await otherPagesOpen(locks([]) as never)).toBeUndefined();
  });

  it('a page takes its lock shared and keeps it for its life; no lock manager or a refused request is harmless', async () => {
    let held: Promise<unknown> | undefined;
    const request = vi.fn((_name: string, _opts: LockOptions, cb: () => Promise<unknown>) => {
      held = cb();
      return held;
    });
    holdPageLock({ request } as never);
    expect(request).toHaveBeenCalledWith(PAGE_LOCK, { mode: 'shared' }, expect.any(Function));
    const settled = await Promise.race([held!.then(() => 'released'), new Promise((r) => setTimeout(() => r('held'), 30))]);
    expect(settled).toBe('held');
    expect(() => holdPageLock(undefined)).not.toThrow();
    holdPageLock({ request: vi.fn(() => Promise.reject(new DOMException('no', 'SecurityError'))) } as never);
    holdPageLock({
      request: vi.fn(() => {
        throw new TypeError('no');
      }),
    } as never);
  });
});

// The wiring main.tsx runs: the page's own storage, fetch, reload, build meta, input, locks and worker.
describe('VERSION-SKEW: started on a page', () => {
  function fakePage(over: { storage?: 'throws' | 'none'; locks?: boolean; serviceWorker?: object } = {}) {
    const target = new EventTarget();
    const reload = vi.fn();
    const request = vi.fn(() => new Promise(() => undefined));
    const query = vi.fn(async () => ({ held: [{ name: PAGE_LOCK }], pending: [] }));
    const doc = document.implementation.createHTMLDocument('p');
    doc.head.innerHTML = '<meta name="fc-build" content="sha-now" />';
    const navigator: Record<string, unknown> = {};
    if (over.locks !== false) navigator.locks = { request, query };
    if (over.serviceWorker) navigator.serviceWorker = over.serviceWorker;
    const win = {
      addEventListener: target.addEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      get sessionStorage() {
        if (over.storage === 'throws') throw new DOMException('blocked', 'SecurityError');
        return memoryStorage();
      },
      fetch: vi.fn(async () => new Response(page('sha-next'), { status: 200 })),
      location: { reload },
      document: doc,
      navigator,
    };
    const failChunk = async (recovery: { idle(): Promise<void> }) => {
      target.dispatchEvent(new Event('vite:preloadError'));
      await recovery.idle();
    };
    return { win, reload, request, query, failChunk, target };
  }

  it('reads the page build from its meta, asks its own server, and reloads once before any input', async () => {
    const p = fakePage();
    const recovery = startSkewRecoveryIn(p.win as never);
    await p.failChunk(recovery);
    expect(p.win.fetch).toHaveBeenCalledWith('/index.html', expect.objectContaining({ cache: 'no-store' }));
    expect(p.reload).toHaveBeenCalledTimes(1);
    expect(p.request).toHaveBeenCalledWith(PAGE_LOCK, { mode: 'shared' }, expect.any(Function));
  });

  it('after input on the page: no reload, the prompt offers it', async () => {
    const p = fakePage();
    const recovery = startSkewRecoveryIn(p.win as never);
    p.target.dispatchEvent(new Event('keydown'));
    await p.failChunk(recovery);
    expect(p.reload).not.toHaveBeenCalled();
    expect(skewFound.value).toBe(true);
  });

  it('sessionStorage that throws on access: never reloads', async () => {
    const p = fakePage({ storage: 'throws' });
    const recovery = startSkewRecoveryIn(p.win as never);
    await p.failChunk(recovery);
    expect(p.reload).not.toHaveBeenCalled();
  });

  it('a page alone with a new worker on its way leaves the page to it; no lock manager means not known, so it reloads', async () => {
    const reg = { active: {}, installing: null as object | null, waiting: null, update: vi.fn(async () => void (reg.installing = {})) };
    const sw = { controller: null, getRegistration: vi.fn(async () => reg) };
    const alone = fakePage({ serviceWorker: sw });
    await alone.failChunk(startSkewRecoveryIn(alone.win as never));
    expect(alone.query).toHaveBeenCalled();
    expect(alone.reload).not.toHaveBeenCalled();
    reg.installing = null;
    const noLocks = fakePage({ serviceWorker: sw, locks: false });
    await noLocks.failChunk(startSkewRecoveryIn(noLocks.win as never));
    expect(noLocks.reload).toHaveBeenCalledTimes(1);
  });
});
