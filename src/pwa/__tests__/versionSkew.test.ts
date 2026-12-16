// VERSION-SKEW (PWA-464): a lazy chunk that failed because the server now serves a newer build reloads the page once;
// an unreachable server (offline, a timeout, a 5xx), the same build, or input that would be lost never reloads it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inputSeen, skewFound, startVersionSkewRecovery, type SkewDeps } from '../versionSkew';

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
    const r = startVersionSkewRecovery({ window: events, storage: memoryStorage(), fetch, reload, pageBuild: () => 'sha-now', holds: () => false });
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
