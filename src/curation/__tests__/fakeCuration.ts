// A stand-in CurationService over one product, as curation.proto describes it: states, request ids, undo. A call can be told to
// fail before it does anything, or to do everything and then lose its answer.
import { create } from '@bufbuild/protobuf';
import { BinaryWriter } from '@bufbuild/protobuf/wire';
import { Code, ConnectError } from '@connectrpc/connect';
import { GetHeightResponseSchema, HeightOrigin, HeightRecordSchema, ProductCardSchema, ProductKind, SetHeightResponseSchema, UndoHeightResponseSchema, type HeightRecord } from '@figurecollecting/fc-api-contract';
import type { CurationClient } from '../change';

export const HEAD = 'b0000001-0000-4000-8000-000000000001';

type Stands = { heightMm?: number; origin: HeightOrigin };
type Plan = { before?: unknown; after?: unknown };
type Method = 'getCapabilities' | 'getHeight' | 'setHeight' | 'undoHeight';

/** A google.rpc.ErrorInfo on an error, as it comes off the wire. */
export function withReason(err: ConnectError, reason: string, domain = 'figurecollecting.com'): ConnectError {
  err.details = [{ type: 'google.rpc.ErrorInfo', value: new BinaryWriter().uint32(10).string(reason).uint32(18).string(domain).finish() }];
  return err;
}

export class FakeCuration {
  can = true;
  /** The id answers name: another than the one asked for once the product was merged away. */
  head = HEAD;
  title = 'Made up';
  /** The card answers carry; off: "saved", but the card could not be read. */
  cards = true;
  stands: Stands;
  /** The changes made, in order; `undone` once taken back. */
  readonly changes: { id: string; was: Stands; undone: boolean }[] = [];
  readonly calls: { method: Method; request: Record<string, unknown>; timeoutMs?: number }[] = [];
  private readonly plans: Partial<Record<Method, Plan[]>> = {};
  private readonly answered = new Map<string, { content: string; change: string }>();
  private rev = 1;

  /** `heightMm` null: the product has no height. */
  constructor(heightMm: number | null = 230, origin = heightMm === null ? HeightOrigin.NONE : HeightOrigin.LISTED) {
    this.stands = { ...(heightMm === null ? {} : { heightMm }), origin };
  }

  /** What the next calls of a method do: `before` fails having done nothing, `after` does it all and loses the answer. */
  plan(method: Method, ...plans: Plan[]): void {
    (this.plans[method] ??= []).push(...plans);
  }

  /** Somebody else changes the height. */
  elsewhere(heightMm: number): void {
    this.stands = { heightMm, origin: HeightOrigin.CORRECTED };
    this.changes.length = 0;
    this.rev++;
  }

  count(method: Method): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  requestIds(): unknown[] {
    return this.calls.filter((c) => c.method === 'setHeight' || c.method === 'undoHeight').map((c) => c.request['requestId']);
  }

  record(changeId = ''): HeightRecord {
    const last = this.changes.findLast((c) => !c.undone);
    return create(HeightRecordSchema, { headId: this.head,...this.stands, state: `state-${this.rev}`, undoChangeId: last?.id ?? '', changeId });
  }

  /** Its card, naming only the id it was asked by: `asked`, else the last call's here. */
  card(asked = (this.calls.findLast((c) => 'headId' in c.request)?.request['headId'] as string | undefined) ?? this.head) {
    return create(ProductCardSchema, {
      headId: this.head, requestedAs: [{ ref: { case: 'headId', value: asked } }], title: { value: this.title }, kind: ProductKind.FIGURE,
      ...(this.stands.heightMm === undefined ? {} : { heightMm: this.stands.heightMm }),
      ...(this.stands.origin === HeightOrigin.CORRECTED ? { heightCorrected: true } : {}),
    });
  }

  private async run<T>(method: Method, request: object, options: { timeoutMs?: number } | undefined, work: () => T): Promise<T> {
    this.calls.push({ method, request: { ...request }, ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) });
    const plan = this.plans[method]?.shift();
    await Promise.resolve();
    if (plan?.before !== undefined) throw plan.before;
    const out = work();
    if (plan?.after !== undefined) throw plan.after;
    return out;
  }

  private once(request: { requestId?: string; expectedState?: string }, content: string, write: () => void): HeightRecord {
    const known = this.answered.get(request.requestId!);
    if (known !== undefined) {
      if (known.content !== content) throw new ConnectError('refused', Code.InvalidArgument);
      return this.record(known.change);
    }
    if (request.expectedState !== `state-${this.rev}`) throw new ConnectError('state', Code.FailedPrecondition);
    write();
    this.rev++;
    const change = `change-${this.rev}`;
    this.answered.set(request.requestId!, { content, change });
    return { ...this.record(change) };
  }

  readonly client: CurationClient = {
    getCapabilities: ((r: object, o?: object) => this.run('getCapabilities', r, o, () => ({ canCorrectHeight: this.can }))) as never,
    getHeight: ((r: object, o?: object) => this.run('getHeight', r, o, () => create(GetHeightResponseSchema, { record: this.record() }))) as never,
    setHeight: ((r: { heightMm: number; expectedState: string; requestId: string }, o?: object) =>
      this.run('setHeight', r, o, () => {
        const record = this.once(r, `set ${r.heightMm} ${r.expectedState}`, () => {
          const was = this.stands;
          this.stands = { heightMm: r.heightMm, origin: HeightOrigin.CORRECTED };
          this.changes.push({ id: `change-${this.rev + 1}`, was, undone: false });
        });
        return create(SetHeightResponseSchema, { record, ...(this.cards ? { card: this.card() } : {}) });
      })) as never,
    undoHeight: ((r: { changeId: string; expectedState: string; requestId: string }, o?: object) =>
      this.run('undoHeight', r, o, () => {
        const record = this.once(r, `undo ${r.changeId} ${r.expectedState}`, () => {
          const last = this.changes.findLast((c) => !c.undone);
          if (last === undefined || last.id !== r.changeId) throw new ConnectError('undo', Code.FailedPrecondition);
          last.undone = true;
          this.stands = last.was;
        });
        return create(UndoHeightResponseSchema, { record, ...(this.cards ? { card: this.card() } : {}) });
      })) as never,
  };
}
