// The page's root: the app inside the root ErrorBoundary, and the update notices OUTSIDE it (VERSION-SKEW, PWA-464),
// so a crash, a lost chunk of a replaced build among them, never hides a waiting update or the reload into it. The
// notices sit over onboarding too; the iOS install banner sits in AppShell's layout instead.
import { App } from './app';
import { ErrorBoundary } from './components/ui/ErrorBoundary';
import { UpdatePrompt } from './pwa/UpdatePrompt';
import { UpdatedNotice } from './pwa/UpdatedNotice';

export function Root() {
  return (
    <>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
      <div class="pwa-notices">
        <UpdatePrompt />
        <UpdatedNotice />
      </div>
    </>
  );
}
