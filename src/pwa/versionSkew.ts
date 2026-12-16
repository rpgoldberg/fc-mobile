// VERSION-SKEW (PWA-464): a page that no service worker controls loads its lazy chunks from the server. Once a deploy
// replaces the build, a chunk it has not fetched yet is gone (its hashed name was this build's), the import fails, and the
// app shows its error screen. Vite reports each failed import as `vite:preloadError` (its documented remedy for version
// skew: reload). Here the page reloads ONCE, and only when the server now names another build:
// - the check fetches /index.html past the HTTP cache and compares its fc-build with this page's. Offline, a timeout, a
//   5xx, a redirect (a login in front), the holding page or the SAME build never reload, so a page that works from its
//   cache is never thrown away, and a chunk missing from this very build cannot loop;
// - once per page life, and not again in the life right after it (a note in sessionStorage; none can be written: no
//   reload at all);
// - only while the page boots, before the person's first input in this page life: the app has no app-wide unsaved-input
//   signal, and before any input nothing can have been typed, opened for editing or imported. Every later failure keeps
//   the page; the update prompt (and the error screen's Reload, its first action) offers the reload instead.
// A page a worker controls gets its chunks from the precache and index.html from the same precache, so it never gets
// here. The error itself is not cancelled: the screen (or a contained boundary) still shows what failed.
import { signal } from '@preact/signals';

const NOTE = 'fc-skew-reload';
/** How long the check waits for the server before it gives up (no reload). */
export const SKEW_CHECK_MS = 5_000;

/** True once a failed chunk was found to be another build's: UpdatePrompt offers the reload. */
export const skewFound = signal(false);

export interface SkewDeps {
  window: Pick<EventTarget, 'addEventListener'>;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | undefined;
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  reload: () => void;
  /** The build this page runs (its fc-build meta). */
  pageBuild: () => string | null;
  /** True once a reload could lose something of the person's (inputSeen()). */
  holds: () => boolean;
  /** True when the new build's worker will take this page (workerTakesOver()): it brings the build, not us. */
  workerUpdate: () => Promise<boolean>;
  timeoutMs?: number;
}

export type SkewOutcome = 'reloaded' | 'held' | 'spent' | 'same-build' | 'unreachable' | 'worker';

type WorkerContainer = {
  readonly controller: object | null;
  getRegistration(): Promise<{ active: object | null; installing: object | null; waiting: object | null; update(): Promise<unknown> } | undefined>;
};

/** The shared Web Lock every app page holds for its life: the lock manager's snapshot then counts the open pages. */
export const PAGE_LOCK = 'fc-page';

/** Take this page's shared page lock and keep it until the page goes. Without a lock manager, or refused: nothing. */
export function holdPageLock(locks: Pick<LockManager, 'request'> | undefined): void {
  try {
    void locks?.request(PAGE_LOCK, { mode: 'shared' }, () => new Promise<never>(() => undefined)).catch(() => undefined);
  } catch {
    // no lock for this page: otherPagesOpen() then says "not known"
  }
}

/**
 * Whether another app page of this origin is open (it holds the page lock too). Undefined when that cannot be told: no
 * lock manager, a failed query, or no page lock held at all (this page could not take its own).
 */
export async function otherPagesOpen(locks: Pick<LockManager, 'query'> | undefined): Promise<boolean | undefined> {
  try {
    const held = (await locks?.query())?.held?.filter((l) => l.name === PAGE_LOCK).length ?? 0;
    return held === 0 ? undefined : held > 1;
  } catch {
    return undefined;
  }
}

/**
 * Whether the new build's service worker will take this page, which no worker controls: no other app page is open (none
 * holds N, so the new worker activates and claims this one) and the registration's update finds the new worker. Our
 * reload would race it, be claimed by N's worker first, and hold N+1 back. False (our reload, into N, is right) when
 * another page is open or that is not known (the new worker then waits), and for no worker support, a controlled page,
 * no active worker, nothing new, or a failed or hung lookup or update (past `timeoutMs`).
 */
