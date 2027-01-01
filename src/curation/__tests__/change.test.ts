// Saving and undoing a height: what each answer of the server means, against a stand-in that really loses answers after writing.
import { describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { AuthRequiredError, NetworkError, ReloadRequiredError } from '../../auth/errors';
import { CHANGE_TIMEOUT_MS, READ_TIMEOUT_MS, readHeight, sendChange, type ChangeDeps, type Wish } from '../change';
import { FakeCuration, HEAD, withReason } from './fakeCuration';

const lost = () => new ConnectError('gone', Code.Unavailable, undefined, undefined, new NetworkError('gone'));
const busy = () => withReason(new ConnectError('busy', Code.Unavailable), 'TOO_MANY_CHANGES');
const fail = (code: Code) => new ConnectError('x', code);

const set = (heightMm: number, over: Partial<Wish> = {}): Wish => ({ kind: 'set', headId: HEAD, heightMm, expectedState: 'state-1', requestId: 'r1', ...over }) as Wish;
function deps(fake: FakeCuration, over: Partial<ChangeDeps> = {}): ChangeDeps {
  return { client: fake.client, cardHeight: async () => fake.stands.heightMm ?? null, pause: async () => {}, ...over };
}

describe('a change that is answered', () => {
  it('the record is the server\'s, with the card, the wish sent once and 25 s to answer', async () => {
    const fake = new FakeCuration();
    const out = await sendChange(deps(fake), set(200));
    expect(out).toMatchObject({ kind: 'done', record: { heightMm: 200, undoChangeId: 'change-2' }, card: { heightMm: 200, heightCorrected: true } });
    expect(fake.calls).toEqual([{ method: 'setHeight', request: { headId: HEAD, heightMm: 200, expectedState: 'state-1', requestId: 'r1' }, timeoutMs: CHANGE_TIMEOUT_MS }]);
    expect([CHANGE_TIMEOUT_MS, READ_TIMEOUT_MS]).toEqual([25_000, 10_000]);
  });

  it('no card in the answer is still done', async () => {
    const fake = new FakeCuration();
    fake.cards = false;
    const out = await sendChange(deps(fake), set(200));
    expect(out).toMatchObject({ kind: 'done', record: { heightMm: 200 } });
    expect(out.kind === 'done' && out.card).toBeUndefined();
  });

  it('an undo gives back what stood there, also none', async () => {
    const fake = new FakeCuration(null);
    await sendChange(deps(fake), set(200));
    const out = await sendChange(deps(fake), { kind: 'undo', headId: HEAD, changeId: 'change-2', expectedState: 'state-2', requestId: 'r2' });
    expect(out).toMatchObject({ kind: 'done', record: { undoChangeId: '' } });
    expect(fake.calls.at(-1)).toEqual({ method: 'undoHeight', request: { headId: HEAD, changeId: 'change-2', expectedState: 'state-2', requestId: 'r2' }, timeoutMs: CHANGE_TIMEOUT_MS });
    expect(out.kind === 'done' && out.record.heightMm).toBeUndefined();
  });
});

describe('an answer that is lost', () => {
  it.each([
    ['the network', lost],
    ['the time limit', () => fail(Code.DeadlineExceeded)],
    ['the server', () => fail(Code.Unavailable)],
    ['the call was cancelled', () => fail(Code.Canceled)],
    ['a cut connection', () => new DOMException('timed out', 'TimeoutError')],
  ])('%s: after the write: sent once more with the same request id, and it is one change', async (_name, err) => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { after: err() });
    const pause = vi.fn(async () => {});
    const out = await sendChange(deps(fake, { pause }), set(200));
    expect(out).toMatchObject({ kind: 'done', record: { heightMm: 200 } });
    expect(fake.requestIds()).toEqual(['r1', 'r1']);
    expect(fake.changes).toHaveLength(1);
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('twice: unknown, and nothing is sent a third time', async () => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { after: lost() }, { after: lost() });
    expect(await sendChange(deps(fake), set(200))).toEqual({ kind: 'unknown' });
    expect(fake.calls.map((c) => c.method)).toEqual(['setHeight', 'setHeight']);
  });

  it('shows the height of the record, not the typed one, when it was changed again meanwhile', async () => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { after: lost() });
    const out = await sendChange(deps(fake, { pause: async () => fake.elsewhere(240) }), set(200));
    expect(out).toMatchObject({ kind: 'done', record: { heightMm: 240 } });
  });

  it.each([Code.FailedPrecondition, Code.InvalidArgument, Code.NotFound, Code.Internal, Code.Unimplemented])('then an error (code %i) on the repeat: reads what stands there, says neither saved nor not saved', async (code) => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { after: lost() }, { before: fail(code) });
    expect(await sendChange(deps(fake), set(200))).toMatchObject({ kind: 'stands', record: { heightMm: 200 } });
    expect(fake.calls.map((c) => c.method)).toEqual(['setHeight', 'setHeight', 'getHeight']);
    expect(fake.calls.at(-1)!.timeoutMs).toBe(READ_TIMEOUT_MS);
  });

  it('then "too many changes" on the repeat: read as well, for the first may have been written', async () => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { after: lost() }, { before: busy() });
    expect(await sendChange(deps(fake), set(200))).toMatchObject({ kind: 'stands', record: { heightMm: 200 } });
  });

  it('then no right on the repeat: the height comes from the card', async () => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { after: lost() }, { before: fail(Code.PermissionDenied) });
    expect(await sendChange(deps(fake), set(200))).toEqual({ kind: 'denied', heightMm: 200 });
    expect(fake.count('getHeight')).toBe(0);
  });

  it('then no right, and the card cannot be read either: denied, height not known', async () => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { after: lost() }, { before: fail(Code.PermissionDenied) });
    const cardHeight = async () => { throw lost(); };
    expect(await sendChange(deps(fake, { cardHeight }), set(200))).toEqual({ kind: 'denied', lost: true });
  });

  it('then an error, and the reading fails too: unknown', async () => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { after: lost() }, { before: fail(Code.Internal) });
    fake.plan('getHeight', { before: lost() });
    expect(await sendChange(deps(fake), set(200))).toEqual({ kind: 'unknown' });
  });

  it('then the account is signed out on the repeat: unknown', async () => {
    const fake = new FakeCuration();
    const out = new ConnectError('out', Code.Unauthenticated, undefined, undefined, new AuthRequiredError('account_changed'));
    fake.plan('setHeight', { after: lost() }, { before: out });
    fake.plan('getHeight', { before: out });
    expect(await sendChange(deps(fake), set(200))).toEqual({ kind: 'unknown' });
  });
});

