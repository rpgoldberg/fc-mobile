// Authorization code + PKCE against the hardcoded provider endpoints. The token
// endpoint is called with fetch (Authentik allows CORS for registered origins);
// the authorize and end-session legs are full-page navigations.
import { decodeJwt } from 'jose';
import type { OidcConfig } from './config';
import { NetworkError } from './errors';

export interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
}

/** The token endpoint answered with an OAuth error (or an unusable reply, as server_error). */
export class TokenError extends Error {
  readonly error: string;
  readonly status: number;

  constructor(error: string, status: number) {
    super(`token endpoint: ${error} (${status})`);
    this.name = 'TokenError';
    this.error = error;
    this.status = status;
  }
}

export class IdTokenError extends Error {
  constructor(reason: string) {
    super(`id_token: ${reason}`);
    this.name = 'IdTokenError';
  }
}

export function authorizeUrl(
  cfg: OidcConfig,
  p: { redirectUri: string; state: string; challenge: string; nonce: string; loginHint?: string },
): string {
  const url = new URL(cfg.authorizationEndpoint);
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: cfg.clientId,
    redirect_uri: p.redirectUri,
    scope: cfg.scope,
    state: p.state,
    nonce: p.nonce,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
  };
  if (p.loginHint !== undefined) params['login_hint'] = p.loginHint;
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}

/**
 * The return address goes only with a hint: the sign-in server answers one without the other with an error page
 * (Authentik 2026.8.7 end_session.py validate). Without both it still ends the session, on its own page.
 */
export function endSessionUrl(cfg: OidcConfig, p: { postLogoutRedirectUri: string; idTokenHint?: string }): string {
  const url = new URL(cfg.endSessionEndpoint);
  url.searchParams.set('client_id', cfg.clientId);
  if (p.idTokenHint !== undefined) {
    url.searchParams.set('post_logout_redirect_uri', p.postLogoutRedirectUri);
    url.searchParams.set('id_token_hint', p.idTokenHint);
  }
  return url.toString();
}

/** The sign-in server's flow cancel: it drops any unfinished sign-in step, then follows a same-host relative next. */
export const CANCEL_PATH = '/flows/-/cancel/';

/** Plain http is for the local stack's stand-in only. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The sign-out navigation. A sign-out straight to end-session could land on a blank page when the sign-in server still
 * held an unfinished step, so it goes through the server's cancel address first, with next = the end-session path and
 * query, encoded once. undefined (the caller stays on the app) when the end-session endpoint is not https (loopback
 * aside), carries credentials, is on another origin than the issuer, or its path would make next start with "//" (a
 * "/\" in the endpoint is read as "//").
 */
export function signOutUrl(cfg: OidcConfig, p: { postLogoutRedirectUri: string; idTokenHint?: string }): string | undefined {
  let end: URL;
  let issuer: URL;
  try {
    end = new URL(endSessionUrl(cfg, p));
    issuer = new URL(cfg.issuer);
  } catch {
    return undefined;
  }
  const secure = end.protocol === 'https:' || (end.protocol === 'http:' && LOOPBACK_HOSTS.has(end.hostname));
  if (!secure || end.username !== '' || end.password !== '' || end.origin !== issuer.origin) return undefined;
  const next = `${end.pathname}${end.search}`;
  // The URL parser has already read every "\" in an http(s) path as "/", so "//" is the one form left to refuse.
  if (next.startsWith('//')) return undefined;
  return `${end.origin}${CANCEL_PATH}?next=${encodeURIComponent(next)}`;
}

/** A token call that never answers (captive portal) must not hold the refresh lock forever. */
export const TOKEN_TIMEOUT_MS = 15_000;

async function tokenRequest(
  cfg: OidcConfig,
  fetchFn: typeof fetch,
  fields: Record<string, string>,
  timeoutMs: number,
): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await fetchFn(cfg.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...fields, client_id: cfg.clientId }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new NetworkError(err);
  }
  let body: Record<string, unknown> | undefined;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = undefined;
  }
  if (res.ok && typeof body?.['access_token'] === 'string') return body as unknown as TokenResponse;
  const error = typeof body?.['error'] === 'string' ? body['error'] : 'server_error';
  throw new TokenError(error, res.status);
}

