import { describe, expect, it } from 'vitest';
import type { IndexHtmlTransformHook } from 'vite';
import { nameFilesAfterStart, startFiles } from '../startFiles';

const chunk = (fileName: string, imports: string[] = [], facadeModuleId: string | null = null) => ({ type: 'chunk' as const, fileName, imports, facadeModuleId });
const bundle = {
  'assets/index-1.js': chunk('assets/index-1.js', ['assets/tx-1.js'], '/app/index.html'),
  'assets/OidcSession-1.js': chunk('assets/OidcSession-1.js', ['assets/index-1.js', 'assets/auth-1.js', 'assets/tx-1.js'], '/app/src/components/auth/OidcSession.tsx'),
  'assets/OidcCallbackRoute-1.js': chunk('assets/OidcCallbackRoute-1.js', ['assets/auth-1.js'], 'C:\\app\\src\\components\\auth\\OidcCallbackRoute.tsx'),
  'assets/auth-1.js': chunk('assets/auth-1.js', ['assets/locks-1.js', 'assets/auth-1.js']),
  'assets/locks-1.js': chunk('assets/locks-1.js'),
  'assets/tx-1.js': chunk('assets/tx-1.js'),
  'assets/FigureDetail-1.js': chunk('assets/FigureDetail-1.js', [], '/app/src/pages/FigureDetail.tsx'),
  'assets/index-1.css': { type: 'asset' as const, fileName: 'assets/index-1.css' },
};
const HTML = '<head><script type="module" src="/assets/index-1.js"></script><link rel="modulepreload" href="/assets/tx-1.js"></head><body><script async src="/start-again.js"></script></body>';

describe('nameFilesAfterStart', () => {
  it('names the session\'s and the callback\'s files with all they import, but none the page starts with', () => {
    const also = /<script async src="\/start-again\.js" data-also="([^"]*)"><\/script>/.exec(nameFilesAfterStart(HTML, bundle))?.[1];
    expect(also?.split(' ')).toEqual(['/assets/OidcSession-1.js', '/assets/auth-1.js', '/assets/locks-1.js', '/assets/OidcCallbackRoute-1.js']);
  });

  it('changes nothing else of the page', () => {
    expect(nameFilesAfterStart(HTML, bundle).replace(/ data-also="[^"]*"/, '')).toBe(HTML);
  });

  it('runs on the finished page of a build, and leaves the dev server\'s alone', async () => {
    const { handler } = startFiles().transformIndexHtml as { handler: IndexHtmlTransformHook };
    const run = (more: object) => handler.call({} as never, HTML, { path: '/index.html', filename: 'index.html', ...more } as never);
    expect(await run({ bundle })).toBe(nameFilesAfterStart(HTML, bundle));
    expect(await run({})).toBe(HTML);
  });

  it('stops the build when a file it names has moved, or the page has no small script', () => {
    const { 'assets/OidcSession-1.js': _, ...without } = bundle;
    expect(() => nameFilesAfterStart(HTML, without)).toThrow(/OidcSession\.tsx/);
    expect(() => nameFilesAfterStart('<body></body>', bundle)).toThrow(/start-again\.js/);
  });
});
