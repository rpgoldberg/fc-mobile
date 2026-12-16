// VERSION-SKEW (PWA-464), forced every run rather than by luck: a page loaded from build N asks for a lazy chunk only
// after the server serves N+1 (the request is held until then), so the chunk is gone. With a worker, the new worker takes
// the page (no reload of ours races it). Without one, the page reloads ONCE into a build that works, but only before the
// person's first input; it never loops; offline, a 5xx, the same build (a rolling deploy) or no sessionStorage never
// reload it; after any input the prompt (or the error screen's first action) offers Reload.
import { readFileSync } from 'node:fs';
import type { BrowserContext, Page, Route } from '@playwright/test';
import { readStackState } from '../stack/src/client.js';
import type { Edge } from '../stack/src/edge.js';
import type { StackState } from '../stack/src/stack.js';
import { expect, test } from '../fixtures';
import { bundleOutboxProbe, openEdge, requireImage, runWeb, type WebContainer } from './web';

const IMAGE = requireImage('FC_WEB_IMAGE');
const IMAGE_NEXT = requireImage('FC_WEB_IMAGE_NEXT');
const USER_SUB = '11111111-1111-4111-8111-111111111111';
const DEVICE = '0f0e0d0c-0b0a-4908-8706-050403020100';
const LAZY = /\/assets\/OidcSession-[^/]+\.js$/;

function stackState(): StackState {
  const state = readStackState();
  if (state === undefined) throw new Error('no stack state: globalSetup did not start e2e/stack');
  return state;
}
const heads = (JSON.parse(readFileSync(stackState().catalog.file, 'utf8')) as { heads: Array<{ headId: string }> }).heads;

const buildOf = (page: Page) => page.locator('meta[name="fc-build"]').getAttribute('content');
const signInBanner = (page: Page) => page.getByRole('status').filter({ hasText: /sign in to sync your collection/i });
const updatePrompt = (page: Page) => page.getByRole('status').filter({ hasText: /new version/i });
const errorScreen = (page: Page) => page.getByText('Something went wrong');
/** Every vite:preloadError this tab saw, across its reloads (sessionStorage outlives them). */
const preloadErrors = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem('__skew_errors') ?? '[]') as string[]);

let n: WebContainer;
let next: WebContainer;
test.beforeAll(async () => {
  [n, next] = await Promise.all([runWeb(IMAGE), runWeb(IMAGE_NEXT)]);
});
test.afterAll(() => {
  n?.stop();
  next?.stop();
});

let edge: Edge;
async function prepare(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    localStorage.setItem('onboarding_complete', '1');
    addEventListener('vite:preloadError', (e) => {
      const seen = JSON.parse(sessionStorage.getItem('__skew_errors') ?? '[]') as string[];
      seen.push(String((e as Event & { payload?: { message?: string } }).payload?.message ?? ''));
      sessionStorage.setItem('__skew_errors', JSON.stringify(seen));
    });
  });
  await context.addInitScript({ content: await bundleOutboxProbe() });
  edge = await openEdge(stackState().coordinator.url, n);
}
test.afterEach(async () => {
  await edge?.close();
});

/**
 * Holds this page's first request for the lazy chunk until `ship()`, which serves N+1 and lets it go: the chunk then
 * asks N+1, which does not have it. Later requests pass.
 */
async function holdLazyChunk(page: Page): Promise<{ seen: Promise<void>; ship: () => void; release: () => void }> {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let markSeen!: () => void;
  const seen = new Promise<void>((r) => (markSeen = r));
  let first = true;
  await page.route(LAZY, async (route: Route) => {
    if (first) {
      first = false;
      markSeen();
      await released;
    }
    // on through the context's hands-off guard
    await route.fallback();
  });
  return {
    seen,
    ship: () => {
      edge.setUpstream('web', next.url);
      release();
    },
    release,
  };
}

/** The error screen's first action (the plain Reload). */
const firstAction = (page: Page) => page.locator('.error-boundary__actions button').first();

/** `p`, or a failure naming what never happened after `ms`. */
async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(what)), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

function navigations(page: Page): string[] {
  const seen: string[] = [];
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) seen.push(f.url());
  });
  return seen;
}

