// A corrected height (ProductCard.height_corrected, fc-api-contract 0.13.0) is one a person entered: the case draws exactly it. It is
// not taken for centimetres, not dropped as tiny, and not shrunk to what the picture allows. Every case here has its twin without the
// flag, which shows that the listing would otherwise be read differently. All sizes are made up.
import { describe, expect, it } from 'vitest';
import { ProductKind } from '@figurecollecting/fc-api-contract';
import type { Figure } from '@figurecollecting/fc-shared';
import { IKEA_KLINGSBO } from '../cabinetPresets';
import { UNMATTED_META } from '../displayMeta';
import { describeViolator, measureCaseFigure, packCabinets } from '../packCabinets';
import { photoFitNote, photoFitOf } from '../photoFit';
import { countEstimated, describeSize } from '../sizeBasis';
import { CM_READ_BELOW_MM, MAX_PLAUSIBLE_HEIGHT_MM } from '../sizeResolution';

type Dimensions = { heightMm?: number; widthMm?: number; depthMm?: number };
const listing = (dimensions: Dimensions | undefined, local: Record<string, unknown>, scale = '1/8'): Figure =>
  ({ _id: 'f', name: 'F', manufacturer: 'M', scale, userId: 'u', createdAt: '', updatedAt: '', ...(dimensions ? { dimensions } : {}), local }) as unknown as Figure;
/** The same listing of a figure with and without the flag. */
const twins = (dimensions: Dimensions | undefined, kind: ProductKind = ProductKind.FIGURE) => ({
  corrected: listing(dimensions, { productKind: kind, heightCorrected: true }),
  plain: listing(dimensions, { productKind: kind }),
});
/** Measured with a cut-out that fills its picture: `aspect` is its width over its height. */
const WHOLE = { top: 0, bottom: 0, left: 0, right: 0 };
const measure = (f: Figure, aspect: number) => measureCaseFigure(f, 0, { ...UNMATTED_META, aspect }, WHOLE);
const sizes = (f: Figure, aspect: number) => {
  const { figure: _listing, ...rest } = measure(f, aspect);
  return rest;
};

describe('a corrected height is the height drawn', () => {
  it('also when the picture is over twice as wide as the listed footprint', () => {
    const { corrected, plain } = twins({ heightMm: 330, widthMm: 100, depthMm: 80 });
    // without the flag the listed width wins: 330 x 100 / 330
    expect(measure(plain, 1).heightMm).toBeCloseTo(100, 9);
    expect(measure(plain, 1).photoFit).toMatchObject({ dir: 'wider', by: 'width' });
    expect(measure(corrected, 1).heightMm).toBe(330);
    expect(measure(corrected, 1).heightEstimated).toBe(false);
    // what the picture draws is the room it takes, so it reaches over no neighbour
    expect(measure(corrected, 1).widthMm).toBe(330);
    expect(measure(corrected, 1).photoFit).toEqual({ dir: 'wider', pct: 230 });
  });

  it('15 is 15 mm, not centimetres', () => {
    const { corrected, plain } = twins({ heightMm: 15 });
    expect(measure(plain, 0.5).heightMm).toBe(150);
    expect(measure(corrected, 0.5).heightMm).toBe(15);
  });

  it('3 is 3 mm, not a height to be estimated', () => {
    const { corrected, plain } = twins({ heightMm: 3 });
    expect(measure(plain, 0.5)).toMatchObject({ heightMm: 200, heightEstimated: true });
    expect(measure(corrected, 0.5)).toMatchObject({ heightMm: 3, heightEstimated: false });
  });

  it('of a product that is no figure too', () => {
    const { corrected, plain } = twins({ heightMm: 330, widthMm: 100, depthMm: 80 }, ProductKind.GOODS);
    expect(measure(plain, 1).heightMm).toBeCloseTo(100, 9);
    expect(measure(corrected, 1).heightMm).toBe(330);
  });

  it('before the picture\'s clear margins are read', () => {
    const { corrected } = twins({ heightMm: 15 });
    expect(measureCaseFigure(corrected, 0, { ...UNMATTED_META, aspect: 0.5 }).heightMm).toBe(15);
  });
});

