// The screens' read model (WK-15): the signed-in user's facets and product cards, as the fc-shared
// Figure shape the pages already bind to. One item per figure and kind (the Owned, Ordered, Wished
// and No longer owned tabs), its shown copies stacked xN, product facts from the ProductCard. No
// image of any kind is ever put on an item (MG-2): no imageUrl, no displayMeta. A derivative is the
// detail screen's to ask GetProductImages for.
//
// ER merges (sync.proto rule 6): a card groups the copies whose head is any of its requested_as and
// sums them; each uf field shows the live facet with the higher version among those heads (the lower
// head_id on a tie), and new writes go to that facet's head, or to the card's head when none holds it.
import type { CollectionStatus, Figure } from '@figurecollecting/fc-shared';
import { compareVersion, type OccurrenceStatus, type ProductKind } from '@figurecollecting/fc-api-contract';
import type { FacetRecord, ProductRecord } from '../storage/records';
import { buildView, effectiveTags, shownCopies, type CopyView, type LocalView } from '../sync/occurrences';
import { readPayload } from '../sync/payload';
import { cardName } from './cardName';
import { isPlaceholderHead, placeholderMfcId } from './placeholder';
import { readHeadline, type Headline } from '../prices/headline';

export type ItemSync = 'known' | 'pending' | 'offline-stale';
export type UfField = 'score' | 'note' | 'wishability';

export interface UfValue<T> {
  value: T;
  /** The head the shown facet sits under. */
  head: string;
  version: string;
  editedAt: string | null;
}

/** What a figure the catalogue has no product for is shown as (uf/{head}/label, 0.6.0). */
export interface FigureLabel {
  name: string;
  maker?: string;
  series?: string;
  scale?: string;
  edition?: string;
}

export interface LocalMeta {
  /** The figure as displayed: its card's head, or the copies' head before a card arrives. */
  headId: string;
  /** Every head the item answers for: requested_as, its copies' heads and its uf facets' heads. */
  heads: string[];
  /** The tab: the copies' status. figureOf's detail takes the first kind it holds. */
  kind: OccurrenceStatus;
  /** Shown copies, by occurrence id. */
  copies: CopyView[];
  sync: ItemSync;
  /**
   * How current the item is, for the offline-stale badge: when this device last heard from the
   * server (sync_meta), else the card's facts' as_of; null with neither.
   */
  asOf: string | null;
  /** The card's newest as_of: how current its product facts are. */
  factsAsOf: string | null;
  hasCard: boolean;
  /**
   * What the card says the product is (FIGURES-ONLY-1: figure, goods or media); absent when it states none, which the
   * case reads as a figure. Not Figure.category: the Category=Prepainted default chip filters on that one.
   */
  productKind?: ProductKind;
  /** The card's height is one a person entered (ProductCard.height_corrected): the case draws exactly it (correctedHeightMm). */
  heightCorrected?: true;
  /**
   * HL-APP: the card's lowest price, catalogue data; absent when the card has none or a malformed one. It may be past its
   * freshUntil: a screen takes it through usePricesShown or shownHeadline (src/hooks/usePriceClock.ts).
   */
  price?: Headline;
  character: string | null;
  series: string | null;
  gtin14s: string[];
  uf: { score?: UfValue<number>; note?: UfValue<string>; wishability?: UfValue<number> };
  /** The figure's label, shown only while it has no card: a card always wins, and the label is kept, hidden. */
  label?: FigureLabel;
  /** IMPORT-FILL U6a: an imported MFC row the catalogue has no card for yet (a placeholder head), being looked up. */
  queued?: true;
  /** Where a new write of each uf field goes. */
  ufTarget: Record<UfField, string>;
}

export interface LocalFigure extends Figure {
  local: LocalMeta;
}

export interface FigureInputs {
  sub: string;
  facets: readonly FacetRecord[];
  products: readonly ProductRecord[];
  /** The server is out of reach (or sync is held): settled items are offline-stale. */
  stale: boolean;
  /** Wall-clock ms of this device's last Status from the server (sync_meta.status_at). */
  syncedAt?: number | null;
}

const KINDS: readonly OccurrenceStatus[] = ['owned', 'ordered', 'wished', 'former'];
const UF_FIELDS: readonly UfField[] = ['score', 'note', 'wishability'];
const COLLECTION_STATUSES = new Set<string>(['owned', 'ordered', 'wished']);

/** A GTIN-14 with a leading zero is a JAN/EAN-13; anything else is shown as it is. */
export function jan13(gtin14: string): string {
  return /^0\d{13}$/.test(gtin14) ? gtin14.slice(1) : gtin14;
}

const time = (iso: string): number => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? -Infinity : t;
};

