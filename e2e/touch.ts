// Real touch input for the e2e specs: Chromium's own touch pipeline (CDP Input.dispatchTouchEvent), so the browser
// decides, as on a phone, when a finger scrolls a scroller (and cancels the pointer) and when the page keeps it.
import type { CDPSession, Locator, Page } from '@playwright/test';

const sessions = new WeakMap<Page, CDPSession>();

async function cdp(page: Page): Promise<CDPSession> {
  let session = sessions.get(page);
  if (!session) {
    session = await page.context().newCDPSession(page);
    sessions.set(page, session);
  }
  return session;
}

/**
 * An input's own time: `at` (epoch ms), when given, becomes its event's timeStamp. CDP sends the next input only once
 * the page has handled this one, so on a loaded page the gaps between inputs would otherwise stretch by its delays.
 */
const when = (at?: number) => (at === undefined ? {} : { timestamp: at / 1000 });

export interface TouchDrag {
  /** Move the finger to (x, y) in `steps` moves, `stepMs` apart. */
  to(x: number, y: number, steps?: number, stepMs?: number): Promise<void>;
  /** Lift the finger (`at`: its input time, as for touchDown). */
  end(at?: number): Promise<void>;
}

/** Put one finger down at (x, y) (`at`: its input time, see `when`); move and lift it through the returned handle. */
export async function touchDown(page: Page, x: number, y: number, at?: number): Promise<TouchDrag> {
  const session = await cdp(page);
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }], ...when(at) });
  let pos = { x, y };
  return {
    async to(x1, y1, steps = 8, stepMs = 16) {
      const from = pos;
      for (let i = 1; i <= steps; i++) {
        pos = { x: from.x + ((x1 - from.x) * i) / steps, y: from.y + ((y1 - from.y) * i) / steps };
        await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [pos] });
        await page.waitForTimeout(stepMs);
      }
    },
    async end(at) {
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [], ...when(at) });
    },
  };
}

/** A whole one-finger swipe from (x, y) by (dx, dy). */
export async function touchSwipe(page: Page, x: number, y: number, dx: number, dy: number, steps = 8, stepMs = 16): Promise<void> {
  const finger = await touchDown(page, x, y);
  await finger.to(x + dx, y + dy, steps, stepMs);
  await finger.end();
}

/**
 * A swipe PhotoSwipe must take to the next slide (the next figure) on any host. Its DragHandler.end moves on when the
 * finger leaves faster than 0.5 px/ms toward it (MIN_NEXT_SLIDE_SPEED, a strict `<`) OR with more than half the slide
 * dragged; the first move only decides the axis and drags nothing. From the picture's right part (85 % across), 70 % of
 * the screen in 6 moves drags about 58 % of the slide at about 1 to 2 px/ms, clearing both rules. A shorter swipe (-200
 * px in 8 moves of 25 px: 39 % dragged) left the release velocity at exactly 0.5 px/ms in about one round of three, and
 * PhotoSwipe, by its own rule, kept the figure.
 */
export async function swipeToNextFigure(page: Page, picture: Locator): Promise<void> {
  const b = (await picture.boundingBox())!;
  const vw = page.viewportSize()!.width;
  await touchSwipe(page, b.x + b.width * 0.85, b.y + b.height / 3, -Math.round(vw * 0.7), 0, 6, 16);
}

/** One finger tap at (x, y); with `at` (epoch ms), down at `at` and lifted TAP_MS later by the inputs' own times. */
export async function touchTap(page: Page, x: number, y: number, at?: number): Promise<void> {
  const finger = await touchDown(page, x, y, at);
  await finger.end(at === undefined ? undefined : at + TAP_MS);
}

/** A timed tap's press (ms, by its input times). */
export const TAP_MS = 60;

/**
 * Two quick clicks of the left mouse button at (x, y), `gapMs` apart by the inputs' own times (as `when`): the press
 * and release of each TAP_MS apart. Playwright's page.mouse cannot time its inputs, so this sends them through CDP.
 */
export async function mouseDoubleClick(page: Page, x: number, y: number, gapMs = 80): Promise<void> {
  const session = await cdp(page);
  const t = Date.now();
  await page.mouse.move(x, y);
  for (const [i, at] of [t, t + TAP_MS + gapMs].entries()) {
    if (i > 0) await page.waitForTimeout(gapMs);
    const base = { x, y, button: 'left' as const, clickCount: i + 1 };
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', buttons: 1, ...base, ...when(at) });
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', buttons: 0, ...base, ...when(at + TAP_MS) });
  }
}

export interface TouchPoint {
  x: number;
  y: number;
}

/**
 * Two fingers: the first down at a0, the second at b0, both moved together in `steps` moves to a1 and b1, and
 * lifted (a pinch, when they spread or close).
 */
export async function touchPinch(page: Page, a0: TouchPoint, b0: TouchPoint, a1: TouchPoint, b1: TouchPoint, steps = 8, stepMs = 16): Promise<void> {
  const session = await cdp(page);
  const at = (p: TouchPoint, q: TouchPoint, t: number) => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...a0, id: 0 }] });
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...a0, id: 0 }, { ...b0, id: 1 }] });
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...at(a0, a1, t), id: 0 }, { ...at(b0, b1, t), id: 1 }] });
    await page.waitForTimeout(stepMs);
  }
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

/** Two quick taps of one finger at (x, y), `gapMs` apart by the inputs' own times (each TAP_MS long). */
export async function touchDoubleTap(page: Page, x: number, y: number, gapMs = 80): Promise<void> {
  const t = Date.now();
  await touchTap(page, x, y, t);
  await page.waitForTimeout(gapMs);
  await touchTap(page, x, y, t + TAP_MS + gapMs);
}

/** Several fingers, each down, moved and lifted on its own while the others stay down (CDP keeps every finger's place). */
export interface TouchFingers {
  /**
   * Put finger `id` down at (x, y). `at` (epoch ms), when given, is the input's own time (its event's timeStamp): CDP
   * sends the next input only once the page has handled this one, so a loaded page would otherwise stretch the timing.
   */
  down(id: number, x: number, y: number, at?: number): Promise<void>;
  /** Move finger `id` to (x, y) in `steps` moves, `stepMs` apart; the others stay put. */
  to(id: number, x: number, y: number, steps?: number, stepMs?: number): Promise<void>;
  /** Lift finger `id`; the others stay down. `at`: as for down. */
  up(id: number, at?: number): Promise<void>;
}

export async function touchFingers(page: Page): Promise<TouchFingers> {
  const session = await cdp(page);
  const down = new Map<number, TouchPoint>();
  const points = () => [...down].map(([id, p]) => ({ ...p, id }));
  return {
    async down(id, x, y, at) {
      down.set(id, { x, y });
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(), ...when(at) });
    },
    async to(id, x1, y1, steps = 8, stepMs = 16) {
      const from = down.get(id)!;
      for (let i = 1; i <= steps; i++) {
        down.set(id, { x: from.x + ((x1 - from.x) * i) / steps, y: from.y + ((y1 - from.y) * i) / steps });
        await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points() });
        await page.waitForTimeout(stepMs);
      }
    },
    async up(id, at) {
      // Chromium lifts the fingers a touchEnd lists (a touchMove that leaves one out lifts nothing: measured 11-15)
      const p = down.get(id)!;
      down.delete(id);
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ ...p, id }], ...when(at) });
    },
  };
}