export async function workerTakesOver(
  sw: WorkerContainer | undefined,
  pagesElsewhere: () => Promise<boolean | undefined>,
  timeoutMs: number,
): Promise<boolean> {
  if (sw === undefined || sw.controller !== null) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs)));
  const look = (async () => {
    const reg = await sw.getRegistration();
    if (!reg?.active || (await pagesElsewhere()) !== false) return false;
    await reg.update();
    return reg.installing !== null || reg.waiting !== null;
  })().catch(() => false);
  try {
    return await Promise.race([look, late]);
  } finally {
    clearTimeout(timer);
  }
}

const FC_BUILD = /<meta name="fc-build" content="([^"]*)"/;

/** The build the server serves now; null where it cannot be told (unreachable, an error, a redirect, no build named). */
async function serverBuild(deps: SkewDeps): Promise<string | null> {
  try {
    const res = await deps.fetch('/index.html', {
      cache: 'no-store',
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(deps.timeoutMs ?? SKEW_CHECK_MS),
    });
    if (res.status !== 200 || res.redirected) return null;
    return FC_BUILD.exec(await res.text())?.[1] || null;
  } catch {
    return null;
  }
}

export function startVersionSkewRecovery(deps: SkewDeps): { idle(): Promise<void> } {
  // Spent from the start right after a reload of ours, or where no note can be read (then it could not be written either).
  let spent: boolean;
  try {
    spent = deps.storage === undefined || deps.storage.getItem(NOTE) !== null;
    deps.storage?.removeItem(NOTE);
  } catch {
    spent = true;
  }
  let checking: Promise<SkewOutcome> | undefined;

  const check = async (): Promise<SkewOutcome> => {
    const served = await serverBuild(deps);
    if (served === null) return 'unreachable';
    if (served === deps.pageBuild()) return 'same-build';
    if (await deps.workerUpdate()) return 'worker';
    skewFound.value = true;
    if (spent) return 'spent';
    if (deps.holds()) return 'held';
    try {
      deps.storage!.setItem(NOTE, String(Date.now()));
    } catch {
      spent = true;
      return 'spent';
    }
    spent = true;
    deps.reload();
    return 'reloaded';
  };

  deps.window.addEventListener('vite:preloadError', () => {
    // chunks failing together share one check
    checking ??= check().finally(() => {
      checking = undefined;
    });
  });
  return {
    idle: async () => {
      await checking?.catch(() => undefined);
    },
  };
}

/** The person's input: a tap or click, a touch, a key, a change to a field. */
const INPUT_EVENTS = ['pointerdown', 'touchstart', 'keydown', 'input'] as const;

/**
 * Whether the person has given this page any input yet (watched from now, in the capture phase, so no handler hides it).
 * Before that the page is still booting for them: an automatic reload loses nothing of theirs.
 */
export function inputSeen(target: Pick<EventTarget, 'addEventListener'>): () => boolean {
  let seen = false;
  for (const kind of INPUT_EVENTS) target.addEventListener(kind, () => (seen = true), { capture: true, passive: true });
  return () => seen;
}

type PageWindow = Pick<Window, 'addEventListener' | 'fetch' | 'document' | 'navigator' | 'sessionStorage'> & {
  location: Pick<Location, 'reload'>;
};

/**
 * Start the recovery on this page (main.tsx): the page's sessionStorage (none where reading it throws), its fetch,
 * reload and fc-build meta; reloads only before the first input; a new worker about to take the page (no other app
 * page open, as the page locks show) brings the new build instead.
 */
export function startSkewRecoveryIn(win: PageWindow): { idle(): Promise<void> } {
  const sawInput = inputSeen(win);
  const locks = 'locks' in win.navigator ? win.navigator.locks : undefined;
  holdPageLock(locks);
  let storage: Storage | undefined;
  try {
    storage = win.sessionStorage;
  } catch {
    storage = undefined;
  }
  return startVersionSkewRecovery({
    window: win,
    storage,
    fetch: (input, init) => win.fetch(input, init),
    reload: () => win.location.reload(),
    pageBuild: () => win.document.querySelector('meta[name="fc-build"]')?.getAttribute('content') ?? null,
    holds: sawInput,
    workerUpdate: () =>
      workerTakesOver('serviceWorker' in win.navigator ? win.navigator.serviceWorker : undefined, () => otherPagesOpen(locks), SKEW_CHECK_MS),
  });
}
