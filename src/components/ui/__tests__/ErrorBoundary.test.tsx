import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/preact';
import userEvent from '@testing-library/user-event';

import { ErrorBoundary } from '../ErrorBoundary';
import { renderWithProviders } from '../../../test/testUtils';
import { getDb } from '../../../storage/db';
import * as cacheManager from '../../../storage/cacheManager';

function Bomb(): never {
  throw new Error('boom');
}

/** Minimal fake of the Cache Storage API, just enough to assert on. */
function installFakeCaches(names: string[]) {
  const deleted: string[] = [];
  vi.stubGlobal('caches', {
    keys: vi.fn().mockResolvedValue(names),
    delete: vi.fn(async (name: string) => {
      deleted.push(name);
      return true;
    }),
  });
  return deleted;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ErrorBoundary', () => {
  it('Try Again reloads the page after a file of the app did not load: the browser does not ask for it again by itself', async () => {
    const reload = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
    function Unloaded(): never {
      throw new TypeError('Failed to fetch dynamically imported module: https://app/assets/OidcSession-AbCdEf12.js');
    }
    renderWithProviders(<ErrorBoundary><Unloaded /></ErrorBoundary>);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try Again' }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  describe('Try Again after a file of the app did not load, with the files the build names', () => {
    let reload: ReturnType<typeof vi.fn<() => void>>;
    let named: HTMLScriptElement;
    const press = async () => {
      renderWithProviders(<ErrorBoundary><Unloaded /></ErrorBoundary>);
      await userEvent.setup().click(screen.getByRole('button', { name: 'Try Again' }));
    };
    function Unloaded(): never {
      throw new TypeError('Importing a module script failed.');
    }
    beforeEach(() => {
      reload = vi.fn<() => void>();
      vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
      named = document.createElement('script');
      named.type = 'text/plain';
      named.dataset['also'] = '/assets/OidcSession-1.js /assets/auth-1.js';
      document.head.append(named);
    });
    afterEach(() => {
      named.remove();
      vi.unstubAllGlobals();
    });

    it('fetches them past the cache first, and reloads only when they are there: WebKit keeps a failed file over a reload', async () => {
      const answers: ((r: Response) => void)[] = [];
      const fetching = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>((r) => answers.push(r)));
      vi.stubGlobal('fetch', fetching);
      await press();
      expect(fetching.mock.calls.map(([url, init]) => [url, init.cache])).toEqual([['/assets/OidcSession-1.js', 'reload'], ['/assets/auth-1.js', 'reload']]);
      answers[0]!(new Response('1'));
      await new Promise((r) => setTimeout(r, 20));
      expect(reload).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'Try Again' })).toBeDisabled();
      answers[1]!(new Response('2'));
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    });

    it('reloads also when they do not come, as the person asked for it', async () => {
      vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))));
      await press();
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    });

    it('gives a fetch that hangs 10 s', async () => {
      const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
      vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => (init.signal?.aborted ? Promise.reject(new Error('aborted')) : new Promise(() => {}))));
      await press();
      expect(limit).toHaveBeenCalledWith(10_000);
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    });
  });

  it('Try Again draws the app again after any other error, without a reload', async () => {
    const reload = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
    let broken = true;
    const Once = () => {
      if (broken) throw new Error('boom');
      return <p>back</p>;
    };
    renderWithProviders(<ErrorBoundary><Once /></ErrorBoundary>);
    broken = false;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try Again' }));
    expect(await screen.findByText('back')).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads immediately when there are no unsynced edits', async () => {
    const reload = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
    installFakeCaches(['workbox-precache-v2-abc']);

    const user = userEvent.setup();
    renderWithProviders(<ErrorBoundary><Bomb /></ErrorBoundary>);

    await user.click(screen.getByRole('button', { name: /clear cache & reload/i }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('asks for confirmation with pending ops, and leaves the outbox and precache intact on confirm', async () => {
    const reload = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
    const deleted = installFakeCaches(['workbox-precache-v2-abc', 'runtime-cache-1']);

    const db = await getDb();
    await db.put('figures', { _id: 'f1' });
    await db.add('pendingOps', { type: 'create', createdAt: Date.now() });
    await db.add('pendingOps', { type: 'update', createdAt: Date.now() });
    await db.add('pendingOps', { type: 'delete', createdAt: Date.now() });

    const user = userEvent.setup();
    renderWithProviders(<ErrorBoundary><Bomb /></ErrorBoundary>);

    await user.click(screen.getByRole('button', { name: /clear cache & reload/i }));
    // First click only asks for confirmation — no reload yet.
    await screen.findByText(/3 unsynced changes/i);
    expect(reload).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /clear anyway & reload/i }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));

    expect(await db.count('pendingOps')).toBe(3);
    expect(await db.count('figures')).toBe(0);
    expect(deleted).toContain('runtime-cache-1');
    expect(deleted).not.toContain('workbox-precache-v2-abc');
  });

  it('reloads immediately when cache stats cannot be read (treats as no pending edits)', async () => {
    const reload = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
    installFakeCaches(['workbox-precache-v2-abc']);
    vi.spyOn(cacheManager, 'getCacheStats').mockRejectedValueOnce(new Error('storage unavailable'));

    const user = userEvent.setup();
    renderWithProviders(<ErrorBoundary><Bomb /></ErrorBoundary>);

    await user.click(screen.getByRole('button', { name: /clear cache & reload/i }));
    // No confirmation step — a failed read is treated as zero pending ops.
    expect(screen.queryByText(/unsynced change/i)).not.toBeInTheDocument();
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('cancel leaves the error screen without reloading', async () => {
    const reload = vi.fn();
    vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
    installFakeCaches([]);

    const db = await getDb();
    await db.add('pendingOps', { type: 'create', createdAt: Date.now() });

    const user = userEvent.setup();
    renderWithProviders(<ErrorBoundary><Bomb /></ErrorBoundary>);

    await user.click(screen.getByRole('button', { name: /clear cache & reload/i }));
    await screen.findByText(/1 unsynced change\b/i);

    await user.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByText(/unsynced change/i)).not.toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });
});
