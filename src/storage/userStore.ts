// One signed-in user's view of the v3 local store. Every key starts with the
// sub bound here, so nothing this object does can read or write another
// user's rows. Network-free: Status and Push answers are handed in.
import { create } from '@bufbuild/protobuf';
import {
  Hlc,
  PushOutcome,
  PushRequestSchema,
  SyncEventSchema,
  SyncOp,
  collNameKey,
  compareVersion,
  normaliseDeviceId,
  occFacetKey,
  occTagKey,
  parseCollectionRef,
  parseUserFacetKey,
  tagNameKey,
  ufFacetKey,
  ufKindTagKey,
  ufTagKey,
  type CollectionKind,
  type HlcClock,
  type OccurrenceStatus,
  type ProductCard,
  type PushRequest,
  type PushResponse,
  type PushResult,
  type StatusResponse,
  type UserFacetFamily,
} from '@figurecollecting/fc-api-contract';
import type { LocalDb } from './localDb';
import { RECENTS_KEY, eraseRecents } from './accountRecents';
import { CARD_SCHEMA_VERSION, type FacetRecord, type FacetValue, type OutboxEntry, type OutboxState, type ProductRecord, type SyncMeta } from './records';
import { readTx, runTx, type WriteTx } from './tx';
import { buildPayload, deviceTimeZone } from '../sync/payload';
import { checkEntry, entryCopyId, entryHeadId } from './labelledFigure';
import type { FigureLabel } from '../local/figures';
import { emptyFacet, floorOf, isNewer, mergeRemote, show, toFacetValue, type RemoteEvent } from '../sync/facetMerge';
import { indexFacet } from '../sync/facetIndex';
import { ZERO_HLC, isPast, maxHlc, toHlcRecord, toHlcState } from '../sync/hlcState';
import { buildView, pickCopy, shownCopies, type CopyView, type LocalView } from '../sync/occurrences';
import { diagIdsOn } from '../auth/diagIds';
import { newTraceId } from '../auth/trace';
import { IMAGES_OWNER_KEY, LEGACY_PREFS_CLAIM_KEY } from '../auth/store';
import { decidePicks } from '../local/pickMap';
import { LEGACY_FLOOR } from '../sync/legacyFloor';

export { LocalWriteError } from './tx';
export type { RemoteEvent } from '../sync/facetMerge';

export interface UserStoreOptions {
  sub: string;
  /** The DPoP-enrolled device's uuid (dashed or not); the HLC suffix of every edit. */
  deviceId: string;
  clock?: HlcClock;
  timeZone?: () => string | undefined;
  newClientId?: () => string;
  /** Mints occurrence, collection and tag ids: lowercase dashed uuids. */
  newId?: () => string;
}

/** One facet write of an intent: the payload's own fields, or null for a tombstone. */
export interface FacetWrite {
  key: string;
  fields: Record<string, unknown> | null;
}

/** A copy named by its id, or one of a figure's identical copies of a kind, optionally where it is shown. */
/** Why and when a copy left (occ-disposal.schema.json); edited_at and tz are the store's to stamp. */
export interface Disposal {
  reason: 'sold' | 'traded' | 'gifted' | 'damaged' | 'lost' | 'stolen' | 'other';
  on?: string;
  note?: string;
  counterparty?: string;
  price?: { amount: string; currency: string };
}

export type CopyTarget = { occ_id: string } | { head_id: string; kind: OccurrenceStatus; shown_in?: string };

export interface WriteResult {
  facet_key: string;
  version: string;
  outbox_id: number;
}

export interface ApplyReport {
  applied: number;
  dropped: number;
  /** Events this client cannot order or read (out-of-grammar version, unknown op); never stored. */
  refused: RemoteEvent[];
}

export interface Batch {
  clientId: string;
  request: PushRequest;
  entryIds: number[];
  /** A frozen batch sent before and not yet answered. */
  retry: boolean;
}

/** held: every queued edit is a held preference younger than PREF_HOLD_MS; ask again at `until` (wall-clock ms). */
export type NextBatch = { kind: 'send'; batch: Batch } | { kind: 'empty' } | { kind: 'status_required' } | { kind: 'held'; until: number };

/**
 * How long a pref/recents or pref/case edit waits before it is pushed (SC-MOBILE-PREFS D4): a run of searches or a
 * colour drag is one event. It goes sooner at page hide (nextBatch's flush) or with a batch that goes anyway.
 */
export const PREF_HOLD_MS = 30_000;
const HELD_KEYS = new Set(['pref/recents', 'pref/case']);
// Each write to one of these keys replaces the key's queued edit in place: only the latest value is worth sending.
const COALESCED: ReadonlySet<string> = new Set<UserFacetFamily>(['pref/theme', 'pref/case', 'pref/recents', 'photo/pick']);

export { LEGACY_FLOOR };

/** What the device kept before the account kept it, mapped to the contract (src/local/legacyPush.ts readLegacy). */
export interface LegacyValues {
  /** pref/theme fields; absent at the app default. */
  theme?: Record<string, unknown>;
  /** pref/case fields; absent when every synced field is the default. */
  look?: Record<string, unknown>;
  /** pref/recents fields. */
  recents?: Record<string, unknown>;
  /** Head to derivative_id, oldest first. */
  picks: ReadonlyMap<string, string>;
}

// A one-time row in these states has not reached the account: the device keeps what it carried (REJECTED: S1, never).
const KEEP_STATES: ReadonlySet<OutboxState> = new Set<OutboxState>(['PENDING', 'IN_FLIGHT', 'REJECTED']);

// A held edit stamped in the future (the wall clock went back) is due: a wrong clock never strands it.
export const isHeld = (e: OutboxEntry, now: number): boolean => HELD_KEYS.has(e.facet_key) && e.created_at <= now && now - e.created_at < PREF_HOLD_MS;

export interface StatusReport {
  rebased: boolean;
  reminted: number;
}

export type IntentErrorCode = 'no_copy' | 'kind_mismatch' | 'no_collection' | 'no_tag' | 'invalid_entry';

/** ADD-SEARCH U2: a figure no store lists, as its owner creates it (sync.proto rule 6 LABELS, REFERENCES). */
export interface LabelledFigureInput {
  label: FigureLabel;
  /** Web links as typed: kept, never fetched. */
  refs?: readonly string[];
  /** The figure's note (a barcode the field read, say). */
  note?: string;
  status: OccurrenceStatus;
  /** The form this create came from: it names the head and the copy, so a second submit of it writes nothing. */
  draftId: string;
}

export interface LabelledFigureResult {
  headId: string;
  occId: string;
  /** False when this form's copy already existed: nothing was written. */
  created: boolean;
}

/** An intent this store's view cannot carry out; nothing of it was written. */
export class IntentError extends Error {
  readonly code: IntentErrorCode;

  constructor(code: IntentErrorCode, message: string) {
    super(message);
    this.name = 'IntentError';
    this.code = code;
  }
}

/** A Push answer that does not match the batch it claims to answer; nothing of it was applied. */
export class PushAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PushAnswerError';
  }
}

/** removeLocalData refused: this many of the user's edits have not reached the server. */
export class UnsyncedEditsError extends Error {
  readonly count: number;

