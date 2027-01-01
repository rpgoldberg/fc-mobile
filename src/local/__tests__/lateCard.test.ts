// A card that a saved or undone height has put into the store is not replaced by an answer whose question was asked before it: a
// sync pass or a pull to refresh still on its way, or a card picked from a search of any age.
import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { ProductCardSchema, type ProductCard } from '@figurecollecting/fc-api-contract';
import { FakeCoordinator } from '../../sync/__tests__/fakeCoordinator';
import { headOf, rig, seedCopies } from '../../sync/__tests__/engineSupport';
import { FakeClock } from '../../sync/__tests__/harness';

const HEAD = headOf(0);
const OTHER = headOf(1);
const card = (head: string, heightMm: number | undefined, more: object = {}, asked: string[] = [head]): ProductCard =>
  create(ProductCardSchema, {
    headId: head, requestedAs: asked.map((value) => ({ ref: { case: 'headId' as const, value } })), title: { value: 'Made up' },
    ...(heightMm === undefined ? {} : { heightMm }), ...more,
  } as never);

/** A device of two figures whose card answers are made at once and arrive only when they are let go, while `slow`. */
async function device() {
  const clock = new FakeClock();
  const server = new FakeCoordinator(clock.wall);
  const held: (() => void)[] = [];
  const gate = { slow: false };
  const r = await rig({
    server,
    clock,
    deps: {
      catalog: {
        getProducts: async (req, opts) => {
          const answer = await server.catalog.getProducts(req, opts);
          if (gate.slow) await new Promise<void>((res) => held.push(res));
          return answer;
        },
      },
    },
  });
  seedCopies(server, 2);
  server.products.set(HEAD, card(HEAD, 230));
  server.products.set(OTHER, card(OTHER, 100));
  const heightOf = async (head: string) => {
    const c = (await r.store.getProduct(head))?.card;
    return c && [c.heightMm ?? null, c.heightCorrected ?? false];
  };
  const until = async (n: number) => {
    while (held.length < n) await new Promise((res) => setTimeout(res, 1));
  };
  /** The server has the height corrected, and the answer's card is kept. */
  const save = async (heightMm: number) => {
    server.products.set(HEAD, card(HEAD, heightMm, { heightCorrected: true }));
    await r.engine.write((store) => store.putCorrectedCard(card(HEAD, heightMm, { heightCorrected: true })));
  };
  return { ...r, gate, held, heightOf, until, save };
}

describe('an answer asked for before a save', () => {
  it('the first sync, still on its way: the saved card stays, and the other figures of the answer come in', async () => {
    const d = await device();
    d.gate.slow = true;
    const pass = d.engine.trigger('start');
    await d.until(1);
    d.clock.wall += 1000;
    await d.save(200);
    d.clock.wall += 1000;
    d.held.splice(0).forEach((go) => go());
    await pass;
    expect(await d.heightOf(HEAD)).toEqual([200, true]);
    expect(await d.heightOf(OTHER)).toEqual([100, false]);
  });

  it('a pull to refresh, still on its way: the same, also for an undo back to no height', async () => {
    const d = await device();
    await d.engine.trigger('start');
    d.clock.wall += 1000;
    d.gate.slow = true;
    const pull = d.engine.refreshCards();
    await d.until(1);
    d.clock.wall += 1000;
    await d.save(200);
    d.clock.wall += 1000;
    await d.engine.write((store) => store.putCorrectedCard(card(HEAD, undefined)));
    d.held.splice(0).forEach((go) => go());
    await pull;
    expect(await d.heightOf(HEAD)).toEqual([null, false]);
  });

  it('asked after the save, it is kept as ever', async () => {
    const d = await device();
    await d.engine.trigger('start');
    d.clock.wall += 1000;
    await d.save(200);
    d.clock.wall += 1000;
    d.server.products.set(HEAD, card(HEAD, 240, { heightCorrected: true }));
    await d.engine.refreshCards();
    expect(await d.heightOf(HEAD)).toEqual([240, true]);
    // and a question older than the save is still too old after that
    await d.engine.write((store) => store.putProducts([card(HEAD, 230)], d.clock.wall - 1500));
    expect(await d.heightOf(HEAD)).toEqual([240, true]);
  });

  it('a card picked from a search, asked at no known time, never replaces a saved one; any other it does', async () => {
    const d = await device();
    await d.engine.trigger('start');
    await d.save(200);
    d.clock.wall += 86_400_000;
    await d.engine.write((store) => store.putProducts([card(HEAD, 230), card(OTHER, 110)]));
    expect([await d.heightOf(HEAD), await d.heightOf(OTHER)]).toEqual([[200, true], [110, false]]);
  });

  it('the product was merged meanwhile: a late card under its old id, or under any name it had, is too old as well', async () => {
    const d = await device();
    await d.engine.trigger('start');
    const survivor = headOf(5);
    await d.engine.write((store) => store.putCorrectedCard(card(survivor, 200, { heightCorrected: true }, [HEAD])));
    await d.engine.write((store) => store.putProducts([card(HEAD, 230)], d.clock.wall - 1));
    await d.engine.write((store) => store.putProducts([card(headOf(6), 230, {}, [HEAD])], d.clock.wall - 1));
    expect((await d.store.listProducts()).map((p) => p.head_id).sort()).toEqual([OTHER, survivor].sort());
  });

  it('asked in the very millisecond of the save, it may be older: the saved card stays', async () => {
    const d = await device();
    await d.engine.trigger('start');
    await d.save(200);
    await d.engine.write((store) => store.putProducts([card(HEAD, 230)], d.clock.wall));
    expect(await d.heightOf(HEAD)).toEqual([200, true]);
  });

  it('a save of another figure after it leaves the first one guarded', async () => {
    const d = await device();
    await d.engine.trigger('start');
    const asked = d.clock.wall;
    d.clock.wall += 1000;
    await d.save(200);
    d.clock.wall += 1000;
    await d.engine.write((store) => store.putCorrectedCard(card(OTHER, 120, { heightCorrected: true })));
    await d.engine.write((store) => store.putProducts([card(HEAD, 230), card(OTHER, 100)], asked));
    expect([await d.heightOf(HEAD), await d.heightOf(OTHER)]).toEqual([[200, true], [120, true]]);
  });

  it('a card fetched for the panel counts from when it was asked for: a sync asked after that, before it arrived, is newer', async () => {
    const d = await device();
    await d.engine.trigger('start');
    const panelAsked = d.clock.wall;
    const syncAsked = panelAsked + 1000;
    d.clock.wall += 2000;
    await d.engine.write((store) => store.putCorrectedCard(card(HEAD, 230), panelAsked));
    await d.engine.write((store) => store.putProducts([card(HEAD, 240, { heightCorrected: true })], syncAsked));
    expect(await d.heightOf(HEAD)).toEqual([240, true]);
  });

  it('a card fetched for the panel, asked before a later save, is too old too', async () => {
    const d = await device();
    await d.engine.trigger('start');
    const asked = d.clock.wall;
    d.clock.wall += 1000;
    await d.save(200);
    await d.engine.write((store) => store.putCorrectedCard(card(HEAD, 230), asked));
    expect(await d.heightOf(HEAD)).toEqual([200, true]);
    d.clock.wall += 1000;
    await d.engine.write((store) => store.putCorrectedCard(card(HEAD, 210, { heightCorrected: true }), d.clock.wall));
    expect(await d.heightOf(HEAD)).toEqual([210, true]);
  });
});
