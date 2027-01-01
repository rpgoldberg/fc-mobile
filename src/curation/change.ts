// Correcting the height of a product (CurationService, fc-api-contract 0.13.0): one wish of the person, sent, and what its answer
// means. The rules are curation.proto's (ERRORS). A wish keeps its request id over every sending, so a lost answer never becomes a
// second change; once an answer was lost, no later error says that nothing was written, so the height is read before anything is said.
import { BinaryReader } from '@bufbuild/protobuf/wire';
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import type { CurationService, HeightRecord, ProductCard } from '@figurecollecting/fc-api-contract';

export type CurationClient = Pick<Client<typeof CurationService>, 'getCapabilities' | 'getHeight' | 'setHeight' | 'undoHeight'>;

export const CHANGE_TIMEOUT_MS = 25_000;
export const READ_TIMEOUT_MS = 10_000;
/** Before the one repeat after a lost answer. */
export const REPEAT_AFTER_MS = 1_000;

interface WishOf {
  headId: string;
  /** HeightRecord.state as the person last saw it. */
  expectedState: string;
  /** New for each time the person saves or undoes, and the same at every sending of it. */
  requestId: string;
}
export type Wish = (WishOf & { kind: 'set'; heightMm: number }) | (WishOf & { kind: 'undo'; changeId: string });

export type Outcome =
  /** Made (or made when it was first sent): what stands now, and its card when it could be read. */
  | { kind: 'done'; record: HeightRecord; card?: ProductCard }
  /** Too many changes just now; nothing was written. The same wish may be sent again. */
  | { kind: 'busy' }
  /** No answer, twice, or none to the reading either: whether it was made is not known. */
  | { kind: 'unknown' }
  /** The height was changed elsewhere, nothing was written: what stands now, when it could be read. */
  | { kind: 'changed'; record?: HeightRecord }
  /** An error that does not say what was written: what stands now. */
  | { kind: 'stands'; record: HeightRecord }
  /** No right. After a lost answer: the height the card has now (null: none), when it could be read. */
  | { kind: 'denied'; heightMm: number | null }
  | { kind: 'denied'; lost: boolean }
  /** The page has to be reloaded before it can call; `lost`: an earlier answer was lost, so it is not known. */
  | { kind: 'reload'; lost: boolean }
  /** Refused, nothing written. */
  | { kind: 'refused'; code: Code };

export interface ChangeDeps {
  client: CurationClient;
  /** The height on the product's card now (GetProducts), null for none: what is left to read without the right. */
  cardHeight: () => Promise<number | null>;
  pause: () => Promise<void>;
}

const causeName = (err: unknown): unknown => (err instanceof ConnectError ? (err.cause as { name?: unknown } | null | undefined)?.name : undefined);

/** The reason of a google.rpc.ErrorInfo (1: reason, 2: domain) of our own domain on the error, if it has one. */
function reasonOf(err: ConnectError): string | undefined {
  for (const detail of err.details) {
    if (!('type' in detail) || detail.type !== 'google.rpc.ErrorInfo' || !('value' in detail)) continue;
    const said: Record<number, string> = {};
    try {
      const reader = new BinaryReader(detail.value as Uint8Array);
      while (reader.pos < reader.len) {
        const [field, type] = reader.tag();
        if (field === 1 || field === 2) said[field] = reader.string();
        else reader.skip(type, field);
      }
    } catch {
      continue;
    }
    if (said[2] === 'figurecollecting.com') return said[1];
  }
  return undefined;
}

const isBusy = (err: unknown): boolean => err instanceof ConnectError && err.code === Code.Unavailable && reasonOf(err) === 'TOO_MANY_CHANGES';

/** No answer came: whether the call did anything is not known, and it may be sent once more. */
const unanswered = (err: unknown): boolean => !(err instanceof ConnectError) || [Code.Unavailable, Code.DeadlineExceeded, Code.Canceled].includes(err.code);

/** Codes that say of this call that it wrote nothing. */
const WROTE_NOTHING = new Set([Code.InvalidArgument, Code.NotFound, Code.Unauthenticated]);

/** The height as it stands on the server. */
export async function readHeight(client: CurationClient, headId: string): Promise<HeightRecord> {
  const { record } = await client.getHeight({ headId }, { timeoutMs: READ_TIMEOUT_MS });
  if (record === undefined) throw new ConnectError('no record in the answer', Code.Internal);
  return record;
}

export async function sendChange(deps: ChangeDeps, wish: Wish): Promise<Outcome> {
  const { client } = deps;
  const { kind: _kind, ...request } = wish;
  const call = () => ('heightMm' in request ? client.setHeight(request, { timeoutMs: CHANGE_TIMEOUT_MS }) : client.undoHeight(request, { timeoutMs: CHANGE_TIMEOUT_MS }));
  const stands = () => readHeight(client, wish.headId).then((record): Outcome => ({ kind: 'stands', record }), (): Outcome => ({ kind: 'unknown' }));

  let lost = false;
  for (;;) {
    try {
      const { record, card } = await call();
      return record === undefined ? await stands() : { kind: 'done', record, ...(card === undefined ? {} : { card }) };
    } catch (err) {
      if (causeName(err) === 'ReloadRequiredError') return { kind: 'reload', lost };
      if (isBusy(err)) return lost ? stands() : { kind: 'busy' };
      if (unanswered(err)) {
        if (lost) return { kind: 'unknown' };
        lost = true;
        await deps.pause();
        continue;
      }
      const { code } = err as ConnectError;
      if (code === Code.PermissionDenied) {
        if (!lost) return { kind: 'denied', lost };
        return deps.cardHeight().then((heightMm): Outcome => ({ kind: 'denied', heightMm }), (): Outcome => ({ kind: 'denied', lost: true }));
      }
      if (lost) return stands();
      if (code === Code.FailedPrecondition) return readHeight(client, wish.headId).then((record): Outcome => ({ kind: 'changed', record }), (): Outcome => ({ kind: 'changed' }));
      return WROTE_NOTHING.has(code) ? { kind: 'refused', code } : stands();
    }
  }
}
