// START-RETRY on the image production runs: its nginx decides what the browser may keep, and so what a repeated start finds.
// Files are blocked in the browser itself (Network.setBlockedURLs), not by a route, which would turn its cache off.
import type { CDPSession, Page } from '@playwright/test';
import { expect, test } from '../fixtures';
import { stubOffMachine } from '../signedIn';
import { requireImage, runWeb, type WebContainer } from './web';

test.use({ serviceWorkers: 'block' });
const APP = '#app nav, #app main';

let web: WebContainer;
test.beforeAll(async () => {
  web = await runWeb(requireImage('FC_WEB_IMAGE'));
});
test.afterAll(() => web?.stop());

const file = async (re: RegExp): Promise<string> => re.exec(await (await fetch(`${web.url}/`)).text())![1]!;
const ENTRY = /<script type="module" crossorigin src="([^"]+)"/;
const STYLES = /<link rel="stylesheet" crossorigin href="([^"]+)"/;

/** The page with `blocked` files refused, its loads and the requests it sent. */
async function open(page: Page, blocked: string[]): Promise<{ cdp: CDPSession; loads: () => number; asked: string[] }> {
  await stubOffMachine(page.context());
  await page.addInitScript(() => localStorage.setItem('onboarding_complete', '1'));
  let loads = 0;
  const asked: string[] = [];
  page.on('request', (r) => {
    if (r.isNavigationRequest()) loads += 1;
    else asked.push(new URL(r.url()).pathname);
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setBlockedURLs', { urls: blocked.map((f) => `*${f}`) });
  await page.goto(`${web.url}/`);
  return { cdp, loads: () => loads, asked };
}

test('a start script that did not load: the app starts by itself, with one reload', async ({ page }) => {
  const { cdp, loads, asked } = await open(page, [await file(ENTRY)]);
  await expect(page.locator('#app')).toBeEmpty();
  await cdp.send('Network.setBlockedURLs', { urls: [] });
  await expect(page.locator(APP).first()).toBeVisible({ timeout: 20_000 });
  expect(loads()).toBe(2);
  expect(asked.filter((p) => p === '/start-repeated.txt')).toHaveLength(1);
});

test('the stylesheet alone: it comes back without a reload', async ({ page }) => {
  const { cdp, loads } = await open(page, [await file(STYLES)]);
  await expect(page.locator(APP).first()).toBeVisible();
  await cdp.send('Network.setBlockedURLs', { urls: [] });
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).margin), { timeout: 20_000 }).toBe('0px');
  expect(loads()).toBe(1);
});

test('normal starts: no reload, no words, and nothing for the count', async ({ page }) => {
  // a container that starts or stops on this machine changes its network, and the browser then drops files on their way
  // (net::ERR_NETWORK_CHANGED): such a start is no normal one, and it is the one that may reload
  const lost: string[] = [];
  page.on('requestfailed', (r) => lost.push(`${r.failure()?.errorText} ${new URL(r.url()).pathname}`));
  const { loads, asked } = await open(page, []);
  const count = () => asked.filter((p) => p === '/start-repeated.txt').length;
  let normal = 0;
  let before = { loads: 0, count: 0, lost: 0 };
  for (let start = 1; start <= 10; start++) {
    if (start > 1) await page.goto(`${web.url}/`);
    await expect(page.locator(APP).first()).toBeVisible();
    await expect(page.locator('.pre-splash__help')).toBeHidden();
    await expect(page.locator('#pre-splash')).toHaveCount(0);
    if (lost.length === before.lost) {
      normal += 1;
      expect([loads() - before.loads, count() - before.count], `start ${start}`).toEqual([1, 0]);
    }
    before = { loads: loads(), count: count(), lost: lost.length };
  }
  expect(normal, lost.join(', ')).toBeGreaterThanOrEqual(5);
});
