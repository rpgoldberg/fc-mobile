import { screen } from '@testing-library/preact';
import { afterEach, expect, it, vi } from 'vitest';

// START-RETRY: the error-report sheet is optional. When its file does not load, the app goes on without it.
vi.mock('framer-motion', () => import('../test/framerMotionMock'));

const fake = vi.hoisted(() => ({ session: undefined as unknown, sync: undefined as unknown, asked: 0 }));
vi.mock('../auth', () => ({ getAuthSession: () => fake.session }));
vi.mock('../sync/browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sync/browser')>()),
  startBrowserSync: () => fake.sync,
}));
vi.mock('../report/ReportPrompt', () => {
  fake.asked += 1;
  throw new TypeError('Failed to fetch dynamically imported module: https://app/assets/ReportPrompt-AbCdEf12.js');
});

import { App } from '../app';
import { ErrorBoundary } from '../components/ui/ErrorBoundary';
import { localSession } from '../local/session';
import { fakeAuthSession, fakeBrowserSync } from '../test/appSession';
import { renderWithProviders } from '../test/testUtils';

afterEach(() => {
  localSession.value = undefined;
  vi.unstubAllEnvs();
});

it('the app stays up when the error-report sheet does not load', async () => {
  vi.stubEnv('VITE_ERROR_REPORTS', 'true');
  fake.session = fakeAuthSession('signed-in');
  fake.sync = await fakeBrowserSync();
  localStorage.setItem('onboarding_complete', '1');
  renderWithProviders(<ErrorBoundary><App /></ErrorBoundary>, { initialPath: '/' });
  await vi.waitFor(() => expect(fake.asked).toBe(1));
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.queryByText('Something went wrong')).toBeNull();
  expect((await screen.findAllByRole('navigation')).length).toBeGreaterThan(0);
});
