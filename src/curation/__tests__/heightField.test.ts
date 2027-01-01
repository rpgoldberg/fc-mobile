import { describe, expect, it } from 'vitest';
import { heightQuestion, typedHeight } from '../heightField';
import { sizeWord } from '../../components/display/caseSizes';

describe('typedHeight', () => {
  it.each([['1', 1], ['200', 200], [' 200 ', 200], ['2500', 2500], ['0200', 200]])('%j is %i', (text, mm) => expect(typedHeight(text)).toBe(mm));
  it.each(['', ' ', '0', '0000', '2501', '9999', '10000', '20.5', '20,5', '-20', '+20', '2e2', '0x10', '20 mm', '２００', 'NaN'])('%j is no height', (text) => expect(typedHeight(text)).toBeUndefined());
});

describe('heightQuestion', () => {
  it.each([[29, 'very small'], [30, undefined], [1000, undefined], [1001, 'very tall']])('%i mm: %s', (mm, says) => {
    const asked = heightQuestion(mm, true);
    if (says === undefined) expect(asked).toBeUndefined();
    else expect(asked).toContain(says);
  });
  it('a height that fits no shelf says what happens, whatever the number', () => {
    for (const mm of [20, 500, 2000]) expect(heightQuestion(mm, false)).toBe(`${mm} mm fits no shelf: the figure would leave the case. Save it?`);
  });
});

describe('sizeWord', () => {
  const figure = (more: object = {}) => ({ _id: 'x', dimensions: { heightMm: 200 }, ...more }) as never;
  it.each([
    ['listed size', { figure: figure(), heightEstimated: false }],
    ['listed size', { figure: figure(), heightEstimated: false, photoFit: { dir: 'wider' as const, pct: 20 } }],
    ['picture limits it', { figure: figure(), heightEstimated: false, photoFit: { dir: 'wider' as const, pct: 400, by: 'width' as const } }],
    ['estimated', { figure: figure({ dimensions: undefined }), heightEstimated: true }],
    ['corrected', { figure: figure({ local: { heightCorrected: true } }), heightEstimated: false, photoFit: { dir: 'wider' as const, pct: 20 } }],
  ])('%s', (word, item) => expect(sizeWord(item)).toBe(word));
});
