// What a page's touches did, told in the log when an expectation after a tap fails: a lost tap leaves no other trace on
// a CI host, which keeps no files. It only listens: no wait, and the failure stays the test's own.
import type { Page } from '@playwright/test';

const TYPES = ['pointerdown', 'pointerup', 'pointercancel', 'touchcancel', 'click', 'contextmenu'];
/** The last inputs kept; one tap makes three. */
const KEEP = 40;
/** How long a page may take to tell its inputs after a failure. */
const ANSWER_MS = 2_000;

interface Noted {
  __inputs: string[];
  /** The last press, and when (Date.now()) the page took it. */
  __pressed?: { x: number; y: number; seen: number };
}

/** Before the page loads: from here on, note each input as it arrives, with where `sheet` (a CSS selector) stood then. */
export async function recordInputs(page: Page, sheet: string): Promise<void> {
  await page.addInitScript(
    ({ sheet, TYPES, KEEP }) => {
      const noted: string[] = [];
      const w = window as unknown as Noted;
      w.__inputs = noted;
      const note = (e: Event) => {
        if (e.type === 'pointerdown' && e instanceof MouseEvent) w.__pressed = { x: e.clientX, y: e.clientY, seen: Date.now() };
        const on = e.target instanceof Element ? e.target : null;
        const label = on?.closest('[aria-label]')?.getAttribute('aria-label') ?? on?.tagName ?? 'no element';
        const s = document.querySelector(sheet);
        const at = e instanceof MouseEvent ? ` at ${Math.round(e.clientX)},${Math.round(e.clientY)}` : '';
        const stood = s === null ? 'no sheet' : `sheet ${s.getAttribute('data-detent')} y=${Math.round(s.getBoundingClientRect().y)}`;
        noted.push(`${Math.round(e.timeStamp)} ms (seen ${Math.round(performance.now())}) ${e.type}${at} on "${label}", ${stood}`);
        if (noted.length > KEEP) noted.shift();
      };
      // the window's capture phase: before anything on the page can stop it
      for (const type of TYPES) window.addEventListener(type, note, { capture: true, passive: true });
    },
    { sheet, TYPES, KEEP },
  );
}

/**
 * Run `expectation`; if it fails, print the inputs noted, where `sheet` stands now and what became of the tap sent after
 * `tapped` (Date.now() right before it; the page's clock is the same): what lies under its press, or that none arrived.
 */
export async function withInputsTold(page: Page, sheet: string, tapped: number, expectation: () => Promise<void>): Promise<void> {
  try {
    await expectation();
  } catch (failure) {
    const read = page
      .evaluate(
        ({ sheet, tapped }) => {
          const { __inputs: inputs, __pressed: pressed } = window as unknown as Noted;
          const s = document.querySelector(sheet);
          const r = s?.getBoundingClientRect();
          const under = pressed && document.elementFromPoint(pressed.x, pressed.y);
          return [
            `now ${Math.round(performance.now())} ms, screen ${innerWidth}x${innerHeight}`,
            r ? `sheet now: ${s!.getAttribute('data-detent')} y=${Math.round(r.y)} height=${Math.round(r.height)} transform=${getComputedStyle(s!).transform}` : 'sheet now: gone',
            pressed && pressed.seen >= tapped
              ? `under the tap's press now: ${under?.closest('[aria-label]')?.getAttribute('aria-label') ?? under?.tagName ?? 'nothing (off the screen)'}`
              : 'NO press has reached the page since the tap: every press below is an earlier one',
            ...inputs,
          ];
        },
        { sheet, tapped },
      )
      .catch((err: unknown) => [`the page did not answer: ${String(err).split('\n')[0]}`]);
    // a page that hangs would hold this read until the test's own limit, and CI would show that limit, not the failure
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([`the page did not answer in ${ANSWER_MS} ms`]), ANSWER_MS);
    });
    const told = await Promise.race([read, late]);
    clearTimeout(timer);
    console.log(`INPUT RECORD\n  ${told.join('\n  ')}`);
    throw failure;
  }
}
