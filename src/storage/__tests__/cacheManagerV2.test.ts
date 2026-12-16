// VERSION-SKEW (PWA-464): the error screen's "Clear Cache & Reload" on a device with the v2 store ('fc-mobile' v5) is
// never the way unsent edits get lost: it does not touch the outbox. (Its unsent-edits warning reads the legacy v1
// store, which cannot open over v5, so that warning never fires here: noted as a follow-up; it guards no data.)
import { describe, expect, it } from 'vitest';
import { ufFacetKey } from '@figurecollecting/fc-api-contract';
import { openLocalDb } from '../localDb';
import { clearAllCaches, getCacheStats } from '../cacheManager';
import { openStore } from '../../sync/__tests__/harness';
import { headOf } from '../../sync/__tests__/engineSupport';

describe('Clear Cache & Reload over the v2 store', () => {
  it('leaves every unsent edit in the outbox', async () => {
    // the global indexedDB, the one the legacy cache manager opens too
    const db = await openLocalDb();
    const store = await openStore(db);
    await store.writeFacet(ufFacetKey(headOf(0), 'note'), { note: 'unsent one' });
    await store.writeFacet(ufFacetKey(headOf(1), 'note'), { note: 'unsent two' });
    const before = await db.getAll('outbox');
    expect(before).toHaveLength(2);

    // what ErrorBoundary.handleClearAndReload runs, failures swallowed as it swallows them
    const stats = await getCacheStats().catch(() => null);
    await clearAllCaches().catch(() => undefined);

    expect(await db.getAll('outbox')).toEqual(before);
    // the warning's count comes from the legacy store, which cannot open over v5: no warning (and no data at risk)
    expect(stats).toBeNull();
    db.close();
  });
});
