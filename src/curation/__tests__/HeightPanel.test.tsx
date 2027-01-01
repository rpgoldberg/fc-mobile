// The height panel over a real local store and a stand-in server: what the person reads at each answer, what is sent, and what the
// store holds after.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRef } from 'preact/hooks';
import { act, fireEvent, screen, waitFor } from '@testing-library/preact';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { GetProductsResponseSchema, HeightOrigin, ProductCardSchema, ProductKind, type ProductCard } from '@figurecollecting/fc-api-contract';
import { AuthRequiredError, NetworkError, ReloadRequiredError } from '../../auth/errors';
import { renderWithProviders } from '../../test/testUtils';
import { localRig, type LocalRig } from '../../local/__tests__/localHarness';
import { seedFigures } from '../../local/__tests__/seedFigures';
import { localSession } from '../../local/session';
import { headOf } from '../../sync/__tests__/engineSupport';
import { setCaseSizes, type CaseSize } from '../../components/display/caseSizes';
import { toasts } from '../../stores/toast';
import { useCollection } from '../../hooks/useCollection';
import { HeightPanel } from '../HeightPanel';
import { __resetHeightRight, useHeightRight } from '../right';
import { withReason } from './fakeCuration';

vi.mock('../change', async (original) => ({ ...(await original<typeof import('../change')>()), REPEAT_AFTER_MS: 1 }));

const HEAD = headOf(0);
const lost = () => new ConnectError('gone', Code.Unavailable, undefined, undefined, new NetworkError('gone'));
const busy = () => withReason(new ConnectError('busy', Code.Unavailable), 'TOO_MANY_CHANGES');
const fail = (code: Code) => new ConnectError('x', code);

const onClose = vi.fn();
/** `still`: it hands on the figures it had first, as a page not drawn again yet. */
function Page({ noFit = false, still = false }: { noFit?: boolean; still?: boolean }) {
  const right = useHeightRight();
  const now = useCollection({ sortBy: 'name', sortOrder: 'asc', status: 'all' }).data?.data ?? [];
  const first = useRef(now);
  if (first.current.length === 0) first.current = now;
  const figures = still ? first.current : now;
  return right.account === undefined || figures.length === 0 ? <p>no panel</p> : <HeightPanel key={HEAD} account={right.account} headId={HEAD} figures={figures} noFit={noFit} onClose={onClose} />;
}

let size: CaseSize | undefined;
const cardNow = async (r: LocalRig) => (await r.store.listProducts())[0]!.card;

async function open(heightMm: number | null = 230, more: (r: LocalRig) => void | Promise<void> = () => {}, page = <Page />): Promise<LocalRig> {
  const r = await localRig();
  await seedFigures(r, [{ title: 'Made up', kind: ProductKind.FIGURE, size: heightMm === null ? {} : { heightMm } }]);
  // the stand-in's product is this one
  r.curation.head = HEAD;
  r.curation.can = true;
  r.curation.stands = heightMm === null ? { origin: HeightOrigin.NONE } : { heightMm, origin: HeightOrigin.LISTED };
  r.clients.getProducts.mockImplementation(async (req) => create(GetProductsResponseSchema, { products: [r.curation.card((req.refs![0]!.ref as { value: string }).value)] }));
  r.clients.getProducts.mockClear();
  await more(r);
  renderWithProviders(page);
  await screen.findByRole('dialog', { name: 'Height of Made up' });
  return r;
}
const text = () => document.querySelector('.height-panel')!.textContent!;
const field = () => screen.getByLabelText<HTMLInputElement>('Height in mm');
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const type = (value: string) => fireEvent.input(field(), { target: { value } });
const idle = () => waitFor(() => expect(text()).not.toContain('One moment'));
const ready = async () => {
  await idle();
  expect(text()).toContain('On record');
};
async function save(value: string): Promise<void> {
  await ready();
  type(value);
  fireEvent.click(button('Save'));
}
const says = (words: string | RegExp) => waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(words));

