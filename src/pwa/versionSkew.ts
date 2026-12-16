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
  /** True when the new build's worker activates and takes this page (workerTakesOver()): it brings the build, not us. */
  workerUpdate: () => Promise<boolean>;
  timeoutMs?: number;
}

export type SkewOutcome = 'reloaded' | 'held' | 'spent' | 'same-build' | 'unreachable' | 'worker';

type NewWorker = Pick<ServiceWorker, 'state'> & Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
type WorkerContainer = {
  readonly controller: object | null;
  getRegistration(): Promise<
    { active: object | null; installing: NewWorker | null; waiting: NewWorker | null; update(): Promise<unknown> } | undefined
  >;
};

/** How long a new worker may sit installed before it counts as waiting (activation follows install at once otherwise). */
export const WAITING_GRACE_MS = 1_000;

/** Resolves true once `worker` activates; false once it fails, or sits installed past `graceMs` (another tab holds N). */
function activates(worker: NewWorker, graceMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    const done = (taken: boolean) => {
      clearTimeout(grace);
      worker.removeEventListener('statechange', settle);
      resolve(taken);
    };
    function settle() {
      if (worker.state === 'activating' || worker.state === 'activated') done(true);
      else if (worker.state === 'redundant') done(false);
      else if (worker.state === 'installed') grace ??= setTimeout(() => done(false), graceMs);
    }
    worker.addEventListener('statechange', settle);
    settle();
  });
}

/**
 * Whether the new build's service worker activates and takes this page, which no worker controls: the registration's
 * update finds it, and it activates (no page holds N). Our reload would race it, be claimed by N's worker first, and
 * hold N+1 back. False (our reload, into N, is right) when it stays waiting past `graceMs` (another tab holds N), and for
 * no worker support, a controlled page, no active worker, nothing new, or a failed or hung update (past `timeoutMs`).
 */
export async function workerTakesOver(sw: WorkerContainer | undefined, timeoutMs: number, graceMs = WAITING_GRACE_MS): Promise<boolean> {
  if (sw === undefined || sw.controller !== null) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), timeoutMs)));
  const look = (async () => {
    const reg = await sw.getRegistration();
    if (!reg?.active) return false;
    await reg.update();
    const next = reg.installing ?? reg.waiting;
    return next !== null && (await activates(next, graceMs));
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