describe('a change that is refused at once', () => {
  it('too many changes: busy, not repeated by itself; sent again by the person, with the same id, it is made once', async () => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { before: busy() }, { before: busy() });
    const wish = set(200);
    expect(await sendChange(deps(fake), wish)).toEqual({ kind: 'busy' });
    expect(fake.count('setHeight')).toBe(1);
    expect(await sendChange(deps(fake), wish)).toEqual({ kind: 'busy' });
    expect(await sendChange(deps(fake), wish)).toMatchObject({ kind: 'done', record: { heightMm: 200 } });
    expect(fake.requestIds()).toEqual(['r1', 'r1', 'r1']);
    expect(fake.changes).toHaveLength(1);
  });

  it.each([
    ['another reason', () => withReason(new ConnectError('x', Code.Unavailable), 'SOMETHING_ELSE')],
    ['another domain', () => withReason(new ConnectError('x', Code.Unavailable), 'TOO_MANY_CHANGES', 'example.org')],
    ['another code', () => withReason(new ConnectError('x', Code.Internal), 'TOO_MANY_CHANGES')],
    ['a broken detail', () => Object.assign(new ConnectError('x', Code.Unavailable), { details: [{ type: 'google.rpc.ErrorInfo', value: new Uint8Array([10, 99, 1]) }] })],
  ])('%s is not busy', async (_name, err) => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { before: err() }, { before: err() });
    expect((await sendChange(deps(fake), set(200))).kind).not.toBe('busy');
  });

  it('changed elsewhere: the new record, and nothing is sent by itself', async () => {
    const fake = new FakeCuration();
    fake.elsewhere(240);
    expect(await sendChange(deps(fake), set(200))).toMatchObject({ kind: 'changed', record: { heightMm: 240, state: 'state-2' } });
    expect(fake.calls.map((c) => c.method)).toEqual(['setHeight', 'getHeight']);
    expect(fake.stands.heightMm).toBe(240);
  });

  it('changed elsewhere, and the new height cannot be read: changed, without one', async () => {
    const fake = new FakeCuration();
    fake.elsewhere(240);
    fake.plan('getHeight', { before: lost() });
    expect(await sendChange(deps(fake), set(200))).toEqual({ kind: 'changed' });
  });

  it('the app\'s own "reload", which has the same code, is not "changed elsewhere"', async () => {
    const fake = new FakeCuration();
    const reload = () => new ConnectError('reload', Code.FailedPrecondition, undefined, undefined, new ReloadRequiredError());
    fake.plan('setHeight', { before: reload() });
    expect(await sendChange(deps(fake), set(200))).toEqual({ kind: 'reload', lost: false });
    expect(fake.calls).toHaveLength(1);
    fake.plan('setHeight', { after: lost() }, { before: reload() });
    expect(await sendChange(deps(fake), set(200))).toEqual({ kind: 'reload', lost: true });
  });

  it('no right: denied, with nothing read', async () => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { before: fail(Code.PermissionDenied) });
    expect(await sendChange(deps(fake), set(200))).toEqual({ kind: 'denied', lost: false });
    expect(fake.calls).toHaveLength(1);
  });

  it.each([Code.InvalidArgument, Code.NotFound, Code.Unauthenticated])('code %i wrote nothing: refused', async (code) => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { before: fail(code) });
    expect(await sendChange(deps(fake), set(200))).toEqual({ kind: 'refused', code });
  });

  it('any other error may have written: read, never repeated', async () => {
    const fake = new FakeCuration();
    fake.plan('setHeight', { after: fail(Code.Internal) });
    expect(await sendChange(deps(fake), set(200))).toMatchObject({ kind: 'stands', record: { heightMm: 200 } });
    expect(fake.count('setHeight')).toBe(1);
  });

  it('an answer without a record is not taken for a height: read', async () => {
    const fake = new FakeCuration();
    const client = { ...fake.client, setHeight: (async () => ({})) as never };
    expect(await sendChange(deps(fake, { client }), set(200))).toMatchObject({ kind: 'stands', record: { heightMm: 230 } });
  });
});

describe('readHeight', () => {
  it('reads the record with 10 s to answer; one without a record is an error', async () => {
    const fake = new FakeCuration();
    expect(await readHeight(fake.client, HEAD)).toMatchObject({ heightMm: 230, state: 'state-1' });
    expect(fake.calls[0]!.timeoutMs).toBe(READ_TIMEOUT_MS);
    await expect(readHeight({ ...fake.client, getHeight: (async () => ({})) as never }, HEAD)).rejects.toThrow();
  });
});
