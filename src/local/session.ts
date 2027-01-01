// What the screens read and write through (WK-15): the page's sync engine, the session's status and
// the coordinator clients for the online-only calls, published by OidcSession once sync starts.
// The engine is the only path to the local store and the only sync path; the screens never write
// the auth status. SearchProducts is the Search screen's catalog section (WK-17).
import { signal, type ReadonlySignal } from '@preact/signals';
import type { Client } from '@connectrpc/connect';
import type { CatalogService, CompareService, ImportService } from '@figurecollecting/fc-api-contract';
import type { AuthStatus } from '../auth/statusGate';
import type { CurationClient } from '../curation/change';
import type { SyncEngine } from '../sync/engine';

export interface OnlineClients {
  compare: Pick<Client<typeof CompareService>, 'compare'>;
  catalog: Pick<Client<typeof CatalogService>, 'getProducts' | 'getProductImages' | 'searchProducts'>;
  /** ACCT-SWITCH: the import as one account only: it goes with that account's credentials, or is refused. */
  import: (account: string) => Pick<Client<typeof ImportService>, 'importMfcExport'>;
  /** Correcting a height, as one account only, like the import: a change is never signed by whoever is signed in by then. */
  curation: (account: string) => CurationClient;
}

export interface LocalSession {
  engine: SyncEngine;
  status: ReadonlySignal<AuthStatus>;
  sub(): string | undefined;
  /** SHOWC-U6a: whether this page may still write: noted signed out, or no other page cleared an account's images since it noted signed in. */
  current(): boolean;
  signIn(returnTo?: string): Promise<void>;
  signOut(): Promise<void>;
  clients: OnlineClients;
}

export const localSession = signal<LocalSession | undefined>(undefined);

export type AuthPhase = 'loading' | 'signed-out' | 'signed-in';

/**
 * The session's phase (useAuthPhase is this in a render); signed-in: a user's local data can be shown (offline, sign in
 * to sync and reload required included). Read in a render or an effect, it subscribes to the session and its status.
 */
export function authPhase(): AuthPhase {
  const session = localSession.value;
  if (session === undefined) return 'loading';
  const status = session.status.value;
  if (status === 'loading') return 'loading';
  return status === 'signed-out' ? 'signed-out' : 'signed-in';
}

export class NotSignedInError extends Error {
  constructor() {
    super('not signed in: there is no local store to write to');
    this.name = 'NotSignedInError';
  }
}

export function requireSession(): LocalSession {
  const session = localSession.peek();
  if (session === undefined) throw new NotSignedInError();
  return session;
}