  constructor(count: number) {
    super(`${count} edit(s) not yet synced`);
    this.name = 'UnsyncedEditsError';
    this.count = count;
  }
}

const systemClock: HlcClock = { wallMs: () => Date.now(), monoMs: () => performance.now() };

const STATE_FOR: Partial<Record<PushOutcome, OutboxState>> = {
  [PushOutcome.APPLIED]: 'APPLIED',
  [PushOutcome.DUPLICATE]: 'APPLIED',
  [PushOutcome.STALE]: 'STALE',
  [PushOutcome.REVIEW]: 'REVIEW',
  [PushOutcome.REJECTED]: 'REJECTED',
};

const CARD_TEXTS = ['title', 'manufacturer', 'series', 'character', 'scale', 'releaseYm', 'contentLevel'] as const;

// A collection a copy of `kind` may be filed in: one that exists and holds that kind.
function checkFiling(view: LocalView, ref: string, kind: OccurrenceStatus): void {
  const parsed = parseCollectionRef(ref);
  if (parsed !== undefined && parsed.kind !== kind) throw new IntentError('kind_mismatch', `${ref} does not hold ${kind} copies`);
  if (parsed === undefined || !view.collections.some((c) => c.ref === ref)) throw new IntentError('no_collection', `no collection ${ref}`);
}

const shownCopy = (view: LocalView, occId: string): CopyView | undefined =>
  view.copies.find((c) => c.occ_id === occId && c.shown_in !== null);

function knownCopy(view: LocalView, occId: string): CopyView {
  const copy = view.copies.find((c) => c.occ_id === occId);
  if (copy === undefined) throw new IntentError('no_copy', `no copy ${occId}`);
  return copy;
}

function needTag(view: LocalView, tagId: string, on: boolean): void {
  if (on && !view.tags.has(tagId)) throw new IntentError('no_tag', `no tag ${tagId}`);
}

// The writes that give a copy `status`: the status, and the filing whenever the kind changes
// (a removed copy's kind is its filing's, so an undo restores it whole) or a filing is asked for.
function statusWrites(view: LocalView, copy: CopyView, status: OccurrenceStatus, collection?: string): FacetWrite[] {
  const writes: FacetWrite[] = [{ key: occFacetKey(copy.occ_id, 'status'), fields: { status } }];
  const was = copy.status ?? (copy.filed === null ? null : parseCollectionRef(copy.filed)!.kind);
  if (collection !== undefined) checkFiling(view, collection, status);
  if (collection !== undefined || was !== status) {
    writes.push({ key: occFacetKey(copy.occ_id, 'collection'), fields: { collection: collection ?? `${status}/default` } });
  }
  return writes;
}

type Stores = WriteTx<('facets' | 'outbox' | 'sync_meta')[]>;

export class UserStore {
  readonly sub: string;
  readonly deviceId: string;
  private readonly db: LocalDb;
  private readonly hlc: Hlc;
  private readonly clock: HlcClock;
  private readonly timeZone?: () => string | undefined;
  private readonly newClientId: () => string;
  private readonly newId: () => string;
  private statusSeen = false;
  // rebase() lowers the in-memory clock at once. Until a Status transaction that
  // carries it commits, its re-mint and exact save stay owed, so an abort cannot drop them.
  private rebaseUnsaved = false;
  /** The user action a withAction view writes for; never set on the store itself. */
  private actionTrace: string | undefined;

  private constructor(db: LocalDb, opts: UserStoreOptions, meta: SyncMeta) {
    this.db = db;
    this.sub = opts.sub;
    this.deviceId = meta.device_id;
    this.clock = opts.clock ?? systemClock;
    this.timeZone = opts.timeZone;
    this.newClientId = opts.newClientId ?? (() => crypto.randomUUID());
    this.newId = opts.newId ?? (() => crypto.randomUUID());
    // Restored so a reload keeps minting above every version already issued.
    this.hlc = new Hlc({ deviceId: meta.device_id, clock: this.clock, state: toHlcState(meta.hlc), offsetMs: meta.offset_ms });
  }

  static async open(db: LocalDb, opts: UserStoreOptions): Promise<UserStore> {
    const deviceId = normaliseDeviceId(opts.deviceId);
    const meta = await runTx(db, ['sync_meta'], async (tx) => {
      const found = await tx.objectStore('sync_meta').get(opts.sub);
      const next: SyncMeta = found
        ? { ...found, device_id: deviceId }
        : { sub: opts.sub, device_id: deviceId, cursor: '', hlc: ZERO_HLC, offset_ms: 0, rejected_past: null };
      await tx.objectStore('sync_meta').put(next);
      return next;
    });
    return new UserStore(db, opts, meta);
  }

  // ---------------------------------------------------------------- writes

  /**
   * This store, writing for one user action: every edit its writes mint carries `trace` as its origin_trace
   * (while diagIdsOn()), whatever group it lands in. A plain store write is an action of its own.
   *
   * The view is Object.create(this): it reads every field of the store through the prototype and owns only
   * actionTrace, so interleaved actions never share a trace through the store. The other side of that: an
   * assignment to `this` made through a view lands on the view, not the store. Only onStatus assigns to
   * `this` today, and no write path calls it; keep it that way, or give such state a home off `this`.
   */
  withAction(trace: string): UserStore {
    const view = Object.create(this) as UserStore;
    view.actionTrace = trace;
    return view;
  }

  /** Write one user-owned facet: the payload's own fields, or null for a tombstone. */
  async writeFacet(facetKey: string, fields: Record<string, unknown> | null): Promise<WriteResult> {
    const [res] = await this.mutate(() => [{ key: facetKey, fields }]);
    return res;
  }

  // ---------------------------------------------------------------- intents
  // Each intent reads the view and writes in one transaction, as one outbox group
  // that one Push batch carries whole. Picks go by occurrence id alone.

  /** A new copy: its head written with its first status, and its filing when one is given. */
  async createCopy(headId: string, status: OccurrenceStatus, opts: { collection?: string } = {}): Promise<string> {
    const occ = this.newId();
    await this.mutate((view) => {
      const writes: FacetWrite[] = [
        { key: occFacetKey(occ, 'head'), fields: { head_id: headId } },
        { key: occFacetKey(occ, 'status'), fields: { status } },
      ];
      if (opts.collection !== undefined) {
        checkFiling(view, opts.collection, status);
        writes.push({ key: occFacetKey(occ, 'collection'), fields: { collection: opts.collection } });
      }
      return writes;
    });
    return occ;
  }

