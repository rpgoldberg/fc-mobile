// Sign Out tells the sign-in server to revoke this device's refresh token (RFC 7009). The person is signed out here
// whatever becomes of that request; it is sent once and never waited for.
import { describe, expect, it, vi } from 'vitest';
import { oidcConfig } from '../config';
import type { AuthSession } from '../session';
import { SUB_A, SUB_B } from './fakes';
import { World, compareInit, compareUrl } from './world';

const NEW = 'https://login.figurecollecting.com';
const OLD = 'https://auth.mindsignals1.com';
const TEN_MIN = 600_000;
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const newBuild = (world: World): AuthSession => world.tab({ config: oidcConfig() });
const twoHosts = (): Promise<World> => World.create([OLD, NEW]);

const revokeRequests = (world: World): Request[] => world.net.sent.filter((r) => r.url.endsWith('/application/o/revoke/'));

async function storedRefreshToken(world: World, sub = SUB_A): Promise<string | undefined> {
  const db = await world.inspect();
  const row = (await db.get('auth', `tokens:${sub}`)) as { refreshToken?: string } | undefined;
  db.close();
  return row?.refreshToken;
}

/** Signed in on `host`, then opened in the current build. */
async function signedIn(host: string): Promise<{ world: World; tab: AuthSession; first: string }> {
  const world = await twoHosts();
  await world.signIn(world.tab({ config: oidcConfig(host) }), SUB_A);
  const tab = newBuild(world);
  await tab.start();
  world.navigations.length = 0;
  return { world, tab, first: (await storedRefreshToken(world))! };
}

/** Renewals are carried out by the server at once, their answers held until release(). */
function holdAnswers(world: World): { release: () => void; asked: Promise<void> } {
  const idp = world.idp.handler;
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const asked = new Promise<void>((r) => (arrived = r));
  world.net.route(NEW, async (req) => {
    const renewal = req.url.endsWith('/token/') && (await req.clone().text()).includes('grant_type=refresh_token');
    const answer = await idp(req);
    if (renewal) {
      arrived();
      await gate;
    }
    return answer;
  });
  return { release, asked };
}

