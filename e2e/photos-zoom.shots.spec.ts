import { readFileSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixtures';
import { atRest } from './sheetRest';
import { signoffShot } from './signoffShots';
import { swipeToNextFigure, touchDoubleTap, touchDown, touchPinch, touchSwipe, touchTap } from './touch';

/**
 * PHOTOS-ZOOM U2 (bug 6, 12-19: only the photo in use could be zoomed): a photo picked at the Photos sheet's strip zooms by a
 * pinch, a double-tap and the zoom control, on the cover viewer (PhotoSwipe), the pane and the figure page (ZoomableImage).
 * While the sheet is open a swipe at fit steps the PHOTO, never the figure; a pinch-in, a drag down or a tap off the figure
 * closes nothing; a zoomed pan never brings the next figure. Closed, the gallery is PhotoSwipe's own again.
 * Fold8 panels only (fold8-cover-full: the viewer; fold8-open-full: the pane). The figure page has no fixture record here
 * (it reads the local store), so its picture is covered by unit tests (FigureDetail, ZoomableImage). Fixtures:
 * ?fxphotos=1&fxphotocount=5, the photos answered here with a synthetic picture.
 */

test.use({ serviceWorkers: 'block' });

const PICTURE = readFileSync(new URL('../src/dev-fixtures/synthetic/clean/dark-angel.png', import.meta.url));
const photoUrl = (c: string) => `https://images.figurecollecting.com/d/${c.repeat(64)}`;
type Box = { x: number; y: number; width: number; height: number };
const box = async (l: Locator): Promise<Box> => (await l.boundingBox())!;
const tapAt = async (page: Page, l: Locator) => {
  const b = await box(l);
  await touchTap(page, b.x + b.width / 2, b.y + b.height / 2);
};
/** A point on the picture: half across, a third down (the face). */
const onPicture = (b: Box) => ({ x: b.x + b.width / 2, y: b.y + b.height / 3 });

async function openCase(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('onboarding_complete', '1');
    localStorage.setItem('fc-fixture-mode', 'on');
  });
  await page.route(/^https:\/\/images\.figurecollecting\.com\//, (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: PICTURE, headers: { 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin' } }),
  );
  await page.goto('/?layout=case&fxphotos=1&fxphotocount=5');
  await page.waitForSelector('button.cab-figure');
  await expect(page.locator('#pre-splash')).toHaveCount(0, { timeout: 15_000 });
  const frame = await box(page.locator('.cabinet-scene'));
  const figures = page.locator('button.cab-figure');
  for (let i = 0; i < (await figures.count()); i++) {
    const b = await figures.nth(i).boundingBox();
    if (b && b.y >= frame.y && b.y + b.height <= frame.y + frame.height && b.x >= frame.x && b.x + b.width <= frame.x + frame.width) {
      await touchTap(page, b.x + b.width / 2, b.y + b.height / 2);
      return;
    }
  }
  throw new Error('no figure stands whole in the frame');
}

interface Host {
  page: Page;
  kind: 'viewer' | 'pane' | 'page';
  picture: Locator;
  sheet: Locator;
  tiles: Locator;
  /** The picture at fit, photo 3 picked. */
  whole: Box;
  zoomed: () => Promise<boolean>;
  control: Locator;
}

