import { render } from 'preact';
import './styles/global.css';
// Import theme store for side-effect (applies saved theme on load)
import './stores/theme';
import { Root } from './root';
import { dismissPreSplash } from './pwa/preSplash';
import { startSkewRecoveryIn } from './pwa/versionSkew';
import { startServiceWorker } from './pwa/updates';
import { releaseReplacedVNodes } from './utils/releaseReplacedVNodes';
import { startAccountPrefs } from './local/accountPrefs';
import { startAccountPicks } from './local/accountPicks';
import { errorReportsEnabled } from './config/features';
import { reloadOnAccountChange } from './auth/restore';

// ACCT-SWITCH: a page the back-forward cache restores after the account changed elsewhere reloads
reloadOnAccountChange(window);
// VERSION-SKEW (PWA-464): a lazy chunk lost to a newer build reloads the page once, and only before the person's first
// input (nothing of theirs to lose); later the prompt offers the reload. A new worker about to take the page (no other
// app page open) brings the new build instead.
startSkewRecoveryIn(window);
// MEM-1: before the first render, so no vnode a component replaces keeps the DOM it removed
releaseReplacedVNodes();
// SC-MOBILE-PREFS: the theme, case look, recent searches and photo picks follow the signed-in account
startAccountPrefs();
startAccountPicks();
// LGMOB-2: error reports (capture, drafts, sender), a lazy chunk; nothing at all in a build without VITE_ERROR_REPORTS
if (errorReportsEnabled()) void import('./report/start').then((m) => m.startErrorReports(window));

render(<Root />, document.getElementById('app')!);

dismissPreSplash();
startServiceWorker();
