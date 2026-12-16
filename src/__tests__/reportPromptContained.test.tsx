// VERSION-SKEW (PWA-464): the error-report sheet is a lazy chunk the page can do without. Its failure to load (a chunk
// of a replaced build) is contained and reported: the app goes on, with no full-screen error.
import { screen } from '@testing-library/preact';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('framer-motion', () => import('../test/framerMotionMock'));

const fake = vi.hoisted(() => ({ session: undefined as unknown, sync: undefined as unknown, captured: [] as unknown[] }));
vi.mock('../auth', () => ({ getAuthSession: () => fake.session }));
vi.mock('../sync/browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sync/browser')>()),
  startBrowserSync: () => fake.sync,
}));
vi.mock('../report/ReportPrompt', () => {
  throw new TypeError('Failed to fetch dynamically imported module: http://x/assets/ReportPrompt-old.js');
});
vi.mock('../report/capture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../report/capture')>()),
  captureFailure: async (err: unknown, source: string) => void fake.captured.push([source, String(err)]),
}));

import { App } from '../app';
import { ErrorBoundary } from '../components/ui/ErrorBoundary';
import { localSession } from '../local/session';
import { fakeAuthSession, fakeBrowserSync } from '../test/appSession';
import { renderWithProviders } from '../test/testUtils';

afterEach(() => {
  localSession.value = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the error-report sheet chunk fails to load', () => {
  it('the app goes on (no full-screen error), and the failure is reported', async () => {
    vi.stubEnv('VITE_ERROR_REPORTS', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fake.session = fakeAuthSession('signed-in');
    fake.sync = await fakeBrowserSync();
    localStorage.setItem('onboarding_complete', '1');
    renderWithProviders(
      <ErrorBoundary>
        <App />
      </ErrorBoundary>,
      { initialPath: '/' },
    );
    await screen.findAllByRole('navigation');
    // reported once, as a render failure (vitest wraps the module's error in its own)
    await vi.waitFor(() => expect(fake.captured.map((c) => (c as unknown[])[0])).toEqual(['render']));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('Something went wrong')).toBeNull();
    expect(screen.getAllByRole('navigation').length).toBeGreaterThan(0);
  });
});