  /**
   * ADD-SEARCH U2: a NEW figure no store lists, with one copy, as ONE group: its label, its links and note
   * when given, then the copy's head and status. Head and copy are minted from the form (labelledFigure.ts),
   * so a re-run of a form writes nothing and every other form is another figure, whatever its name. Anything
   * over the contract's limits, or a name that shows as nothing, is refused before a write (invalid_entry).
   * The links are never fetched.
   */
  async createLabelledFigure(input: LabelledFigureInput): Promise<LabelledFigureResult> {
    const { entry } = checkEntry({ ...input.label, links: input.refs ?? [], ...(input.note !== undefined && { note: input.note }) });
    if (entry === undefined) throw new IntentError('invalid_entry', 'the entry is over a limit or has no name');
    // Minted before the transaction: an IndexedDB transaction closes across a non-IDB await.
    const headId = await entryHeadId(this.sub, input.draftId);
    const occId = await entryCopyId(this.sub, input.draftId);
    let created = false;
    await this.mutate((view) => {
      if (view.copies.some((c) => c.occ_id === occId)) return [];
      created = true;
      // A new head: it has no links or note to merge with.
      const writes: FacetWrite[] = [{ key: ufFacetKey(headId, 'label'), fields: { ...entry.label } }];
      if (entry.links.length > 0) writes.push({ key: ufFacetKey(headId, 'refs'), fields: { links: entry.links } });
      if (entry.note !== undefined) writes.push({ key: ufFacetKey(headId, 'note'), fields: { note: entry.note } });
      writes.push({ key: occFacetKey(occId, 'head'), fields: { head_id: headId } }, { key: occFacetKey(occId, 'status'), fields: { status: input.status } });
      return writes;
    });
    return { headId, occId, created };
  }

  /** Remove a copy (soft: its status is tombstoned; head and filing stay for an undo). The highest of N. */
  async removeCopy(target: CopyTarget): Promise<string | undefined> {
    let picked: string | undefined;
    await this.mutate((view) => {
      const copy = 'occ_id' in target ? shownCopy(view, target.occ_id) : pickCopy(view, target, 'remove');
      picked = copy?.occ_id;
      return copy === undefined ? [] : [{ key: occFacetKey(copy.occ_id, 'status'), fields: null }];
    });
    return picked;
  }

  /** Give a copy a status (an undo of a removal included), with its filing when the kind changes. */
  async setStatus(occId: string, status: OccurrenceStatus, opts: { collection?: string } = {}): Promise<void> {
    await this.mutate((view) => {
      const copy = knownCopy(view, occId);
      if (copy.hidden !== null || copy.head_id === null) throw new IntentError('no_copy', `copy ${occId} is not shown`);
      return statusWrites(view, copy, status, opts.collection);
    });
  }

  /** An ordered copy arrived: status owned and its filing, in one batch. The lowest of N. */
  async markArrived(target: { occ_id: string } | { head_id: string; shown_in?: string }, opts: { collection?: string } = {}): Promise<string | undefined> {
    let picked: string | undefined;
    await this.mutate((view) => {
      let copy: CopyView | undefined;
      if ('occ_id' in target) {
        copy = shownCopy(view, target.occ_id);
        if (copy === undefined) throw new IntentError('no_copy', `no copy ${target.occ_id}`);
        if (copy.status !== 'ordered') throw new IntentError('kind_mismatch', `copy ${target.occ_id} is ${copy.status}, not ordered`);
      } else {
        copy = pickCopy(view, { ...target, kind: 'ordered' }, 'receive');
      }
      picked = copy?.occ_id;
      return copy === undefined ? [] : statusWrites(view, copy, 'owned', opts.collection);
    });
    return picked;
  }

  /** File a shown copy in another collection of its kind. */
  async moveCopy(occId: string, collection: string): Promise<void> {
    await this.mutate((view) => {
      const copy = shownCopy(view, occId);
      if (copy === undefined) throw new IntentError('no_copy', `copy ${occId} is not shown`);
      checkFiling(view, collection, copy.status!);
      return [{ key: occFacetKey(occId, 'collection'), fields: { collection } }];
    });
  }

  /** Bulk 'Move N copies to…': file each shown copy in `collection`, changing its status when the kind differs. */
  async moveCopies(occIds: string[], collection: string): Promise<void> {
    await this.mutate((view) => {
      const kind = parseCollectionRef(collection)?.kind;
      if (kind === undefined) throw new IntentError('no_collection', `no collection ${collection}`);
      checkFiling(view, collection, kind);
      return occIds.flatMap((occId) => {
        const copy = shownCopy(view, occId);
        if (copy === undefined) throw new IntentError('no_copy', `copy ${occId} is not shown`);
        return copy.status === kind ? [{ key: occFacetKey(occId, 'collection'), fields: { collection } }] : statusWrites(view, copy, kind, collection);
      });
    });
  }

  /** 'Mark sold/traded/gifted/…': status former, its filing and the disposal of each shown copy. */
  async markFormer(occIds: string[], disposal: Disposal): Promise<void> {
    await this.mutate((view) =>
      occIds.flatMap((occId) => {
        const copy = shownCopy(view, occId);
        if (copy === undefined) throw new IntentError('no_copy', `copy ${occId} is not shown`);
        return [...statusWrites(view, copy, 'former'), { key: occFacetKey(occId, 'disposal'), fields: { ...disposal } }];
      }),
    );
  }

  /**
   * Dedupe: remove every shown copy of a figure and kind but the lowest (the one PICKS keeps). The
   * figure is its head set (an ER merge's requested_as, sync.proto rule 6), as LocalMeta.heads names it.
   */
  async dedupe(heads: readonly string[], kind: OccurrenceStatus): Promise<string[]> {
    let removed: string[] = [];
    await this.mutate((view) => {
      removed = shownCopies(view, { kind })
        .filter((c) => heads.includes(c.head_id!))
        .slice(1)
        .map((c) => c.occ_id);
      return removed.map((occ) => ({ key: occFacetKey(occ, 'status'), fields: null }));
    });
    return removed;
  }

  /** Point a copy at another figure (a wrong-variant fix, an un-merge) with one write of its head. */
  async repointCopy(occId: string, headId: string): Promise<void> {
    await this.mutate((view) => {
      knownCopy(view, occId);
      return [{ key: occFacetKey(occId, 'head'), fields: { head_id: headId } }];
    });
  }

  /** A new user collection of a kind. */
  async createCollection(kind: CollectionKind, name: string): Promise<string> {
    const id = this.newId();
    await this.writeFacet(collNameKey(kind, id), { name });
    return id;
  }

  /** A new tag. */
  async createTag(name: string): Promise<string> {
    const id = this.newId();
    await this.writeFacet(tagNameKey(id), { name });
    return id;
  }

  /** Tag (or untag) one copy. */
  async tagCopy(occId: string, tagId: string, on = true): Promise<void> {
    await this.mutate((view) => {
      knownCopy(view, occId);
      needTag(view, tagId, on);
      return [{ key: occTagKey(occId, tagId), fields: on ? {} : null }];
    });
  }

  /** Tag (or untag) a figure as a whole, with or without copies. */
  async tagFigure(headId: string, tagId: string, on = true): Promise<void> {
    await this.mutate((view) => {
      needTag(view, tagId, on);
      return [{ key: ufTagKey(headId, tagId), fields: on ? {} : null }];
    });
  }

  /** Tag (or untag) every copy of a figure whose status is `kind`, evaluated when read. */
  async tagFigureKind(headId: string, kind: CollectionKind, tagId: string, on = true): Promise<void> {
    await this.mutate((view) => {
      needTag(view, tagId, on);
      return [{ key: ufKindTagKey(headId, kind, tagId), fields: on ? {} : null }];
    });
  }

  /** The user has seen the 'replaced by another device' notice on this facet. */
  async dismissReplaced(facetKey: string): Promise<void> {
    await runTx(this.db, ['facets'], async (tx) => {
      const rec = await tx.objectStore('facets').get([this.sub, facetKey]);
      if (rec === undefined) return;
      rec.overwritten = null;
      await tx.objectStore('facets').put(rec);
    });
  }