/** Open the Photos sheet (at its strip) and pick photo 3: the host's picture is photo 3, at fit. */
async function pickThird(page: Page, kind: Host['kind'], picture: Locator, zoomable: Locator | null, opener?: Locator): Promise<Host> {
  await tapAt(page, opener ?? page.getByRole('button', { name: '5 photos', exact: true }));
  const sheet = page.getByRole('dialog', { name: 'Photos' });
  await atRest(sheet);
  await expect(sheet).toHaveAttribute('data-detent', 'peek');
  const tiles = sheet.getByRole('button', { name: /^Photo \d/ });
  await tapAt(page, tiles.nth(2));
  await expect(picture).toHaveAttribute('src', photoUrl('c'));
  await expect.poll(() => picture.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await atRest(picture);
  const whole = await box(picture);
  const zoomed =
    zoomable === null ? async () => (await box(picture)).width > whole.width * 1.2 : async () => (await zoomable.getAttribute('data-zoomed')) === '1';
  const control = zoomable === null ? page.locator('.pswp__button--zoom') : zoomable.locator('.zoomable__button');
  return { page, kind, picture, sheet, tiles, whole, zoomed, control };
}

async function viewer(page: Page): Promise<Host> {
  await openCase(page);
  await atRest(page.locator('.figure-viewer-sheet'));
  return pickThird(page, 'viewer', page.locator('.pswp__item[aria-hidden="false"] img.pswp__img'), null);
}

async function pane(page: Page): Promise<Host> {
  await openCase(page);
  const zoomable = page.locator('.detail-pane .zoomable');
  return pickThird(page, 'pane', zoomable.locator('img'), zoomable);
}

const pinchOut = async (h: Host) => {
  const p = onPicture(h.whole);
  await touchPinch(h.page, { x: p.x - 30, y: p.y }, { x: p.x + 30, y: p.y }, { x: p.x - 120, y: p.y }, { x: p.x + 120, y: p.y }, 10, 16);
};
const doubleTap = async (h: Host) => {
  const p = onPicture(h.whole);
  await touchDoubleTap(h.page, p.x, p.y);
};
const figureName = (page: Page) => page.locator('.figure-viewer-sheet__name').innerText();
const viewerOpen = async (page: Page) => (await page.locator('.pswp').count()) === 1;
/** `f` holds for all of `ms` (a thing that must NOT happen: the viewer closing). */
async function stays(f: () => Promise<boolean>, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    expect(await f()).toBe(true);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const cover = (name: string) => name === 'fold8-cover-full';
const open = (name: string) => name === 'fold8-open-full';

test.describe('U2 items 1-3: the photo picked at the strip zooms (the cover viewer and the pane)', () => {
  for (const how of ['pinch', 'double-tap', 'control'] as const) {
    test(`a ${how} zooms photo 3 (viewer on the cover, pane on the open screen)`, async ({ page }, info) => {
      test.skip(!cover(info.project.name) && !open(info.project.name), 'Fold8 panels');
      const h = cover(info.project.name) ? await viewer(page) : await pane(page);
      if (how === 'pinch') await pinchOut(h);
      else if (how === 'double-tap') await doubleTap(h);
      else {
        // a real hit test: the control's centre is the control, not something over the picture
        const b = await box(h.control);
        const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest('.pswp__button--zoom, .zoomable__button') !== null, [b.x + b.width / 2, b.y + b.height / 2]);
        expect(hit, 'the zoom control is what a finger at its centre touches').toBe(true);
        await touchTap(page, b.x + b.width / 2, b.y + b.height / 2);
      }
      await expect.poll(h.zoomed, { message: `${how} zooms` }).toBe(true);
      await expect(h.picture).toHaveAttribute('src', photoUrl('c'));
      await expect(h.sheet).toHaveCount(1);
      if (how === 'pinch') await signoffShot(page, info, `photos-zoom-pinch-${h.kind}`);
    });
  }
});

test.describe('U2 item 4: at fit a swipe steps the photo, never the figure', () => {
  test('a swipe left steps photo 3 to photo 4; the next tile is pressed and the sheet stays at its strip', async ({ page }, info) => {
    test.skip(!cover(info.project.name) && !open(info.project.name), 'Fold8 panels');
    const h = cover(info.project.name) ? await viewer(page) : await pane(page);
    const before = cover(info.project.name) ? await figureName(page) : await page.locator('.detail-pane').getAttribute('aria-label');
    const p = onPicture(h.whole);
    await touchSwipe(page, p.x + 60, p.y, -160, 0, 10, 16);
    await expect(h.picture).toHaveAttribute('src', photoUrl('0'));
    await expect(h.tiles.nth(3)).toHaveAttribute('aria-pressed', 'true');
    await expect(h.sheet).toHaveAttribute('data-detent', 'peek');
    const after = cover(info.project.name) ? await figureName(page) : await page.locator('.detail-pane').getAttribute('aria-label');
    expect(after, 'the same figure').toBe(before);
  });
});

test.describe('U2 item 5: zoomed, a finger pans; never to the next photo or figure', () => {
  test('a one-finger drag pans the zoomed photo; a long drag past its edge changes neither photo nor figure', async ({ page }, info) => {
    test.skip(!cover(info.project.name) && !open(info.project.name), 'Fold8 panels');
    const h = cover(info.project.name) ? await viewer(page) : await pane(page);
    const name = cover(info.project.name) ? () => figureName(page) : async () => (await page.locator('.detail-pane').getAttribute('aria-label')) ?? '';
    const before = await name();
    await doubleTap(h);
    await expect.poll(h.zoomed).toBe(true);
    await atRest(h.picture);
    const b0 = await box(h.picture);
    const p = onPicture(h.whole);
    const f = await touchDown(page, p.x, p.y);
    await f.to(p.x - 50, p.y - 40, 10, 20);
    await f.end();
    await atRest(h.picture);
    const b1 = await box(h.picture);
    expect(Math.abs(b1.x - b0.x) + Math.abs(b1.y - b0.y), 'the picture moved with the finger').toBeGreaterThanOrEqual(5);
    const g = await touchDown(page, p.x + 100, p.y);
    await g.to(p.x - 300, p.y, 20, 20);
    await g.end();
    await atRest(h.picture);
    await expect(h.picture).toHaveAttribute('src', photoUrl('c'));
    expect(await name()).toBe(before);
    if (cover(info.project.name)) expect(await viewerOpen(page)).toBe(true);
  });
});

test.describe('U2 items 6-9: nothing closes by accident while the sheet is open', () => {
  test('item 6: a pinch-in at fit keeps the viewer; with the sheet closed, a pinch-in still closes it', async ({ page }, info) => {
    test.skip(!cover(info.project.name), 'PhotoSwipe only');
    const h = await viewer(page);
    const p = onPicture(h.whole);
    await touchPinch(page, { x: p.x - 120, y: p.y }, { x: p.x + 120, y: p.y }, { x: p.x - 15, y: p.y }, { x: p.x + 15, y: p.y }, 10, 16);
    await stays(() => viewerOpen(page));
    await expect(h.sheet).toHaveCount(1);
    await tapAt(page, h.sheet.getByRole('button', { name: 'Close photos' }));
    await expect(h.sheet).toHaveCount(0);
    await atRest(h.picture);
    const w = await box(h.picture);
    const q = onPicture(w);
    await touchPinch(page, { x: q.x - 120, y: q.y }, { x: q.x + 120, y: q.y }, { x: q.x - 15, y: q.y }, { x: q.x + 15, y: q.y }, 10, 16);
    await expect(page.locator('.pswp')).toHaveCount(0);
  });

  test('item 7: zoomed on photo 3, photo 4 picked starts whole; closing brings back the figure\'s own picture, same figure', async ({ page }, info) => {
    test.skip(!cover(info.project.name) && !open(info.project.name), 'Fold8 panels');
    const h = cover(info.project.name) ? await viewer(page) : await pane(page);
    const own = cover(info.project.name) ? await figureName(page) : null;
    await doubleTap(h);
    await expect.poll(h.zoomed).toBe(true);
    await tapAt(page, h.tiles.nth(3));
    await expect(h.picture).toHaveAttribute('src', photoUrl('0'));
    await atRest(h.picture);
    expect(await h.zoomed(), 'photo 4 starts whole').toBe(false);
    await tapAt(page, h.sheet.getByRole('button', { name: 'Close photos' }));
    await expect(h.sheet).toHaveCount(0);
    await expect(h.picture).not.toHaveAttribute('src', photoUrl('0'));
    if (own !== null) expect(await figureName(page)).toBe(own);
  });

  test('item 7: with the sheet closed, a swipe changes the figure: three rounds at rest, one 100 ms after the close', async ({ page }, info) => {
    test.skip(!cover(info.project.name), 'PhotoSwipe only');
    // four open and close rounds, each waiting for rest, take about 25 s on an idle host: too near the 30 s default
    test.setTimeout(60_000);
    await openCase(page);
    const infoSheet = page.locator('.figure-viewer-sheet');
    await atRest(infoSheet);
    const picture = page.locator('.pswp__item[aria-hidden="false"] img.pswp__img');
    const sheet = page.getByRole('dialog', { name: 'Photos' });
    for (let round = 1; round <= 4; round++) {
      await tapAt(page, page.getByRole('button', { name: '5 photos', exact: true }));
      await atRest(sheet);
      await tapAt(page, sheet.getByRole('button', { name: 'Close photos' }));
      await expect(sheet).toHaveCount(0);
      if (round < 4) {
        await atRest(picture);
        await atRest(infoSheet);
      } else {
        await page.waitForTimeout(100);
      }
      const before = await figureName(page);
      await swipeToNextFigure(page, picture);
      await expect.poll(() => figureName(page), { message: `round ${round}: the next figure` }).not.toBe(before);
      await atRest(picture);
    }
  });

  test('item 7b: with the sheet closed, a short slow drag is no swipe: PhotoSwipe keeps the figure (its rule, not ours)', async ({ page }, info) => {
    test.skip(!cover(info.project.name), 'PhotoSwipe only');
    await openCase(page);
    await atRest(page.locator('.figure-viewer-sheet'));
    const picture = page.locator('.pswp__item[aria-hidden="false"] img.pswp__img');
    await atRest(picture);
    const before = await figureName(page);
    const b = await box(picture);
    // 120 px at about 0.3 px/ms: under half the slide and under PhotoSwipe's 0.5 px/ms, so it springs back
    await touchSwipe(page, b.x + b.width * 0.7, b.y + b.height / 3, -120, 0, 8, 40);
    await atRest(picture);
    expect(await figureName(page)).toBe(before);
  });

  test('item 8: all the way up, a tap on the dimmed picture closes the sheet; the viewer stays', async ({ page }, info) => {
    test.skip(!cover(info.project.name) && !open(info.project.name), 'Fold8 panels');
    const h = cover(info.project.name) ? await viewer(page) : await pane(page);
    await tapAt(page, h.sheet.getByRole('button', { name: 'Show all photos' }));
    await atRest(h.sheet);
    await expect(h.sheet).toHaveAttribute('data-detent', 'all');
    const s = await box(h.sheet);
    await touchTap(page, s.x + s.width / 2, Math.max(8, s.y / 2));
    await expect(h.sheet).toHaveCount(0);
    if (cover(info.project.name)) await stays(() => viewerOpen(page), 600);
  });

  test('item 9: at the strip a tap off the figure closes neither the viewer nor the sheet; a tap on it shows or hides the controls', async ({ page }, info) => {
    test.skip(!cover(info.project.name), 'PhotoSwipe only');
    const h = await viewer(page);
    const b = h.whole;
    const pt = await page.evaluate((b) => {
      for (const t of [
        { x: Math.max(4, b.x / 2), y: b.y + b.height / 2 },
        { x: b.x + b.width / 2, y: Math.max(4, b.y / 2) },
        { x: b.x + b.width + 6, y: b.y + b.height / 2 },
      ]) {
        const el = document.elementFromPoint(t.x, t.y);
        if (el && el.closest('.pswp') && !el.closest('.pswp__img, button')) return t;
      }
      return null;
    }, b);
    expect(pt, 'a point on the gallery background').not.toBeNull();
    await touchTap(page, pt!.x, pt!.y);
    await stays(async () => (await viewerOpen(page)) && (await h.sheet.count()) === 1);
    const ui = () => page.locator('.pswp').evaluate((e) => e.classList.contains('pswp--ui-visible'));
    const before = await ui();
    const p = onPicture(h.whole);
    await touchTap(page, p.x, p.y);
    await expect.poll(ui).toBe(!before);
    await expect(h.sheet).toHaveCount(1);
  });
});
