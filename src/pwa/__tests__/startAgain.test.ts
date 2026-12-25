// public/start-again.js: the page starts again when a start file does not load. The script runs as it is imported, on this
// document; the browser parts are run in e2e/start-retry.spec.ts.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HTML = readFileSync(path.resolve(__dirname, '../../../index.html'), 'utf8');
const JS = 'text/javascript';
const CSS = 'text/css';
const COUNT = '/start-repeated.txt';

type Answer = { status?: number; type?: string; body?: 'hangs' | 'slow' } | 'fails' | 'hangs';

let answers: Record<string, Answer | Answer[]>;
let asked: { url: string; cache?: string; init: RequestInit }[];
let reload: ReturnType<typeof vi.fn>;
let navigation: { type: string } | undefined;
let online: boolean;

const pathOf = (url: string) => new URL(url, 'http://localhost').pathname;

/** A body that comes in pieces, 6 s apart ('slow'), or stops after the first ('hangs'). */
function body(kind: 'hangs' | 'slow' | undefined, signal: AbortSignal | null | undefined): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull: (c) =>
      new Promise<void>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        const next = () => {
          sent += 1;
          if (sent > 4) c.close();
          else c.enqueue(new Uint8Array(8));
          resolve();
        };
        if (kind === undefined || sent === 0) next();
        else if (kind === 'slow') setTimeout(next, 6_000);
      }),
  });
}

const fetchStub = vi.fn((url: string, init: RequestInit = {}) => {
  const at = pathOf(url);
  asked.push({ url: at, init, ...(init.cache === undefined ? {} : { cache: init.cache }) });
  const all = answers[at];
  const answer = Array.isArray(all) ? (all.length > 1 ? all.shift()! : all[0]!) : (all ?? {});
  if (answer === 'fails') return Promise.reject(new TypeError('Failed to fetch'));
  if (answer === 'hangs') return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  const type = answer.type ?? (at.endsWith('.css') ? CSS : JS);
  return Promise.resolve(new Response(body(answer.body, init.signal), { status: answer.status ?? 200, headers: { 'content-type': type } }));
});

/** The page as the browser has it: index.html's own body, the start files in its head, the app's root empty or not. */
function page({ up = false, css = true }: { up?: boolean; css?: boolean } = {}) {
  document.head.innerHTML =
    '<script type="module" crossorigin src="/assets/index-1.js"></script>' +
    '<link rel="modulepreload" crossorigin href="/assets/store-1.js">' +
    '<link rel="stylesheet" crossorigin href="/assets/index-1.css">';
  document.body.innerHTML = HTML.slice(HTML.indexOf('<body>') + 6, HTML.indexOf('</body>')).replace(/<script[^>]*><\/script>/g, '');
  if (up) document.getElementById('app')!.innerHTML = '<main></main>';
  const sheet = document.querySelector('link[rel=stylesheet]')!;
  Object.defineProperty(sheet, 'sheet', {
    configurable: true,
    value: css ? { cssRules: [1] } : Object.defineProperty({}, 'cssRules', { get: () => { throw new DOMException('no', 'SecurityError'); } }),
  });
}

const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const run = async (also = '/assets/OidcSession-1.js /assets/auth-1.js') => {
  const tag = document.createElement('script');
  tag.dataset['also'] = also;
  Object.defineProperty(document, 'currentScript', { configurable: true, get: () => tag });
  vi.resetModules();
  // @ts-expect-error a classic script, served as it is: it exports nothing and has no types
  await import('../../../public/start-again.js');
  await settle();
};
const started = () => asked.filter((a) => a.url !== COUNT).map((a) => a.url);
const link = () => document.querySelector<HTMLAnchorElement>('.pre-splash__again')!;
const said = () => document.querySelector('.pre-splash__status')!.textContent;
/** Words and link shown at once, not by their CSS delays. */
const helpNow = () => document.querySelector('.pre-splash__help--now') !== null;
const slowWords = () => document.querySelector<HTMLElement>('.pre-splash__slow')!;
const press = () => link().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
let readyState: DocumentReadyState;
/** What the script listens for on the window, which every test shares: taken off again after each. */
let listening: [string, EventListener][];
const listen = window.addEventListener.bind(window);

