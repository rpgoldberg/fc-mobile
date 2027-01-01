import { useEffect, useState } from 'preact/hooks';
import { DEPTH_WIDTH_RATIO } from './sizeResolution';

// SZ1-FIT (12-29, replacing FIT1's shrinking of every photo wider than its listing): a LISTED height is the height drawn
// (drawnHeight). A cape, a weapon or a view at an angle makes a true photo wider than the listed width. Checked against real
// figures, the listed height was right, also where a narrow photo suggested a taller one. A photo whose figure, at the
// figure's height, is more than PHOTO_FIT_FLAG wider or narrower than the listed width is flagged: the case marks the figure
// (data-photo-fit) and its Info card's Size row says so (sizeBasis.ts), so a listing that disagrees with its photo can be checked.

/** A mismatch over this share of the listed width is flagged (strictly over: exactly 15 % is not). */
export const PHOTO_FIT_FLAG = 0.15;

/**
 * A photo over this many times the diagonal of the listed footprint shows something else than the figure alone: seen from any
 * side a thing is no wider than its footprint's diagonal, and what sticks out over its base (a cape, wings) stays under twice it.
 */
export const PHOTO_OTHER_LIMIT = 2;

export interface PhotoFit {
  /** The photo's figure is wider or narrower than the listed width. */
  readonly dir: 'wider' | 'narrower';
  /** By how many whole per cent of the listed width. */
  readonly pct: number;
  /** The figure is drawn to its listed width, not at its listed height (drawnHeight); absent: at its listed height. */
  readonly by?: 'width';
}

const positive = (v: number | undefined): v is number => v !== undefined && v > 0;

/**
 * The height a figure with a listed width is drawn at, and which measure decided it. `photoWidthMm`: how wide its photo's figure is
 * at `heightMm`. A listed height stands, unless the photo is over PHOTO_OTHER_LIMIT times the footprint's diagonal (no depth
 * listed: DEPTH_WIDTH_RATIO of the width); then, and wherever the height is only an estimate and the photo is wider than
 * listed, the height follows the width down. It is never more than `heightMm`. A corrected height always stands.
 */
export function drawnHeight(f: { heightMm: number; heightEstimated: boolean; heightCorrected?: boolean; photoWidthMm: number; widthMm: number; depthMm?: number }): { heightMm: number; by: 'height' | 'width' } {
  if (f.heightCorrected === true) return { heightMm: f.heightMm, by: 'height' };
  const depthMm = positive(f.depthMm) ? f.depthMm : DEPTH_WIDTH_RATIO * f.widthMm;
  const widest = f.heightEstimated ? f.widthMm : PHOTO_OTHER_LIMIT * Math.hypot(f.widthMm, depthMm);
  return f.photoWidthMm > widest ? { heightMm: (f.heightMm * f.widthMm) / f.photoWidthMm, by: 'width' } : { heightMm: f.heightMm, by: 'height' };
}

/** The flag for a photo's width against the listed one, or undefined within PHOTO_FIT_FLAG of it. */
export function photoFitOf(photoWidthMm: number, listedWidthMm: number): PhotoFit | undefined {
  const diff = (photoWidthMm - listedWidthMm) / listedWidthMm;
  if (!(Math.abs(diff) > PHOTO_FIT_FLAG)) return undefined;
  return { dir: diff > 0 ? 'wider' : 'narrower', pct: Math.round(Math.abs(diff) * 100) };
}

/** What the Info card's Size row says of it; `corrected`: the height is a person's correction, not the listing's. */
export const photoFitNote = (fit: PhotoFit, corrected = false): string =>
  fit.by === 'width' ? 'the picture probably does not show the whole figure alone: drawn to the listed width' : `photo ${fit.pct} % ${fit.dir} than listed: drawn at the ${corrected ? 'corrected' : 'listed'} height`;

// The flags of the figures the case draws now, by figure id: CabinetScene sets them, the Info card reads them. A plain store with
// a hook, not a signal: importing @preact/signals installs its re-render skipping into everything that imports it, and the
// packer's import graph is no place for that.
let flags: ReadonlyMap<string, PhotoFit> = new Map();
const listeners = new Set<() => void>();

export const getPhotoFits = (): ReadonlyMap<string, PhotoFit> => flags;

export function setPhotoFits(next: ReadonlyMap<string, PhotoFit>): void {
  flags = next;
  for (const l of [...listeners]) l();
}

/** One figure's flag, kept current: the Info card re-renders when the case flags or unflags it. */
export function usePhotoFit(figureId: string): PhotoFit | undefined {
  const [, redraw] = useState(0);
  useEffect(() => {
    const l = () => redraw((n) => n + 1);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return flags.get(figureId);
}