  // The facets, their outbox entries (one group) and the HLC state commit together:
  // a reload never sees one without the others, and a failure (quota, a refused
  // payload or intent included) leaves no edit that looks applied.
  private async mutate(plan: (view: LocalView) => FacetWrite[]): Promise<WriteResult[]> {
    const at = new Date(this.clock.wallMs());
    const tz = deviceTimeZone(this.timeZone);
    return runTx(this.db, ['facets', 'outbox', 'sync_meta'], async (tx) => {
      // Read once this transaction exists: an edit that sees the switch on commits before any clear the off begins.
      const trace = diagIdsOn() ? (this.actionTrace ?? newTraceId()) : undefined;
      const meta = await this.readMeta(tx);
      // A plain write needs no view; an intent reads every row of this user.
      const rows = plan.length === 0 ? [] : await tx.objectStore('facets').getAll(this.subRange());
      const out = await this.writeAll(tx, meta, plan(buildView(rows)), at, tz, trace);
      await this.saveClock(tx, meta);
      return out;
    });
  }

  // One group of writes inside a transaction the caller commits with the clock (mutate, recordPush).
  private async writeAll(tx: Stores, meta: SyncMeta, writes: FacetWrite[], at: Date, tz: string, trace: string | undefined): Promise<WriteResult[]> {
    const out: WriteResult[] = [];
    let group: number | undefined;
    for (const { key, fields } of writes) {
      const parsed = parseUserFacetKey(key);
      if (parsed === undefined) throw new TypeError(`not a user-owned facet key: ${JSON.stringify(key)}`);
      const op = fields === null ? 'delete' : 'upsert';
      const payload = fields === null ? '' : buildPayload(parsed.family, fields, at, tz);
      const rec = await this.facet(tx, key);
      const base = floorOf(rec);
      // The facet floor: the edit lands above every version this device holds for it.
      const version = this.hlc.tick(base);
      const queued = writes.length === 1 && COALESCED.has(parsed.family) ? await this.coalescable(tx, rec) : undefined;
      if (queued !== undefined) {
        // Replaced in place: same id, group and created_at (the hold runs from the first unsent write). The
        // replaced edit never left the device, so its base_version (local only, never sent) stands; basis is
        // this new mint's cursor. A frozen batch is never touched (coalescable).
        const { origin_trace: _old, ...kept } = queued;
        await tx.objectStore('outbox').put({ ...kept, op, payload, edit_version: version, basis: meta.cursor, ...(trace !== undefined && { origin_trace: trace }) });
        rec.value = { version, op, payload };
        rec.overwritten = null;
        forgetClearedList(rec);
        await tx.objectStore('facets').put(indexFacet(rec));
        out.push({ facet_key: key, version, outbox_id: queued.id! });
        continue;
      }
      const entry: OutboxEntry = {
        sub: this.sub,
        facet_key: key,
        op,
        payload,
        edit_version: version,
        base_version: base ?? null,
        basis: meta.cursor,
        state: 'PENDING',
        attempts: 0,
        created_at: at.getTime(),
        ...(trace !== undefined && { origin_trace: trace }),
        ...(group !== undefined && { group }),
      };
      const id = await tx.objectStore('outbox').add(entry);
      if (group === undefined) {
        group = id;
        await tx.objectStore('outbox').put({ ...entry, id, group });
      }
      rec.value = { version, op, payload };
      rec.pending_id = id;
      rec.overwritten = null;
      forgetClearedList(rec);
      await tx.objectStore('facets').put(indexFacet(rec));
      out.push({ facet_key: key, version, outbox_id: id });
    }
    return out;
  }

  /**
   * ADD-SEARCH U2: a created figure's label the server refused for good leaves its copy with no name to show, so
   * each copy its group wrote for that head and still holds live is withdrawn (soft: its status tombstoned, an
   * undoable removal) in the same transaction as the answer. The refusal itself stays a REJECTED edit the user sees.
   */
  private async withdrawUnlabelled(tx: Stores, meta: SyncMeta, entries: OutboxEntry[]): Promise<void> {
    const writes: FacetWrite[] = [];
    for (const label of entries) {
      const key = parseUserFacetKey(label.facet_key);
      if (label.state !== 'REJECTED' || label.remint === 'awaiting' || key?.family !== 'uf/label' || label.group === undefined) continue;
      for (const e of entries) {
        if (e.group !== label.group || e.op !== 'upsert') continue;
        const head = parseUserFacetKey(e.facet_key);
        if (head?.family !== 'occ/head' || (JSON.parse(e.payload) as { head_id: string }).head_id !== key.headId) continue;
        const status = occFacetKey(head.occId, 'status');
        if ((await this.facet(tx, status)).value?.op === 'upsert') writes.push({ key: status, fields: null });
      }
    }
    if (writes.length === 0) return;
    await this.writeAll(tx, meta, writes, new Date(this.clock.wallMs()), deviceTimeZone(this.timeZone), diagIdsOn() ? newTraceId() : undefined);
  }

  /** Apply a Delta page and, when given, its cursor in one transaction. */
  async apply(events: RemoteEvent[], opts: { cursor?: string } = {}): Promise<ApplyReport> {
    return runTx(this.db, ['facets', 'outbox', 'sync_meta'], async (tx) => {
      const meta = await this.readMeta(tx);
      const report: ApplyReport = { applied: 0, dropped: 0, refused: [] };
      for (const event of events) {
        const value = toFacetValue(event);
        if (value === undefined) {
          report.refused.push(event);
          continue;
        }
        this.hlc.observe(value.version);
        const applied = await this.mergeInto(tx, event.facetKey, value);
        if (applied) report.applied += 1;
        else report.dropped += 1;
      }
      if (opts.cursor !== undefined) meta.cursor = opts.cursor;
      await this.saveClock(tx, meta);
      return report;
    });
  }

  /**
   * A replay from an empty cursor (sync.proto rule 7: the recovery for an unreadable cursor): the
   * replica becomes exactly what the replayed events give by LWW over nothing, a facet the replay
   * does not carry holds nothing, and every unanswered edit stays laid over it. One transaction, so
   * nothing in between is ever shown; a replay presents nothing again, so it records no notice.
   */
  async replaceReplica(events: RemoteEvent[], cursor: string): Promise<ApplyReport> {
    return runTx(this.db, ['facets', 'outbox', 'sync_meta'], async (tx) => {
      const meta = await this.readMeta(tx);
      const report: ApplyReport = { applied: 0, dropped: 0, refused: [] };
      const replica = new Map<string, FacetValue>();
      for (const event of events) {
        const value = toFacetValue(event);
        if (value === undefined) {
          report.refused.push(event);
          continue;
        }
        this.hlc.observe(value.version);
        if (isNewer(value, replica.get(event.facetKey) ?? null)) {
          replica.set(event.facetKey, value);
          report.applied += 1;
        } else {
          report.dropped += 1;
        }
      }
      const facets = tx.objectStore('facets');
      for (const rec of await facets.getAll(this.subRange())) {
        rec.known = replica.get(rec.facet_key) ?? null;
        replica.delete(rec.facet_key);
        if (rec.pending_id === null) rec.value = rec.known;
        await facets.put(indexFacet(rec));
      }
      for (const [facetKey, value] of replica) {
        await facets.put(indexFacet({ ...emptyFacet(this.sub, facetKey), known: value, value }));
      }
      meta.cursor = cursor;
      // B2: a replay owed for erased recents is this one.
      delete meta.replay_owed;
      await this.saveClock(tx, meta);
      return report;
    });
  }

