// The card an answer of CurationService brings names only the id that was asked for. Put as it is, it would replace a card that also
// answers for an older id or a stand-in id of an import, and a figure kept under such an id would lose its card.
import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { ProductCardSchema, type ProductCard } from '@figurecollecting/fc-api-contract';
import { headOf, rig, seedCopies } from '../../sync/__tests__/engineSupport';
import { CARD_SCHEMA_VERSION } from '../../storage/records';
import { buildFigures } from '../figures';

const names = (...heads: string[]) => heads.map((value) => ({ ref: { case: 'headId' as const, value } }));
const card = (head: string, asked: string[], heightMm: number, more: object = {}): ProductCard =>
  create(ProductCardSchema, { headId: head, requestedAs: names(...asked), title: { value: 'Made up' }, heightMm, ...more } as never);

/** A device whose copies are kept under heads 0 and 1, and a card of head 9 that answers for both. */
async function kept() {
  const r = await rig();
  seedCopies(r.server, 2);
  await r.engine.trigger('start');
  expect(await r.store.listProducts()).toEqual([]);
  await r.store.putProducts([card(headOf(9), [headOf(9), headOf(0), headOf(1)], 230)]);
  return r;
}
const figures = async (r: Awaited<ReturnType<typeof kept>>) =>
  buildFigures({ sub: r.store.sub, facets: await r.store.listFacets(), products: await r.store.listProducts(), stale: false });

describe('putCorrectedCard', () => {
  it('a figure kept under another id of the product keeps its card, and shows the corrected height', async () => {
    const r = await kept();
    expect((await figures(r)).map((f) => [f._id, f.dimensions, f.local.copies.length])).toEqual([[headOf(9), { heightMm: 230 }, 2]]);
    await r.store.putCorrectedCard(card(headOf(9), [headOf(9)], 200, { heightCorrected: true }));
    const after = await figures(r);
    expect(after.map((f) => [f._id, f.dimensions, f.local.copies.length, f.local.heightCorrected])).toEqual([[headOf(9), { heightMm: 200 }, 2, true]]);
    expect(after[0]!.local.heads).toEqual([headOf(0), headOf(1), headOf(9)].sort());
  });

  it('put as any card, the same answer loses them: why this is a write of its own', async () => {
    const r = await kept();
    await r.store.putProducts([card(headOf(9), [headOf(9)], 200)]);
    expect((await figures(r)).every((f) => !f.local.hasCard)).toBe(true);
  });

  it('the product was merged away meanwhile: the survivor\'s card takes over the old one\'s names, and the old card goes', async () => {
    const r = await kept();
    await r.store.putCorrectedCard(card(headOf(5), [headOf(9)], 200, { heightCorrected: true }));
    const rows = await r.store.listProducts();
    expect(rows.map((p) => [p.head_id, p.card_schema])).toEqual([[headOf(5), CARD_SCHEMA_VERSION]]);
    expect((await figures(r)).map((f) => [f._id, f.dimensions, f.local.copies.length])).toEqual([[headOf(5), { heightMm: 200 }, 2]]);
  });

  it('names nothing twice, leaves other cards alone, and a product not kept yet is simply added', async () => {
    const r = await kept();
    await r.store.putProducts([card(headOf(7), [headOf(7)], 100)]);
    await r.store.putCorrectedCard(card(headOf(9), [headOf(0)], 200));
    await r.store.putCorrectedCard(card(headOf(6), [headOf(6)], 90));
    const asked = Object.fromEntries((await r.store.listProducts()).map((p) => [p.head_id, p.card.requestedAs.map((q) => q.ref.value)]));
    expect(asked[headOf(9)]!.sort()).toEqual([headOf(0), headOf(1), headOf(9)].sort());
    expect(asked[headOf(7)]).toEqual([headOf(7)]);
    expect(asked[headOf(6)]).toEqual([headOf(6)]);
  });
});
