import { test, expect } from './fixtures';
import type { BrowserContext, Page } from '@playwright/test';
import { e2eServers } from './e2eServers';
import { stubOffMachine } from './signedIn';

// START-RETRY: when a start file does not load, none of the app runs. On the production build: the page then fetches its
// files again and reloads once by itself; when that does not help, or the start is only slow, the start screen says so.
// The files fail by abort here; public/start-again.js is tested by itself in src/pwa/__tests__/startAgain.test.ts, and the
// built image in e2e/pwa/start-retry.spec.ts.
test.use({ baseURL: e2eServers().prodUrl, serviceWorkers: 'block' });

const APP = '#app nav, #app main';
const FAILED = 'The app did not load completely. Check your connection, then try again.';
const SLOW = 'Still loading. On a slow connection this can take a little longer.';

/** The start files of this build, by what they are; `also`: the ones the build names for after the start. */
async function startFiles(page: Page): Promise<{ entry: string; preloads: string[]; css: string; also: string[] }> {
  const html = await (await page.request.get('/')).text();
  const one = (re: RegExp) => re.exec(html)![1]!;
  return {
    entry: one(/<script type="module" crossorigin src="([^"]+)"/),
    css: one(/<link rel="stylesheet" crossorigin href="([^"]+)"/),
    preloads: [...html.matchAll(/<link rel="modulepreload" crossorigin href="([^"]+)"/g)].map((m) => m[1]!),
    also: (/data-also="([^"]+)"/.exec(html)?.[1] ?? '').split(' ').filter(Boolean),
  };
}

interface Seen {
  loads: number;
  asked: string[];
}
async function open(page: Page, context: BrowserContext, path = '/'): Promise<Seen> {
  const seen: Seen = { loads: 0, asked: [] };
  await stubOffMachine(context);
  await page.addInitScript(() => localStorage.setItem('onboarding_complete', '1'));
  page.on('request', (r) => {
    if (r.isNavigationRequest()) seen.loads += 1;
    else seen.asked.push(new URL(r.url()).pathname);
  });
  await page.goto(path);
  return seen;
}
/** The first `times` requests for each of `files` fail. */
async function failing(context: BrowserContext, files: string[], times = 1): Promise<void> {
  const left = new Map(files.map((f) => [f, times]));
  await context.route(
    (url) => (left.get(url.pathname) ?? 0) > 0,
    (route) => {
      const at = new URL(route.request().url()).pathname;
      left.set(at, left.get(at)! - 1);
      return route.abort('connectionreset');
    },
  );
}
const help = (page: Page) => page.locator('.pre-splash__help');
const tryAgain = (page: Page) => page.getByRole('link', { name: 'Try Again' });
/** Sets the delays of the words and the link to `ms` after the start, and stops them there, however long the checks take. */
async function late(page: Page, ms: number): Promise<void> {
  // both delays are there only once the page has its styles, which may be after its words
  await expect.poll(() => page.evaluate(() => document.querySelector('.pre-splash__help')!.getAnimations({ subtree: true }).length)).toBe(2);
  await page.evaluate((t) => {
    for (const a of document.querySelector('.pre-splash__help')!.getAnimations({ subtree: true })) {
      a.pause();
      a.currentTime = t;
    }
  }, ms);
}

test('a normal start: no reload, no words, nothing asked twice, nothing asked for the count', async ({ page, context, browserName }) => {
  const fetched: string[] = [];
  page.on('request', (r) => {
    if (r.resourceType() === 'fetch') fetched.push(new URL(r.url()).pathname);
  });
  const seen = await open(page, context);
  await expect(page.locator(APP).first()).toBeVisible();
  await expect(help(page)).toBeHidden();
  await expect(page.locator('#pre-splash')).toHaveCount(0);
  expect(seen.loads).toBe(1);
  expect(seen.asked).not.toContain('/start-repeated.txt');
  expect(fetched.filter((p) => p.startsWith('/assets/'))).toEqual([]);
  // with a route set, as e2e/fixtures.ts always does, WebKit asks for the preloaded entry twice; without one it does not
  if (browserName === 'webkit') return;
  const assets = seen.asked.filter((p) => p.startsWith('/assets/'));
  expect(new Set(assets).size).toBe(assets.length);
});

