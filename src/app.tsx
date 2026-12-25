import { useState, useCallback, useRef } from 'preact/hooks';
import { lazy, Suspense } from 'preact/compat';
import type { ComponentChildren } from 'preact';
import { useLocation } from 'wouter';
import { QueryClientProvider } from '@tanstack/react-query';
import { appQueryClient } from './queryClient';
import { AppShell } from './components/layout/AppShell';
import { ToastContainer } from './components/ui/Toast';
import { Onboarding } from './pages/Onboarding';
import { Privacy } from './pages/Privacy';
import { isFixtureMode } from './dev-fixtures/fixtures';
import { errorReportsEnabled } from './config/features';
import { UpdatePrompt } from './pwa/UpdatePrompt';
import { UpdatedNotice } from './pwa/UpdatedNotice';

// Sign-in is OIDC + PKCE + DPoP against Authentik (src/auth), which owns registration and second
// factors; the session publishes the page's sync to the screens. Lazy, so the first paint does not
// wait for it. Dev fixture mode runs fully offline with no session at all.
const OidcSession = lazy(() => import('./components/auth/OidcSession'));
// LGMOB-2: the error-report sheet (src/report/ReportPrompt.tsx), a lazy chunk, only in a build with error reports.
// START-RETRY: optional, so when its file does not load the app goes on without it.
const ReportPrompt = lazy(() => import('./report/ReportPrompt').catch(() => ({ default: () => null })));

const ONBOARDING_KEY = 'onboarding_complete';

// localStorage throws in some private modes and when the browser blocks storage (F9). A failed read shows the
// onboarding, once this session: its completion is held here when storage cannot keep it.
let onboardedThisSession = false;

function onboardingDone(): boolean {
  if (onboardedThisSession) return true;
  try {
    return Boolean(localStorage.getItem(ONBOARDING_KEY));
  } catch {
    return false;
  }
}

function markOnboardingDone(): void {
  try {
    localStorage.setItem(ONBOARDING_KEY, '1');
  } catch {
    onboardedThisSession = true; // storage cannot keep it: this session remembers, and the app carries on
  }
}

/** /privacy as it gets typed or pasted: in any letter case, with or without slashes after it. */
function isPrivacyAddress(location: string): boolean {
  let end = location.length;
  while (end > 1 && location[end - 1] === '/') end -= 1;
  return location.slice(0, end).toLowerCase() === '/privacy';
}

function AppInner() {
  // Shown once (tracked in localStorage); fixture mode skips it so dev boots into the fixtures.
  const [showOnboarding, setShowOnboarding] = useState(() => !isFixtureMode() && !onboardingDone());
  const [location, setLocation] = useLocation();
  // Set once the app's frame has been drawn: from then a session may be syncing, and it is never taken down.
  const appUp = useRef(false);

  const handleOnboardingComplete = useCallback(
    (action: 'login' | 'guest') => {
      markOnboardingDone();
      setShowOnboarding(false);
      setLocation('/');
      // Authentik's own pages sign in (accounts start from an invitation link); the collection is where it lands.
      if (action !== 'guest') void import('./auth').then((m) => m.getAuthSession().signIn('/').catch(() => undefined));
    },
    [setLocation],
  );

  // P1: /privacy opened by its address, or from the onboarding, is the page alone. Anyone can read it: it waits for
  // no account, starts no session and asks the server for nothing. Inside the running app it is a screen (AppShell).
  if (isPrivacyAddress(location) && !appUp.current) {
    return <Privacy standalone />;
  }

  if (showOnboarding) {
    return <Onboarding onComplete={handleOnboardingComplete} />;
  }

  appUp.current = true;
  return (
    <>
      {!isFixtureMode() && (
        <Suspense fallback={null}>
          <OidcSession />
        </Suspense>
      )}
      <AppShell />
      {errorReportsEnabled() && (
        <Suspense fallback={null}>
          <ReportPrompt />
        </Suspense>
      )}
    </>
  );
}

/** The app's query wiring: its one QueryClient, with no persister (answers live in memory only; the Stores section relies on that). */
export function AppQueryProvider({ children }: { children: ComponentChildren }) {
  return <QueryClientProvider client={appQueryClient}>{children}</QueryClientProvider>;
}

export function App() {
  return (
    <AppQueryProvider>
      <AppInner />
      <ToastContainer />
      {/* Outside AppInner so it shows over onboarding too. The iOS install
          banner sits in AppShell's layout instead. */}
      <div class="pwa-notices">
        <UpdatePrompt />
        <UpdatedNotice />
      </div>
    </AppQueryProvider>
  );
}
