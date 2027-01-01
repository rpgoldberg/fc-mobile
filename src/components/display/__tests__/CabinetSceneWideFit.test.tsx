// WIDE-FIT: while pictures arrive, the wall keeps the places of its last arrangement (layoutBasis.ts). A picture that would
// draw wider than the place its figure has is drawn smaller inside it (one scale for both sides, standing on its shelf,
// centred in its place) instead of leaving a name card there until the wall is arranged again.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/preact';
import type { Figure } from '@figurecollecting/fc-shared';
import { CabinetScene } from '../CabinetScene';
import { DEFAULT_CASE_PREFS } from '../casePrefs';
import { useCaseSize, type CaseSize } from '../caseSizes';
import type { FigureImageRef } from '../figureArt';
import type { AlphaMargins, AlphaMask } from '../alphaMargin';
import { REVEAL_MAX_MS } from '../layoutBasis';
import { FIGURE_GAP_MM } from '../packCabinets';
import { PHOTO_LANDING_BATCH_MS } from '../usePhotosLoaded';
import { __clearCastCache } from '../castShadow';

interface Margins {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/** What the read of each picture's alpha says, by URL (one not in `margins` is still being read), and what the photos do. */
const pictures = vi.hoisted(() => ({
  margins: new Map<string, { top: number; bottom: number; left: number; right: number }>(),
  last: null as null | { key: string; map: Map<string, unknown> },
  /** Masks whose read says they draw nothing: a 404, or blank. */
  nothing: new Set<string>(),
  /** Photos that never came: their figure stands as its card (useReturningPicture). */
  missing: new Set<string>(),
}));

vi.mock('../alphaMargin', async (importOriginal) => {
  const real = await importOriginal<typeof import('../alphaMargin')>();
  const mask: AlphaMask = { width: 16, height: 4, bits: new Uint8Array(8).fill(255), drawn: 64 };
  return {
    ...real,
    useAlphaMarginsOf: (urls: readonly string[]) => {
      const known = urls.filter((u) => pictures.margins.has(u));
      const key = known.map((u) => `${u}=${JSON.stringify(pictures.margins.get(u))}`).join('|');
      if (pictures.last?.key !== key) pictures.last = { key, map: new Map(known.map((u) => [u, pictures.margins.get(u)!])) };
      return pictures.last.map as ReadonlyMap<string, AlphaMargins>;
    },
    alphaDrawsNothing: (url: string) => pictures.nothing.has(url),
    getAlphaMask: () => mask,
    useContactBand: () => null,
    alphaPictureLoaded: () => undefined,
  };
});
vi.mock('../useReturningPicture', () => ({
  useReturningPicture: (art: { url?: string }) => (art.url !== undefined && pictures.missing.has(art.url) ? 'plate' : 'in'),
}));

/** The figures the last render asked the shadows of: each one's layer box, and what it casts. */
const laid = vi.hoisted(() => ({ figures: [] as readonly import('../caseBudget').BudgetFigure[] }));
vi.mock('../caseBudget', async (importOriginal) => {
  const real = await importOriginal<typeof import('../caseBudget')>();
  return {
    ...real,
    castsAt: (figures: readonly import('../caseBudget').BudgetFigure[], s: number, d: number) => {
      laid.figures = figures;
      return real.castsAt(figures, s, d);
    },
  };
});

/** Every photo asked for as a plain image is there at once. */
class LoadedImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  set src(_url: string) {
    queueMicrotask(() => this.onload?.());
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('Image', LoadedImage);
});
afterEach(() => {
  cleanup();
  pictures.margins.clear();
  pictures.last = null;
  pictures.nothing.clear();
  pictures.missing.clear();
  laid.figures = [];
  __clearCastCache();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Every figure's height, and the place a figure without a picture gets: 0.75 of it wide. */
const TALL = 200;
const PLACE = 0.75 * TALL;
const figure = (n: number): Figure =>
  ({ _id: `f${n}`, name: `Figure ${n}`, manufacturer: 'M', scale: '1/7', userId: 'u', createdAt: '', updatedAt: '', dimensions: { heightMm: TALL } }) as Figure;
const FIGURES = [0, 1, 2, 3, 4, 5].map(figure);
const WIDE = FIGURES[2];
const maskOf = (f: Figure) => `/mask-${f._id}.png`;
const photoOf = (f: Figure) => `/c-${f._id}.png`;
const FILLS: Margins = { top: 0, bottom: 0, left: 0, right: 0 };

type Size = readonly [width: number, height: number];
/** The image list's answer: a masked picture of each size given, by figure. */
const listOf = (sizes: Record<string, Size>) => (f: Figure): FigureImageRef | undefined => {
  const size = sizes[f._id];
  return size && { url: photoOf(f), maskUrl: maskOf(f), width: size[0], height: size[1] };
};

type SceneProps = Parameters<typeof CabinetScene>[0];
const props = (extra: Partial<SceneProps> = {}): SceneProps => ({
  figures: FIGURES,
  onSelect: vi.fn(),
  prefs: DEFAULT_CASE_PREFS,
  steadyLayout: true,
  imagesComplete: false,
  ...extra,
});
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

/** The wall arranged with no picture there yet, and then `extra` (the image list with what has arrived). */
const arrive = async (extra: Partial<SceneProps>, first: Partial<SceneProps> = {}) => {
  const { container, rerender } = render(<CabinetScene {...props(first)} />);
  await wait(REVEAL_MAX_MS);
  const before = standing(container);
  const show = (next: Partial<SceneProps>) => rerender(<CabinetScene {...props({ ...first, ...next })} />);
  show(extra);
  await wait(PHOTO_LANDING_BATCH_MS);
  return { container, before, show };
};
/** The picture of one figure (WIDE) arrives: its size, and the clear margins its mask says. */
const arriveOne = (size: Size, margins: Margins) => {
  pictures.margins.set(maskOf(WIDE), margins);
  return arrive({ imageFor: listOf({ [WIDE._id]: size }) });
};

interface Box {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}
const buttons = (root: ParentNode) => Array.from(root.querySelectorAll<HTMLButtonElement>('button.cab-figure'));
const button = (root: ParentNode, f: Figure) => buttons(root).find((b) => b.dataset.figureId === f._id)!;
const tapBox = (b: HTMLElement) => JSON.parse(b.dataset.world!) as Box & { surface: number };
const pictureBoxOf = (b: HTMLElement) => JSON.parse(b.dataset.artBox!) as Box;
const isCard = (b: HTMLElement) => b.querySelector('.cab-figure__plate') !== null;
const centre = (b: Box) => (b.x0 + b.x1) / 2;
/** The figure in a picture: its box less its clear margins. */
const opaque = (b: HTMLElement, m: Margins): Box => {
  const p = pictureBoxOf(b);
  const w = p.x1 - p.x0;
  const h = p.y1 - p.y0;
  return { x0: p.x0 + m.left * w, x1: p.x1 - m.right * w, y0: p.y0 + m.bottom * h, y1: p.y1 - m.top * h };
};
/** Where each figure stands: the middle of its place, and its shelf. */
const standing = (root: ParentNode) =>
  Object.fromEntries(buttons(root).map((b) => [b.dataset.figureId!, `${centre(tapBox(b)).toFixed(1)} on ${tapBox(b).surface.toFixed(1)}`]));

describe('CabinetScene: what it says of its figures to the height panel (caseSizes.ts)', () => {
  it('a height is tried as a corrected one: drawn exactly, where a listed one would give way to the picture', async () => {
    let size: CaseSize | undefined;
    const Probe = () => {
      size = useCaseSize(WIDE._id);
      return null;
    };
    const figures = FIGURES.map((f) => (f === WIDE ? { ...f, dimensions: { heightMm: 300, widthMm: 100, depthMm: 80 } } : f));
    pictures.margins.set(maskOf(WIDE), FILLS);
    render(
      <>
        <CabinetScene {...props({ figures, imageFor: listOf({ [WIDE._id]: [3200, 800] }), imagesComplete: true })} />
        <Probe />
      </>,
    );
    await wait(REVEAL_MAX_MS);
    // listed 300 mm, a 4:1 picture of 1200 mm beside a 100 mm width: drawn to the width
    expect(size).toMatchObject({ heightMm: 25, word: 'picture limits it' });
    // corrected to 300 mm it is 1200 mm wide, and no shelf takes it; at 50 mm it is 200 mm wide
    expect([size!.fitsAt(300), size!.fitsAt(50)]).toEqual([false, true]);
  });
});

describe('CabinetScene: a picture wider than its place is drawn smaller inside it', () => {
  it('a 4:1 picture in a 0.75 place is drawn, no wider than the place, in its own proportions; no figure moves', async () => {
    const { container, before } = await arriveOne([3200, 800], FILLS);
    const b = button(container, WIDE);
    expect(b.dataset.art).toBe('masked');
    expect(isCard(b)).toBe(false);
    const p = pictureBoxOf(b);
    expect(p.x1 - p.x0).toBeLessThanOrEqual(PLACE + 0.5);
    expect(p.x1 - p.x0).toBeGreaterThan(PLACE - 0.5);
    expect(Math.abs((p.x1 - p.x0) / (p.y1 - p.y0) / 4 - 1)).toBeLessThan(0.001);
    expect(standing(container)).toEqual(before);
  });

  it('stands on its shelf and in the middle of its place, by the figure in it, with uneven clear margins', async () => {
    const margins = { top: 0.3, bottom: 0.1, left: 0.35, right: 0.05 };
    const { container, before } = await arriveOne([3200, 800], margins);
    const b = button(container, WIDE);
    const seen = opaque(b, margins);
    expect(b.dataset.art).toBe('masked');
    expect(seen.x1 - seen.x0).toBeCloseTo(PLACE, 1);
    expect(Math.abs(seen.y0 - tapBox(b).surface)).toBeLessThan(0.5);
    expect(`${centre(seen).toFixed(1)} on ${tapBox(b).surface.toFixed(1)}`).toBe(before[WIDE._id]);
  });

  it('a cut-out whose clear rows, read later, make it draw wider than its place is drawn smaller too', async () => {
    const cutout = { ...WIDE, imageUrl: photoOf(WIDE), displayMeta: { matted: true } } as Figure;
    const figures = FIGURES.map((f) => (f === WIDE ? cutout : f));
    // half the picture's rows are clear over the figure: at its height it draws 300 mm wide in a place of 150
    const margins = { ...FILLS, top: 0.5 };
    const { container, rerender } = render(<CabinetScene {...props({ figures })} />);
    await wait(REVEAL_MAX_MS);
    const before = standing(container);
    pictures.margins.set(photoOf(WIDE), margins);
    rerender(<CabinetScene {...props({ figures })} />);
    const b = button(container, WIDE);
    const seen = opaque(b, margins);
    expect(b.dataset.art).toBe('cutout');
    expect(seen.x1 - seen.x0).toBeCloseTo(PLACE, 1);
    expect(seen.y1 - seen.y0).toBeCloseTo(TALL / 2, 1);
    expect(standing(container)).toEqual(before);
  });

  it.each([
    ['fits', 5000, 100, TALL],
    ['is over by 0.48 mm', 7524, 150.48, TALL],
    ['is over by 0.52 mm', 7526, PLACE, (PLACE / 150.52) * TALL],
  ])('one that %s: at its true size up to 0.5 mm over its place, and inside the place past that', async (_name, width, wide, tall) => {
    const { container } = await arriveOne([width, 10000], FILLS);
    const p = pictureBoxOf(button(container, WIDE));
    expect(p.x1 - p.x0).toBeCloseTo(wide, 1);
    expect(p.y1 - p.y0).toBeCloseTo(tall, 1);
    // 0.48 and 0.52 mm over are 200 and 199.3 mm tall
    expect(p.y1 - p.y0 > TALL - 0.1).toBe(tall === TALL);
  });

  it('once everything is in, the wall is arranged once, and every figure is drawn at its true size', async () => {
    const sizes = Object.fromEntries(FIGURES.map((f): [string, Size] => [f._id, f === WIDE ? [1200, 800] : [400, 800]]));
    for (const f of FIGURES) pictures.margins.set(maskOf(f), FILLS);
    const imageFor = listOf(sizes);
    const { container, before, show } = await arrive({ imageFor });
    const tallNow = () => buttons(container).map((b) => pictureBoxOf(b)).map((p) => Math.round(p.y1 - p.y0));
    const host = container.querySelector<HTMLElement>('.cabinet-scene')!;
    expect(host.dataset.layoutFinal).toBe('0');
    expect(standing(container)).toEqual(before);
    expect(tallNow().filter((h) => h !== TALL)).toEqual([TALL / 2]);

    show({ imageFor, imagesComplete: true });
    const final = standing(container);
    expect(host.dataset.layoutFinal).toBe('1');
    expect(final).not.toEqual(before);
    expect(tallNow()).toEqual(FIGURES.map(() => TALL));
    await wait(60_000);
    expect(standing(container)).toEqual(final);
    expect(tallNow()).toEqual(FIGURES.map(() => TALL));
  });
});

describe('CabinetScene: what follows the smaller picture', () => {
  it('its tap box and its layer: as tall as it is drawn, clear of its neighbours, and the tap opens its figure', async () => {
    const onSelect = vi.fn();
    pictures.margins.set(maskOf(WIDE), FILLS);
    const { container } = await arrive({ imageFor: listOf({ [WIDE._id]: [3200, 800] }) }, { onSelect });
    const b = button(container, WIDE);
    const tap = tapBox(b);
    expect(tap.y0).toBeCloseTo(tap.surface, 1);
    expect(tap.y1 - tap.y0).toBeCloseTo(PLACE / 4, 1);
    expect(tap.x1 - tap.x0).toBeLessThanOrEqual(PLACE + FIGURE_GAP_MM);
    // the picture fills it, on the screen too
    const px = (v: string) => Number.parseFloat(v);
    const box = b.querySelector<HTMLElement>('.cab-figure__box')!;
    expect(px(box.style.top)).toBeCloseTo(0, 1);
    expect(px(box.style.height)).toBeCloseTo((PLACE / 4) * Number(b.style.getPropertyValue('--s')), 1);
    expect(px(b.style.height)).toBeCloseTo(px(box.style.height), 1);
    for (const other of buttons(container)) {
      const o = tapBox(other);
      if (other !== b && o.surface === tap.surface) expect(o.x1 <= tap.x0 + 0.02 || o.x0 >= tap.x1 - 0.02).toBe(true);
    }
    fireEvent.click(b);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(WIDE, 2);
  });

  it('its layer box and its cast shadow', async () => {
    // 2:1, 75 mm tall in its place: a 4:1 one's 37.5 mm is too few px here to cast at all (CAST_MIN_PX)
    const { container } = await arriveOne([1600, 800], FILLS);
    const p = pictureBoxOf(button(container, WIDE));
    const casting = laid.figures.filter((f) => f.cast);
    expect(casting).toHaveLength(1);
    const [{ cast, ...layer }] = casting;
    expect(layer.y1 - layer.y0).toBeCloseTo(PLACE / 2, 1);
    expect(layer.x1 - layer.x0).toBeCloseTo(PLACE, 1);
    expect(cast!.x0).toBeCloseTo(p.x0, 1);
    expect(cast!.x1).toBeCloseTo(p.x1, 1);
    expect(cast!.yBottom).toBeCloseTo(p.y0, 1);
    expect(cast!.yTop).toBeCloseTo(p.y1, 1);
    expect(cast!.yTop - cast!.yBottom).toBeCloseTo(PLACE / 2, 1);
  });
});

describe('CabinetScene: what is drawn as before, at its whole height in its place', () => {
  const whole = (b: HTMLElement) => {
    for (const box of [pictureBoxOf(b), tapBox(b)]) {
      expect(box.x1 - box.x0).toBeCloseTo(PLACE, 1);
      expect(box.y1 - box.y0).toBeCloseTo(TALL, 1);
    }
  };

  it('a framed photo', async () => {
    const { container } = await arrive({ imageFor: (f) => (f === WIDE ? { url: photoOf(f), width: 3200, height: 800 } : undefined) });
    const b = button(container, WIDE);
    expect(b.dataset.art).toBe('framed');
    whole(b);
  });

  it('a name card', async () => {
    const { container } = await arrive({});
    const b = button(container, WIDE);
    expect(b.dataset.art).toBe('plate');
    expect(isCard(b)).toBe(true);
    whole(b);
  });

  it('a picture still being read', async () => {
    const { container } = await arrive({ imageFor: listOf({ [WIDE._id]: [3200, 800] }) });
    const b = button(container, WIDE);
    expect(b.dataset.grounded).toBe('0');
    expect(b.querySelector('.cab-figure__plate--reading')).not.toBeNull();
    whole(b);
  });

  it('a photo whose mask is missing: framed, no card', async () => {
    pictures.nothing.add(maskOf(WIDE));
    const { container } = await arriveOne([3200, 800], FILLS);
    const b = button(container, WIDE);
    expect(b.dataset.art).toBe('framed');
    expect(isCard(b)).toBe(false);
    whole(b);
  });

  it('a mask whose photo is missing: the card stays', async () => {
    pictures.missing.add(photoOf(WIDE));
    const { container } = await arriveOne([3200, 800], FILLS);
    const b = button(container, WIDE);
    expect(isCard(b)).toBe(true);
    whole(b);
  });
});