describe('Sign Out revokes the refresh token', () => {
  it('with one request the page may leave behind: a plain form, no cookies, the answer unread', async () => {
    const { world, tab, first } = await signedIn(NEW);
    await tab.signOut();
    await vi.waitFor(() => expect(world.idp.activeRefreshTokens()).toEqual([]));
    expect(world.idp.revocations).toEqual([first]);
    const [req, ...more] = revokeRequests(world);
    expect(more).toEqual([]);
    expect(req!.url).toBe(`${NEW}/application/o/revoke/`);
    expect(req!.method).toBe('POST');
    expect([req!.mode, req!.credentials, req!.keepalive]).toEqual(['no-cors', 'omit', true]);
    expect(req!.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(req!.headers.has('authorization')).toBe(false);
  });

  it('sends it after the tokens left the device and before the page leaves', async () => {
    const { world, tab } = await signedIn(NEW);
    const idp = world.idp.handler;
    let atRequest: { stored: string | undefined; left: number } | undefined;
    world.net.route(NEW, async (req) => {
      const left = world.navigations.length;
      if (req.url.endsWith('/revoke/')) atRequest = { left, stored: await storedRefreshToken(world) };
      return idp(req);
    });
    await tab.signOut();
    await vi.waitFor(() => expect(atRequest).toEqual({ left: 0, stored: undefined }));
  });

  it.each<[string, (world: World) => void]>([
    ['the phone is offline', (world) => void (world.net.offline = true)],
    ['the server never answers', (world) => void world.net.hanging.add(NEW)],
    ['the server refuses', (world) => world.net.route(NEW, async () => new Response('no', { status: 500 }))],
  ])('signs out here all the same, at once, when %s', async (_, arrange) => {
    const { world, tab } = await signedIn(NEW);
    arrange(world);
    const pressed = performance.now();
    await tab.signOut();
    expect(performance.now() - pressed).toBeLessThan(2_000);
    expect(tab.status.value).toBe('signed-out');
    expect(world.navigations).toHaveLength(1);
    expect(new URL(world.navigations[0]!).pathname).toBe('/flows/-/cancel/');
    expect(await storedRefreshToken(world)).toBeUndefined();
    expect(await newBuild(world).start()).toBe('signed-out');
    // sent once, not tried again
    expect(revokeRequests(world)).toHaveLength(1);
  });

  it('sends nothing when there is no refresh token to revoke', async () => {
    const world = await twoHosts();
    const nobody = newBuild(world);
    await nobody.signOut();
    world.idp.offlineAccess = false;
    const tab = newBuild(world);
    await world.signIn(tab);
    await tab.signOut();
    expect(revokeRequests(world)).toEqual([]);
  });

  it('sends nothing when the sign-out could not delete the tokens: the person is still signed in', async () => {
    const world = await twoHosts();
    let failing = false;
    const tab = world.tab({ config: oidcConfig(), db: (open) => (failing ? Promise.reject(new Error('store closed')) : open()) });
    await world.signIn(tab);
    failing = true;
    await expect(tab.signOut()).rejects.toThrow('store closed');
    expect(revokeRequests(world)).toEqual([]);
    expect(world.idp.activeRefreshTokens()).toHaveLength(1);
  });
});

describe('a renewal around the sign-out', () => {
  it('tokens of the old host: renewed for the server’s sign-out first, then the newest one is revoked, before the page leaves', async () => {
    const { world, tab, first } = await signedIn(OLD);
    let leftAtRequest: number | undefined;
    const idp = world.idp.handler;
    world.net.route(NEW, async (req) => {
      if (req.url.endsWith('/revoke/')) leftAtRequest = world.navigations.length;
      return idp(req);
    });
    await tab.signOut();
    await vi.waitFor(() => expect(world.idp.activeRefreshTokens()).toEqual([]));
    expect(world.idp.revocations).toHaveLength(1);
    expect(world.idp.revocations).not.toContain(first);
    expect(leftAtRequest).toBe(0);
    // the server's sign-out still gets its ID token
    expect(decodeURIComponent(world.navigations[0]!)).toContain('id_token_hint=');
  });

  it.each<[string, (world: World) => void]>([
    ['brings no new refresh token', (world) => void (world.idp.bareRefresh = true)],
    ['fails', (world) => void (world.idp.failNextWith = 503)],
  ])('tokens of the old host, and the renewal %s: the one it had is revoked', async (_, arrange) => {
    const { world, tab, first } = await signedIn(OLD);
    arrange(world);
    await tab.signOut();
    await vi.waitFor(() => expect(world.idp.activeRefreshTokens()).toEqual([]));
    expect(world.idp.revocations).toEqual([first]);
  });

  it.each([OLD, NEW])('one already under way, tokens of %s: what it brings is revoked too, once', async (host) => {
    const { world, tab } = await signedIn(host);
    world.t += TEN_MIN;
    const held = holdAnswers(world);
    const call = tab.fetch(compareUrl, compareInit()).catch((e: unknown) => e);
    await held.asked;
    const [brought] = world.idp.activeRefreshTokens();
    const out = tab.signOut();
    await wait(100);
    held.release();
    await out;
    await call;
    await vi.waitFor(() => expect(world.idp.activeRefreshTokens()).toEqual([]));
    expect(world.idp.revocations.filter((t) => t === brought)).toHaveLength(1);
    expect(await storedRefreshToken(world)).toBeUndefined();
  });

  it('one that answers after the sign-out gave up on it is revoked as it arrives', async () => {
    const { world, tab } = await signedIn(OLD);
    const held = holdAnswers(world);
    await tab.signOut();
    expect(world.navigations).toHaveLength(1);
    expect(world.idp.activeRefreshTokens()).toHaveLength(1);
    held.release();
    await vi.waitFor(() => expect(world.idp.activeRefreshTokens()).toEqual([]));
  }, 20_000);

  it.each<[string, (world: World) => Promise<unknown>]>([
    ['a sign-out there', (world) => newBuild(world).signOut()],
    ['another person’s sign-in there', (world) => world.signIn(newBuild(world), SUB_B)],
  ])('one of this window, after %s in another window: this window revokes what it brings', async (what, elsewhere) => {
    const { world, tab } = await signedIn(NEW);
    world.t += TEN_MIN;
    const held = holdAnswers(world);
    const call = tab.fetch(compareUrl, compareInit()).catch((e: unknown) => e);
    await held.asked;
    const [brought] = world.idp.activeRefreshTokens();
    await elsewhere(world);
    held.release();
    await call;
    await vi.waitFor(() => expect(world.idp.revocations).toContain(brought));
    const left = await storedRefreshToken(world, SUB_B);
    expect(world.idp.activeRefreshTokens()).toEqual(what.startsWith('another') ? [left] : []);
  });

  it('one that is stored is not revoked', async () => {
    const { world, tab } = await signedIn(NEW);
    world.t += TEN_MIN;
    expect((await tab.fetch(compareUrl, compareInit())).status).toBe(200);
    expect(world.idp.revocations).toEqual([]);
    expect(world.idp.activeRefreshTokens()).toEqual([await storedRefreshToken(world)]);
  });
});
