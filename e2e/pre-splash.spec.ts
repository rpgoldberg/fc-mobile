import { readFileSync } from 'node:fs';
import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';
import { parseFigureArt, splashStartHeight } from '../deploy/brandArt';

// The static splash (index.html) shows the figure over the name from the first paint. SPLASH-3 (Ross 10-18): the
// figure starts at the size Android's system splash drew it (deploy/brandArt.ts splashStartHeight), holds it while
// Chrome fades its own splash, grows ease-out to the near full-frame target (90.1 % of the window's height, the full
// name "FigureCollecting" in smaller text close below it, the figure, the gap and the name centred as one group inside
// the safe areas: SP5 plan B), holds a
// beat, and the splash then fades for 0.5 s: 3 s in all (SPLASH_MIN_MS). With reduced motion it stands at the target
// for the same time and goes at once. The fixtures fail any test on a CSP violation, so the inline art and the
// keyframes are also proven allowed by the shipped policy. At the Fold8's cover screen as the installed app has it,
// and the four layouts below.
//
// The window: Ross's installed app on the cover screen (444 x 702 CSS px) draws its splash between the status bar (110 of
// the screenshot's 1972 px) and the 3-button navigation bar (136 px, 48 dp): 1726 px, 87.5 % of the screen, 614 CSS px
// (measured 10-18 from ~/tmp/splash-3/current-end-1018.jpg, where the old figure stood centred at 49.35 % of the screen).
// The figure at 90.1 % of that window is 78.9 % of the SCREEN (SP4); the figure, the gap and the name need 1.074 times
// the figure's height, 96.8 % of the window, a margin of 1.6 % at each end (SP5 plan B: the name is 0.063 of the figure,
// 34.9 px here, where it was 40 px at 84 %).
const SCREEN_H = 702;
const WINDOW = { width: 444, height: 614 };
const TARGET = { min: 0.89, max: 0.91 };
/** The name's size as a share of the figure's height: 0.063. */
const NAME_SHARE = { min: 0.06, max: 0.066 };
test.use({ serviceWorkers: 'block', viewport: WINDOW });

const START = splashStartHeight(parseFigureArt(readFileSync(new URL('../src/assets/brand/final-E.svg', import.meta.url), 'utf8')));

/** From first paint: the figure full size, the beat it holds there, the fade, and the splash gone (src/pwa/preSplash.ts). */
const GROW_MS = 2200;
const HOLD_MS = 300;
const FADE_MS = 500;
const TOTAL_MS = GROW_MS + HOLD_MS + FADE_MS;

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}
interface Sample {
  t: number;
  art: Box;
  text: Box;
  nameOpacity: number;
  nameFontPx: number;
  /** The figure's growth animation's own clock (ms, its delay included), null when it has none (reduced motion). */
  animT: number | null;
}
interface Record {
  removedAt: number;
  hiddenAt: number | undefined;
  /** What the app counts its 2.5 s from: the first paint, or its own start where the browser had reported none by then
   *  (some 10 to 150 ms before the paint reported later: judged from the paint, that fade looks too early under load). */
  countedFrom: number;
  /** ms from there to the app's start, as the app read them. */
  shownAtStart: number;
  /** Whether the app had been drawn before the step in which it read them: it then ends the splash later than it could. */
  appWasUp: boolean;
  /** The growth as it plays, noted before the poses are set: `endsAt` on the page's clock, null while it has not started. */
  growth?: { paused: boolean; rate: number; endsAt: number | null };
  /** Each timer that changed the splash ('there', 'fading', 'gone'), with the ms the app set it for. */
  steps: { from: string; to: string; wait: number }[];
  /** When the growth ends on its animation's own clock, its delay included; null without one (reduced motion). */
  growEnd: number | null;
  /** The figure and the name at POSES, measured as the fade starts; with reduced motion once, as the splash goes. */
  poses: Sample[];
  samples: Sample[];
}
/** Moments of the growth on its own clock: its start, the end of the hand-over hold, on its way, its end. */
const POSES = [0, 299, 1250, GROW_MS];

/**
 * Loads the app, recording the figure's and the name's boxes (and the name's opacity) every frame until the splash goes.
 * A page under load may draw no frame for seconds, so the sizes are read at POSES as well: the animations are set to each.
 */