interface Model {
  view: LocalView;
  display: (head: string) => string;
  product: (display: string) => ProductRecord | undefined;
  heads: Map<string, Set<string>>;
  pendingOcc: Set<string>;
  pendingHead: Set<string>;
  uf: Map<string, LocalMeta['uf']>;
  labels: Map<string, FigureLabel>;
  statusAt: Map<string, string>;
  stale: boolean;
  syncedAt: string | null;
  sub: string;
}

function model(input: FigureInputs, built?: LocalView): Model {
  const byId = new Map<string, ProductRecord>();
  for (const p of input.products) {
    byId.set(p.head_id, p);
    for (const r of p.card.requestedAs) if (r.ref.case === 'headId') byId.set(r.ref.value, p);
  }
  const display = (head: string): string => byId.get(head)?.card.headId ?? head;
  const heads = new Map<string, Set<string>>();
  const addHead = (head: string): void => {
    const d = display(head);
    heads.set(d, (heads.get(d) ?? new Set([d])).add(head));
  };
  for (const p of input.products) {
    for (const r of p.card.requestedAs) if (r.ref.case === 'headId') addHead(r.ref.value);
    addHead(p.head_id);
  }

  const pendingOcc = new Set<string>();
  const pendingHead = new Set<string>();
  const uf = new Map<string, LocalMeta['uf']>();
  const labels = new Map<string, FigureLabel>();
  const statusAt = new Map<string, string>();
  for (const rec of input.facets) {
    if (rec.occ_id !== undefined) {
      if (rec.pending_id !== null) pendingOcc.add(rec.occ_id);
      if (rec.family === 'occ/status' && rec.value?.op === 'upsert') {
        const at = readPayload('occ/status', rec.value.payload)?.edited_at;
        if (typeof at === 'string') statusAt.set(rec.occ_id, at);
      }
      continue;
    }
    if (rec.head_id === undefined || rec.family?.startsWith('uf/') !== true) continue;
    addHead(rec.head_id);
    const d = display(rec.head_id);
    if (rec.pending_id !== null) pendingHead.add(d);
    if (rec.family === 'uf/label') {
      // One facet per head, and a label only shows while the head has no card (so no merged heads): nothing to order.
      const label = rec.value?.op === 'upsert' ? readPayload('uf/label', rec.value.payload) : undefined;
      if (label !== undefined) labels.set(d, label as unknown as FigureLabel);
      continue;
    }
    const field = rec.family.slice(3) as UfField;
    if (!UF_FIELDS.includes(field) || rec.value?.op !== 'upsert') continue;
    const payload = readPayload(rec.family, rec.value.payload);
    if (payload === undefined) continue;
    const next: UfValue<never> = {
      value: payload[field] as never,
      head: rec.head_id,
      version: rec.value.version,
      editedAt: typeof payload['edited_at'] === 'string' ? payload['edited_at'] : null,
    };
    const shown = uf.get(d) ?? {};
    const held = shown[field];
    const order = held === undefined ? 1 : compareVersion(next.version, held.version);
    if (order > 0 || (order === 0 && next.head < held!.head)) shown[field] = next;
    uf.set(d, shown);
  }

  const view = built ?? buildView(input.facets as FacetRecord[]);
  for (const c of view.copies) if (c.head_id !== null) addHead(c.head_id);
  const syncedAt = input.syncedAt === undefined || input.syncedAt === null ? null : new Date(input.syncedAt).toISOString();
  return { view, display, product: (d) => byId.get(d), heads, pendingOcc, pendingHead, uf, labels, statusAt, stale: input.stale, syncedAt, sub: input.sub };
}

/** The name a label shows: its title, with its edition in parentheses when it has one. */
const labelName = (label: FigureLabel): string => (label.edition === undefined ? label.name : `${label.name} (${label.edition})`);

/** The name of a figure with no card: its label, else its MFC id for a placeholder (an export without a Title column), else the card fallback. */
function uncardedName(d: string, label: FigureLabel | undefined): string {
  if (label !== undefined) return labelName(label);
  const mfcId = placeholderMfcId(d);
  return mfcId === null ? cardName(undefined) : `MFC item ${mfcId}`;
}

