// A corrected height reaches a device that already holds the card: cards stored under schema 4 (before the flag) are read again once
// at the next start, far inside the 24 h a card keeps, and not at every start; without a connection the kept card stays usable.
import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { ProductCardSchema, ProductKind, type ProductCard } from '@figurecollecting/fc-api-contract';
import { CARD_SCHEMA_VERSION } from '../../storage/records';
import { SyncEngine, type SyncEngineDeps } from '../../sync/engine';
import { headOf, rig, seedCopies, type Rig } from '../../sync/__tests__/engineSupport';
import { measureCaseFigure } from '../../components/display/packCabinets';
import { UNMATTED_META } from '../../components/display/displayMeta';
import { buildFigures } from '../figures';

const card = (i: number, over: Partial<ProductCard> = {}): ProductCard =>
  create(ProductCardSchema, { headId: headOf(i), requestedAs: [{ ref: { case: 'headId', value: headOf(i) } }], kind: ProductKind.FIGURE, heightMm: 15, ...over } as never);

/** The app started again over the same store: a new engine, its first pass. */
async function start(r: Rig, over: Partial<SyncEngineDeps> = {}): Promise<void> {
  const engine = new SyncEngine({
    store: async () => r.store, localDb: async () => r.db, sync: r.server.sync, catalog: r.server.catalog, clock: r.clock, timers: r.timers, timeoutSignal: r.timeouts.signal, random: () => 0.5, ...over,
  });
  await engine.trigger('start');
}
const shown = async (r: Rig) =>
  buildFigures({ sub: 'user-a', facets: await r.store.listFacets(), products: await r.store.listProducts(), stale: false }).map((f) => ({
    flag: f.local.heightCorrected, drawn: measureCaseFigure(f, 0, { ...UNMATTED_META, aspect: 0.5 }).heightMm,
  }));

describe('cards stored before the correction flag', () => {
  it('are read again once at the next start, and the corrected height is then the one drawn', async () => {
    const r = await rig();
    seedCopies(r.server, 2);
    for (const i of [0, 1]) r.server.products.set(headOf(i), card(i));
    await start(r);
    for (const rec of await r.store.listProducts()) await r.db.put('products', { ...rec, card_schema: 4 });
    // 15 mm read as centimetres, until the card says it was typed so
    expect(await shown(r)).toEqual([{ flag: undefined, drawn: 150 }, { flag: undefined, drawn: 150 }]);
    r.server.products.set(headOf(0), card(0, { heightCorrected: true }));
    r.clock.advance(60_000);
    const before = r.server.count('getProducts');

    const unreachable = async () => { throw new ConnectError('offline', Code.Unavailable); };
    await start(r, { sync: { ...r.server.sync, status: unreachable, delta: unreachable } as SyncEngineDeps['sync'], catalog: { getProducts: unreachable } as unknown as SyncEngineDeps['catalog'] });
    expect(await shown(r)).toEqual([{ flag: undefined, drawn: 150 }, { flag: undefined, drawn: 150 }]);
    expect((await r.store.listProducts()).map((p) => p.card_schema)).toEqual([4, 4]);

    await start(r);
    expect(r.server.count('getProducts') - before).toBe(1);
    expect(await shown(r)).toEqual([{ flag: true, drawn: 15 }, { flag: undefined, drawn: 150 }]);
    expect((await r.store.listProducts()).map((p) => p.card_schema)).toEqual([CARD_SCHEMA_VERSION, CARD_SCHEMA_VERSION]);

    await start(r);
    await start(r);
    expect(r.server.count('getProducts') - before).toBe(1);
  });
});
