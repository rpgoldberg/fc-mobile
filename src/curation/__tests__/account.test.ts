// A height corrected on A's page goes only with A's credentials, or not at all: never as B, who another page made the device's
// account meanwhile (the client is pinned to the account, src/local/publish.ts, as the import's is).
import { afterEach, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { World } from '../../auth/__tests__/world';
import { SUB_A, SUB_B } from '../../auth/__tests__/fakes';
import type { SyncEngine } from '../../sync/engine';
import { publishLocalSession } from '../../local/publish';
import { localSession } from '../../local/session';
import { sendChange } from '../change';
import { HEAD } from './fakeCuration';

afterEach(() => {
  localSession.value = undefined;
});

const sentAs = (world: World) => world.net.sent.filter((r) => r.url.includes('.CurationService/')).map((r) => r.headers.get('authorization')?.split('-').at(-1));
const wish = { kind: 'set' as const, headId: HEAD, heightMm: 200, expectedState: 's', requestId: 'c0000001-0000-4000-8000-000000000001' };

describe('the height client', () => {
  it("asked as A after another page made B the device's account: refused, and nothing goes with B's token", async () => {
    const world = await World.create();
    const tab = world.tab();
    await world.signIn(tab, SUB_A);
    const client = publishLocalSession(tab, {} as SyncEngine).clients.curation(SUB_A);
    const other = world.tab();
    await other.start();
    await other.signOut();
    await world.signIn(world.tab(), SUB_B);
    const err = await client.setHeight(wish).then(() => undefined, (e: unknown) => e);
    expect(ConnectError.from(err).code).toBe(Code.Unauthenticated);
    expect(await sendChange({ client, cardHeight: async () => null, pause: async () => {} }, wish)).toEqual({ kind: 'refused', code: Code.Unauthenticated });
    expect(sentAs(world)).toEqual([]);
  });

  it('asked as A while A is the device’s account: it goes with A’s token', async () => {
    const world = await World.create();
    const tab = world.tab();
    await world.signIn(tab, SUB_A);
    // the fake coordinator has no such route (404): only who it went as is checked here
    await publishLocalSession(tab, {} as SyncEngine).clients.curation(SUB_A).getCapabilities({}).catch(() => undefined);
    expect([...new Set(sentAs(world))]).toEqual([SUB_A.slice(0, 4)]);
  });
});
