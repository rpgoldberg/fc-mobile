// START-RETRY: when one start file does not load, none of the app runs, and the browser never asks for it again. This
// small script is not part of the app's modules: it sees that, fetches the files again and starts the page once more.
// Copied to the build as it is (public/), a file of its own as the CSP allows no inline script. index.html has the words
// and the link, which come late by pre-splash.css alone, for the start in which this file is lost too.
(() => {
  /** ms before each round of fetches. */
  const WAITS = [0, 1_000, 2_000, 4_000, 8_000];
  /** A fetch that brings nothing new for this long is given up (a large file on a slow line is not). */
  const STILL_MS = 10_000;
  const SAY_AFTER_MS = 3_000;

  const app = document.getElementById('app');
  const help = document.querySelector('.pre-splash__help');
  if (app === null || help === null) return;
  const [slow, status, link] = ['slow', 'status', 'again'].map((name) => help.querySelector(`.pre-splash__${name}`));
  /** The files needed right after the start, named by the build (deploy/startFiles.ts). */
  const also = (document.currentScript?.dataset.also ?? '').split(' ').filter(Boolean);

  // main.tsx draws the app in one step, and a sign-in's code is spent only after that: with the root empty nothing is lost
  const empty = () => app.childElementCount === 0;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // from the start on: a request that hangs never brings the load event, and the link is then the only way on
  link.addEventListener('click', (event) => {
    event.preventDefault();
    // a real reload: only after one does the app go on with a sign-out still open (src/auth/session.ts boot)
    if (empty()) location.reload();
  });

  /** 'here' (whole, and what it should be: a Wi-Fi login page is not), 'gone' (404), else undefined. Rejects without an answer. */
  async function fetched(url, cache) {
    const stop = new AbortController();
    let still;
    const news = () => {
      clearTimeout(still);
      still = setTimeout(() => stop.abort(), STILL_MS);
    };
    try {
      news();
      const answer = await fetch(url, { cache, signal: stop.signal });
      const reader = answer.body.getReader();
      do news();
      while (!(await reader.read()).done);
      if (answer.status === 404) return 'gone';
      const type = answer.headers.get('content-type') ?? '';
      return answer.ok && type.includes(/\.css$/.test(url) ? 'css' : 'javascript') ? 'here' : undefined;
    } finally {
      clearTimeout(still);
    }
  }

  /** From the browser's cache if it has the file; a refusal is asked about once more past it, as it may be a remembered one. */
  async function settled(url) {
    try {
      return (await fetched(url, 'default')) === 'here' || (await fetched(url, 'reload')) !== undefined;
    } catch {
      return false;
    }
  }

  /** Once: a page that a reload brought, or that cannot say, never reloads by itself. This cannot loop and needs no storage. */
  function reloadOnce() {
    const [navigation] = performance.getEntriesByType('navigation');
    if (!empty() || navigation === undefined || navigation.type === 'reload') return;
    // counted by the web server's log; never with this page's address, which holds the code on /callback
    fetch('/start-repeated.txt', { keepalive: true, referrerPolicy: 'no-referrer', credentials: 'omit', cache: 'no-store' }).catch(() => {});
    location.reload();
  }

  let running = false;
  let more = false;
  const left = new Set();
  // Whether there is a connection is the network's to say, by these fetches: navigator.onLine can be wrong. The file that
  // failed is in no cache, so once it has come there is one, and the reload finds the page.
  async function fetchAgain() {
    more = running;
    if (running) return;
    running = true;
    for (const wait of WAITS) {
      await sleep(wait);
      if (!empty()) break;
      await Promise.all([...left].map(async (url) => (await settled(url)) && left.delete(url)));
      // all here: this was the last round, also for an "online" that came meanwhile
      if (left.size === 0) return reloadOnce();
    }
    running = false;
    // the connection came back meanwhile
    if (more) void fetchAgain();
  }

  function startFailed() {
    for (const file of document.querySelectorAll('script[type=module][src], link[rel=modulepreload], link[rel=stylesheet]')) left.add(file.src || file.href);
    for (const url of also) left.add(url);
    setTimeout(() => {
      if (!empty()) return;
      slow.hidden = true;
      status.textContent = 'The app did not load completely. Check your connection, then try again.';
      help.classList.add('pre-splash__help--now');
    }, SAY_AFTER_MS);
    addEventListener('online', fetchAgain);
    void fetchAgain();
  }

  /** The app is up without its styles: they are added again, and nothing is reloaded, as a sign-in may be under way. */
  async function styleAgain(old) {
    for (const wait of WAITS) {
      await sleep(wait);
      const again = old.cloneNode();
      const loaded = new Promise((resolve) => {
        again.onload = () => resolve(true);
        again.onerror = () => resolve(false);
      });
      old.after(again);
      if (await loaded) return;
      again.remove();
    }
  }

  function check() {
    if (empty()) return startFailed();
    for (const style of document.querySelectorAll('link[rel=stylesheet]')) {
      try {
        // the rules of a stylesheet that did not load cannot be read
        if (style.sheet.cssRules.length > 0) continue;
      } catch {
        // as above
      }
      void styleAgain(style);
    }
  }

  if (document.readyState === 'complete') check();
  else addEventListener('load', check, { once: true });
})();
