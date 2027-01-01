import { useEffect, useState } from 'preact/hooks';
import type { CaseFigure } from './packCabinets';
import { correctedHeightMm } from './sizeResolution';

/** Why the case draws a figure at the height it does, in one word. */
export type SizeWord = 'listed size' | 'estimated' | 'picture limits it' | 'corrected';

export function sizeWord(item: Pick<CaseFigure, 'figure' | 'heightEstimated' | 'photoFit'>): SizeWord {
  if (correctedHeightMm(item.figure) !== undefined) return 'corrected';
  if (item.heightEstimated) return 'estimated';
  return item.photoFit?.by === 'width' ? 'picture limits it' : 'listed size';
}

/** What the case says of one of its figures, for the height panel. */
export interface CaseSize {
  /** The height it is drawn at. */
  readonly heightMm: number;
  readonly word: SizeWord;
  /** Whether the wall has a place for it at a corrected height. */
  readonly fitsAt: (heightMm: number) => boolean;
}

// The sizes of the figures the case stands now, by figure id: CabinetScene sets them, the height panel reads them, so nothing is
// worked out a second time. A plain store with a hook, as photoFit.ts's and for its reason. Only what is asked for is made.
type Sizes = (figureId: string) => CaseSize | undefined;
const NO_SIZES: Sizes = () => undefined;
let sizes: Sizes = NO_SIZES;
const listeners = new Set<() => void>();

export function setCaseSizes(next: Sizes | null): void {
  sizes = next ?? NO_SIZES;
  for (const l of [...listeners]) l();
}

/** One figure's size in the case, kept current as the case is drawn again; undefined while the case does not stand it. */
export function useCaseSize(figureId: string): CaseSize | undefined {
  const [, redraw] = useState(0);
  useEffect(() => {
    const l = () => redraw((n) => n + 1);
    listeners.add(l);
    // set between the first draw and now: nobody has said so
    l();
    return () => void listeners.delete(l);
  }, []);
  return sizes(figureId);
}
