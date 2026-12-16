// SHOWC-U6a: a new place the app keeps something fails here until it is sorted: the account's (cleared when the account
// changes, src/media/accountImages.ts), keyed by the account, or the device's own.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACCOUNT_IMAGE_CACHES, ACCOUNT_LOCAL_KEYS } from '../accountImages';
import { ACCOUNT_GENERATION_CACHE } from '../../sw/accountGeneration';

const SRC = path.resolve(__dirname, '../..');

const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((f) => /\.tsx?$/.test(f) && !f.split(path.sep).includes('__tests__') && !f.startsWith(`test${path.sep}`))
  .map((f) => ({ file: f.split(path.sep).join('/'), text: readFileSync(path.join(SRC, f), 'utf8') }));

/** "file what" for each distinct match of `re` (its first group) in the app's sources. */
const found = (re: RegExp): string[] => [...new Set(sources.flatMap(({ file, text }) => [...text.matchAll(re)].map((m) => `${file} ${m[1]}`)))].sort();

describe('every place the app keeps something is known to the account policy', () => {
  it('reads the app’s sources', () => {
    expect(sources.length).toBeGreaterThan(100);
  });

  it('every cache the app names is cleared with the account', () => {
    const named = sources.flatMap(({ text }) => [...text.matchAll(/\b\w*_CACHE(?:_\w+)?\s*(?::\s*string\s*)?=\s*['"`]([^'"`]+)['"`]/g)].map((m) => m[1]));
    // and the device's own: the account generation (ACCT-SWITCH, a token that names no account), moved, never cleared
    expect(named.sort()).toEqual([...ACCOUNT_IMAGE_CACHES, ACCOUNT_GENERATION_CACHE].sort());
  });

  it('every cache is opened, or handed to the worker, by one of those names', () => {
    const opened = [...found(/(?:caches|storage)\.open\(([^)]*)\)/g), ...found(/cacheName:\s*([^,\n}]+)/g)];
    expect(opened.length).toBeGreaterThan(4);
    expect(opened.filter((o) => !/ (OWNED_MEDIA|IMAGE_LISTS|BROWSED_MEDIA|WITHHELD|IMAGE_SYNC)_CACHE$/.test(o))).toEqual([
      'sw/accountGeneration.ts ACCOUNT_GENERATION_CACHE',
      // the cache its plugin is installed on (src/sw.ts: the browsed cache), to undo a write
      'sw/accountGeneration.ts cacheName',
    ]);
  });

  it('every Web Storage key the app writes is sorted', () => {
    expect(ACCOUNT_LOCAL_KEYS).toEqual(['fc-recent-searches', 'fc-account-writes']);
    expect(found(/\.setItem\(([^,]+),/g)).toEqual([
      'app.tsx ONBOARDING_KEY', // the device's
      'auth/diagIds.ts DIAG_IDS_CLEAR_KEY', // the device's
      'auth/diagIds.ts DIAG_IDS_KEY', // the device's
      'components/display/casePrefs.ts CASE_PREFS_KEY', // the device's look
      'dev-fixtures/fixtures.ts FIXTURE_MODE_KEY', // development only
      'hooks/useFigureListParams.ts key', // the device's layout and density
      'local/accountPrefs.ts RECENT_SEARCHES_KEY', // the account's: ACCOUNT_LOCAL_KEYS (a signed-out page's list)
      'local/accountWrites.ts ACCOUNT_EPOCH_KEY', // the device's: moved on by every clear, sign-in and sign-out, never cleared
      'local/accountWrites.ts ACCOUNT_WRITES_KEY', // the account's: ACCOUNT_LOCAL_KEYS
      'media/photoChoice.ts PHOTO_CHOICES_KEY(sub)', // keyed by the account
      'pwa/InstallBanner.tsx DISMISSED_KEY', // the device's
      'pwa/storage.ts LAST_BUILD_KEY', // the device's
      'pwa/versionSkew.ts NOTE', // the tab's (sessionStorage): a time, that it reloaded once for a replaced build
      'report/capture.ts DAY_KEY', // the device's: a day and a count of error-report drafts, nothing of an account
      'report/sender.ts PAUSE_KEY', // the device's: until when error reports wait (the server's limit is per device)
      'stores/navHint.ts key', // the device's
      'stores/theme.ts STORAGE_KEY', // the device's look
    ]);
  });

  it('every IndexedDB store is sorted', () => {
    expect(found(/createObjectStore\('([^']+)'/g)).toEqual([
      'storage/db.ts figures', // version 1, dropped by the version 2 upgrade
      'storage/db.ts metadata',
      'storage/db.ts pendingOps',
      'storage/localDb.ts auth', // keyed by the account
      'storage/localDb.ts device_key',
      'storage/localDb.ts facets',
      'storage/localDb.ts legacy_pending', // shown nowhere
      'storage/localDb.ts outbox', // keyed by the account
      'storage/localDb.ts products',
      'storage/localDb.ts report_drafts', // each row's owner: another account's go with the account change (forgetReports)
      'storage/localDb.ts report_prefs', // keyed by the account
      'storage/localDb.ts sync_meta',
    ]);
  });
});