function toFigure(m: Model, d: string, kind: OccurrenceStatus, copies: CopyView[], counted: CopyView[]): LocalFigure {
  const product = m.product(d);
  const card = product?.card;
  const uf = m.uf.get(d) ?? {};
  const pending = m.pendingHead.has(d) || copies.some((c) => m.pendingOcc.has(c.occ_id));
  const tagNames = new Set<string>();
  for (const c of copies) for (const t of effectiveTags(m.view, c.occ_id)) tagNames.add(m.view.tags.get(t)!);
  const stamps = copies.map((c) => m.statusAt.get(c.occ_id)).filter((s): s is string => s !== undefined);
  const newest = stamps.reduce<string | undefined>((a, b) => (a === undefined || time(b) > time(a) ? b : a), undefined) ?? '';
  const dims = { heightMm: card?.heightMm, widthMm: card?.widthMm, depthMm: card?.depthMm };
  const hasDims = Object.values(dims).some((v) => v !== undefined);
  const gtins = card?.gtin14s ?? [];
  // The label stands in for a card the catalogue does not have: a card always wins.
  const label = card === undefined ? m.labels.get(d) : undefined;

  const figure: LocalFigure = {
    _id: d,
    name: card === undefined ? uncardedName(d, label) : cardName(card),
    manufacturer: card?.manufacturer?.value ?? label?.maker ?? '',
    scale: card?.scale?.value ?? label?.scale ?? '',
    userId: m.sub,
    createdAt: newest,
    updatedAt: newest,
    quantity: counted.length,
    local: {
      headId: d,
      heads: [...(m.heads.get(d) ?? new Set([d]))].sort(),
      kind,
      copies,
      sync: pending ? 'pending' : m.stale ? 'offline-stale' : 'known',
      asOf: m.syncedAt ?? product?.as_of ?? null,
      factsAsOf: product?.as_of ?? null,
      hasCard: card !== undefined,
      character: card?.character?.value || null,
      series: card?.series?.value || null,
      gtin14s: [...gtins],
      uf,
      ufTarget: { score: uf.score?.head ?? d, note: uf.note?.head ?? d, wishability: uf.wishability?.head ?? d },
    },
  };
  if (label !== undefined) figure.local.label = label;
  if (card === undefined && isPlaceholderHead(d)) figure.local.queued = true;
  if (card?.kind !== undefined) figure.local.productKind = card.kind;
  // (only with a height to draw: the flag alone, or beside a broken number, says nothing)
  if (card?.heightCorrected === true && card.heightMm !== undefined && Number.isFinite(card.heightMm) && card.heightMm > 0) figure.local.heightCorrected = true;
  const price = readHeadline(card?.priceHeadline);
  if (price !== undefined) figure.local.price = price;
  if (COLLECTION_STATUSES.has(kind)) figure.collectionStatus = kind as CollectionStatus;
  if (card?.series?.value) figure.origin = card.series.value;
  else if (label?.series !== undefined) figure.origin = label.series;
  if (gtins[0] !== undefined) figure.jan = jan13(gtins[0]);
  if (hasDims) figure.dimensions = Object.fromEntries(Object.entries(dims).filter(([, v]) => v !== undefined));
  if (card?.releaseYm?.value) figure.releases = [{ date: card.releaseYm.value }];
  if (uf.note !== undefined) figure.note = uf.note.value;
  if (uf.score !== undefined) figure.rating = uf.score.value;
  if (uf.wishability !== undefined) figure.wishRating = uf.wishability.value;
  if (tagNames.size > 0) figure.tags = [...tagNames].sort();
  return figure;
}

/** One item per displayed figure and kind, by head then kind (owned, ordered, wished, former). */
export function buildFigures(input: FigureInputs, view?: LocalView): LocalFigure[] {
  const m = model(input, view);
  const groups = new Map<string, Map<OccurrenceStatus, CopyView[]>>();
  for (const c of shownCopies(m.view)) {
    const d = m.display(c.head_id!);
    const byKind = groups.get(d) ?? new Map<OccurrenceStatus, CopyView[]>();
    byKind.set(c.status!, [...(byKind.get(c.status!) ?? []), c]);
    groups.set(d, byKind);
  }
  const out: LocalFigure[] = [];
  for (const d of [...groups.keys()].sort()) {
    const byKind = groups.get(d)!;
    for (const kind of KINDS) {
      const copies = byKind.get(kind);
      if (copies !== undefined) out.push(toFigure(m, d, kind, copies, copies));
    }
  }
  return out;
}

/**
 * The details of the figures, from one model: build it once per store change, then look each head
 * up (the review asks for one per item). A head answers for its card's figure: every shown copy of
 * every head the card groups, of every kind; undefined when it has none.
 */
export function figureLookup(input: FigureInputs, view?: LocalView): (headId: string) => LocalFigure | undefined {
  const m = model(input, view);
  const byDisplay = new Map<string, CopyView[]>();
  for (const c of shownCopies(m.view)) {
    const d = m.display(c.head_id!);
    const copies = byDisplay.get(d);
    if (copies === undefined) byDisplay.set(d, [c]);
    else copies.push(c);
  }
  return (headId) => {
    const d = m.display(headId);
    const copies = byDisplay.get(d);
    if (copies === undefined) return undefined;
    const kind = KINDS.find((k) => copies.some((c) => c.status === k))!;
    return toFigure(m, d, kind, copies, copies.filter((c) => c.status === kind));
  };
}

/** The detail of the figure `headId` names (through its card): every shown copy, of every kind. */
export function figureOf(input: FigureInputs, headId: string): LocalFigure | undefined {
  return figureLookup(input)(headId);
}
