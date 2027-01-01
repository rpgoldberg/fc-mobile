// The figure detail on the local store (WK-15): ProductCard facts and a placeholder plate (a
// derivative only when GetProductImages returns one, never figure.imageUrl or a spine image claim),
// the user's copies with their actions, and the edit sheet. Every edit is a local write.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/preact';
import { Code, ConnectError } from '@connectrpc/connect';
import userEvent from '@testing-library/user-event';
import { create } from '@bufbuild/protobuf';
import { GetProductImagesResponseSchema, ProductCardSchema, ProductKind, SyncOp, occFacetKey, ufFacetKey } from '@figurecollecting/fc-api-contract';

vi.mock('framer-motion', () => import('../../test/framerMotionMock'));

import { FigureDetail } from '../FigureDetail';
import { renderWithProviders } from '../../test/testUtils';
import { localRig, type LocalRig } from '../../local/__tests__/localHarness';
import { seedFigures, type SeedFigure } from '../../local/__tests__/seedFigures';
import { localSession } from '../../local/session';
import { STAMP, headOf, serverVersion } from '../../sync/__tests__/engineSupport';
import { T0 } from '../../sync/__tests__/harness';
import { shownCopies } from '../../sync/occurrences';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import { fakeCaches } from '../../test/fakeCaches';
import { OWNED_MEDIA_CACHE, rememberImages } from '../../media/keptImages';
import { takeGoToRequest } from '../../components/display/goToRequest';

afterEach(() => {
  localSession.value = undefined;
});

const MIKU: SeedFigure = { title: 'Hatsune Miku: Deep Sea Girl', manufacturer: 'Good Smile Company', character: '初音ミク', series: 'Vocaloid', gtin: '04580416940986' };

async function open(figs: SeedFigure[], path = `/figure/${headOf(0)}`): Promise<LocalRig> {
  const r = await localRig();
  await seedFigures(r, figs);
  renderWithProviders(<FigureDetail />, { initialPath: path });
  await screen.findByRole('heading', { level: 1 });
  return r;
}

const statuses = async (r: LocalRig) =>
  shownCopies(await r.store.getView())
    .map((c) => c.status)
    .sort();

