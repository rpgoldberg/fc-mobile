// What a page's touches did, told in the log when an expectation after a tap fails: a lost tap leaves no other trace on
// a CI host, which keeps no files. It only listens: no wait, and the failure stays the test's own.
import type { Page } from '@playwright/test';

const TYPES = ['pointerdown', 'pointerup', 'pointercancel', 'touchcancel', 'click', 'contextmenu'];
/** The last inputs kept; one tap makes three. */
const KEEP = 40;

/** Before the page loads: from here on, note each input as it arrives, with where `sheet` (a CSS selector) stood then. */
export async function recordInputs(page: Page, sheet: string): Promise<void> {
  await page.addInitScript(
    ({ sheet, TYPES, KEEP }) => {
      const noted: string[] = [];
      (window as unknown as { __inputs: string[] }).__inputs = noted;
      const note = (e: Event) => {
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

/** Run `expectation`; if it fails, print the inputs noted, where `sheet` stands now and what lies under the last press. */
export async function withInputsTold(page: Page, sheet: string, expectation: () => Promise<void>): Promise<void> {
  try {
    await expectation();
  } catch (failure) {
    const told = await page
      .evaluate((sheet) => {
        const inputs = (window as unknown as { __inputs: string[] }).__inputs;
        const s = document.querySelector(sheet);
        const r = s?.getBoundingClientRect();
        const last = inputs.findLast((i) => i.includes('pointerdown'))?.match(/ at (-?\d+),(-?\d+)/);
        const under = last ? document.elementFromPoint(Number(last[1]), Number(last[2])) : null;
        return [
          `now ${Math.round(performance.now())} ms, screen ${innerWidth}x${innerHeight}`,
          r ? `sheet now: ${s!.getAttribute('data-detent')} y=${Math.round(r.y)} height=${Math.round(r.height)} transform=${getComputedStyle(s!).transform}` : 'sheet now: gone',
          `under the last press now: ${under?.closest('[aria-label]')?.getAttribute('aria-label') ?? under?.tagName ?? 'nothing (off the screen)'}`,
          ...inputs,
        ];
      }, sheet)
      .catch((err: unknown) => [`the page did not answer: ${String(err).split('\n')[0]}`]);
    console.log(`INPUT RECORD\n  ${told.join('\n  ')}`);
    throw failure;
  }
}