beforeEach(() => {
  vi.useFakeTimers();
  listening = [];
  vi.stubGlobal('addEventListener', (type: string, listener: EventListener, options?: AddEventListenerOptions) => {
    listening.push([type, listener]);
    listen(type, listener, options);
  });
  answers = {};
  asked = [];
  navigation = { type: 'navigate' };
  online = true;
  readyState = 'complete';
  reload = vi.fn();
  fetchStub.mockClear();
  vi.stubGlobal('fetch', fetchStub);
  vi.stubGlobal('location', { reload, href: 'http://localhost/callback?code=c&state=s' });
  vi.spyOn(performance, 'getEntriesByType').mockImplementation(() => (navigation === undefined ? [] : [navigation]) as unknown as PerformanceEntryList);
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
  vi.spyOn(document, 'readyState', 'get').mockImplementation(() => readyState);
});
afterEach(() => {
  for (const [type, listener] of listening) window.removeEventListener(type, listener);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

describe('a start script failed: the root is empty once the page has loaded', () => {
  it('fetches every start file and the ones needed next, then reloads once', async () => {
    page();
    await run();
    expect(started()).toEqual(['/assets/index-1.js', '/assets/store-1.js', '/assets/index-1.css', '/assets/OidcSession-1.js', '/assets/auth-1.js']);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(said()).toBe('');
  });

  it('waits for the load event', async () => {
    readyState = 'interactive';
    page();
    await run();
    expect(asked).toEqual([]);
    window.dispatchEvent(new Event('load'));
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('counts the repeated start on a path of its own: no referrer, no credentials, not waited for', async () => {
    page();
    answers[COUNT] = 'hangs';
    await run();
    const [count] = asked.filter((a) => a.url === COUNT);
    expect(count!.init).toMatchObject({ keepalive: true, referrerPolicy: 'no-referrer', credentials: 'omit', cache: 'no-store' });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('asks again for the files that failed, and only those, before it reloads', async () => {
    page();
    answers['/assets/store-1.js'] = ['fails', 'fails', {}];
    await run();
    expect(reload).not.toHaveBeenCalled();
    await settle(1_000);
    expect(reload).not.toHaveBeenCalled();
    await settle(2_000);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(started().slice(5)).toEqual(['/assets/store-1.js', '/assets/store-1.js']);
  });

  it('never reloads a page that a reload brought', async () => {
    page();
    navigation = { type: 'reload' };
    await run();
    await settle(120_000);
    expect(reload).not.toHaveBeenCalled();
    expect(asked.filter((a) => a.url === COUNT)).toEqual([]);
    expect(said()).toBe('The app did not load completely. Check your connection, then try again.');
  });

  it('takes a browser that says nothing of the navigation for one', async () => {
    page();
    navigation = undefined;
    await run();
    await settle(120_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('does not reload an app that has come up meanwhile', async () => {
    page();
    answers['/assets/store-1.js'] = ['fails', {}];
    await run();
    document.getElementById('app')!.innerHTML = '<main></main>';
    await settle(120_000);
    expect(started()).toHaveLength(5);
    expect(reload).not.toHaveBeenCalled();
    expect(said()).toBe('');
  });

  it('nor one that comes up while the last file arrives', async () => {
    page();
    answers['/assets/store-1.js'] = { body: 'slow' };
    await run();
    document.getElementById('app')!.innerHTML = '<main></main>';
    await settle(120_000);
    expect(started()).toHaveLength(5);
    expect(reload).not.toHaveBeenCalled();
  });

  it('says so after 3 s, whatever the fetches do, and may still reload', async () => {
    page();
    answers['/assets/store-1.js'] = ['hangs', {}];
    await run();
    await settle(2_999);
    expect(said()).toBe('');
    expect(helpNow()).toBe(false);
    await settle(1);
    expect(said()).toBe('The app did not load completely. Check your connection, then try again.');
    expect(helpNow()).toBe(true);
    expect(slowWords().hidden).toBe(true);
    await settle(10_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('gives up a fetch after 10 s with nothing new, not one that is slow', async () => {
    page();
    answers['/assets/index-1.js'] = { body: 'slow' };
    await run();
    await settle(25_000);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(started().filter((u) => u === '/assets/index-1.js')).toHaveLength(1);
  });

  it('gives up a body that stops', async () => {
    page();
    answers['/assets/index-1.js'] = [{ body: 'hangs' }, {}];
    await run();
    await settle(9_999);
    expect(started().filter((u) => u === '/assets/index-1.js')).toHaveLength(1);
    await settle(1_001);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('takes no page of HTML for a start file (a Wi-Fi login), nor a script for the stylesheet', async () => {
    page();
    answers['/assets/index-1.js'] = { type: 'text/html' };
    await run();
    await settle(120_000);
    expect(reload).not.toHaveBeenCalled();
    page();
    answers = { '/assets/index-1.css': { type: JS } };
    await run();
    await settle(120_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('asks past the cache for a file that is not found, and reloads for the new page if its name is old', async () => {
    page();
    answers['/assets/store-1.js'] = { status: 404, type: 'text/plain' };
    await run();
    expect(asked.filter((a) => a.url === '/assets/store-1.js').map((a) => a.cache)).toEqual(['default', 'reload']);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('takes a server error neither for an old name nor for the file', async () => {
    page();
    answers['/assets/store-1.js'] = { status: 503 };
    await run();
    await settle(120_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('asks the network itself, not the browser\'s word for it, which can be wrong (a VPN, a closed network)', async () => {
    page();
    online = false;
    await run();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('offline it never reloads, and goes on when the connection is back', async () => {
    page();
    online = false;
    const files = ['/assets/index-1.js', '/assets/store-1.js', '/assets/index-1.css', '/assets/OidcSession-1.js', '/assets/auth-1.js'];
    answers = Object.fromEntries(files.map((f) => [f, 'fails' as const]));
    await run();
    await settle(120_000);
    expect(reload).not.toHaveBeenCalled();
    answers = {};
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('never reloads without the session\'s files, even when all start files came and the browser says online', async () => {
    page();
    answers = { '/assets/OidcSession-1.js': 'fails', '/assets/auth-1.js': 'fails' };
    await run();
    await settle(120_000);
    window.dispatchEvent(new Event('online'));
    await settle(120_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads and counts once when "online" comes during the round that brings the files', async () => {
    page();
    answers['/assets/store-1.js'] = ['fails', { body: 'slow' }];
    await run();
    await settle(2_000);
    window.dispatchEvent(new Event('online'));
    await settle(60_000);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(asked.filter((a) => a.url === COUNT)).toHaveLength(1);
  });

  it('does not miss a connection that comes back during its last round', async () => {
    page();
    answers['/assets/store-1.js'] = ['fails', 'fails', 'fails', 'fails', 'hangs', {}];
    await run();
    await settle(16_000);
    window.dispatchEvent(new Event('online'));
    await settle(9_500);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('after its last round it goes on when the connection comes back', async () => {
    page();
    answers['/assets/store-1.js'] = ['fails', 'fails', 'fails', 'fails', 'fails', {}];
    await run();
    await settle(60_000);
    expect(reload).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('runs its rounds once at a time', async () => {
    page();
    answers['/assets/store-1.js'] = 'hangs';
    await run();
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(started().filter((u) => u === '/assets/store-1.js')).toHaveLength(1);
  });
});

describe('the link', () => {
  it('reloads as well while a request hangs and the page never finishes loading; nothing else changes then', async () => {
    readyState = 'interactive';
    page();
    await run();
    await settle(120_000);
    expect(helpNow()).toBe(false);
    expect(said()).toBe('');
    expect(slowWords().hidden).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(press()).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads, and does not follow its address, while the root is empty', async () => {
    page();
    navigation = { type: 'reload' };
    await run();
    expect(press()).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does nothing once the app is up: a sign-in may be under way', async () => {
    page({ up: true });
    await run();
    expect(press()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('the app is up', () => {
  it('asks for nothing in a normal start', async () => {
    page({ up: true });
    await run();
    await settle(120_000);
    expect(asked).toEqual([]);
    expect(reload).not.toHaveBeenCalled();
    expect(document.querySelectorAll('link[rel=stylesheet]')).toHaveLength(1);
  });

  it('adds a stylesheet that failed again, right after the old one, and never reloads', async () => {
    page({ up: true, css: false });
    await run();
    const [old, again] = document.querySelectorAll<HTMLLinkElement>('link[rel=stylesheet]');
    expect(old!.nextElementSibling).toBe(again);
    expect(again!.getAttribute('href')).toBe('/assets/index-1.css');
    expect(again!.hasAttribute('crossorigin')).toBe(true);
    again!.dispatchEvent(new Event('load'));
    await settle(120_000);
    expect(document.querySelectorAll('link[rel=stylesheet]')).toHaveLength(2);
    expect(reload).not.toHaveBeenCalled();
  });

  it('tries the stylesheet five times, then leaves it', async () => {
    page({ up: true, css: false });
    await run();
    let tries = 0;
    for (;;) {
      const again = document.querySelectorAll('link[rel=stylesheet]')[1];
      if (again === undefined) break;
      tries += 1;
      again.dispatchEvent(new Event('error'));
      await settle(8_000);
    }
    expect(tries).toBe(5);
    expect(reload).not.toHaveBeenCalled();
  });
});

it('does nothing on a page without the app\'s root or the start screen', async () => {
  document.body.innerHTML = '<p>another page</p>';
  await run('');
  await settle(120_000);
  expect(asked).toEqual([]);
});
