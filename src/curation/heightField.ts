// What may be typed as a height: whole millimetres, 1 to 2500 (curation.proto, SetHeightRequest.height_mm).
export const MIN_HEIGHT_MM = 1;
export const MAX_HEIGHT_MM = 2500;
/** Below and above these a height is asked about once more: it may be a slip. */
export const ASK_UNDER_MM = 30;
export const ASK_OVER_MM = 1000;

/** The height typed, or undefined when it is none. */
export function typedHeight(text: string): number | undefined {
  const t = text.trim();
  if (!/^[0-9]{1,4}$/.test(t)) return undefined;
  const mm = Number(t);
  return mm >= MIN_HEIGHT_MM && mm <= MAX_HEIGHT_MM ? mm : undefined;
}

/** What to ask before this height is saved, or undefined when there is nothing to ask. */
export function heightQuestion(heightMm: number, fits: boolean): string | undefined {
  if (!fits) return `${heightMm} mm fits no shelf: the figure would leave the case. Save it?`;
  if (heightMm < ASK_UNDER_MM) return `${heightMm} mm is very small. Save it?`;
  if (heightMm > ASK_OVER_MM) return `${heightMm} mm is very tall. Save it?`;
  return undefined;
}