beforeEach(() => {
  __resetHeightRight();
  onClose.mockClear();
  toasts.value = [];
  size = { heightMm: 230.4, word: 'listed size', fitsAt: () => true };
  setCaseSizes((id) => (id === HEAD ? size : undefined));
});
afterEach(() => {
  setCaseSizes(null);
  localSession.value = undefined;
  act(() => void window.dispatchEvent(new Event('online')));
});

describe('opening', () => {
  it('shows the height on record, the height drawn and why, and the record in the field; no Undo without a change', async () => {
    const r = await open();
    await ready();
    expect(text()).toContain('On record 230 mm');
    expect(text()).toContain('Drawn 230 mm');
    expect(text()).toContain('listed size');
    expect(field().value).toBe('230');
    expect(button('Save').disabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(r.clients.getProducts).not.toHaveBeenCalled();
  });

  it('a product with no height says so, with an empty field', async () => {
    await open(null);
    await ready();
    expect(text()).toContain('On record none');
    expect(field().value).toBe('');
    expect(button('Save').disabled).toBe(true);
  });

  it('a figure the wall has no place for is said so, not "drawn"', async () => {
    await open(230, () => {}, <Page noFit />);
    await ready();
    expect(text()).toContain('Fits no shelf');
    expect(text()).not.toContain('Drawn');
  });

  it('the record was corrected elsewhere: its height, and the card is fetched once', async () => {
    const r = await open(230, (x) => x.curation.elsewhere(240));
    await waitFor(async () => expect((await cardNow(r)).heightMm).toBe(240));
    expect(text()).toContain('On record 240 mm');
    expect(field().value).toBe('240');
    act(() => setCaseSizes(() => ({ ...size!, heightMm: 240, word: 'corrected' })));
    expect(text()).toContain('corrected');
    await new Promise((res) => setTimeout(res, 30));
    expect(r.clients.getProducts).toHaveBeenCalledTimes(1);
  });

  it('the same height was corrected elsewhere: the card is fetched, as the case has to draw it exactly now', async () => {
    const r = await open(230, (x) => x.curation.elsewhere(230));
    await waitFor(async () => expect((await cardNow(r)).heightCorrected).toBe(true));
    expect(r.clients.getProducts).toHaveBeenCalledTimes(1);
  });

  it('the height cannot be read: says so, and Check reads it again', async () => {
    await open(230, (x) => x.curation.plan('getHeight', { before: fail(Code.Internal) }));
    await says('The height could not be read.');
    expect(button('Save').disabled).toBe(true);
    fireEvent.click(button('Check'));
    await ready();
    expect(text()).toContain('On record 230 mm');
  });

  it('no right any more: the panel and the icon go, with one line', async () => {
    const r = await open(230, (x) => x.curation.plan('getHeight', { before: fail(Code.PermissionDenied) }));
    await screen.findByText('no panel');
    expect(toasts.value.map((t) => t.message)).toEqual(['You can no longer correct heights.']);
    expect(r.curation.count('setHeight')).toBe(0);
  });
});

describe('saving', () => {
  it('"Saved", the record, Undo, the card in the store; the panel stays open until it is closed', async () => {
    const r = await open();
    await save('200');
    await says('Saved');
    expect(text()).toContain('On record 200 mm');
    expect(button('Undo').disabled).toBe(false);
    expect(await cardNow(r)).toMatchObject({ heightMm: 200, heightCorrected: true });
    expect(onClose).not.toHaveBeenCalled();
    expect(r.clients.curationAs.every((a) => a === 'user-a')).toBe(true);
    fireEvent.click(button('Close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a double tap is one change', async () => {
    const r = await open();
    await ready();
    type('200');
    fireEvent.click(button('Save'));
    fireEvent.click(button('Save'));
    fireEvent.submit(document.querySelector('form')!);
    await says('Saved');
    expect(r.curation.count('setHeight')).toBe(1);
  });

  it('a lost answer and a later change elsewhere: the record\'s number, never the typed one', async () => {
    const r = await open();
    r.curation.plan('setHeight', { after: lost() });
    const second = r.curation.client.setHeight;
    let n = 0;
    r.curation.client.setHeight = ((...a: Parameters<typeof second>) => {
      if (n++ === 1) r.curation.elsewhere(240);
      return second(...a);
    }) as never;
    await save('200');
    await says('Saved, then changed elsewhere: now 240 mm');
    expect(text()).toContain('On record 240 mm');
    expect(field().value).toBe('240');
    expect(new Set(r.curation.requestIds()).size).toBe(1);
  });

  it('no card in the answer: saved all the same, and the card is fetched', async () => {
    const r = await open(230, (x) => void (x.curation.cards = false));
    await save('200');
    await says('Saved');
    await waitFor(async () => expect((await cardNow(r)).heightMm).toBe(200));
    expect(r.clients.getProducts).toHaveBeenCalledTimes(1);
  });

  it('no card, and none to be had: saved, and how the case gets it', async () => {
    const r = await open(230, (x) => void (x.curation.cards = false));
    r.clients.getProducts.mockRejectedValue(lost());
    await save('200');
    await says('Saved. Pull the page down to see it in the case.');
  });

  it('busy: the number stays, Save sends the same request again; another number is a new one', async () => {
    const r = await open();
    r.curation.plan('setHeight', { before: busy() }, { before: busy() });
    await save('200');
    await says('Busy, try again');
    expect(field().value).toBe('200');
    fireEvent.click(button('Save'));
    await waitFor(() => expect(r.curation.count('setHeight')).toBe(2));
    await says('Busy, try again');
    type('210');
    fireEvent.click(button('Save'));
    await says('Saved');
    const [a, b, c] = r.curation.requestIds();
    expect([a === b, b === c]).toEqual([true, false]);
    expect(r.curation.changes).toHaveLength(1);
  });

  it('no answer twice: not known, no second Save meanwhile; Check reads what stands', async () => {
    const r = await open();
    r.curation.plan('setHeight', { after: lost() }, { after: lost() });
    await save('200');
    await says('Not known whether it was saved');
    // typing does not take that away: the height has to be read first
    type('210');
    await says('Not known whether it was saved');
    expect(button('Save').disabled).toBe(true);
    expect(r.curation.count('setHeight')).toBe(2);
    r.curation.plan('getHeight', { before: lost() });
    fireEvent.click(button('Check'));
    await waitFor(() => expect(r.curation.count('getHeight')).toBe(2));
    await says('Not known whether it was saved');
    await waitFor(() => expect(button('Check').disabled).toBe(false));
    fireEvent.click(button('Check'));
    await says('On record now: 200 mm');
    await waitFor(async () => expect((await cardNow(r)).heightMm).toBe(200));
    type('210');
    expect(button('Save').disabled).toBe(false);
  });

  it('the server goes out of reach while it saves: the panel stays to say what is not known', async () => {
    const r = await open();
    r.curation.plan('setHeight', { after: lost() }, { after: lost() });
    await save('200');
    act(() => void window.dispatchEvent(new Event('offline')));
    await says('Not known whether it was saved');
  });

  it('a lost answer, then an error: what stands there, and never "not saved"', async () => {
    const r = await open();
    r.curation.plan('setHeight', { after: lost() }, { before: fail(Code.FailedPrecondition) });
    await save('200');
    await says('On record now: 200 mm');
    expect(text()).not.toMatch(/not saved/i);
    expect(r.curation.count('setHeight')).toBe(2);
  });

  it('changed elsewhere: the new height, and nothing more is sent', async () => {
    const r = await open();
    await ready();
    r.curation.elsewhere(240);
    await save('200');
    await says('Changed elsewhere: now 240 mm');
    expect([field().value, r.curation.count('setHeight')]).toEqual(['240', 1]);
    await waitFor(async () => expect((await cardNow(r)).heightMm).toBe(240));
    // what was said of the last number goes with the next one typed
    type('20');
    expect(screen.getByRole('status')).toHaveTextContent(/^$/);
    await save('200');
    await says('Saved');
  });

  it('changed elsewhere, and it cannot be read: Check', async () => {
    const r = await open();
    await ready();
    r.curation.elsewhere(240);
    r.curation.plan('getHeight', { before: lost() });
    await save('200');
    await says('Changed elsewhere');
    fireEvent.click(button('Check'));
    await says('On record now: 240 mm');
  });

  it('the app has to be reloaded: said so, not "changed elsewhere"', async () => {
    const reload = () => new ConnectError('x', Code.FailedPrecondition, undefined, undefined, new ReloadRequiredError());
    const r = await open();
    r.curation.plan('setHeight', { before: reload() });
    await save('200');
    await says('Not saved: reload the app first.');
    r.curation.plan('setHeight', { after: lost() }, { before: reload() });
    await save('200');
    await says('Not known whether it was saved: reload the app, then look again.');
  });

  it.each([
    [[{ before: fail(Code.PermissionDenied) }], 'Not saved: you can no longer correct heights.'],
    [[{ after: lost() }, { before: fail(Code.PermissionDenied) }], 'You can no longer correct heights. On record now: 200 mm'],
  ])('no right: panel and icon go, with one line (%#)', async (plans, line) => {
    const r = await open();
    r.curation.plan('setHeight', ...plans);
    await save('200');
    await screen.findByText('no panel');
    expect(toasts.value.map((t) => t.message)).toEqual([line]);
  });

  it('a lost answer, no right, and no card to be had: not known', async () => {
    const r = await open();
    r.clients.getProducts.mockRejectedValue(lost());
    r.curation.plan('setHeight', { after: lost() }, { before: fail(Code.PermissionDenied) });
    await save('200');
    await screen.findByText('no panel');
    expect(toasts.value.map((t) => t.message)).toEqual(['You can no longer correct heights. Not known whether it was saved.']);
  });

  it.each([
    [fail(Code.NotFound), 'Not saved: the catalogue has no such product any more.'],
    [new ConnectError('x', Code.Unauthenticated, undefined, undefined, new AuthRequiredError('account_changed')), 'Not saved: sign in again.'],
    [fail(Code.InvalidArgument), 'Not saved.'],
  ])('refused (%#): says why', async (err, line) => {
    const r = await open();
    r.curation.plan('setHeight', { before: err });
    await save('200');
    await says(line);
  });
});

describe('the number', () => {
  it.each(['', '0', '2501', '20.5', 'abc'])('%j cannot be saved', async (value) => {
    const r = await open();
    await ready();
    type(value);
    expect(button('Save').disabled).toBe(true);
    fireEvent.submit(document.querySelector('form')!);
    await new Promise((res) => setTimeout(res, 20));
    expect(r.curation.count('setHeight')).toBe(0);
  });

  it.each([
    ['20', 'very small'],
    ['1200', 'very tall'],
  ])('%s is asked about once more, by another button than Save; another number asks anew', async (value, asks) => {
    const r = await open();
    await save(value);
    expect(text()).toContain(asks);
    fireEvent.submit(document.querySelector('form')!);
    expect(r.curation.count('setHeight')).toBe(0);
    type('200');
    expect(text()).not.toContain(asks);
    await save(value);
    fireEvent.click(button('Save it'));
    await says('Saved');
    expect(r.curation.stands.heightMm).toBe(Number(value));
  });

  it('a height that fits no shelf is asked about, and the panel stays with Undo once it is saved', async () => {
    size = { ...size!, fitsAt: (mm) => mm < 500 };
    await open();
    await save('600');
    expect(text()).toContain('600 mm fits no shelf: the figure would leave the case. Save it?');
    fireEvent.click(button('Save it'));
    await says('Saved');
    expect(button('Undo')).toBeInTheDocument();
  });

  it('the number on record, corrected already, has nothing to save', async () => {
    await open(230, (r) => void (r.curation.stands = { heightMm: 230, origin: HeightOrigin.CORRECTED }));
    await ready();
    expect(button('Save').disabled).toBe(true);
  });
});

describe('undo', () => {
  it.each([[230], [null]])('gives back what stood there (%j), in the store as well', async (was) => {
    const r = await open(was);
    await save('200');
    await says('Saved');
    fireEvent.click(button('Undo'));
    await says('Undone');
    expect(text()).toContain(was === null ? 'On record none' : `On record ${was} mm`);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    const card: ProductCard = await cardNow(r);
    expect([card.heightMm ?? null, card.heightCorrected ?? false]).toEqual([was, false]);
  });

  it('two changes: the first Undo takes back the later, the second the one before', async () => {
    const r = await open();
    await save('200');
    await says('Saved');
    await save('210');
    await waitFor(() => expect(text()).toContain('On record 210 mm'));
    await idle();
    fireEvent.click(button('Undo'));
    await waitFor(() => expect(text()).toContain('On record 200 mm'));
    await idle();
    fireEvent.click(button('Undo'));
    await waitFor(() => expect(text()).toContain('On record 230 mm'));
    const ids = r.curation.requestIds();
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('says the height that stands now, so a change elsewhere before a late answer is not hidden', async () => {
    const r = await open();
    await save('200');
    await says('Saved');
    r.curation.plan('undoHeight', { after: lost() });
    const send = r.curation.client.undoHeight;
    let n = 0;
    r.curation.client.undoHeight = ((...a: Parameters<typeof send>) => {
      if (n++ === 1) r.curation.elsewhere(240);
      return send(...a);
    }) as never;
    fireEvent.click(button('Undo'));
    await says('Undone: now 240 mm');
    expect(text()).toContain('On record 240 mm');
  });

  it('two taps are one undo', async () => {
    const r = await open();
    await save('200');
    await says('Saved');
    await save('210');
    await says('Saved');
    const tap = button('Undo');
    // in one moment, before the panel is drawn again
    act(() => {
      tap.click();
      tap.click();
    });
    await says('Undone');
    expect([r.curation.count('undoHeight'), r.curation.stands.heightMm]).toEqual([1, 200]);
  });

  it('saved and undone at once, both answered without a card: the store ends with the height on record', async () => {
    // the page is not drawn again between the two: the figure the panel was given is still the first one
    const r = await open(230, (x) => void (x.curation.cards = false), <Page still />);
    await save('200');
    await says('Saved');
    expect((await cardNow(r)).heightMm).toBe(200);
    fireEvent.click(button('Undo'));
    await says('Undone');
    expect((await cardNow(r)).heightMm).toBe(230);
    expect(r.clients.getProducts).toHaveBeenCalledTimes(2);
  });

  it('busy: Undo sends the same request again', async () => {
    const r = await open();
    await save('200');
    await says('Saved');
    r.curation.plan('undoHeight', { before: busy() });
    fireEvent.click(button('Undo'));
    await says('Busy, try again');
    fireEvent.click(button('Undo'));
    await says('Undone');
    const [, a, b] = r.curation.requestIds();
    expect(a).toBe(b);
  });
});

describe('the panel holds its figure by id', () => {
  // it goes on asking by the id the device knows: that names the survivor, and the answered card then names the id it replaces
  it.each([
    ['before the panel opens', true],
    ['while it is open', false],
  ])('the product was merged away %s: one card, the survivor\'s, holds what was saved and what was undone', async (_when, before) => {
    const merge = (x: LocalRig) => void (x.curation.head = headOf(5));
    const r = await open(230, before ? merge : undefined);
    await ready();
    merge(r);
    const held = async () => (await r.store.listProducts()).map((p) => [p.head_id, p.card.heightMm]);
    await save('200');
    await says('Saved');
    expect(await held()).toEqual([[headOf(5), 200]]);
    await waitFor(() => expect(text()).toContain('Made up'));
    fireEvent.click(button('Undo'));
    await says('Undone');
    expect(await held()).toEqual([[headOf(5), 230]]);
    expect(new Set(r.curation.calls.flatMap((c) => (c.method === 'getCapabilities' ? [] : [c.request['headId']])))).toEqual(new Set([HEAD]));
  });

  it('merged and corrected elsewhere before the panel opens: the survivor\'s card replaces the old one', async () => {
    const r = await open(230, (x) => {
      x.curation.head = headOf(5);
      x.curation.elsewhere(240);
    });
    await ready();
    expect((await r.store.listProducts()).map((p) => [p.head_id, p.card.heightMm])).toEqual([[headOf(5), 240]]);
  });

  it('a card the panel asked for before a save made elsewhere on this device does not replace the saved one', async () => {
    let go!: () => void;
    const held = new Promise<void>((res) => (go = res));
    const r = await open(230, (x) => {
      x.curation.elsewhere(240);
      x.clients.getProducts.mockImplementation(async () => {
        const old = x.curation.card(HEAD);
        await held;
        return create(GetProductsResponseSchema, { products: [old] });
      });
    });
    await waitFor(() => expect(r.clients.getProducts).toHaveBeenCalledTimes(1));
    // another page of the app saves meanwhile (the store's clock is the test's: set it past the moment the panel asked)
    r.clock.wall = Date.now() + 1000;
    await r.engine.write((store) => store.putCorrectedCard({ ...r.curation.card(HEAD), heightMm: 210 }));
    go();
    await idle();
    expect((await cardNow(r)).heightMm).toBe(210);
  });

  it('a card with other names of the product keeps them', async () => {
    const other = headOf(7);
    const r = await open(230, (x) =>
      x.engine.write((store) => store.putProducts([create(ProductCardSchema, { headId: HEAD, requestedAs: [HEAD, other].map((value) => ({ ref: { case: 'headId' as const, value } })), title: { value: 'Made up' }, heightMm: 230 } as never)])),
    );
    await save('200');
    await says('Saved');
    expect((await cardNow(r)).requestedAs.map((q) => q.ref.value).sort()).toEqual([HEAD, other].sort());
  });

  it('closed while it saves: the answer still reaches the store, and is said', async () => {
    const r = await open();
    let go!: () => void;
    const held = new Promise<void>((res) => (go = res));
    const send = r.curation.client.setHeight;
    r.curation.client.setHeight = (async (...a: Parameters<typeof send>) => {
      await held;
      return send(...a);
    }) as never;
    await save('200');
    act(() => __resetHeightRight());
    act(() => void (localSession.value = { ...r.session, clients: { ...r.session.clients, curation: () => ({ ...r.curation.client, getCapabilities: async () => ({ canCorrectHeight: false }) }) as never } }));
    await screen.findByText('no panel');
    go();
    await waitFor(async () => expect((await cardNow(r)).heightMm).toBe(200));
    await waitFor(() => expect(toasts.value.map((t) => t.message)).toEqual(['Made up: Saved']));
  });

  it('another account\'s store is the device\'s by the time the answer comes: the card does not go into it', async () => {
    const r = await open();
    await ready();
    const put = vi.fn();
    vi.spyOn(r.session.engine, 'write').mockImplementation((fn) => fn({ sub: 'user-b', putCorrectedCard: put } as never));
    await save('200');
    await says('Saved');
    expect(put).not.toHaveBeenCalled();
    expect((await cardNow(r)).heightMm).toBe(230);
  });

  it('another account by now: nothing is sent, and no card goes into its store', async () => {
    const r = await open();
    await ready();
    r.session.current = () => false;
    await save('200');
    await says('Not saved: reload the app first.');
    expect(r.curation.count('setHeight')).toBe(0);
  });
});