async function watchSplash(page: Page): Promise<Record> {
  await page.addInitScript((POSES) => {
    const w = window as unknown as { __splash: { removedAt?: number; hiddenAt?: number; shownAtStart?: number; countedFrom?: number; appWasUp?: boolean; growth?: unknown; steps: unknown[]; growEnd: number | null; poses: unknown[]; samples: unknown[] } };
    const state = () => {
      const splash = document.getElementById('pre-splash');
      return splash === null ? 'gone' : splash.classList.contains('pre-splash--hidden') ? 'fading' : 'there';
    };
    w.__splash = { steps: [], growEnd: null, poses: [], samples: [] };
    // "No longer than it has to" by what the app asks for, not by when a page under load gets to it: the clock and the
    // paint as the app reads them, and the wait of each timer that changes the splash.
    let clock = 0;
    // told by the observer below, so only after the step that drew the app has ended
    let appUp = false;
    const now = performance.now.bind(performance);
    performance.now = () => (clock = now());
    const entries = performance.getEntriesByName.bind(performance);
    performance.getEntriesByName = (name, type) => {
      const found = entries(name, type);
      if (name === 'first-paint' && w.__splash.countedFrom === undefined) {
        w.__splash.countedFrom = found[0]?.startTime ?? clock;
        w.__splash.shownAtStart = clock - w.__splash.countedFrom;
        w.__splash.appWasUp = appUp;
      }
      return found;
    };
    const timer = window.setTimeout.bind(window) as (run: TimerHandler, ms?: number, ...rest: unknown[]) => number;
    window.setTimeout = ((run: TimerHandler, ms?: number, ...rest: unknown[]) =>
      typeof run !== 'function'
        ? timer(run, ms, ...rest)
        : timer(() => {
            const from = state();
            run(...rest);
            if (state() !== from) w.__splash.steps.push({ from, to: state(), wait: ms });
          }, ms)) as typeof window.setTimeout;
    let seen = false;
    let last: HTMLElement | null = null;
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
    };
    const note = (into: unknown[]) => {
      const art = document.querySelector('#pre-splash .pre-splash__art');
      const name = document.querySelector('#pre-splash .pre-splash__text');
      if (art === null || name === null) return false;
      const style = getComputedStyle(name);
      const growth = art.getAnimations().find((a) => (a as CSSAnimation).animationName === 'pre-splash-grow');
      if (growth) w.__splash.growEnd = Number(growth.effect!.getComputedTiming().endTime);
      into.push({ t: performance.now(), art: box(art), text: box(name), nameOpacity: Number(style.opacity), nameFontPx: parseFloat(style.fontSize), animT: growth ? Number(growth.currentTime) : null });
      return true;
    };
    const frame = () => {
      if (note(w.__splash.samples)) requestAnimationFrame(frame);
    };
    new MutationObserver(() => {
      appUp ||= (document.getElementById('app')?.childElementCount ?? 0) > 0;
      const splash = document.getElementById('pre-splash');
      if (splash !== null && !seen) {
        seen = true;
        requestAnimationFrame(frame);
      }
      if (splash?.classList.contains('pre-splash--hidden') && w.__splash.hiddenAt === undefined) {
        w.__splash.hiddenAt = performance.now();
        const moving = splash.querySelector('.pre-splash__stack')!.getAnimations({ subtree: true });
        const growth = moving.find((a) => (a as CSSAnimation).animationName === 'pre-splash-grow');
        if (growth) {
          const { playState, playbackRate, startTime } = growth;
          w.__splash.growth = { paused: playState === 'paused', rate: playbackRate, endsAt: startTime === null ? null : Number(startTime) + Number(growth.effect!.getComputedTiming().endTime) };
        }
        for (const t of POSES) {
          for (const a of moving) a.currentTime = t;
          note(w.__splash.poses);
        }
      }
      if (splash === null && last !== null && w.__splash.removedAt === undefined) {
        w.__splash.removedAt = performance.now();
        // with reduced motion it goes with no fade before: put back for this one reading, before anything is drawn
        if (w.__splash.poses.length === 0) {
          document.body.append(last);
          note(w.__splash.poses);
          last.remove();
        }
      }
      last = splash;
    }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  }, POSES);
  await page.goto('/', { waitUntil: 'commit' });
  const splash = page.locator('#pre-splash');
  await expect(splash.locator('svg.pre-splash__art path')).toHaveCount(1);
  await expect(splash).toContainText('FigureCollecting');
  await expect(splash).toHaveCount(0, { timeout: 15_000 });
  return page.evaluate(() => (window as unknown as { __splash: Record }).__splash);
}
/** The step that ends the 2.5 s: after what is left of them at the app's start; none by a timer where nothing is left. */
const afterShown = (r: Record, to: string) => {
  const wait = GROW_MS + HOLD_MS - r.shownAtStart;
  return wait > 0 ? [{ from: 'there', to, wait: expect.closeTo(wait, 3) }] : [];
};