test('the build names the session\'s files for a repeated start, and a normal start asks for them', async ({ page, context }) => {
  const { also } = await startFiles(page);
  expect(also.some((f) => /\/OidcSession-/.test(f))).toBe(true);
  expect(also.some((f) => /\/OidcCallbackRoute-/.test(f))).toBe(true);
  expect(also.some((f) => /\/auth-/.test(f))).toBe(true);
  for (const f of also) {
    const answer = await page.request.get(f);
    expect([f, answer.status(), answer.headers()['content-type']]).toEqual([f, 200, expect.stringContaining('javascript')]);
  }
  const seen = await open(page, context);
  await expect(page.locator(APP).first()).toBeVisible();
  const session = also.filter((f) => !/OidcCallbackRoute-/.test(f));
  await expect.poll(() => session.filter((f) => !seen.asked.includes(f))).toEqual([]);
});

for (const [what, pick] of [
  ['the entry script', (f: Awaited<ReturnType<typeof startFiles>>) => [f.entry]],
  ['one preloaded script', (f: Awaited<ReturnType<typeof startFiles>>) => [f.preloads.at(-1)!]],
  ['three files at once', (f: Awaited<ReturnType<typeof startFiles>>) => f.preloads.slice(-3)],
  ['a script and the stylesheet', (f: Awaited<ReturnType<typeof startFiles>>) => [f.css, f.preloads[0]!]],
] as const) {
  test(`${what} fails once: the app starts by itself, with one reload`, async ({ page, context }) => {
    await failing(context, pick(await startFiles(page)));
    const seen = await open(page, context);
    await expect(page.locator(APP).first()).toBeVisible({ timeout: 15_000 });
    expect(seen.loads).toBe(2);
    expect(seen.asked.filter((p) => p === '/start-repeated.txt')).toHaveLength(1);
  });
}

test('a file that keeps failing: the start screen says so, and never reloads twice; the link starts the app once it is back', async ({ page, context }) => {
  const { entry } = await startFiles(page);
  let gone = true;
  // the small script's own fetches never get it: only the press may start the page again
  await context.route(`**${entry}`, (route) => (gone || route.request().resourceType() === 'fetch' ? route.abort('failed') : route.fallback()));
  const seen = await open(page, context);
  await expect(page.getByRole('status').filter({ hasText: FAILED })).toBeVisible();
  await expect(tryAgain(page)).toBeVisible();
  await expect(page.getByText(SLOW)).toBeHidden();
  expect(seen.loads).toBe(1);
  gone = false;
  await tryAgain(page).click();
  await expect(page.locator(APP).first()).toBeVisible({ timeout: 15_000 });
  expect(seen.loads).toBe(2);
});

test('after its one reload it stays where it is, and says so', async ({ page, context }) => {
  const { entry } = await startFiles(page);
  // the page itself never gets the file, the small script's own fetch does: each round would reload
  await context.route(`**${entry}`, (route) => (route.request().resourceType() === 'script' ? route.abort('failed') : route.fallback()));
  const seen = await open(page, context);
  await expect.poll(() => seen.loads).toBe(2);
  await expect(page.getByText(FAILED)).toBeVisible();
  await page.waitForTimeout(5_000);
  expect(seen.loads).toBe(2);
});

test('on /callback the sign-in\'s address stays as it is, and is in no referrer of the count', async ({ page, context }) => {
  const address = '/callback?code=one-time&state=planted';
  await failing(context, [(await startFiles(page)).entry]);
  const counts: (string | undefined)[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/start-repeated.txt')) counts.push(r.headers()['referer']);
  });
  const navigated: string[] = [];
  page.on('request', (r) => {
    if (r.isNavigationRequest()) navigated.push(r.url().replace(/^https?:\/\/[^/]+/, ''));
  });
  await open(page, context, address);
  await expect(page.locator('#app')).toContainText('expired or was already used', { timeout: 15_000 });
  expect(navigated).toEqual([address, address]);
  expect(counts).toEqual([undefined]);
});

