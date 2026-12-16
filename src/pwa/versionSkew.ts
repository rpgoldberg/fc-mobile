// VERSION-SKEW (PWA-464): a page that no service worker controls loads its lazy chunks from the server. Once a deploy
// replaces the build, a chunk it has not fetched yet is gone (its hashed name was this build's), the import fails, and the
// app shows its error screen. Vite reports each failed import as `vite:preloadError` (its documented remedy for version
// skew: reload). Here the page reloads ONCE, and only when the server now names another build:
// - the check fetches /index.html past the HTTP cache and compares its fc-build with this page's. Offline, a timeout, a
//   5xx, a redirect (a login in front), the holding page or the SAME build never reload, so a page that works from its
//   cache is never thrown away, and a chunk missing from this very build cannot loop;
// - once per page life, and not again in the life right after it (a note in sessionStorage; none can be written: no
//   reload at all);
// - never over input that would be lost (typing, an edit sheet, an import): the update prompt offers the reload instead.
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
  /** True while a reload would lose input (reloadHeld() or unsavedInput()). */
  holds: () => boolean;
  timeoutMs?: number;
}

export type SkewOutcome = 'reloaded' | 'held' | 'spent' | 'same-build' | 'unreachable';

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

const holders = new Set<symbol>();

/** Hold any automatic reload until the returned release runs (an import under way). */
export function holdReload(): () => void {
  const token = Symbol('hold');
  holders.add(token);
  return () => void holders.delete(token);
}

export function reloadHeld(): boolean {
  return holders.size > 0;
}

/**
 * Input a reload would lose: typed text, a changed box or choice (an edit sheet holds these), or a focused editable
 * region. An untouched form is not held; a form shown with a value the app set (not typed) may be, which only means the
 * prompt asks first.
 */
export function unsavedInput(doc: Document): boolean {
  for (const el of doc.querySelectorAll('input, textarea, select')) {
    if (el instanceof HTMLSelectElement) {
      if ([...el.options].some((o) => o.selected !== o.defaultSelected)) return true;
    } else if (el instanceof HTMLInputElement) {
      if (el.type === 'checkbox' || el.type === 'radio') {
        if (el.checked !== el.defaultChecked) return true;
      } else if (el.type !== 'hidden' && el.type !== 'button' && el.type !== 'submit' && el.value !== el.defaultValue) return true;
    } else if (el instanceof HTMLTextAreaElement && el.value !== el.defaultValue) return true;
  }
  const active = doc.activeElement;
  return active instanceof HTMLElement && active.closest('[contenteditable=""], [contenteditable="true"]') !== null;
}