describe('the width and depth beside a corrected height', () => {
  it('listed in centimetres (18 x 6 x 4) and corrected to 180: both are estimated from the picture', () => {
    const { corrected, plain } = twins({ heightMm: 180, widthMm: 6, depthMm: 4 });
    // without the flag the 6 mm stand and pull the height down to 12
    expect(measure(plain, 0.5).heightMm).toBeCloseTo(12, 9);
    const m = measure(corrected, 0.5);
    expect(m).toMatchObject({ heightMm: 180, widthMm: 90, widthBasis: 'photo', depthFromWidth: true });
    expect(m.depthMm).toBeCloseTo(58.5, 9);
  });

  it.each(['widthMm', 'depthMm'] as const)('%s counts as listed from 20 mm on', (axis) => {
    const at = (v: number) => measure(twins({ heightMm: 180, [axis]: v }).corrected, 0.05)[axis];
    expect(CM_READ_BELOW_MM).toBe(20);
    expect(at(20)).toBe(20);
    // the picture's 9 mm, and 0.65 of that
    expect(at(19.9)).toBeCloseTo(axis === 'widthMm' ? 9 : 5.85, 9);
  });

  it('a listed width stays, or is the picture\'s where that is wider', () => {
    const { corrected } = twins({ heightMm: 330, widthMm: 120 });
    expect(measure(corrected, 0.3)).toMatchObject({ heightMm: 330, widthMm: 120, widthBasis: 'labeled' });
    expect(measure(corrected, 0.5)).toMatchObject({ heightMm: 330, widthMm: 165, widthBasis: 'picture' });
  });

  it('goods, which really are thin, keep theirs', () => {
    const { corrected } = twins({ heightMm: 180, widthMm: 25, depthMm: 4 }, ProductKind.GOODS);
    expect(measure(corrected, 0.1)).toMatchObject({ heightMm: 180, widthMm: 25, depthMm: 4 });
  });
});

describe('what is no corrected height is read as before', () => {
  it.each([
    ['no height', { widthMm: 60, depthMm: 90 }],
    ['a height of 0', { heightMm: 0, widthMm: 60 }],
    ['a negative height', { heightMm: -180, widthMm: 60 }],
    ['a broken height', { heightMm: NaN, widthMm: 6, depthMm: 4 }],
    ['an endless height', { heightMm: Infinity, widthMm: 60 }],
    ['no size at all', undefined],
  ])('the flag with %s', (_name, dimensions) => {
    const { corrected, plain } = twins(dimensions);
    for (const aspect of [0.4, 1, 2]) {
      expect(sizes(corrected, aspect)).toEqual(sizes(plain, aspect));
      expect(describeSize(corrected, undefined, aspect)).toEqual(describeSize(plain, undefined, aspect));
    }
  });

  it.each([false, undefined, null, 1, 'true'])('a flag of %s', (heightCorrected) => {
    const dimensions = { heightMm: 15, widthMm: 6 };
    const odd = listing(dimensions, { productKind: ProductKind.FIGURE, heightCorrected });
    const { plain } = twins(dimensions);
    expect(sizes(odd, 0.5)).toEqual(sizes(plain, 0.5));
    expect(describeSize(odd)).toEqual(describeSize(plain));
  });
});