test('only the stylesheet fails: it is added again, without a reload', async ({ page, context }) => {
  await failing(context, [(await startFiles(page)).css]);
  const seen = await open(page, context);
  await expect(page.locator(APP).first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).margin)).toBe('0px');
  expect(seen.loads).toBe(1);
});

test('a start that is only slow: the words after 10 s, no link and no reload, and both are gone with the app', async ({ page, context }) => {
  const { entry } = await startFiles(page);
  let letIt = (): void => {};
  const held = new Promise<void>((r) => (letIt = r));
  await context.route(`**${entry}`, async (route) => {
    await held;
    await route.fallback();
  });
  const opened = open(page, context);
  await expect(page.locator('.pre-splash__again')).toHaveCount(1);
  await late(page, 9_900);
  await expect(help(page)).toBeHidden();
  await late(page, 40_000);
  await expect(page.getByText(SLOW)).toBeVisible();
  await expect(tryAgain(page)).toHaveCount(0);
  letIt();
  const seen = await opened;
  await expect(page.locator(APP).first()).toBeVisible();
  await expect(page.locator('#pre-splash')).toHaveCount(0);
  expect(seen.loads).toBe(1);
});

test('a request that hangs for good: the link after 45 s, which reloads', async ({ page, context }) => {
  const { entry } = await startFiles(page);
  let hang = true;
  await context.route(`**${entry}`, (route) => (hang ? undefined : route.fallback()));
  let loads = 0;
  page.on('request', (r) => {
    if (r.isNavigationRequest()) loads += 1;
  });
  const opened = open(page, context).catch(() => undefined);
  await expect(page.locator('.pre-splash__again')).toHaveCount(1);
  await late(page, 45_100);
  await expect(page.getByText(SLOW)).toBeVisible();
  hang = false;
  await tryAgain(page).click();
  await expect(page.locator(APP).first()).toBeVisible({ timeout: 15_000 });
  await opened;
  expect(loads).toBe(2);
});

test('the small script is lost with a start file: the link after 45 s, and it works', async ({ page, context }) => {
  const { entry } = await startFiles(page);
  await failing(context, [entry, '/start-again.js']);
  const seen = await open(page, context);
  await late(page, 44_900);
  await expect(page.getByText(SLOW)).toBeVisible();
  await expect(tryAgain(page)).toBeHidden();
  await late(page, 45_100);
  await tryAgain(page).click();
  await expect(page.locator(APP).first()).toBeVisible({ timeout: 15_000 });
  expect(seen.loads).toBe(2);
});

test('a file needed right after the start fails: Try Again on the error page brings the app up', async ({ page, context }) => {
  const { also } = await startFiles(page);
  await failing(context, [also.find((f) => /\/OidcSession-/.test(f))!]);
  const seen = await open(page, context);
  await expect(page.getByText('Something went wrong')).toBeVisible();
  await page.getByRole('button', { name: 'Try Again' }).click();
  await expect(page.locator(APP).first()).toBeVisible({ timeout: 15_000 });
  expect(seen.loads).toBe(2);
});

test('the words and the link are reachable and readable: keyboard, 200 % text, both Fold panels, reduced motion', async ({ page, context, browserName }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await context.route(`**${(await startFiles(page)).entry}`, (route) => route.abort('failed'));
  for (const size of [{ width: 444, height: 702 }, { width: 658, height: 871 }]) {
    await page.setViewportSize(size);
    await open(page, context);
    await expect(tryAgain(page)).toBeVisible();
    // WebKit's screenshot puts a style of its own into the page, which the CSP refuses
    if (browserName === 'chromium') await info.attach(`start-failed-${size.width}`, { body: await page.screenshot(), contentType: 'image/png' });
    await page.keyboard.press('Tab');
    await expect(tryAgain(page)).toBeFocused();
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
    const box = (await help(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(size.width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(size.height + 0.5);
    expect(await page.locator('.pre-splash__help').evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  }
});