  // ---------------------------------------------------------------- outbox

  /** The user has seen these REJECTED edits: they stay in the outbox, marked dismissed. */
  async dismissRejected(ids: number[]): Promise<void> {
    await runTx(this.db, ['outbox'], async (tx) => {
      const outbox = tx.objectStore('outbox');
      for (const id of ids) {
        const entry = await outbox.get(id);
        if (entry?.sub !== this.sub || entry.state !== 'REJECTED') continue;
        entry.dismissed = true;
        await outbox.put(entry);
      }
    });
  }

  // An unanswered frozen batch always comes back first, same client_id and events.
  // A new batch waits for the session's first Status and for the fresh Status
  // owed after a REJECTED. While the Diagnostic ids switch is off, no batch, new or
  // retried, carries an id, though no clear ran (it failed, or the app closed first):
  // the rows lose theirs for good. A retry without them is still the same batch (C3).
  // A held preference (PREF_HOLD_MS) waits unless `flush` (page hide) or another queued edit is due: then the
  // batch carries it too. A frozen batch goes whatever the hold.
  async nextBatch(max = 100, opts: { flush?: boolean } = {}): Promise<NextBatch> {
    const now = this.clock.wallMs();
    return runTx(this.db, ['outbox', 'sync_meta'], async (tx) => {
      const outbox = tx.objectStore('outbox');
      const flying = await outbox.index('by_sub_state').get(this.stateRange('IN_FLIGHT'));
      if (flying) {
        const entries = await outbox.index('by_sub_client').getAll(this.clientRange(flying.client_id!));
        const idsOn = diagIdsOn();
        for (const e of entries) {
          e.attempts += 1;
          if (!idsOn) delete e.origin_trace;
          await outbox.put(e);
        }
        return { kind: 'send', batch: this.toBatch(flying.client_id!, entries, true) };
      }
      const queued = await outbox.index('by_sub_state').getAll(this.stateRange('PENDING'));
      if (queued.length === 0) return { kind: 'empty' };
      if (opts.flush !== true && queued.every((e) => isHeld(e, now))) {
        return { kind: 'held', until: Math.min(...queued.map((e) => e.created_at + PREF_HOLD_MS)) };
      }
      const meta = (await tx.objectStore('sync_meta').get(this.sub))!;
      if (!this.statusSeen || meta.rejected_past !== null) return { kind: 'status_required' };
      const pending = queued.slice(0, batchEnd(queued, max));
      const clientId = this.newClientId();
      const idsOn = diagIdsOn();
      for (const [i, e] of pending.entries()) {
        Object.assign(e, { state: 'IN_FLIGHT', client_id: clientId, batch_pos: i, attempts: e.attempts + 1 });
        if (!idsOn) delete e.origin_trace;
        await outbox.put(e);
      }
      return { kind: 'send', batch: this.toBatch(clientId, pending, false) };
    });
  }

  // Adopt each result's current whole (sync.proto PushResult): over the edit it
  // answers while the facet still holds that edit, else only when newer. A
  // REJECTED owes a fresh Status; an answered batch is never answered twice.
  async recordPush(clientId: string, response: Pick<PushResponse, 'results'>): Promise<OutboxEntry[]> {
    return runTx(this.db, ['facets', 'outbox', 'sync_meta'], async (tx) => {
      const entries = await tx.objectStore('outbox').index('by_sub_client').getAll(this.clientRange(clientId));
      if (entries.length === 0) throw new PushAnswerError(`unknown batch: ${clientId}`);
      if (entries[0].state !== 'IN_FLIGHT') return entries;
      const { results } = response;
      if (results.length !== entries.length) {
        throw new PushAnswerError(`batch ${clientId} has ${entries.length} events but ${results.length} results`);
      }
      const currents = results.map((r, i) => {
        if (r.facetKey !== entries[i].facet_key) {
          throw new PushAnswerError(`result ${i} facet_key ${r.facetKey} does not echo ${entries[i].facet_key}`);
        }
        if (r.current === undefined) return null;
        const value = toFacetValue(r.current);
        if (value === undefined) throw new PushAnswerError(`result ${i} carries an unreadable current`);
        return value;
      });
      const meta = await this.readMeta(tx);
      for (const [i, entry] of entries.entries()) {
        await this.answer(tx, meta, entry, results[i], currents[i]);
      }
      await this.withdrawUnlabelled(tx, meta, entries);
      await this.saveClock(tx, meta);
      return entries;
    });
  }

  // Anchor the clock; rebase on the session's first Status or when a REJECTED edit
  // lies past the sample; then re-mint every unpushed edit past the new present
  // and any REJECTED version_future edit (sync.proto rule 5).
  async onStatus(status: Pick<StatusResponse, 'cursor' | 'serverNowIso' | 'pendingReview'>, rttMs: number): Promise<StatusReport> {
    this.hlc.measure(status.serverNowIso, rttMs);
    const report = await runTx(this.db, ['facets', 'outbox', 'sync_meta'], async (tx) => {
      const meta = await this.readMeta(tx);
      const rejectedPast = meta.rejected_past !== null && compareVersion(meta.rejected_past, status.serverNowIso) > 0;
      this.rebaseUnsaved = ((!this.statusSeen || rejectedPast) && this.hlc.rebase()) || this.rebaseUnsaved;
      const rebased = this.rebaseUnsaved;
      const reminted = await this.remint(tx, rebased);
      Object.assign(meta, {
        rejected_past: null,
        server_cursor: status.cursor,
        pending_review: Number(status.pendingReview),
        status_at: this.clock.wallMs(),
      });
      await this.saveClock(tx, meta, rebased);
      return { rebased, reminted };
    });
    this.rebaseUnsaved = false;
    this.statusSeen = true;
    return report;
  }

  // ---------------------------------------------------------------- reads

  getFacet(facetKey: string): Promise<FacetRecord | undefined> {
    return readTx(this.db, ['facets'], (tx) => tx.objectStore('facets').get([this.sub, facetKey]));
  }

  listFacets(): Promise<FacetRecord[]> {
    return readTx(this.db, ['facets'], (tx) => tx.objectStore('facets').getAll(this.subRange()));
  }

  /** The derived view (occurrences, collections, tags, library) over what the UI shows. */
  async getView(): Promise<LocalView> {
    return buildView(await this.listFacets());
  }

  /** Whether a held preference edit (pref/recents, pref/case) is queued, whatever its age: a page hide flushes it. */
  async holdsHeld(): Promise<boolean> {
    const queued = await readTx(this.db, ['outbox'], (tx) => tx.objectStore('outbox').index('by_sub_state').getAll(this.stateRange('PENDING')));
    return queued.some((e) => HELD_KEYS.has(e.facet_key));
  }

  listOutbox(): Promise<OutboxEntry[]> {
    return readTx(this.db, ['outbox'], (tx) => tx.objectStore('outbox').index('by_sub').getAll(this.subRange()));
  }

