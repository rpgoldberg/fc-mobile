// The height ruler on the collection page, with the real case: who sees it, what a tap does with it on and off, and that the case
// is drawn again by what was saved while the panel stays.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/preact';
import { create } from '@bufbuild/protobuf';
import { GetProductsResponseSchema, HeightOrigin, ProductKind } from '@figurecollecting/fc-api-contract';

vi.mock('framer-motion', () => import('../../test/framerMotionMock'));
vi.mock('photoswipe', () => ({ default: class {} }));
vi.mock('photoswipe/style.css', () => ({}));

import { Collection } from '../Collection';
import { renderWithProviders } from '../../test/testUtils';
import { localRig, type LocalRig } from '../../local/__tests__/localHarness';
import { seedFigures } from '../../local/__tests__/seedFigures';
import { localSession } from '../../local/session';
import { headOf } from '../../sync/__tests__/engineSupport';
import { fakeCaches } from '../../test/fakeCaches';
import { __resetHeightRight } from '../../curation/right';

const ruler = () => screen.queryByRole('button', { name: 'Correct heights' });
const panel = () => screen.queryByRole('dialog', { name: 'Height of Made up 0' });
const viewer = () => document.querySelector('.figure-viewer-sheet');
const inCase =(i: number) => document.querySelector<HTMLElement>(`button[data-figure-id="${headOf(i)}"]`);

async function open({ can = true, size = { heightMm: 230, widthMm: 100, depthMm: 100 } as object, path = '/?layout=case' } = {}): Promise<LocalRig> {
  const r = await localRig();
  await seedFigures(r, [0, 1].map((i) => ({ title: `Made up ${i}`, kind: ProductKind.FIGURE, size })));
  r.curation.can = can;
  r.curation.head = headOf(0);
  r.curation.title = 'Made up 0';
  r.curation.stands = { heightMm: 230, origin: HeightOrigin.LISTED };
  r.clients.getProducts.mockImplementation(async () => create(GetProductsResponseSchema, { products: [r.curation.card()] }));
  renderWithProviders(<Collection />, { initialPath: path });
  await waitFor(() => expect(document.querySelector('.slim-header__context')?.textContent).toBe('Collection (2)'));
  return r;
}
async function measuring(more: Parameters<typeof open>[0] = {}): Promise<LocalRig> {
  const r = await open(more);
  await waitFor(() => expect(inCase(0)).not.toBeNull());
  await waitFor(() => expect(ruler()).not.toBeNull());
  fireEvent.click(ruler()!);
  expect(ruler()).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(inCase(0)!);
  await waitFor(() => expect(panel()).not.toBeNull());
  await waitFor(() => expect(panel()).toHaveTextContent('On record 230 mm'));
  await waitFor(() => expect(panel()).not.toHaveTextContent('One moment'));
  return r;
}

beforeEach(() => {
  localStorage.clear();
  __resetHeightRight();
  vi.stubGlobal('caches', fakeCaches());
});
afterEach(() => {
  localSession.value = undefined;
  act(() => void window.dispatchEvent(new Event('online')));
  vi.unstubAllGlobals();
});

