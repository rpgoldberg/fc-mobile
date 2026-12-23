// The Authentik fc-coordinator provider's endpoints. Hardcoded rather than read
// from discovery, because Authentik's discovery document sends no CORS headers.
export const PROVIDER = 'fc-coordinator';
export const DEFAULT_IDP_ORIGIN = 'https://login.figurecollecting.com';
/** The same server's host until December 2026. It keeps answering while installed apps from before the move still call it. */
export const PREVIOUS_IDP_ORIGIN = 'https://auth.mindsignals1.com';
/** offline_access asks for a refresh token; the client works without one (interactive re-login). */
export const OIDC_SCOPE = 'openid profile email offline_access';

export interface OidcConfig {
  issuer: string;
  clientId: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint: string;
  endSessionEndpoint: string;
  scope: string;
  /** The one other issuer a renewed ID token may still name; never a sign-in's. */
  previousIssuer?: string;
}

const issuerOn = (base: string): string => `${base}/application/o/${PROVIDER}/`;

export function oidcConfig(idpOrigin: string = DEFAULT_IDP_ORIGIN): OidcConfig {
  const base = idpOrigin.replace(/\/+$/, '');
  return {
    ...(base === DEFAULT_IDP_ORIGIN ? { previousIssuer: issuerOn(PREVIOUS_IDP_ORIGIN) } : {}),
    issuer: issuerOn(base),
    clientId: PROVIDER,
    authorizationEndpoint: `${base}/application/o/authorize/`,
    tokenEndpoint: `${base}/application/o/token/`,
    revocationEndpoint: `${base}/application/o/revoke/`,
    endSessionEndpoint: `${base}/application/o/${PROVIDER}/end-session/`,
    scope: OIDC_SCOPE,
  };
}

/** The build's IdP origin: production Authentik unless VITE_OIDC_ORIGIN names another (the local stack's mock). */
function configuredIdpOrigin(env: Readonly<Record<string, unknown>>): string {
  const origin = env['VITE_OIDC_ORIGIN'];
  return typeof origin === 'string' && origin !== '' ? origin : DEFAULT_IDP_ORIGIN;
}

export function configuredOidc(env: Readonly<Record<string, unknown>> = import.meta.env): OidcConfig {
  return oidcConfig(configuredIdpOrigin(env));
}

/** The sign-in server's own pages for changing the signed-in account. */
export interface AccountPages {
  passwordChange: string;
  mfaDevices: string;
}

/**
 * Change Password is fc's own flow (fc-infra authentik/blueprints/fc-flows.yaml slug fc-password-change: current
 * password, a second factor, then the new one), sent bare with no next=. Not the user settings' password card: that
 * runs the first password stage with a configure flow, the stock default-password-change, which asks for neither.
 * Two-Factor is the Credentials tab of Authentik's user settings, named in the hash as JSON after the route's ";"
 * (Authentik 2026.8.5 web: Tabs.ts and RouteMatch.ts getURLParams, UserSettingsPage.ts slot page-credentials).
 * Both need a live sign-in-server session: without one the flow is a dead end and the sign-in drops the hash, so the
 * app goes to either by way of a sign-in (accountPageAfter).
 */
export function accountPages(idpOrigin: string = DEFAULT_IDP_ORIGIN): AccountPages {
  const base = idpOrigin.replace(/\/+$/, '');
  return {
    passwordChange: `${base}/if/flow/fc-password-change/`,
    mfaDevices: `${base}/if/user/#/settings;${encodeURIComponent(JSON.stringify({ page: 'page-credentials' }))}`,
  };
}

export function configuredAccountPages(env: Readonly<Record<string, unknown>> = import.meta.env): AccountPages {
  return accountPages(configuredIdpOrigin(env));
}

/**
 * The returnTo of a sign-in asked for by Change Password or Two-Factor: /callback then goes on to that page of the
 * sign-in server. Being signed in to the app does not mean the browser has a session there; the sign-in makes one,
 * asking nothing when there is one already. A path of the app, so a sign-in that fails leads back to Profile.
 */
export const CHANGE_PASSWORD_RETURN = '/profile?then=change-password';
export const TWO_FACTOR_RETURN = '/profile?then=two-factor';

/** The sign-in server's page a finished sign-in goes on to, or undefined: its returnTo is a page of the app. */
export function accountPageAfter(returnTo: string): string | undefined {
  if (returnTo === CHANGE_PASSWORD_RETURN) return configuredAccountPages().passwordChange;
  if (returnTo === TWO_FACTOR_RETURN) return configuredAccountPages().mfaDevices;
  return undefined;
}

export const redirectUriFor = (appOrigin: string): string => `${appOrigin}/callback`;
export const postLogoutUriFor = (appOrigin: string): string => `${appOrigin}/`;