  async getMeta(): Promise<SyncMeta> {
    return (await readTx(this.db, ['sync_meta'], (tx) => tx.objectStore('sync_meta').get(this.sub)))!;
  }

  /**
   * Keep cards the catalogue answered. `askedAt`: the wall-clock ms the question was asked; a card putCorrectedCard kept since
   * then stays. Left out (a card of any age, as one picked from a search), it replaces no card putCorrectedCard ever kept.
   */
  putProducts(cards: ProductCard[], askedAt = -Infinity): Promise<void> {
    return this.putCards(cards, askedAt, false);
  }

  /**
   * Keep the card of one product that was asked for alone (after a corrected height). Its requested_as names only the id asked for,
   * so it takes over every name of the cards kept until now that share one with it, or a copy kept under another of the product's
   * ids would lose its card. A card it takes over under another head (the product was merged away since) goes. `askedAt` as in
   * putProducts; left out, the card is the answer to the change itself and is kept whatever stands.
   */
  putCorrectedCard(card: ProductCard, askedAt = Infinity): Promise<void> {
    return this.putCards([card], askedAt, true);
  }

  private async putCards(answered: ProductCard[], askedAt: number, takeOver: boolean): Promise<void> {
    const fetchedAt = this.clock.wallMs();
    await runTx(this.db, ['products', 'sync_meta'], async (tx) => {
      const meta = (await tx.objectStore('sync_meta').get(this.sub))!;
      const resolved = new Set<string>();
      const namesOf = (c: ProductCard): string[] => [c.headId, ...c.requestedAs.flatMap((r) => (r.ref.case === 'headId' ? [r.ref.value] : []))];
      const late = (name: string) => name in (meta.corrected ?? {}) && askedAt <= meta.corrected![name]!;
      const given = answered.filter((c) => !namesOf(c).some(late));
      let cards = given;
      if (takeOver) {
        const kept = await tx.objectStore('products').getAll(this.subRange());
        cards = [];
        for (const card of given) {
          const mine = new Set(namesOf(card));
          const requestedAs = [...card.requestedAs];
          for (const old of kept) {
            if (![old.head_id, ...namesOf(old.card)].some((n) => mine.has(n))) continue;
            for (const r of old.card.requestedAs) if (!requestedAs.some((have) => have.ref.case === r.ref.case && have.ref.value === r.ref.value)) requestedAs.push(r);
            if (old.head_id !== card.headId) await tx.objectStore('products').delete([this.sub, old.head_id]);
          }
          cards.push({ ...card, requestedAs });
        }
      }
      for (const card of cards) {
        const stamps = CARD_TEXTS.map((f) => card[f]?.asOf ?? '').filter(Boolean).sort();
        await tx.objectStore('products').put({ sub: this.sub, head_id: card.headId, card, card_schema: CARD_SCHEMA_VERSION, as_of: stamps.at(-1) ?? null, fetched_at: fetchedAt });
        for (const n of namesOf(card)) resolved.add(n);
      }
      // A head a card now answers for is no longer one the catalogue does not know.
      const held = meta.unresolved;
      const known = held !== undefined && [...resolved].some((h) => h in held);
      if (known) meta.unresolved = Object.fromEntries(Object.entries(held).filter(([h]) => !resolved.has(h)));
      if (takeOver) meta.corrected = { ...meta.corrected, ...Object.fromEntries([...resolved].map((h) => [h, Math.min(askedAt, fetchedAt)])) };
      if (known || takeOver) await tx.objectStore('sync_meta').put(meta);
    });
  }

  /**
   * Remember that the catalogue answered `heads` unresolved, now, and forget every remembered head not in `keep` (a head no
   * copy or figure fact names any more). Nothing is written when the memory would not change.
   */
  async rememberUnresolved(heads: readonly string[], keep: ReadonlySet<string>): Promise<void> {
    const at = this.clock.wallMs();
    await runTx(this.db, ['sync_meta'], async (tx) => {
      const meta = (await tx.objectStore('sync_meta').get(this.sub))!;
      const held = meta.unresolved ?? {};
      const next: Record<string, number> = Object.fromEntries(Object.entries(held).filter(([h]) => keep.has(h)));
      for (const h of heads) next[h] = at;
      const same = Object.keys(next).length === Object.keys(held).length && Object.entries(next).every(([h, v]) => held[h] === v);
      if (same) return;
      meta.unresolved = next;
      await tx.objectStore('sync_meta').put(meta);
    });
  }

  getProduct(headId: string): Promise<ProductRecord | undefined> {
    return readTx(this.db, ['products'], (tx) => tx.objectStore('products').get([this.sub, headId]));
  }

  listProducts(): Promise<ProductRecord[]> {
    return readTx(this.db, ['products'], (tx) => tx.objectStore('products').getAll(this.subRange()));
  }

  // ---------------------------------------------------------------- the one-time push (SC-MOBILE-PREFS PR-4)

  /**
   * Queue what the device kept (`legacy`) for this account, once, in ONE transaction with the check of what the account
   * holds and the record that it was queued (A6, F4): a second tab or a run after a crash finds it queued and does nothing.
   * Nothing is queued, and nothing recorded, while a replay is owed (F7): the replica is not the account's yet.
   * - Owner rule: the theme and the look go to the first account the device pushes for (D2, the `auth` claim, recorded
   *   here whatever goes); the recent searches only to the account the device's images belong to (SHOWC-U6a); the picks
   *   are this account's own record.
   * - Only keys with no event at all here, live or tombstoned; a pick only for a figure no head of whose card holds one,
   *   written under the card's head.
   * - Minted at the floor (LEGACY_FLOOR), each its own group, never held: the push batches them 100 at a time.
   * - A value the contract would refuse is dropped alone.
   * Answers how many rows it queued, or undefined when it queued nothing because it ran before or a replay is owed.
   */
  async enqueueLegacy(legacy: LegacyValues): Promise<{ queued: number } | undefined> {
    const at = new Date(this.clock.wallMs());
    const tz = deviceTimeZone(this.timeZone);
    const floor = `${LEGACY_FLOOR}#0000000000#${this.deviceId}`;
    return runTx(this.db, ['facets', 'outbox', 'sync_meta', 'products', 'auth'], async (wide) => {
      const tx = wide as unknown as Stores;
      const meta = await this.readMeta(tx);
      if (meta.legacy_push !== undefined || meta.replay_owed === true) return undefined;
      const auth = wide.objectStore('auth');
      const owner = (await auth.get(IMAGES_OWNER_KEY)) as { sub?: string | null } | undefined;
      const claim = (await auth.get(LEGACY_PREFS_CLAIM_KEY)) as { sub?: string } | undefined;
      if (claim === undefined) await auth.put({ sub: this.sub }, LEGACY_PREFS_CLAIM_KEY);
      const first = claim === undefined || claim.sub === this.sub;
      const recents = owner?.sub === this.sub;
      const writes: [string, Record<string, unknown>][] = [];
      if (first && legacy.theme !== undefined) writes.push(['pref/theme', legacy.theme]);
      if (first && legacy.look !== undefined) writes.push(['pref/case', legacy.look]);
      if (recents && legacy.recents !== undefined) writes.push(['pref/recents', legacy.recents]);
      if (legacy.picks.size > 0) {
        const rows = (await tx.objectStore('facets').getAll(this.subRange())).filter((f) => f.family === 'photo/pick');
        const decided = decidePicks(await wide.objectStore('products').getAll(this.subRange()), rows);
        const byFigure = new Map<string, string>();
        for (const [head, id] of legacy.picks) {
          if (decided.covered.has(head)) continue;
          const figure = decided.displayOf(head);
          // the newest of two kept picks under one card: the record lists them oldest first
          byFigure.delete(figure);
          byFigure.set(figure, id);
        }
        for (const [figure, id] of byFigure) writes.push([`photo/${figure}/pick`, { derivative_id: id }]);
      }
      const outbox = tx.objectStore('outbox');
      const ids: number[] = [];
      for (const [key, fields] of writes) {
        const parsed = parseUserFacetKey(key);
        if (parsed === undefined) continue;
        let payload: string;
        try {
          payload = buildPayload(parsed.family, fields, at, tz);
        } catch {
          continue; // a value the contract refuses goes nowhere
        }
        const rec = await this.facet(tx, key);
        if (rec.value !== null || rec.known !== null) continue;
        const entry: OutboxEntry = {
          sub: this.sub,
          facet_key: key,
          op: 'upsert',
          payload,
          edit_version: floor,
          base_version: null,
          basis: meta.cursor,
          state: 'PENDING',
          attempts: 0,
          // never held (PREF_HOLD_MS): it waited long enough
          created_at: 0,
        };
        const id = await outbox.add(entry);
        await outbox.put({ ...entry, id, group: id });
        rec.value = { version: floor, op: 'upsert', payload };
        rec.pending_id = id;
        rec.overwritten = null;
        await tx.objectStore('facets').put(indexFacet(rec));
        ids.push(id);
      }
      await tx.objectStore('sync_meta').put({ ...meta, legacy_push: { ids, recents } });
      return { queued: ids.length };
    });
  }

