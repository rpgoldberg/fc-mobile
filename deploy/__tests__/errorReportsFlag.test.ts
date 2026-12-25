import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// LGMOB-2: error reports ship behind VITE_ERROR_REPORTS (src/config/features.ts), on only when it is exactly "true".
// U3b (the consent sheet, "See what is sent", the Settings switch) turns it on in .env.production, the one place that
// sets it: the image build loads .env.production (the Dockerfile runs a plain `npm run build`, mode production), so
// the web image has reports. Nothing else sets it: no other env file, not the Dockerfile, not a workflow. .env.test,
// .env.development and .env.stack leave it unset, so the unit and e2e suites test the off path by default; an e2e run
// sets it in its own environment to test the on path, and a unit test stubs it.
const ROOT = path.resolve(__dirname, '../..');
const read = (f: string) => readFileSync(path.join(ROOT, f), 'utf8');
const FLAG = /VITE_ERROR_REPORTS/;
const SETS_FLAG = /^\s*(export\s+)?VITE_ERROR_REPORTS\s*=/m;

describe('VITE_ERROR_REPORTS: set to "true" by .env.production alone', () => {
  it('.env.production sets it once, to exactly "true"', () => {
    const lines = read('.env.production')
      .split('\n')
      .filter((l) => FLAG.test(l) && !/^\s*#/.test(l));
    expect(lines).toEqual(['VITE_ERROR_REPORTS=true']);
  });

  it('no other env file the image build or a test run reads sets it (the .local ones are dockerignored)', () => {
    const envFiles = readdirSync(ROOT).filter((f) => /^\.env(\.|$)/.test(f) && !f.endsWith('.local'));
    expect(envFiles).toEqual(expect.arrayContaining(['.env.production', '.env.test', '.env.development', '.env.stack']));
    for (const f of envFiles.filter((e) => e !== '.env.production')) expect(read(f), f).not.toMatch(SETS_FLAG);
  });

  it('the Dockerfile neither takes nor sets it, so .env.production decides', () => {
    expect(read('Dockerfile')).not.toMatch(FLAG);
  });

  it('no workflow passes it', () => {
    const dir = path.join(ROOT, '.github/workflows');
    for (const f of readdirSync(dir).filter((w) => /\.ya?ml$/.test(w))) expect(readFileSync(path.join(dir, f), 'utf8'), f).not.toMatch(FLAG);
  });
});

// U10t: reports go to the same-origin /api like every other call, so turning them on changes no header: the shipped
// CSP (deploy/nginx/default.conf) is this one line, byte for byte.
describe('the CSP with error reports on', () => {
  it('is unchanged', () => {
    const lines = read('deploy/nginx/default.conf').split('\n').filter((l) => l.includes('Content-Security-Policy'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(
      `    add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://images.figurecollecting.com; font-src 'self'; connect-src 'self' https://login.figurecollecting.com https://auth.mindsignals1.com https://images.figurecollecting.com; manifest-src 'self'; worker-src 'self'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'" always;`,
    );
  });
});
