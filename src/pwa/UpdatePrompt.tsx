import { useEffect, useState } from 'preact/hooks';
import { Style } from '../styles/Style';
import { applyUpdate, reloadToLatest, updateReady } from './updates';
import { skewFound } from './versionSkew';

/** The page normally reloads within a second of Reload; past this, offer it again. */
export const RETRY_MS = 10_000;

/**
 * Shown until the user takes the waiting build; there is no dismiss, so an old shell does not linger. VERSION-SKEW: also
 * shown once a chunk of this build is gone from the server (src/pwa/versionSkew.ts), where no worker may wait at all:
 * its Reload loads the newest build there is.
 */
export function UpdatePrompt() {
  const [applying, setApplying] = useState(false);
  useEffect(() => {
    if (!applying) return;
    const id = setTimeout(() => setApplying(false), RETRY_MS);
    return () => clearTimeout(id);
  }, [applying]);
  const waiting = updateReady.value;
  if (!waiting && !skewFound.value) return null;

  const reload = () => {
    setApplying(true);
    void (waiting ? applyUpdate() : reloadToLatest());
  };

  return (
    <div class="pwa-notice" role="status">
      <span class="pwa-notice__text">A new version is ready.</span>
      <button class="pwa-notice__btn" type="button" onClick={reload} disabled={applying}>
        {applying ? 'Updating…' : 'Reload'}
      </button>
      <Style css={NOTICE_CSS} />
    </div>
  );
}

export const NOTICE_CSS = `
  .pwa-notices {
    position: fixed;
    left: var(--space-3);
    right: var(--space-3);
    bottom: calc(var(--bottom-nav-height, 64px) + var(--safe-area-bottom, 0px) + var(--space-3));
    z-index: 10000;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    pointer-events: none;
  }
  .pwa-notice {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius-lg);
    background: var(--surface-secondary);
    color: var(--text-primary);
    box-shadow: var(--shadow-lg);
    font-size: var(--font-sm);
    pointer-events: auto;
  }
  .pwa-notice__text { flex: 1; }
  .pwa-notice__btn {
    min-height: var(--touch-min);
    padding: 0 var(--space-4);
    border-radius: var(--radius-full);
    background: var(--brand-500);
    color: white;
    font-weight: var(--font-weight-semibold);
  }
  .pwa-notice__btn:disabled { opacity: 0.6; }
  .pwa-notice__btn--quiet { background: transparent; color: var(--text-secondary); }
  .pwa-notice__title { display: block; margin-bottom: var(--space-1); }
  .pwa-notice__body { color: var(--text-secondary); line-height: var(--line-height-normal); }
`;