describe('FigureDetail page', () => {
  it('shows the product card facts and a placeholder plate, with no image', async () => {
    const r = await open([MIKU]);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Hatsune Miku: Deep Sea Girl');
    expect(screen.getByText('Good Smile Company', { selector: '.figure-detail__manufacturer' })).toBeInTheDocument();
    expect(screen.getByText('初音ミク')).toBeInTheDocument();
    expect(screen.getByText('Vocaloid')).toBeInTheDocument();
    expect(screen.getByText('4580416940986')).toBeInTheDocument();
    await waitFor(() => expect(r.clients.getProductImages).toHaveBeenCalledWith({ headIds: [headOf(0)] }, expect.anything()));
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('.figure-detail__plate')).toHaveTextContent('Hatsune Miku: Deep Sea Girl');
  });

  describe('a width or depth too small to be real', () => {
    const size = { heightMm: 180, widthMm: 6, depthMm: 90 };
    const line = async (more: Partial<SeedFigure>, corrected: boolean) => {
      const r = await localRig();
      await seedFigures(r, [{ ...MIKU, size, kind: ProductKind.FIGURE, ...more }]);
      if (corrected) {
        const kept = (await r.store.getProduct(headOf(0)))!.card;
        await r.engine.write((store) => store.putCorrectedCard({ ...kept, heightCorrected: true }));
      }
      renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
      await screen.findByRole('heading', { level: 1 });
      return (await screen.findByText(/^(H|W|D): /)).textContent;
    };
    it('beside a corrected height it is left out, as the case leaves it out', async () => {
      expect(await line({}, true)).toBe('H: 180mm / D: 90mm');
    });
    it('without a correction the page lists what the card says, as before', async () => {
      expect(await line({}, false)).toBe('H: 180mm / W: 6mm / D: 90mm');
    });
    it('without a correction even one the case drops as tiny stays listed', async () => {
      expect(await line({ size: { heightMm: 180, widthMm: 2, depthMm: 90 } }, false)).toBe('H: 180mm / W: 2mm / D: 90mm');
    });
    it('goods keep theirs, corrected or not', async () => {
      expect(await line({ kind: ProductKind.GOODS }, true)).toBe('H: 180mm / W: 6mm / D: 90mm');
    });
  });

  it('GK2-IMPORT-2: a figure the catalogue has no product for shows its label and its copies, and says it is the user\'s own entry', async () => {
    const r = await open([{ title: '', label: { name: 'Yor Forger', maker: 'Atlas Studio', scale: '1/6', edition: 'Luxury ver' } }]);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Yor Forger (Luxury ver)');
    expect(screen.getByText('Atlas Studio', { selector: '.figure-detail__manufacturer' })).toBeInTheDocument();
    expect(screen.getByText('Not in the catalogue: your own entry.')).toBeInTheDocument();
    expect(screen.queryByText(/arrive with the next sync/)).toBeNull();
    expect(await statuses(r)).toEqual(['owned']);
  });

  describe('IMPORT-FILL U6a: an imported MFC row the catalogue has no card for yet (a placeholder head)', () => {
    const PH = 'fc1d0001-0000-8000-8000-00000000eea4';
    const OCC = 'a0000001-0000-4000-8000-000000000001';

    async function openPlaceholder(): Promise<LocalRig> {
      const r = await localRig();
      r.server.write([
        { facetKey: ufFacetKey(PH, 'label'), version: serverVersion(T0 - 60_000, 1), op: SyncOp.UPSERT, payload: JSON.stringify({ name: 'Rem: Crystal Dress', ...STAMP }) },
        { facetKey: occFacetKey(OCC, 'head'), version: serverVersion(T0 - 60_000, 2), op: SyncOp.UPSERT, payload: JSON.stringify({ head_id: PH, ...STAMP }) },
        { facetKey: occFacetKey(OCC, 'status'), version: serverVersion(T0 - 60_000, 3), op: SyncOp.UPSERT, payload: JSON.stringify({ status: 'owned', ...STAMP }) },
      ]);
      await r.engine.trigger('manual');
      renderWithProviders(<FigureDetail />, { initialPath: `/figure/${PH}` });
      await screen.findByRole('heading', { level: 1 });
      return r;
    }

    it('says it is queued for lookup on MFC, never that it is the user\'s own entry', async () => {
      await openPlaceholder();
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Rem: Crystal Dress');
      expect(screen.getByText('Queued for lookup on MFC; details fill in when it arrives.')).toBeInTheDocument();
      expect(screen.queryByText(/your own entry/)).toBeNull();
    });

    it('can still be moved and removed like any figure', async () => {
      const r = await openPlaceholder();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Move…' }));
      await user.click(await screen.findByRole('button', { name: 'Wished' }));
      await waitFor(async () => expect(await statuses(r)).toEqual(['wished']));
      await user.click(await screen.findByRole('button', { name: 'Remove copy' }));
      await waitFor(async () => expect(await statuses(r)).toEqual([]));
    });

    it('can still have its score and note edited, under its own head', async () => {
      const r = await openPlaceholder();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Edit' }));
      const sheet = await screen.findByRole('form', { name: 'Edit figure' });
      await user.selectOptions(within(sheet).getByLabelText('Score'), '9');
      await user.click(within(sheet).getByRole('button', { name: 'Save' }));
      await waitFor(async () => expect(JSON.parse((await r.store.getFacet(ufFacetKey(PH, 'score')))!.value!.payload)).toMatchObject({ score: 9 }));
    });
  });

  it('GK2-IMPORT-2: a card that carries no as_of stamp says its facts are of unknown date', async () => {
    const r = await localRig();
    r.server.write([
      { facetKey: occFacetKey('a0000001-0000-4000-8000-000000000001', 'head'), version: serverVersion(T0 - 60_000, 1), op: SyncOp.UPSERT, payload: JSON.stringify({ head_id: headOf(0), ...STAMP }) },
      { facetKey: occFacetKey('a0000001-0000-4000-8000-000000000001', 'status'), version: serverVersion(T0 - 60_000, 2), op: SyncOp.UPSERT, payload: JSON.stringify({ status: 'owned', ...STAMP }) },
    ]);
    r.server.products.set(headOf(0), create(ProductCardSchema, { headId: headOf(0), requestedAs: [{ ref: { case: 'headId', value: headOf(0) } }], title: { value: 'Unstamped' } }));
    await r.engine.trigger('manual');
    renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
    await screen.findByRole('heading', { level: 1 });
    expect(screen.getByText('Facts of unknown date')).toBeInTheDocument();
  });

  it('GK2-IMPORT-2: a figure with neither card nor label still says its details arrive', async () => {
    const r = await localRig();
    r.server.write([
      { facetKey: occFacetKey('a0000001-0000-4000-8000-000000000001', 'head'), version: serverVersion(T0 - 60_000, 1), op: SyncOp.UPSERT, payload: JSON.stringify({ head_id: headOf(0), ...STAMP }) },
      { facetKey: occFacetKey('a0000001-0000-4000-8000-000000000001', 'status'), version: serverVersion(T0 - 60_000, 2), op: SyncOp.UPSERT, payload: JSON.stringify({ status: 'owned', ...STAMP }) },
    ]);
    await r.engine.trigger('manual');
    renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
    await screen.findByRole('heading', { level: 1 });
    expect(screen.getByText('Details arrive with the next sync.')).toBeInTheDocument();
  });

  it('shows a derivative only when GetProductImages returns one', async () => {
    const r = await localRig();
    r.clients.getProductImages.mockResolvedValue(
      create(GetProductImagesResponseSchema, {
        products: [{ headId: headOf(0), images: [{ derivativeId: 'a'.repeat(64), primary: true, url: `https://images.figurecollecting.com/d/${'a'.repeat(64)}` }] }],
      }),
    );
    await seedFigures(r, [MIKU]);
    renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
    const img = await screen.findByRole('img', { name: 'Hatsune Miku: Deep Sea Girl' });
    expect(img).toHaveAttribute('src', `https://images.figurecollecting.com/d/${'a'.repeat(64)}`);
    // A CORS request, so the service worker can keep it and the case view can read its pixels.
    expect(img).toHaveAttribute('crossorigin', 'anonymous');
  });

  // CARD-VIEW-1 (Ross 10-25: "not every card view had zoom available nor an x to close card view")
  it('its picture zooms, and an X at the picture\'s top-right closes the page as Back does', async () => {
    const user = userEvent.setup();
    const r = await localRig();
    r.clients.getProductImages.mockResolvedValue(
      create(GetProductImagesResponseSchema, {
        products: [{ headId: headOf(0), images: [{ derivativeId: 'a'.repeat(64), primary: true, url: `https://images.figurecollecting.com/d/${'a'.repeat(64)}` }] }],
      }),
    );
    await seedFigures(r, [MIKU]);
    // a page it came from, so Back has somewhere to go
    window.history.pushState(null, '', window.location.href);
    renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
    const img = await screen.findByRole('img', { name: 'Hatsune Miku: Deep Sea Girl' });
    const frame = img.closest('.zoomable') as HTMLElement;
    expect(frame.closest('.figure-detail__hero')).not.toBeNull();
    await user.click(within(frame).getByRole('button', { name: 'Zoom in' }));
    expect(JSON.parse(frame.dataset.zoom!).k).toBe(2);
    const back = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    const x = within(document.querySelector('.figure-detail__hero') as HTMLElement).getByRole('button', { name: 'Close' });
    await user.click(x);
    expect(back).toHaveBeenCalledTimes(1);
    back.mockRestore();
  });

  it('the plate has no zoom (no picture), and the X is there all the same', async () => {
    await open([MIKU]);
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull();
    expect(within(document.querySelector('.figure-detail__hero') as HTMLElement).getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  // CARD-VIEW-1 part 3: the figure page has no shelving behind it: Go to leaves it for the case, which goes to the figure
  it('Go to, in the action bar with Edit and Delete, asks the case to go to the figure and leaves for it', async () => {
    const user = userEvent.setup();
    await localRig().then(async (r) => seedFigures(r, [MIKU]));
    const { currentPath } = renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
    await screen.findByRole('heading', { level: 1 });
    const bar = document.querySelector('.figure-detail__action-bar') as HTMLElement;
    const goTo = within(bar).getByRole('button', { name: 'Go to' });
    expect(goTo.querySelector('svg')).not.toBeNull();
    expect(within(bar).getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    await user.click(goTo);
    expect(currentPath()).toBe('/');
    expect(takeGoToRequest()).toBe(headOf(0));
  });

  it('a goods item, or one no longer owned, is on no shelf: Go to is disabled and says why', async () => {
    await open([{ ...MIKU, kind: ProductKind.GOODS }]);
    const goTo = screen.getByRole('button', { name: 'Go to' });
    expect(goTo).toBeDisabled();
    expect(goTo).toHaveAccessibleDescription('Goods and media are not shelved');
    expect(takeGoToRequest()).toBeNull();
  });

  it('shows no image from anywhere but the public image address (ADDR-1)', async () => {
    const r = await localRig();
    r.clients.getProductImages.mockResolvedValue(
      create(GetProductImagesResponseSchema, {
        products: [{ headId: headOf(0), images: [{ derivativeId: 'a'.repeat(64), primary: true, url: 'https://images.store.example/original.jpg' }] }],
      }),
    );
    await seedFigures(r, [MIKU]);
    renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
    await waitFor(() => expect(r.clients.getProductImages).toHaveBeenCalled());
    await new Promise((res) => setTimeout(res, 20));
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('.figure-detail__plate')).not.toBeNull();
  });

  it('offline, shows the image kept for an owned figure, and the plate when none was kept', async () => {
    const storage = fakeCaches();
    vi.stubGlobal('caches', storage);
    renderHook(() => useOnlineStatus());
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    try {
      await rememberImages(headOf(0), [{ url: `https://images.figurecollecting.com/d/${'b'.repeat(64)}`, width: 600, height: 800, role: 'gallery', primary: true }], storage);
      await (await storage.open(OWNED_MEDIA_CACHE)).put(`https://images.figurecollecting.com/d/${'b'.repeat(64)}`, new Response('bytes'));
      const r = await open([MIKU, { title: 'Second' }]);
      const img = await screen.findByRole('img', { name: 'Hatsune Miku: Deep Sea Girl' });
      expect(img).toHaveAttribute('src', `https://images.figurecollecting.com/d/${'b'.repeat(64)}`);
      expect(r.clients.getProductImages).not.toHaveBeenCalled();
    } finally {
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      vi.unstubAllGlobals();
    }
  });

  it('offline, draws the plate for an owned figure whose list was kept but whose bytes never were', async () => {
    const storage = fakeCaches();
    vi.stubGlobal('caches', storage);
    renderHook(() => useOnlineStatus());
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    try {
      await rememberImages(headOf(0), [{ url: `https://images.figurecollecting.com/d/${'b'.repeat(64)}`, width: 600, height: 800, role: 'gallery', primary: true }], storage);
      await open([MIKU]);
      await waitFor(() => expect(document.querySelector('.figure-detail__plate')).not.toBeNull());
      await new Promise((res) => setTimeout(res, 20));
      expect(document.querySelector('img')).toBeNull();
    } finally {
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
      vi.unstubAllGlobals();
    }
  });

  it('online, when the coordinator fails, shows the image kept for an owned figure', async () => {
    const storage = fakeCaches();
    vi.stubGlobal('caches', storage);
    try {
      const src = `https://images.figurecollecting.com/d/${'b'.repeat(64)}`;
      await rememberImages(headOf(0), [{ url: src, width: 600, height: 800, role: 'gallery', primary: true }], storage);
      await (await storage.open(OWNED_MEDIA_CACHE)).put(src, new Response('bytes'));
      const r = await localRig();
      r.clients.getProductImages.mockRejectedValue(new ConnectError('display restrictions are unavailable', Code.Unavailable));
      await seedFigures(r, [MIKU]);
      renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
      const img = await screen.findByRole('img', { name: 'Hatsune Miku: Deep Sea Girl' });
      expect(img).toHaveAttribute('src', src);
      expect(r.clients.getProductImages).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('online, but the server out of reach (the sync engine\'s probe failed): asks nothing and shows the kept image', async () => {
    const storage = fakeCaches();
    vi.stubGlobal('caches', storage);
    try {
      const src = `https://images.figurecollecting.com/d/${'b'.repeat(64)}`;
      await rememberImages(headOf(0), [{ url: src, width: 600, height: 800, role: 'gallery', primary: true }], storage);
      await (await storage.open(OWNED_MEDIA_CACHE)).put(src, new Response('bytes'));
      const r = await localRig();
      await seedFigures(r, [MIKU]);
      r.server.fault('status', { kind: 'throw', error: new ConnectError('down', Code.Unavailable) });
      await r.engine.trigger('manual');
      expect(r.engine.state.value.reachability).toBe('unreachable');
      renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
      const img = await screen.findByRole('img', { name: 'Hatsune Miku: Deep Sea Girl' });
      expect(img).toHaveAttribute('src', src);
      expect(r.clients.getProductImages).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('draws the plate when the image fails to load', async () => {
    const r = await localRig();
    r.clients.getProductImages.mockResolvedValue(
      create(GetProductImagesResponseSchema, {
        products: [{ headId: headOf(0), images: [{ derivativeId: 'a'.repeat(64), primary: true, url: `https://images.figurecollecting.com/d/${'a'.repeat(64)}` }] }],
      }),
    );
    await seedFigures(r, [MIKU]);
    renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
    const img = await screen.findByRole('img', { name: 'Hatsune Miku: Deep Sea Girl' });
    expect(document.querySelector('.figure-detail__plate')).toBeNull();
    fireEvent.error(img);
    await waitFor(() => expect(document.querySelector('.figure-detail__plate')).not.toBeNull());
    expect(screen.queryByRole('img', { name: 'Hatsune Miku: Deep Sea Girl' })).toBeNull();
  });

  it('asks for no image offline, and draws the plate', async () => {
    // The page's online signal follows the window's online and offline events.
    renderHook(() => useOnlineStatus());
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    try {
      const r = await open([MIKU]);
      await new Promise((res) => setTimeout(res, 20));
      expect(r.clients.getProductImages).not.toHaveBeenCalled();
      expect(document.querySelector('.figure-detail__plate')).not.toBeNull();
    } finally {
      act(() => {
        window.dispatchEvent(new Event('online'));
      });
    }
  });

  it('says so for a figure the user holds no copy of', async () => {
    await localRig();
    renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(9)}` });
    expect(await screen.findByText('This figure is not in your collection.')).toBeInTheDocument();
  });

  it('lists the copies by kind, and marks an ordered one arrived', async () => {
    const r = await open([{ ...MIKU, status: 'ordered', copies: 2 }]);
    const copies = screen.getByRole('list', { name: 'Your copies' });
    expect(within(copies).getAllByRole('listitem')).toHaveLength(2);
    const user = userEvent.setup();
    await user.click(within(copies).getAllByRole('button', { name: 'Mark arrived' })[0]!);
    await waitFor(async () => expect(await statuses(r)).toEqual(['ordered', 'owned']));
  });

  it('removes one copy', async () => {
    const r = await open([{ ...MIKU, copies: 2 }]);
    const user = userEvent.setup();
    await user.click(screen.getAllByRole('button', { name: 'Remove copy' })[1]!);
    await waitFor(async () => expect(await statuses(r)).toEqual(['owned']));
  });

  it('moves one copy to another tab', async () => {
    const r = await open([MIKU]);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move…' }));
    await user.click(await screen.findByRole('button', { name: 'Wished' }));
    await waitFor(async () => expect(await statuses(r)).toEqual(['wished']));
  });

  it('dedupes N identical copies down to one', async () => {
    const r = await open([{ ...MIKU, copies: 3 }]);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Keep 1 of 3 owned' }));
    await waitFor(async () => expect(await statuses(r)).toEqual(['owned']));
  });

  it('dedupes the copies of every merged head the figure shows, down to one', async () => {
    const r = await localRig();
    await seedFigures(r, [{ ...MIKU, copies: 2 }, { title: 'Miku (other listing)', copies: 1 }]);
    // An ER merge: head 1's card answers for head 0 too, so the item shows all three copies.
    const merged = { ref: { case: 'headId' as const, value: headOf(0) } };
    await r.store.putProducts([create(ProductCardSchema, { headId: headOf(1), requestedAs: [merged, { ref: { case: 'headId', value: headOf(1) } }], title: { value: 'Miku merged', asOf: '2026-10-01T09:30:00.000000Z' } })]);
    renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
    await screen.findByRole('heading', { level: 1, name: 'Miku merged' });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Keep 1 of 3 owned' }));
    await waitFor(async () => expect(await statuses(r)).toEqual(['owned']));
  });

  it('marks a copy sold with its disposal, in one batch', async () => {
    const r = await open([MIKU]);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Mark sold, traded, gifted…' }));
    const sheet = await screen.findByRole('form', { name: 'No longer owned' });
    await user.selectOptions(within(sheet).getByLabelText('How it left'), 'sold');
    await user.type(within(sheet).getByLabelText('Date'), '2026-10-01');
    await user.type(within(sheet).getByLabelText('To or from'), 'Kai');
    await user.type(within(sheet).getByLabelText('Price'), '120.50');
    await user.selectOptions(within(sheet).getByLabelText('Currency'), 'USD');
    await user.type(within(sheet).getByLabelText('Note'), 'box dented');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect(await statuses(r)).toEqual(['former']));
    const copy = (await r.store.getView()).copies[0]!;
    expect(copy.disposal).toMatchObject({ reason: 'sold', on: '2026-10-01', counterparty: 'Kai', note: 'box dented', price: { amount: '120.50', currency: 'USD' } });
    const outbox = await r.store.listOutbox();
    expect(new Set(outbox.map((e) => e.group)).size).toBe(1);
  });

  it('opens the disposal sheet blank for the next copy, and saves only what was entered for it', async () => {
    const r = await open([{ ...MIKU, copies: 2 }]);
    const user = userEvent.setup();
    const fields = (sheet: HTMLElement) =>
      ['How it left', 'Date', 'To or from', 'Price', 'Currency', 'Note'].map((l) => (within(sheet).getByLabelText(l) as HTMLInputElement).value);
    await user.click(screen.getAllByRole('button', { name: 'Mark sold, traded, gifted…' })[0]!);
    let sheet = await screen.findByRole('form', { name: 'No longer owned' });
    await user.selectOptions(within(sheet).getByLabelText('How it left'), 'traded');
    await user.type(within(sheet).getByLabelText('Date'), '2026-10-01');
    await user.type(within(sheet).getByLabelText('To or from'), 'Kai');
    await user.type(within(sheet).getByLabelText('Price'), '120.50');
    await user.selectOptions(within(sheet).getByLabelText('Currency'), 'JPY');
    await user.type(within(sheet).getByLabelText('Note'), 'box dented');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect(await statuses(r)).toEqual(['former', 'owned']));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'No longer owned' })).toBeNull());
    // The list shows the first copy as former: the one button left is the second copy's.
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Mark sold, traded, gifted…' })).toHaveLength(1));

    await user.click(screen.getByRole('button', { name: 'Mark sold, traded, gifted…' }));
    sheet = await screen.findByRole('form', { name: 'No longer owned' });
    expect(fields(sheet)).toEqual(['sold', '', '', '', 'USD', '']);
    await user.selectOptions(within(sheet).getByLabelText('How it left'), 'gifted');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect(await statuses(r)).toEqual(['former', 'former']));
    const copies = shownCopies(await r.store.getView());
    const [a, b] = ['traded', 'gifted'].map((reason) => copies.find((c) => c.disposal?.['reason'] === reason));
    expect(a!.disposal).toMatchObject({ reason: 'traded', on: '2026-10-01', counterparty: 'Kai', note: 'box dented', price: { amount: '120.50', currency: 'JPY' } });
    expect(b!.disposal).toMatchObject({ reason: 'gifted' });
    for (const k of ['on', 'counterparty', 'price', 'note']) expect(b!.disposal).not.toHaveProperty(k);
  });

  it('edits status, count, score and note through the edit sheet', async () => {
    const r = await open([MIKU]);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const sheet = await screen.findByRole('form', { name: 'Edit figure' });
    await user.click(within(sheet).getByRole('button', { name: 'Ordered' }));
    await user.clear(within(sheet).getByLabelText('Copies'));
    await user.type(within(sheet).getByLabelText('Copies'), '2');
    await user.selectOptions(within(sheet).getByLabelText('Score'), '8');
    await user.type(within(sheet).getByLabelText('Notes'), 'pre-order bonus');
    await user.click(within(sheet).getByRole('button', { name: 'Save' }));
    await waitFor(async () => expect(await statuses(r)).toEqual(['ordered', 'ordered']));
    const note = await r.store.getFacet(ufFacetKey(headOf(0), 'note'));
    expect(JSON.parse(note!.value!.payload)).toMatchObject({ note: 'pre-order bonus' });
    const score = await r.store.getFacet(ufFacetKey(headOf(0), 'score'));
    expect(JSON.parse(score!.value!.payload)).toMatchObject({ score: 8 });
  });

  it('badges the figure pending after an edit, and shows when its facts were current', async () => {
    const r = await open([MIKU]);
    expect(screen.getByText(/^Facts as of /)).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Remove copy' }));
    await waitFor(() => expect(r.engine.state.value.pending).toBe(1));
  });
});

// PHOTOS-FIND-1 (Ross 10-31: "only one picture per figure"): the figure's page has a way to its photos, and its picture says
// how many there are when there is more than the one shown
describe('FigureDetail: its photos', () => {
  const D = 'https://images.figurecollecting.com/d';
  const photos = (n: number) =>
    create(GetProductImagesResponseSchema, {
      products: [
        {
          headId: headOf(0),
          images: Array.from({ length: n }, (_, i) => {
            const c = 'abcdef'[i]!;
            return { derivativeId: c.repeat(64), role: 'gallery', primary: i === 0, url: `${D}/${c.repeat(64)}`, width: 600, height: 800 };
          }),
        },
      ],
    });
  async function openWith(n: number): Promise<LocalRig> {
    const r = await localRig();
    r.clients.getProductImages.mockResolvedValue(photos(n));
    await seedFigures(r, [MIKU]);
    renderWithProviders(<FigureDetail />, { initialPath: `/figure/${headOf(0)}` });
    await screen.findByRole('img', { name: 'Hatsune Miku: Deep Sea Girl' });
    return r;
  }

  it('Photos in the action bar opens every photo of the figure', async () => {
    await openWith(4);
    const user = userEvent.setup();
    const bar = document.querySelector('.figure-detail__action-bar') as HTMLElement;
    await user.click(within(bar).getByRole('button', { name: 'Photos' }));
    const sheet = await screen.findByRole('dialog', { name: 'Photos' });
    await waitFor(() => expect(within(sheet).getAllByRole('button', { name: /^Photo \d/ })).toHaveLength(4));
    await user.click(within(sheet).getByRole('button', { name: 'Close photos' }));
    expect(screen.queryByRole('dialog', { name: 'Photos' })).toBeNull();
  });

  it('its picture says 4 photos for a figure with four, and a tap opens them', async () => {
    await openWith(4);
    const user = userEvent.setup();
    const chip = await screen.findByRole('button', { name: '4 photos' });
    expect(chip.closest('.figure-detail__hero')).not.toBeNull();
    expect(chip).toHaveClass('figure-detail__photos');
    await user.click(chip);
    const sheet = await screen.findByRole('dialog', { name: 'Photos' });
    expect(within(sheet).getAllByRole('button', { name: /^Photo \d/ })).toHaveLength(4);
  });

  // PHOTOS-FIND-1 item 6: the photo picked in the sheet is the page's picture until the sheet closes
  it('a photo picked in the sheet is the picture behind it; closing puts the figure\'s own back', async () => {
    await openWith(4);
    const user = userEvent.setup();
    const shown = () => screen.getByRole('img', { name: 'Hatsune Miku: Deep Sea Girl' }).getAttribute('src');
    expect(shown()).toBe(`${D}/${'a'.repeat(64)}`);
    await user.click(await screen.findByRole('button', { name: '4 photos' }));
    const sheet = await screen.findByRole('dialog', { name: 'Photos' });
    await user.click(within(sheet).getAllByRole('button', { name: /^Photo \d/ })[2]!);
    expect(shown()).toBe(`${D}/${'c'.repeat(64)}`);
    await user.click(within(sheet).getByRole('button', { name: 'Close photos' }));
    expect(shown()).toBe(`${D}/${'a'.repeat(64)}`);
  });

  // PHOTOS-ZOOM U2: with the sheet at its strip, a swipe across the page's picture steps the photos; closed, it does nothing
  it('U2: with the sheet open, a swipe across the picture steps the photos; closed, a swipe changes nothing', async () => {
    await openWith(4);
    const user = userEvent.setup();
    const img = () => screen.getByRole('img', { name: 'Hatsune Miku: Deep Sea Girl' });
    const frame = () => img().closest('.zoomable') as HTMLElement;
    const swipe = (dx: number) => {
      fireEvent.pointerDown(frame(), { pointerId: 1, clientX: 200, clientY: 200, button: 0 });
      fireEvent.pointerMove(frame(), { pointerId: 1, clientX: 200 + dx, clientY: 200, button: 0 });
      fireEvent.pointerUp(frame(), { pointerId: 1, clientX: 200 + dx, clientY: 200, button: 0 });
    };
    swipe(-80);
    expect(img().getAttribute('src')).toBe(`${D}/${'a'.repeat(64)}`);
    await user.click(await screen.findByRole('button', { name: '4 photos' }));
    const sheet = await screen.findByRole('dialog', { name: 'Photos' });
    await waitFor(() => expect(within(sheet).getAllByRole('button', { name: /^Photo \d/ })).toHaveLength(4));
    swipe(-80);
    expect(img().getAttribute('src')).toBe(`${D}/${'b'.repeat(64)}`);
    expect(within(sheet).getAllByRole('button', { name: /^Photo \d/ })[1]).toHaveAttribute('aria-pressed', 'true');
    swipe(90);
    expect(img().getAttribute('src')).toBe(`${D}/${'a'.repeat(64)}`);
  });

  // PHOTOS-FIT U3 item 4: with the sheet at its strip the hero stops at the strip's top (its card rises 24 px over the hero, so
  // the picture's frame stops 24 px short of the hero's bottom: the card's top); closed, both are the page's own again
  it('U3: at the strip the hero is capped to the room above it and the picture stops at the card\'s top; closed, both cleared', async () => {
    await openWith(4);
    const user = userEvent.setup();
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('photos-sheet') ? 500 : 0;
    });
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('figure-detail__hero')) return { top: 200.4, bottom: 620.4 } as DOMRect;
      return { top: 0, bottom: this.classList.contains('photos-sheet__tile') ? 170 : 0 } as DOMRect;
    });
    try {
      const hero = document.querySelector<HTMLElement>('.figure-detail__hero')!;
      const zoom = () => document.querySelector<HTMLElement>('.figure-detail__zoom')!;
      expect(hero.style.maxHeight).toBe('');
      await user.click(await screen.findByRole('button', { name: '4 photos' }));
      const sheet = await screen.findByRole('dialog', { name: 'Photos' });
      await waitFor(() => expect(within(sheet).getAllByRole('button', { name: /^Photo \d/ })).toHaveLength(4));
      // 768 px tall; the strip covers 182, the card rises 24 over the hero, the hero starts 200.4 down: 409.6, rounded down
      // (under the hero's own 420)
      await waitFor(() => expect(hero.style.maxHeight).toBe('409px'));
      expect(zoom().style.height).toBe('calc(100% - 24px)');
      await user.click(within(sheet).getByRole('button', { name: 'Close photos' }));
      expect(hero.style.maxHeight).toBe('');
      expect(zoom().style.height).toBe('');
    } finally {
      height.mockRestore();
      rect.mockRestore();
    }
  });

  /** The strip covers 182 px (its first tile ends 170 px down a 500 px sheet); the hero stands `heroTop` px down the screen now. */
  function stripAndHero(heroTop: number) {
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('photos-sheet') ? 500 : 0;
    });
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('figure-detail__hero')) return { top: heroTop, bottom: heroTop + 420 } as DOMRect;
      return { top: 0, bottom: this.classList.contains('photos-sheet__tile') ? 170 : 0 } as DOMRect;
    });
    return () => {
      height.mockRestore();
      rect.mockRestore();
    };
  }

  // review B1: the sheet opened from the page's own Photos with the page scrolled down (the hero 476 px above the screen): the
  // room is the room the hero has with the page at its top, where the picture is, not where the hero stands at that moment
  it('U3 B1: opened with the page scrolled down, the hero is capped for the page at its top, not for that scroll', async () => {
    await openWith(4);
    const user = userEvent.setup();
    const hero = document.querySelector<HTMLElement>('.figure-detail__hero')!;
    // scrolled 476 px: the hero, 200.4 px down the page, stands at -275.6 on the screen
    const scroller = hero.parentElement!;
    scroller.scrollTop = 476;
    const restore = stripAndHero(200.4 - 476);
    try {
      const bar = document.querySelector('.figure-detail__action-bar') as HTMLElement;
      await user.click(within(bar).getByRole('button', { name: 'Photos' }));
      const sheet = await screen.findByRole('dialog', { name: 'Photos' });
      await waitFor(() => expect(within(sheet).getAllByRole('button', { name: /^Photo \d/ })).toHaveLength(4));
      // as at the top: 768 - (182 - 24) - 200.4 = 409.6, rounded down
      await waitFor(() => expect(hero.style.maxHeight).toBe('409px'));
    } finally {
      restore();
      scroller.scrollTop = 0;
    }
  });

  // review S1 (d04): the hero's own 420 px is still its tallest when the room above the strip is larger (a tall window)
  it('U3: with more room above the strip than the hero\'s own 420 px, it stays at 420', async () => {
    await openWith(4);
    const user = userEvent.setup();
    const tall = vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(1100);
    const restore = stripAndHero(56);
    try {
      const hero = document.querySelector<HTMLElement>('.figure-detail__hero')!;
      await user.click(await screen.findByRole('button', { name: '4 photos' }));
      const sheet = await screen.findByRole('dialog', { name: 'Photos' });
      await waitFor(() => expect(within(sheet).getAllByRole('button', { name: /^Photo \d/ })).toHaveLength(4));
      // 1100 - 158 - 56 = 886 of room: the hero's own 420 holds
      await waitFor(() => expect(hero.style.maxHeight).toBe('420px'));
    } finally {
      restore();
      tall.mockRestore();
    }
  });

  // DESK1: the sheet tries a failed tile again when it is picked; the page's picture of it is tried again with it
  it('a photo the page failed to draw is tried again when it is picked again; one it drew is left as it is', async () => {
    await openWith(4);
    const user = userEvent.setup();
    const shown = () => screen.queryByRole('img', { name: 'Hatsune Miku: Deep Sea Girl' });
    const plate = () => document.querySelector('.figure-detail__plate');
    await user.click(await screen.findByRole('button', { name: '4 photos' }));
    const sheet = await screen.findByRole('dialog', { name: 'Photos' });
    const third = () => within(sheet).getAllByRole('button', { name: /^Photo \d/ })[2]!;
    await user.click(third());
    fireEvent.error(shown()!);
    await waitFor(() => expect(plate()).not.toBeNull());
    await user.click(third());
    expect(plate()).toBeNull();
    expect(shown()?.getAttribute('src')).toBe(`${D}/${'c'.repeat(64)}`);
    // drawn now: picked again, the same <img> stays (nothing asked again)
    const img = shown();
    await user.click(third());
    expect(shown()).toBe(img);
  });

  it('one photo: nothing on the picture, and Photos is still there', async () => {
    await openWith(1);
    await act(async () => {
      await new Promise((res) => setTimeout(res, 20));
    });
    expect(screen.queryByRole('button', { name: /photos$/ })).toBeNull();
    expect(within(document.querySelector('.figure-detail__action-bar') as HTMLElement).getByRole('button', { name: 'Photos' })).toBeInTheDocument();
  });
});