  /**
   * The one-time push reached the account: every row it queued was answered APPLIED, STALE or DUPLICATE (a row an edit
   * replaced in place counts as that edit). A REJECTED row never reached it (S1): the device keeps what it carried. Answers
   * whether the kept recents were this account's; undefined while it is not answered, never queued, rejected, or done.
   */
  async legacyAnswered(): Promise<{ recents: boolean } | undefined> {
    const pushed = (await this.getMeta()).legacy_push;
    if (pushed === undefined || pushed.done === true) return undefined;
    const rows = await readTx(this.db, ['outbox'], (tx) => Promise.all(pushed.ids.map((id) => tx.objectStore('outbox').get(id))));
    return rows.some((e) => e !== undefined && e.sub === this.sub && KEEP_STATES.has(e.state)) ? undefined : { recents: pushed.recents };
  }

  /** The device's records the one-time push carried are gone: it is done. */
  async markLegacyDone(): Promise<void> {
    await runTx(this.db, ['sync_meta'], async (tx) => {
      const meta = (await tx.objectStore('sync_meta').get(this.sub))!;
      if (meta.legacy_push !== undefined) await tx.objectStore('sync_meta').put({ ...meta, legacy_push: { ...meta.legacy_push, done: true } });
    });
  }

  // Refuses while any edit is unsynced: this device holds its only copy. The auth
  // rows and legacy_pending are not per-sub and stay; this store is spent after.
  async removeLocalData(): Promise<void> {
    await runTx(this.db, ['facets', 'outbox', 'products', 'sync_meta', 'device_key'], async (tx) => {
      // D1: an unsent recents edit goes with the account's searches; it is no reason to refuse. A refusal aborts this too.
      await eraseRecents(tx, this.sub);
      const outbox = tx.objectStore('outbox');
      const index = outbox.index('by_sub_state');
      const awaiting = (await index.getAll(this.stateRange('REJECTED'))).filter((e) => e.remint === 'awaiting');
      const unsynced =
        (await index.count(this.stateRange('PENDING'))) + (await index.count(this.stateRange('IN_FLIGHT'))) + awaiting.length;
      if (unsynced > 0) throw new UnsyncedEditsError(unsynced);
      for (const id of await outbox.index('by_sub').getAllKeys(this.subRange())) await outbox.delete(id);
      await tx.objectStore('facets').delete(this.subRange());
      await tx.objectStore('products').delete(this.subRange());
      await tx.objectStore('sync_meta').delete(this.sub);
      await tx.objectStore('device_key').delete(this.sub);
    });
  }

  // ---------------------------------------------------------------- internals

  private subRange(): IDBKeyRange {
    return IDBKeyRange.bound([this.sub], [this.sub, []]);
  }

  private stateRange(state: OutboxState): IDBKeyRange {
    return IDBKeyRange.bound([this.sub, state], [this.sub, state, []]);
  }

  private clientRange(clientId: string): IDBKeyRange {
    return IDBKeyRange.bound([this.sub, clientId], [this.sub, clientId, []]);
  }

  private async readMeta(tx: WriteTx<('sync_meta' | 'facets' | 'outbox')[]>): Promise<SyncMeta> {
    return (await tx.objectStore('sync_meta').get(this.sub))!;
  }

  // Persist the clock with the write it served. A rebase lowers it on purpose;
  // otherwise never below what another tab of this user already stored.
  private async saveClock(tx: WriteTx<('sync_meta' | 'facets' | 'outbox')[]>, meta: SyncMeta, exact = false): Promise<void> {
    const now = toHlcRecord(this.hlc.snapshot());
    meta.hlc = exact ? now : maxHlc(meta.hlc, now);
    meta.offset_ms = this.hlc.offsetMs;
    await tx.objectStore('sync_meta').put(meta);
  }

  /**
   * The facet's unanswered edit when a new write may replace it in place: still PENDING (never IN_FLIGHT: a frozen
   * batch replays byte for byte) and alone in its group (one intent's writes travel together).
   */
  private async coalescable(tx: Stores, rec: FacetRecord): Promise<OutboxEntry | undefined> {
    if (rec.pending_id === null) return undefined;
    const outbox = tx.objectStore('outbox');
    const row = await outbox.get(rec.pending_id);
    if (row?.sub !== this.sub || row.state !== 'PENDING' || row.facet_key !== rec.facet_key || (row.group ?? row.id) !== row.id) return undefined;
    const pending = await outbox.index('by_sub_state').getAll(this.stateRange('PENDING'));
    return pending.some((e) => e.group === row.id && e.id !== row.id) ? undefined : row;
  }

  private async facet(tx: Stores, facetKey: string): Promise<FacetRecord> {
    return (await tx.objectStore('facets').get([this.sub, facetKey])) ?? emptyFacet(this.sub, facetKey);
  }

  // A newer remote value goes to the replica; an unanswered edit on the facet stays
  // shown and is still pushed, for the server to decide (sync.proto rule 6).
  private async mergeInto(tx: Stores, facetKey: string, value: FacetValue): Promise<boolean> {
    const rec = await this.facet(tx, facetKey);
    const applied = mergeRemote(rec, value, this.deviceId);
    await tx.objectStore('facets').put(rec);
    return applied;
  }

