// Whether the signed-in person may correct heights (CurationService.GetCapabilities): only for showing the ruler, the server asks the
// right again at every call. Asked once per start and account, and not before the server is in reach; no answer, an error or a server
// without the service is a no, until the next start.
import { useEffect } from 'preact/hooks';
import { signal } from '@preact/signals';
import { useReachShown } from '../hooks/useReachShown';
import { localSession } from '../local/session';
import { READ_TIMEOUT_MS } from './change';

/** The account last asked for, and its answer. */
const asked = signal<{ account: string; can: boolean } | null>(null);

/** The right of `account` is gone (a call was refused): no ruler for it until the next start. */
export function dropHeightRight(account: string): void {
  if (asked.peek()?.account === account) asked.value = { account, can: false };
}

export function __resetHeightRight(): void {
  asked.value = null;
}

export interface HeightRight {
  /** The account that may correct heights. It stays while the server is out of reach: an open panel has to say what became of a save. */
  account?: string;
  /** The ruler shows: such an account, signed in, with the server in reach. */
  ruler: boolean;
}

export function useHeightRight(): HeightRight {
  const session = localSession.value;
  const reachable = useReachShown() === 'none';
  const status = session?.status.value;
  const account = status === undefined || status === 'signed-out' ? undefined : session!.sub();
  const ready = status === 'signed-in' && reachable;
  useEffect(() => {
    if (session === undefined || account === undefined || !ready || asked.peek()?.account === account) return;
    asked.value = { account, can: false };
    const answer = (can: boolean) => {
      if (asked.peek()?.account === account) asked.value = { account, can };
    };
    void Promise.resolve()
      .then(() => session.clients.curation(account).getCapabilities({}, { timeoutMs: READ_TIMEOUT_MS }))
      .then((res) => answer(res.canCorrectHeight === true), () => answer(false));
  }, [session, account, ready]);
  const held = asked.value;
  return account !== undefined && held?.account === account && held.can ? { account, ruler: ready } : { ruler: false };
}
