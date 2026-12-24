import type { Page } from '@playwright/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordInputs, withInputsTold } from './inputRecord';

/** A page that runs what it is given in this very document, or never answers. */
const pageHere = (answers = true) =>
  ({
    addInitScript: async (fn: (arg: unknown) => void, arg: unknown) => fn(arg),
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => (answers ? fn(arg) : new Promise(() => {})),
  }) as unknown as Page;

const failure = new Error('the sheet is still open');
const fails = () => Promise.reject(failure);
const press = (x: number, y: number) =>
  document.querySelector('button')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: x, clientY: y }));

let log: ReturnType<typeof vi.spyOn>;
const told = () => String(log.mock.calls[0]?.[0]);

beforeEach(() => {
  vi.useFakeTimers();
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
  document.body.innerHTML = '<div class="sheet" data-detent="peek"><button aria-label="Close photos"></button></div>';
  document.elementFromPoint = () => document.querySelector('button');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('withInputsTold', () => {
  it('prints nothing when the expectation holds', async () => {
    await withInputsTold(pageHere(), '.sheet', Date.now(), async () => {});
    expect(log).not.toHaveBeenCalled();
  });

  it('says what lies under a press made since the tap, and keeps the failure', async () => {
    await recordInputs(pageHere(), '.sheet');
    const tapped = Date.now();
    vi.advanceTimersByTime(20);
    press(30, 40);
    await expect(withInputsTold(pageHere(), '.sheet', tapped, fails)).rejects.toBe(failure);
    expect(told()).toContain('under the tap\'s press now: Close photos');
    expect(told()).toMatch(/pointerdown at 30,40 on "Close photos", sheet peek/);
  });

  it('says that no press has arrived since the tap, and describes no earlier one as its own', async () => {
    await recordInputs(pageHere(), '.sheet');
    press(30, 40);
    vi.advanceTimersByTime(20);
    await expect(withInputsTold(pageHere(), '.sheet', Date.now(), fails)).rejects.toBe(failure);
    expect(told()).toContain('NO press has reached the page since the tap');
    expect(told()).not.toContain('under the tap');
    // the earlier one stays in the list
    expect(told()).toContain('pointerdown at 30,40');
  });

  it('tells an input on nothing named, one with no place, and a sheet that is gone', async () => {
    await recordInputs(pageHere(), '.sheet');
    document.body.innerHTML = '<p>text</p>';
    document.elementFromPoint = () => document.querySelector('p');
    document.dispatchEvent(new Event('touchcancel', { bubbles: true }));
    document.querySelector('p')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 5, clientY: 6 }));
    await expect(withInputsTold(pageHere(), '.sheet', Date.now(), fails)).rejects.toBe(failure);
    expect(told()).toContain('sheet now: gone');
    expect(told()).toMatch(/touchcancel on "no element", no sheet/);
    expect(told()).toMatch(/pointerdown at 5,6 on "P", no sheet/);
    expect(told()).toContain("under the tap's press now: P");
  });

  it('tells a press off the screen, and keeps the last 40 inputs', async () => {
    await recordInputs(pageHere(), '.sheet');
    document.elementFromPoint = () => null;
    for (let i = 1; i <= 42; i++) press(i, 900);
    await expect(withInputsTold(pageHere(), '.sheet', Date.now(), fails)).rejects.toBe(failure);
    expect(told()).toContain("under the tap's press now: nothing (off the screen)");
    expect(told().match(/pointerdown at/g)).toHaveLength(40);
    expect(told()).not.toContain(' at 2,900');
    expect(told()).toContain(' at 3,900');
  });

  it('gives a page that does not answer 2 s, then says so and fails as the expectation did', async () => {
    const done = vi.fn();
    const run = withInputsTold(pageHere(false), '.sheet', Date.now(), fails).catch(done);
    await vi.advanceTimersByTimeAsync(1_900);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toHaveBeenCalledWith(failure);
    expect(told()).toContain('the page did not answer in 2000 ms');
    await run;
  });

  it('says why a page could not answer', async () => {
    const closed = { evaluate: () => Promise.reject(new Error('Target page has been closed\nCall log')) } as unknown as Page;
    await expect(withInputsTold(closed, '.sheet', Date.now(), fails)).rejects.toBe(failure);
    expect(told()).toMatch(/the page did not answer: Error: Target page has been closed$/);
  });
});