test('the 464 case, forced: a hard-reloaded page asks for a lazy chunk after N+1 ships; no reload of ours races the worker: N+1 takes the page, its queued edits kept', async ({ context }) => {
  await prepare(context);
  const side = await context.newPage();
  await side.goto(`${edge.origin}/manifest.webmanifest`);
  const queued = await side.evaluate(
    ([sub, device, ids]) => (window as unknown as { fcOutboxProbe: typeof import('./outboxProbe') }).fcOutboxProbe.queueEdits(sub, device, ids),
    [USER_SUB, DEVICE, heads.slice(0, 2).map((h) => h.headId)] as [string, string, string[]],
  );
  await side.close();
  expect(queued).toHaveLength(2);
  const page = await context.newPage();
  await page.goto(`${edge.origin}/`);
  await page.waitForFunction(async () => (await navigator.serviceWorker.ready).active?.state === 'activated' && navigator.serviceWorker.controller !== null);
  const buildN = await buildOf(page);
  const buildNext = /<meta name="fc-build" content="([^"]+)"/.exec(await (await fetch(`${next.url}/index.html`)).text())?.[1];
  expect(buildNext).toBeTruthy();
  expect(buildNext).not.toBe(buildN);

  const hold = await holdLazyChunk(page);
  const navs = navigations(page);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Page.reload', { ignoreCache: true });
  await hold.seen;
  expect(await page.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
  hold.ship();

  // The chunk 404s; Vite reports it (the premise). Our check finds N+1 installing (no page holds N, so it claims this
  // one): it leaves the page to the worker, whose takeover brings N+1, a consistent, working build
  await expect.poll(() => buildOf(page).catch(() => null), { timeout: 30_000 }).toBe(buildNext);
  await expect(signInBanner(page)).toBeVisible({ timeout: 20_000 });
  // Vite reported the held chunk (other chunks of N requested after the switch may fail with it)
  expect((await preloadErrors(page)).filter((m) => m.includes('OidcSession-'))).toHaveLength(1);
  await page.waitForTimeout(3_000);
  // the hard reload, then the worker's takeover: no reload of ours on top (that one would land on N, as in PWA-464's race)
  expect(navs).toHaveLength(2);
  expect(await page.evaluate(() => sessionStorage.getItem('fc-skew-reload'))).toBeNull();
  await expect(errorScreen(page)).toHaveCount(0);
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null)).not.toBeNull();
  const pending = await page.evaluate(
    (sub) => (window as unknown as { fcOutboxProbe: typeof import('./outboxProbe') }).fcOutboxProbe.pendingEdits(sub),
    USER_SUB,
  );
  expect(pending).toEqual(queued);
});