  private async answer(tx: Stores, meta: SyncMeta, entry: OutboxEntry, result: PushResult, current: FacetValue | null): Promise<void> {
    const rec = await this.facet(tx, entry.facet_key);
    const state = STATE_FOR[result.outcome] ?? 'REJECTED';
    const holds = rec.value?.version === entry.edit_version;
    if (current) this.hlc.observe(current.version);
    if (holds) {
      // The answered edit leaves the overlay: the display is the replica, `current` folded in.
      if (current && isNewer(current, rec.known)) rec.known = current;
      rec.pending_id = null;
      // A REVIEW or REJECTED edit was not lost to another device: no notice.
      if (state === 'APPLIED' || state === 'STALE') {
        show(rec, rec.known, this.deviceId);
      } else {
        rec.value = rec.known;
        indexFacet(rec);
      }
      await tx.objectStore('facets').put(rec);
    } else if (current) {
      await this.mergeInto(tx, entry.facet_key, current);
    }

    entry.state = state;
    entry.outcome = PushOutcome[result.outcome] ?? `UNKNOWN_${result.outcome}`;
    if (result.reason) entry.reason = result.reason;
    if (state === 'REJECTED') {
      if (STATE_FOR[result.outcome] === undefined) entry.reason = 'unknown_outcome';
      if (meta.rejected_past === null || compareVersion(entry.edit_version, meta.rejected_past) > 0) {
        meta.rejected_past = entry.edit_version;
      }
      if (holds && result.reason.split(':')[0].trim() === 'version_future') {
        entry.remint = 'awaiting';
        entry.adopted_version = current?.version ?? null;
      }
    }
    // Answered, the change has synced and its id is done: it goes with the answer, whatever the outcome.
    // Only an edit the next Status re-mints keeps it, to hand it to the new row (remint below).
    if (entry.remint !== 'awaiting') delete entry.origin_trace;
    // B1: the server keeps only the latest list; an answered recents row keeps none (an awaited re-mint needs it once more).
    if (entry.remint !== 'awaiting') forgetList(entry);
    await tx.objectStore('outbox').put(entry);
  }

  // `chain` keeps each facet's latest unanswered version so later edits stay above
  // it. Edits chained on an unanswered push go last: their ticks lift the clock to
  // that push's version, which must not carry the other re-mints past the bound.
  private async remint(tx: Stores, rebased: boolean): Promise<number> {
    const outbox = tx.objectStore('outbox');
    const index = outbox.index('by_sub_state');
    const rejected = (await index.getAll(this.stateRange('REJECTED'))).filter((e) => e.remint === 'awaiting');
    if (rejected.length === 0 && !rebased) return 0;
    const flying = await index.getAll(this.stateRange('IN_FLIGHT'));
    const pending = await index.getAll(this.stateRange('PENDING'));
    const present = toHlcRecord(this.hlc.snapshot());
    const chain = new Map(flying.map((e) => [e.facet_key, e.edit_version]));
    const chainedLast = (e: OutboxEntry) => (chain.has(e.facet_key) ? 1 : 0);
    const order = [...rejected, ...pending].sort((a, b) => chainedLast(a) - chainedLast(b) || a.id! - b.id!);
    // A re-minted intent stays one group (a kind change keeps its filing in its batch): each
    // original group maps to the id of its first re-mint.
    const regrouped = new Map<number, number>();
    let count = 0;
    for (const e of order) {
      const rec = await this.facet(tx, e.facet_key);
      const base = chain.get(e.facet_key) ?? rec.known?.version;
      if (e.state === 'REJECTED') {
        // Re-made only while it is still the facet's latest intent over the adopted current.
        if (rec.pending_id !== null || (rec.value?.version ?? null) !== e.adopted_version) {
          e.remint = 'skipped';
        } else {
          const version = this.hlc.tick(base);
          const origin = e.group ?? e.id!;
          const group = regrouped.get(origin);
          const entry: OutboxEntry = {
            sub: this.sub,
            facet_key: e.facet_key,
            op: e.op,
            payload: e.payload,
            edit_version: version,
            base_version: base ?? null,
            // The basis the edit was made on, whatever was pulled since.
            basis: e.basis,
            state: 'PENDING',
            attempts: 0,
            created_at: this.clock.wallMs(),
            // The action that made it, as the basis: carried forward, never minted anew, and only while on.
            ...(e.origin_trace !== undefined && diagIdsOn() && { origin_trace: e.origin_trace }),
            ...(group !== undefined && { group }),
          };
          const id = await outbox.add(entry);
          if (group === undefined) {
            regrouped.set(origin, id);
            await outbox.put({ ...entry, id, group: id });
          }
          rec.value = { version, op: e.op, payload: e.payload };
          rec.pending_id = id;
          await tx.objectStore('facets').put(rec);
          Object.assign(e, { remint: 'done', reminted_as: id });
          chain.set(e.facet_key, version);
          count += 1;
        }
        // Re-minted (the new row carries it) or skipped, the answered edit keeps no id, and no recents list.
        delete e.origin_trace;
        forgetList(e);
        await outbox.put(e);
        continue;
      }
      // Each edit was minted above its predecessor, so a successor of a past edit is past too.
      if (rebased && isPast(e.edit_version, present)) {
        const version = this.hlc.tick(base);
        if (rec.value?.version === e.edit_version) {
          rec.value = { ...rec.value, version };
          await tx.objectStore('facets').put(rec);
        }
        Object.assign(e, { edit_version: version, base_version: base ?? null });
        await outbox.put(e);
        count += 1;
      }
      chain.set(e.facet_key, e.edit_version);
    }
    return count;
  }

  private toBatch(clientId: string, entries: OutboxEntry[], retry: boolean): Batch {
    const events = entries.map((e) =>
      create(SyncEventSchema, {
        facetKey: e.facet_key,
        version: e.edit_version,
        op: e.op === 'upsert' ? SyncOp.UPSERT : SyncOp.DELETE,
        payload: e.payload,
        basis: e.basis,
        ...(e.origin_trace !== undefined && { originTrace: e.origin_trace }),
      }),
    );
    return { clientId, request: create(PushRequestSchema, { clientId, events }), entryIds: entries.map((e) => e.id!), retry };
  }
}

/**
 * B1: the user cleared the recents: the replica's list goes at once too, not when the clear is answered. Its version stays,
 * so the facet floor and LWW are as they were; a clear the server refuses then shows the default, never the old list.
 */
function forgetClearedList(rec: FacetRecord): void {
  if (rec.facet_key === RECENTS_KEY && rec.value?.op === 'delete' && rec.known?.op === 'upsert') {
    rec.known = { version: rec.known.version, op: 'delete', payload: '' };
  }
}

/** An answered pref/recents row keeps no search terms: its payload goes (the replica holds the account's latest). */
function forgetList(entry: OutboxEntry): void {
  if (entry.facet_key === RECENTS_KEY) entry.payload = '';
}

// How many queued entries the next batch takes: up to `max`, never splitting a group. A
// group the limit would cut goes to the next batch, or whole and alone when it is first.
function batchEnd(queued: OutboxEntry[], max: number): number {
  let end = Math.min(max, queued.length);
  const group = queued[end]?.group;
  if (group === undefined) return end;
  while (end > 0 && queued[end - 1].group === group) end -= 1;
  if (end > 0) return end;
  while (end < queued.length && queued[end].group === group) end += 1;
  return end;
}
