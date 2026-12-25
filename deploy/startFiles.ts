// START-RETRY: the files the app needs right after its start (the session, and the sign-in's way back) are lazy chunks, so
// index.html does not name them. The build writes their names into the tag of public/start-again.js, which fetches them
// too when a start has to be repeated. A normal start does not ask for them earlier.
import type { Plugin } from 'vite';

const MODULES = ['/src/components/auth/OidcSession.tsx', '/src/components/auth/OidcCallbackRoute.tsx'];
const TAG = '<script async src="/start-again.js"></script>';

interface Output {
  type: 'chunk' | 'asset';
  fileName: string;
  imports?: string[];
  facadeModuleId?: string | null;
}

export function nameFilesAfterStart(html: string, bundle: Readonly<Record<string, Output>>): string {
  if (!html.includes(TAG)) throw new Error(`index.html has no ${TAG}`);
  const files = new Set<string>();
  const add = (name: string): void => {
    if (files.has(name) || html.includes(`"/${name}"`)) return;
    files.add(name);
    for (const next of bundle[name]?.imports ?? []) add(next);
  };
  for (const module of MODULES) {
    const chunk = Object.values(bundle).find((o) => o.facadeModuleId?.replaceAll('\\', '/').endsWith(module));
    if (chunk === undefined) throw new Error(`no chunk of its own for ${module}`);
    add(chunk.fileName);
  }
  const also = [...files].map((name) => `/${name}`).join(' ');
  return html.replace(TAG, TAG.replace('></', ` data-also="${also}"></`));
}

export function startFiles(): Plugin {
  return {
    name: 'fc-start-files',
    apply: 'build',
    transformIndexHtml: { order: 'post', handler: (html, { bundle }) => (bundle === undefined ? html : nameFilesAfterStart(html, bundle)) },
  };
}