export function exchangeCode(
  cfg: OidcConfig,
  fetchFn: typeof fetch,
  p: { code: string; verifier: string; redirectUri: string },
  timeoutMs = TOKEN_TIMEOUT_MS,
): Promise<TokenResponse> {
  const fields = { grant_type: 'authorization_code', code: p.code, code_verifier: p.verifier, redirect_uri: p.redirectUri };
  return tokenRequest(cfg, fetchFn, fields, timeoutMs);
}

export function refreshGrant(
  cfg: OidcConfig,
  fetchFn: typeof fetch,
  refreshToken: string,
  timeoutMs = TOKEN_TIMEOUT_MS,
): Promise<TokenResponse> {
  return tokenRequest(cfg, fetchFn, { grant_type: 'refresh_token', refresh_token: refreshToken }, timeoutMs);
}

/**
 * RFC 7009, sent and left: it never rejects and nobody waits for it. The server sends no cross-origin header here
 * (Authentik 2026.8.7 token_revoke.py), so the request is one that needs none, and its answer cannot be read (it is 200
 * for an unknown token as well). keepalive: it goes on when the page leaves.
 */
export function revokeRefreshToken(cfg: OidcConfig, fetchFn: typeof fetch, refreshToken: string): void {
  const send = async (): Promise<unknown> =>
    fetchFn(cfg.revocationEndpoint, {
      method: 'POST',
      mode: 'no-cors',
      credentials: 'omit',
      keepalive: true,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token', client_id: cfg.clientId }).toString(),
    });
  void send().catch(() => undefined);
}

/** `answer`, or a NetworkError once `ms` have passed. It does not end the request. */
export async function answerWithin<T>(answer: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NetworkError(new DOMException(`no answer in ${ms} ms`, 'TimeoutError'))), ms);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Whether the sign-in server answers at all, whatever it says: asked without cookies, its answer unread. */
export async function serverAnswers(cfg: OidcConfig, fetchFn: typeof fetch, timeoutMs: number): Promise<boolean> {
  try {
    const asked = fetchFn(cfg.issuer, { mode: 'no-cors', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    await answerWithin(asked, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/** Clock skew allowed between the IdP and the server-corrected clock. */
const EXP_LEEWAY_SECONDS = 300;

// OIDC Core 3.1.3.7, token received directly from the token endpoint: TLS stands in for
// the signature check. exp is judged only when the caller has a server-corrected clock
// (nowSeconds): a raw device clock can be hours off and would refuse every sign-in.
export function idTokenClaims(
  cfg: OidcConfig,
  idToken: string,
  p: { nowSeconds?: number; nonce?: string },
): { sub: string } {
  let claims: ReturnType<typeof decodeJwt>;
  try {
    claims = decodeJwt(idToken);
  } catch {
    throw new IdTokenError('malformed');
  }
  if (claims.iss !== cfg.issuer) throw new IdTokenError('issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(cfg.clientId)) throw new IdTokenError('audience');
  if (typeof claims.exp !== 'number') throw new IdTokenError('no expiry');
  if (p.nowSeconds !== undefined && claims.exp + EXP_LEEWAY_SECONDS < p.nowSeconds) throw new IdTokenError('expired');
  if (p.nonce !== undefined && claims['nonce'] !== p.nonce) throw new IdTokenError('nonce');
  if (typeof claims.sub !== 'string' || claims.sub === '') throw new IdTokenError('subject');
  return { sub: claims.sub };
}

/** Whether the ID token names this configuration's issuer and audience, and this subject. Its expiry is not checked. */
export function namesAccount(cfg: OidcConfig, idToken: string, sub: string): boolean {
  try {
    return idTokenClaims(cfg, idToken, {}).sub === sub;
  } catch {
    return false;
  }
}

/**
 * OIDC Core 12.2: a refreshed ID token must name the same issuer, audience and subject. The issuer may be the sign-in
 * server's previous host as well: which of its two hosts answered is no reason to sign anyone out.
 */
export function sameIdentity(cfg: OidcConfig, idToken: string, sub: string): boolean {
  if (namesAccount(cfg, idToken, sub)) return true;
  return cfg.previousIssuer !== undefined && namesAccount({ ...cfg, issuer: cfg.previousIssuer }, idToken, sub);
}