describe('the Info card says the same', () => {
  it.each<[string, Dimensions, number, string]>([
    ['a picture far too wide', { heightMm: 330, widthMm: 100, depthMm: 80 }, 1, '330 × 100 × 80 mm · height corrected'],
    ['15 mm', { heightMm: 15 }, 0.5, '15 mm tall, corrected · width from the photo · depth from the width'],
    ['3 mm', { heightMm: 3 }, 0.5, '3 mm tall, corrected · width from the photo · depth from the width'],
    ['once listed in centimetres', { heightMm: 180, widthMm: 6, depthMm: 4 }, 0.5, '180 mm tall, corrected · width from the photo · depth from the width · listed width of 6 mm ignored · listed depth of 4 mm ignored'],
    ['a listed width', { heightMm: 330, widthMm: 120 }, 0.3, '330 mm tall, corrected · 120 mm wide · depth from the width'],
    ['taller than any figure is taken for', { heightMm: 3000, widthMm: 120, depthMm: 80 }, 0.3, '3000 × 120 × 80 mm · height corrected'],
  ])('%s', (_name, dimensions, aspect, line) => {
    const { corrected } = twins(dimensions);
    for (const shape of [aspect, undefined]) {
      const said = describeSize(corrected, undefined, shape);
      expect(said).toMatchObject({ heightMm: measure(corrected, aspect).heightMm, heightBasis: 'corrected', estimated: false, line });
      expect(said.line).not.toMatch(/measured|estimated|≈/);
      expect(said.widthCapMm).toBeUndefined();
    }
    expect(countEstimated([corrected])).toBe(0);
  });

  it('a picture that does not match the listed width is named, and the height as corrected', () => {
    const { corrected, plain } = twins({ heightMm: 330, widthMm: 100, depthMm: 80 });
    expect(describeSize(corrected, measure(corrected, 1).photoFit).line).toBe('330 × 100 × 80 mm · height corrected · photo 230 % wider than listed: drawn at the corrected height');
    expect(describeSize(plain, photoFitOf(139, 100)).line).toBe('330 × 100 × 80 mm · measured · photo 39 % wider than listed: drawn at the listed height');
    expect(photoFitNote(photoFitOf(139, 100)!, true)).toBe('photo 39 % wider than listed: drawn at the corrected height');
  });
});

describe('a corrected height taller than any place', () => {
  it.each([2400, 3000, 1e9])('%s mm: among the figures that do not fit, and the others stand as before', (heightMm) => {
    const tall = measure(twins({ heightMm, widthMm: 120 }).corrected, 0.05);
    expect(tall.heightMm).toBe(heightMm);
    const other = { ...measure(twins({ heightMm: 180, widthMm: 90 }).plain, 0.5), index: 1 };
    const packed = packCabinets([tall, other], [IKEA_KLINGSBO]);
    expect(packed.violators.map((v) => [v.item.index, v.reason])).toEqual([[0, 'too-tall']]);
    expect(packed.cabinets).toEqual(packCabinets([other], [IKEA_KLINGSBO]).cabinets);
    expect(describeViolator(packed.violators[0]!, [IKEA_KLINGSBO])).toMatch(/^too tall: .* mm, corrected; the most any place takes is /);
  });

  it('a picture too wide for any place at a corrected height is said to be so at the corrected one, without the flag at the listed one', () => {
    const { corrected, plain } = twins({ heightMm: 330, widthMm: 400, depthMm: 80 }, ProductKind.GOODS);
    const said = (f: Figure) => {
      const packed = packCabinets([measure(f, 2)], [IKEA_KLINGSBO]);
      expect(packed.violators.map((v) => v.reason)).toEqual(['too-wide']);
      return describeViolator(packed.violators[0]!, [IKEA_KLINGSBO]);
    };
    expect(said(plain)).toMatch(/^too wide: 660 mm in its picture at the listed height, labeled 400 mm; /);
    expect(said(corrected)).toMatch(/^too wide: 660 mm in its picture at the corrected height, labeled 400 mm; /);
  });

  it('only a listed one is held to the most a figure is taken for', () => {
    const { corrected, plain } = twins({ heightMm: 3000 });
    expect(measure(plain, 0.3).heightMm).toBe(MAX_PLAUSIBLE_HEIGHT_MM);
    expect(measure(corrected, 0.3).heightMm).toBe(3000);
  });
});