test('beside another app page still on N: the new worker must wait, so the page reloads once into N, its edits kept, and the prompt then offers N+1', async ({ context }) => {
  await prepare(context);
  const side = await context.newPage();
  await side.goto(`${edge.origin}/manifest.webmanifest`);
  const queued = await side.evaluate(
    ([sub, device, ids]) => (window as unknown as { fcOutboxProbe: typeof import('./outboxProbe') }).fcOutboxProbe.queueEdits(sub, device, ids),
    [USER_SUB, DEVICE, heads.slice(0, 2).map((h) => h.headId)] as [string, string, string[]],
  );
  await side.close();
  const page = await context.newPage();
  await page.goto(`${edge.origin}/`);
  await page.waitForFunction(async () => (await navigator.serviceWorker.ready).active?.state === 'activated' && navigator.serviceWorker.controller !== null);
  const buildN = await buildOf(page);
  const other = await context.newPage();
  await other.goto(`${edge.origin}/`);
  await other.waitForFunction(() => navigator.serviceWorker.controller !== null, undefined, { timeout: 15_000 });

  const hold = await holdLazyChunk(page);
  const navs = navigations(page);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Page.reload', { ignoreCache: true });
  await within(hold.seen, 15_000, 'the hard-reloaded page never asked for the lazy chunk');
  expect(await page.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
  hold.ship();

  // the hard reload, then exactly one reload of ours, into N (its worker still active: the other page holds it)
  await expect.poll(() => navs.length, { timeout: 20_000 }).toBe(2);
  await expect(signInBanner(page)).toBeVisible({ timeout: 20_000 });
  expect((await preloadErrors(page)).filter((m) => m.includes('OidcSession-'))).toHaveLength(1);
  await page.waitForTimeout(3_000);
  expect(navs).toHaveLength(2);
  await expect(errorScreen(page)).toHaveCount(0);
  expect(await buildOf(page)).toBe(buildN);
  const pending = await page.evaluate(
    (sub) => (window as unknown as { fcOutboxProbe: typeof import('./outboxProbe') }).fcOutboxProbe.pendingEdits(sub),
    USER_SUB,
  );
  expect(pending).toEqual(queued);
  await expect(async () => {
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(updatePrompt(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await other.close();
});

test.describe('with no service worker (a first visit, a browser without one)', () => {
  test.use({ serviceWorkers: 'block' });

  test('no loop: the chunk is missing from N+1 too; one reload, then the error screen, whose Reload works', async ({ context }) => {
    await prepare(context);
    const page = await context.newPage();
    const hold = await holdLazyChunk(page);
    const navs = navigations(page);
    await page.goto(`${edge.origin}/`, { waitUntil: 'commit' });
    await hold.seen;
    edge.addFault({ match: '^/assets/OidcSession-', action: 'status', status: 404, times: 0 });
    hold.ship();
    await expect(errorScreen(page)).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(3_000);
    // the first load, then exactly one reload of ours
    expect(navs).toHaveLength(2);
    // the held chunk failed on each of the two loads (other chunks of N may fail with it on the first)
    expect((await preloadErrors(page)).filter((m) => m.includes('OidcSession-'))).toHaveLength(2);
    expect(await buildOf(page)).not.toBeNull();
    edge.clearFaults();
    await expect(firstAction(page)).toHaveText('Reload');
    await firstAction(page).click();
    await expect(signInBanner(page)).toBeVisible({ timeout: 20_000 });
  });

  test('a rolling deploy: index.html still answers N (an old pod) while the chunk 404s; same build, so no reload, and the error screen offers Reload first', async ({ context }) => {
    await prepare(context);
    const page = await context.newPage();
    const hold = await holdLazyChunk(page);
    const navs = navigations(page);
    await page.goto(`${edge.origin}/`, { waitUntil: 'commit' });
    await hold.seen;
    edge.addFault({ match: '^/assets/OidcSession-', action: 'status', status: 404, times: 0 });
    hold.release();
    await expect(errorScreen(page)).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(3_000);
    expect(navs).toHaveLength(1);
    expect((await preloadErrors(page)).filter((m) => m.includes('OidcSession-'))).toHaveLength(1);
    edge.clearFaults();
    await expect(firstAction(page)).toHaveText('Reload');
    await firstAction(page).click();
    await expect(signInBanner(page)).toBeVisible({ timeout: 20_000 });
  });

  test('no sessionStorage to note a reload in: never reloads (no loop); the error screen offers Reload first', async ({ context }) => {
    await prepare(context);
    await context.addInitScript(() => {
      Object.defineProperty(window, 'sessionStorage', {
        get() {
          throw new DOMException('blocked', 'SecurityError');
        },
      });
    });
    const page = await context.newPage();
    const hold = await holdLazyChunk(page);
    const navs = navigations(page);
    await page.goto(`${edge.origin}/`, { waitUntil: 'commit' });
    await hold.seen;
    hold.ship();
    await expect(errorScreen(page)).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(3_000);
    expect(navs).toHaveLength(1);
    await expect(firstAction(page)).toHaveText('Reload');
  });

  test('after any input (a tap, no field touched): no automatic reload; the prompt offers it, and its Reload loads N+1', async ({ context }) => {
    await prepare(context);
    const page = await context.newPage();
    const hold = await holdLazyChunk(page);
    const navs = navigations(page);
    await page.goto(`${edge.origin}/`, { waitUntil: 'commit' });
    await hold.seen;
    await page.waitForFunction(() => document.body !== null);
    await page.mouse.click(5, 5);
    hold.ship();
    await expect(updatePrompt(page)).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(3_000);
    expect(navs).toHaveLength(1);
    await updatePrompt(page).getByRole('button', { name: 'Reload' }).click();
    await expect(signInBanner(page)).toBeVisible({ timeout: 20_000 });
    expect(navs).toHaveLength(2);
  });

  for (const [name, fail] of [
    ['offline', async (context: BrowserContext) => context.setOffline(true)],
    [
      'a 5xx (the chunk and the page both)',
      async () => {
        edge.addFault({ match: '^/assets/OidcSession-', action: 'status', status: 503, times: 0 });
        edge.addFault({ match: '^/index\\.html$', action: 'status', status: 503, times: 0 });
      },
    ],
  ] as const) {
    test(`${name}: the chunk fails, nothing reloads (today's behaviour)`, async ({ context }) => {
      await prepare(context);
      const page = await context.newPage();
      const hold = await holdLazyChunk(page);
      const navs = navigations(page);
      await page.goto(`${edge.origin}/`, { waitUntil: 'commit' });
      await hold.seen;
      await fail(context);
      hold.ship();
      await expect(errorScreen(page)).toBeVisible({ timeout: 20_000 });
      await page.waitForTimeout(3_000);
      expect(navs).toHaveLength(1);
      await context.setOffline(false);
      edge.clearFaults();
    });
  }

  test('typing (input after boot): no automatic reload, the typing stays; the prompt offers it, and its Reload loads N+1', async ({ context }) => {
    await prepare(context);
    const page = await context.newPage();
    const hold = await holdLazyChunk(page);
    const navs = navigations(page);
    await page.goto(`${edge.origin}/`, { waitUntil: 'commit' });
    await hold.seen;
    await page.evaluate(() => {
      const input = document.createElement('textarea');
      input.id = 'typed';
      document.body.append(input);
    });
    await page.locator('#typed').fill('a note not saved yet');
    hold.ship();
    await expect(updatePrompt(page)).toBeVisible({ timeout: 20_000 });
    await page.waitForTimeout(3_000);
    expect(navs).toHaveLength(1);
    await expect(page.locator('#typed')).toHaveValue('a note not saved yet');
    await updatePrompt(page).getByRole('button', { name: 'Reload' }).click();
    await expect.poll(() => buildOf(page), { timeout: 20_000 }).not.toBe(null);
    await expect(signInBanner(page)).toBeVisible({ timeout: 20_000 });
    expect(navs).toHaveLength(2);
  });
});