const height = (b: Box) => b.bottom - b.top;
/** The figure at its target, by its growth's own clock: as measured at its last pose, and in the frames drawn then. */
const held = (r: Record) => [r.poses.at(-1)!, ...r.samples.filter((s) => s.animT !== null && s.animT > GROW_MS - 1)];

test('the figure starts at the system splash\'s size at the window\'s centre, grows to 90.1 % of the window\'s height, holds a beat and fades: gone at 3 s', async ({ page }) => {
  const r = await watchSplash(page);
  const H = page.viewportSize()!.height;
  const [first, holdEnds, onItsWay] = r.poses as [Sample, Sample, Sample, Sample];
  // at its start: the system splash's figure, centred where the system drew the icon
  expect(Math.abs(height(first.art) - START), `at the start ${height(first.art).toFixed(1)} px, the system splash ${START.toFixed(1)} px`).toBeLessThanOrEqual(1);
  expect(Math.abs((first.art.top + first.art.bottom) / 2 - H / 2)).toBeLessThanOrEqual(1);
  expect(first.nameOpacity).toBeLessThan(0.05);
  // it holds through Chrome's own 300 ms splash fade (the growth animation's delay, read on the animation's own clock: the
  // first-paint clock can lag it by tens of ms on a loaded runner, so a frame stamped under 280 ms was already growing),
  // then grows smoothly: never smaller than the frame before
  const handover = r.samples.filter((s) => s.animT !== null && s.animT < 299);
  for (const s of [holdEnds, ...handover]) expect(Math.abs(height(s.art) - START), `at ${s.animT} ms of the animation`).toBeLessThanOrEqual(1);
  for (let i = 1; i < r.samples.length; i++) expect(height(r.samples[i]!.art)).toBeGreaterThanOrEqual(height(r.samples[i - 1]!.art) - 0.5);
  // half of the growth's time is over: ease-out has it at 0.685 of the way then (a linear growth is at 0.5)
  const way = (height(onItsWay.art) - START) / (height(r.poses.at(-1)!.art) - START);
  expect(Math.abs(way - 0.685), `at ${way.toFixed(3)} of the way after half of its time`).toBeLessThanOrEqual(0.02);
  // the poses are set by hand: that it also plays, and is at its end by itself before the fade
  expect(r.growth).toMatchObject({ paused: false, rate: 1 });
  // a page too busy to draw one frame in all that time has not started it, which is not the app's doing
  expect(r.growth!.endsAt ?? 0, 'full size before the fade').toBeLessThanOrEqual(r.hiddenAt!);
  // the beat at the target: the silhouette 89-91 % of the window's height (78.9 % of the screen's), its top just
  // below the window's, the name whole inside it
  expect(r.growEnd, 'the growth\'s own length').toBeCloseTo(GROW_MS, 3);
  const beat = held(r);
  for (const s of beat) {
    expect(height(s.art) / H, 'the silhouette\'s share of the window\'s height').toBeGreaterThanOrEqual(TARGET.min);
    expect(height(s.art) / H).toBeLessThanOrEqual(TARGET.max);
    expect(height(s.art) / SCREEN_H, 'and of the screen\'s').toBeGreaterThanOrEqual(0.77);
    expect(height(s.art) / SCREEN_H).toBeLessThanOrEqual(0.8);
    expect(s.art.top / H, 'its top').toBeGreaterThanOrEqual(0.01);
    expect(s.art.top / H).toBeLessThanOrEqual(0.04);
    expect(s.text.bottom, 'the name stays inside the window').toBeLessThanOrEqual(H - 4);
    expect(s.nameOpacity).toBeGreaterThan(0.99);
  }
  // the name: smaller than at 84 % (40 px), 0.063 of the figure, close below it, the whole name inside the window's width
  const name = beat[0]!;
  expect(name.nameFontPx / height(name.art), 'the name\'s size as a share of the figure\'s').toBeGreaterThanOrEqual(NAME_SHARE.min);
  expect(name.nameFontPx / height(name.art)).toBeLessThanOrEqual(NAME_SHARE.max);
  expect(name.nameFontPx, 'smaller than the 40 px of the 84 % splash').toBeLessThan(40);
  expect(name.text.top).toBeGreaterThan(name.art.bottom);
  expect(name.text.top - name.art.bottom, 'close below the figure').toBeLessThan(0.03 * height(name.art));
  const W = page.viewportSize()!.width;
  expect(name.text.left, 'the name inside the width, a margin each side').toBeGreaterThanOrEqual(8);
  expect(name.text.right).toBeLessThanOrEqual(W - 8);
  // the figure, the gap and the name are one group, centred: the margin above it and below it differ by under 2 % of the height
  const group = { top: name.art.top, bottom: name.text.bottom };
  expect(Math.abs(group.top - (H - group.bottom)) / H, 'margin above vs below the group').toBeLessThan(0.02);
  // 3 s in all: it holds the beat, then fades, and no longer than it has to
  expect(r.hiddenAt! - r.countedFrom, 'the fade starts after the beat').toBeGreaterThanOrEqual(GROW_MS + HOLD_MS - 50);
  expect(r.removedAt - r.countedFrom).toBeGreaterThanOrEqual(TOTAL_MS - 50);
  expect(r.appWasUp, 'the app ends it in the step that draws the app').toBe(false);
  expect(r.steps).toEqual([...afterShown(r, 'fading'), { from: 'fading', to: 'gone', wait: FADE_MS }]);
});