describe('the ruler on the collection page', () => {
  it('without the right the header is as before: no ruler, no 44 px row, and a tap opens the viewer', async () => {
    const r = await open({ can: false });
    await waitFor(() => expect(r.curation.count('getCapabilities')).toBe(1));
    await waitFor(() => expect(inCase(0)).not.toBeNull());
    expect(ruler()).toBeNull();
    expect(document.querySelector('.display-toggle--ruler')).toBeNull();
    fireEvent.click(inCase(0)!);
    await waitFor(() => expect(viewer()).not.toBeNull());
    expect(document.querySelector('.height-panel')).toBeNull();
    expect(r.curation.calls).toHaveLength(1);
  });

  it('first in the row, left of the display buttons, off at first; off, a tap opens no panel', async () => {
    const r = await open();
    await waitFor(() => expect(ruler()).not.toBeNull());
    await waitFor(() => expect(inCase(0)).not.toBeNull());
    expect(document.querySelector('.display-toggle')!.firstElementChild).toBe(ruler());
    expect(ruler()).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(inCase(0)!);
    await waitFor(() => expect(viewer()).not.toBeNull());
    expect(panel()).toBeNull();
    expect(r.curation.count('getHeight')).toBe(0);
  });

  it('on: a tap opens the panel and no viewer, with the size the case draws', async () => {
    await measuring();
    expect(panel()).toHaveTextContent('Drawn 230 mm');
    expect(panel()).toHaveTextContent('listed size');
    expect(viewer()).toBeNull();
  });

  it.each([
    [100, 'end'],
    [700, 'start'],
  ])('it opens on the other side of the case than the figure (at %i px of 800), so the change is seen', async (x, side) => {
    const real = Element.prototype.getBoundingClientRect;
    const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('page-collection__grid-col')) return new DOMRect(0, 0, 800, 700);
      if (this === inCase(0)) return new DOMRect(x, 100, 40, 100);
      return real.call(this);
    });
    await measuring();
    expect(panel()!.parentElement).toHaveAttribute('data-side', side);
    rects.mockRestore();
  });

  it('saved: the case draws the new height, the panel stays and its word changes; undone, all goes back', async () => {
    await measuring();
    fireEvent.input(screen.getByLabelText('Height in mm'), { target: { value: '150' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(panel()).toHaveTextContent('Drawn 150 mm'));
    expect(panel()).toHaveTextContent('corrected');
    await waitFor(() => expect(panel()).toHaveTextContent('Saved'));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(panel()).toHaveTextContent('Drawn 230 mm'));
    expect(panel()).toHaveTextContent('listed size');
  });

  it('a height no shelf takes is asked about by the case\'s own measure; saved, the panel stays with Undo', async () => {
    await measuring();
    fireEvent.input(screen.getByLabelText('Height in mm'), { target: { value: '2400' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(panel()).toHaveTextContent('2400 mm fits no shelf');
    fireEvent.click(screen.getByRole('button', { name: 'Save it' }));
    await waitFor(() => expect(panel()).toHaveTextContent('Fits no shelf'));
    expect(inCase(0)).toBeNull();
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(inCase(0)).not.toBeNull());
  });

  it('a second tap on the ruler closes the panel; the tiles have neither', async () => {
    await measuring();
    fireEvent.click(ruler()!);
    await waitFor(() => expect(panel()).toBeNull());
    fireEvent.click(ruler()!);
    fireEvent.click(inCase(0)!);
    await waitFor(() => expect(panel()).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: /^Tiles/ }));
    await waitFor(() => expect(ruler()).toBeNull());
    expect(panel()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Case' }));
    await waitFor(() => expect(ruler()).toHaveAttribute('aria-pressed', 'false'));
  });

  it('a tap on another figure opens that one\'s panel', async () => {
    const r = await measuring();
    r.curation.head = headOf(1);
    r.curation.title = 'Made up 1';
    fireEvent.click(inCase(1)!);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Height of Made up 1' })).not.toBeNull());
    expect(panel()).toBeNull();
    await waitFor(() => expect(r.curation.calls.at(-1)).toMatchObject({ method: 'getHeight', request: { headId: headOf(1) } }));
  });

  it('the ruler on, then offline: a tap opens the viewer as ever', async () => {
    const r = await measuring();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(panel()).toBeNull());
    act(() => void window.dispatchEvent(new Event('offline')));
    await waitFor(() => expect(ruler()).toBeNull());
    fireEvent.click(inCase(0)!);
    await waitFor(() => expect(viewer()).not.toBeNull());
    expect(panel()).toBeNull();
    expect(r.curation.count('getHeight')).toBe(1);
  });

  it('beside the ruler the title is two parts, so the count can go as a whole; without it, one text as before', async () => {
    await open();
    await waitFor(() => expect(ruler()).not.toBeNull());
    const title = document.querySelector('.slim-header__context')!;
    expect([...title.firstElementChild!.children].map((e) => e.textContent)).toEqual(['Collection', '(2)']);
    fireEvent.click(screen.getByRole('button', { name: /^Tiles/ }));
    await waitFor(() => expect(ruler()).toBeNull());
    expect(title.innerHTML).toBe('<span>Collection (2)</span>');
  });

  it('offline: the ruler goes and the open panel stays; another account: both go', async () => {
    const r = await measuring();
    act(() => void window.dispatchEvent(new Event('offline')));
    await waitFor(() => expect(ruler()).toBeNull());
    expect(panel()).not.toBeNull();
    act(() => void window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(ruler()).not.toBeNull());
    r.curation.can = false;
    act(() => void (localSession.value = { ...r.session, sub: () => 'user-b' }));
    await waitFor(() => expect(panel()).toBeNull());
    await waitFor(() => expect(r.curation.count('getCapabilities')).toBe(2));
    expect(ruler()).toBeNull();
  });
});
