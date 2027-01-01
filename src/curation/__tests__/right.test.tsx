// Who sees the ruler: only an explicit yes of the server, for the account that is signed in, while the server is in reach.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/preact';
import { Code, ConnectError } from '@connectrpc/connect';
import { localRig, type LocalRig } from '../../local/__tests__/localHarness';
import { localSession } from '../../local/session';
import { __resetHeightRight, dropHeightRight, useHeightRight } from '../right';

function Shown() {
  const right = useHeightRight();
  held = right.account;
  return <output>{right.ruler ? right.account : 'no'}</output>;
}
let held: string | undefined;
const shown = () => document.querySelector('output')!.textContent;
const settle = () => act(() => new Promise<void>((res) => setTimeout(res, 20)));

async function start(more: (r: LocalRig) => void = () => {}): Promise<LocalRig> {
  const r = await localRig();
  r.curation.can = true;
  more(r);
  await r.engine.trigger('start');
  render(<Shown />);
  return r;
}

beforeEach(() => __resetHeightRight());
afterEach(() => {
  localSession.value = undefined;
  act(() => void window.dispatchEvent(new Event('online')));
  vi.restoreAllMocks();
});

describe('useHeightRight', () => {
  it('yes for the account asked for, with 10 s to answer, asked once however often it is drawn', async () => {
    const r = await start();
    expect(shown()).toBe('no');
    await waitFor(() => expect(shown()).toBe('user-a'));
    render(<Shown />);
    await settle();
    expect(r.curation.calls).toEqual([{ method: 'getCapabilities', request: {}, timeoutMs: 10_000 }]);
    expect(r.clients.curationAs).toEqual(['user-a']);
  });

  it.each([
    ['the server says no', (r: LocalRig) => void (r.curation.can = false)],
    ['the server has no such service', (r: LocalRig) => r.curation.plan('getCapabilities', { before: new ConnectError('x', Code.Unimplemented) })],
    ['no answer', (r: LocalRig) => r.curation.plan('getCapabilities', { before: new ConnectError('x', Code.DeadlineExceeded) })],
    ['the client cannot be made', (r: LocalRig) => void (r.session.clients.curation = () => { throw new Error('x'); })],
  ])('%s: no, and not asked again', async (_name, more) => {
    const r = await start(more);
    await settle();
    expect(shown()).toBe('no');
    render(<Shown />);
    await settle();
    expect(r.curation.count('getCapabilities')).toBeLessThanOrEqual(1);
  });

  it('signed out: no, and nothing asked', async () => {
    const r = await start((x) => void (x.status.value = 'signed-out'));
    await settle();
    expect([shown(), r.curation.calls]).toEqual(['no', []]);
  });

  it('offline: gone while it lasts, back after, asked once', async () => {
    const r = await start();
    await waitFor(() => expect(shown()).toBe('user-a'));
    act(() => void window.dispatchEvent(new Event('offline')));
    await waitFor(() => expect(shown()).toBe('no'));
    // the account keeps the right meanwhile: an open panel stays
    expect(held).toBe('user-a');
    act(() => void window.dispatchEvent(new Event('online')));
    await waitFor(() => expect(shown()).toBe('user-a'));
    expect(r.curation.count('getCapabilities')).toBe(1);
  });

  it('another account: asked again, and the first one\'s late yes is not taken for it', async () => {
    const answers: ((can: boolean) => void)[] = [];
    const r = await start((x) => {
      x.session.clients.curation = () => ({ getCapabilities: () => new Promise((res) => answers.push((can) => res({ canCorrectHeight: can } as never))) }) as never;
    });
    await waitFor(() => expect(answers).toHaveLength(1));
    act(() => void (localSession.value = { ...r.session, sub: () => 'user-b' }));
    await waitFor(() => expect(answers).toHaveLength(2));
    answers[0]!(true);
    await settle();
    expect(shown()).toBe('no');
    answers[1]!(true);
    await waitFor(() => expect(shown()).toBe('user-b'));
  });

  it('dropped: gone until the next start', async () => {
    const r = await start();
    await waitFor(() => expect(shown()).toBe('user-a'));
    // an answer for an account that was here before takes nothing from this one
    act(() => dropHeightRight('user-b'));
    await settle();
    expect(shown()).toBe('user-a');
    act(() => dropHeightRight('user-a'));
    await settle();
    expect([shown(), r.curation.count('getCapabilities')]).toEqual(['no', 1]);
    __resetHeightRight();
    dropHeightRight('user-a');
  });

  it.each(['reauth-required', 'reload-required', 'unconfirmed', 'offline', 'loading'] as const)('signed in no longer for sure (%s): no ruler, the account keeps the right', async (status) => {
    const r = await start();
    await waitFor(() => expect(shown()).toBe('user-a'));
    act(() => void (r.status.value = status));
    await waitFor(() => expect(shown()).toBe('no'));
    expect(held).toBe('user-a');
  });
});