// SPLASH-3: every Fold8 layout, folded or open, portrait or landscape: the group stays inside the safe areas (a punch-hole
// cutout is one) with a margin, centred in what is left, and the ear tips never reach the cutout. Chromium's own
// safe-area override stands in for the cutout the phone reports.
const LAYOUTS = [
  { name: 'cover portrait', viewport: { width: 444, height: 702 }, insets: { top: 40, bottom: 24, left: 0, right: 0 } },
  { name: 'open portrait', viewport: { width: 658, height: 871 }, insets: { top: 44, bottom: 24, left: 0, right: 0 } },
  { name: 'open landscape, cutout on the left', viewport: { width: 871, height: 658 }, insets: { top: 0, bottom: 24, left: 48, right: 0 } },
  { name: 'open landscape, cutout on the right', viewport: { width: 871, height: 658 }, insets: { top: 0, bottom: 24, left: 0, right: 48 } },
];

for (const layout of LAYOUTS) {
  test(`the group stands inside the safe areas, centred, with its top clear of the cutout: ${layout.name}`, async ({ page }) => {
    await page.setViewportSize(layout.viewport);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: layout.insets });
    const r = await watchSplash(page);
    const { width: W, height: H } = layout.viewport;
    const { top, bottom, left, right } = layout.insets;
    const beat = held(r);
    for (const s of beat) {
      const group = { top: s.art.top, bottom: s.text.bottom, left: Math.min(s.art.left, s.text.left), right: Math.max(s.art.right, s.text.right) };
      // no overlap with any safe-area edge, a margin to spare
      expect(group.top, 'below the top inset (the ear tips clear of the cutout)').toBeGreaterThanOrEqual(top + 4);
      expect(group.bottom, 'above the bottom inset').toBeLessThanOrEqual(H - bottom - 4);
      expect(group.left, 'right of the left inset').toBeGreaterThanOrEqual(left + 4);
      expect(group.right, 'left of the right inset').toBeLessThanOrEqual(W - right - 4);
      // centred in the usable box, within 2 % of the height (and of the width across)
      expect(Math.abs(group.top - top - (H - bottom - group.bottom)) / H, 'above vs below').toBeLessThan(0.02);
      expect(Math.abs(group.left - left - (W - right - group.right)) / W, 'left vs right').toBeLessThan(0.02);
    }
    // never above 91 % of the window's height either
    expect(height(beat[0]!.art) / H).toBeLessThanOrEqual(TARGET.max);
  });
}

test('with reduced motion the figure stands at the target with its name for the same 2.5 s, then goes at once', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const r = await watchSplash(page);
  const H = page.viewportSize()!.height;
  expect(r.poses).toHaveLength(1);
  const first = r.poses[0]!;
  for (const s of [first, ...r.samples]) {
    expect(Math.abs(height(s.art) - height(first.art)), 'no growth').toBeLessThanOrEqual(1);
    expect(s.nameOpacity).toBeGreaterThan(0.99);
  }
  expect(height(first.art) / H).toBeGreaterThanOrEqual(TARGET.min);
  expect(height(first.art) / H).toBeLessThanOrEqual(TARGET.max);
  const group = { top: first.art.top, bottom: first.text.bottom };
  expect(Math.abs(group.top - (H - group.bottom)) / H, 'centred as a group even without the motion').toBeLessThan(0.02);
  expect(r.hiddenAt, 'no fade').toBeUndefined();
  expect(r.removedAt - r.countedFrom).toBeGreaterThanOrEqual(GROW_MS + HOLD_MS - 50);
  expect(r.appWasUp, 'the app ends it in the step that draws the app').toBe(false);
  expect(r.steps, 'gone at once').toEqual(afterShown(r, 'gone'));
});
