/**
 * The height panel: with the ruler on, a tap on a figure of the case opens it instead of the viewer. It shows the height on record,
 * the height the case draws and why, and lets the height be corrected and the last correction be undone. It holds its figure by the
 * product's id, so the case may be drawn again under it. It stands at the top of the case, where an open keyboard never covers it.
 * What an answer means is change.ts's; here it becomes what the person reads and what the store holds.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { Code, ConnectError } from '@connectrpc/connect';
import { HeightOrigin, type HeightRecord, type ProductCard } from '@figurecollecting/fc-api-contract';
import { useCaseSize } from '../components/display/caseSizes';
import { BackToClose } from '../hooks/useBackToClose';
import type { LocalFigure } from '../local/figures';
import { requireSession } from '../local/session';
import { showToast } from '../stores/toast';
import { Style } from '../styles/Style';
import { READ_TIMEOUT_MS, REPEAT_AFTER_MS, readHeight, sendChange, type Outcome, type Wish } from './change';
import { MAX_HEIGHT_MM, MIN_HEIGHT_MM, heightQuestion, typedHeight } from './heightField';
import { dropHeightRight } from './right';

interface HeightPanelProps {
  /** The account that may correct heights: every call goes as it, or not at all. */
  account: string;
  headId: string;
  figures: readonly LocalFigure[];
  /** The case has no place for the figure. */
  noFit: boolean;
  onClose: () => void;
}

const mm = (v: number | undefined): string => (v === undefined ? 'none' : `${v} mm`);
const NO_RIGHT = 'You can no longer correct heights.';

/** What the person reads at each answer of a change; `check`: the height has to be read again before anything else is sent. */
function wordsFor(out: Outcome, wish: Wish): { text: string; check?: true } {
  switch (out.kind) {
    case 'done':
      // what an undo gives back is not known here, nor whether it was changed again since: the height that stands says both
      if (wish.kind === 'undo') return { text: `Undone: now ${mm(out.record.heightMm)}` };
      return { text: out.record.heightMm === wish.heightMm ? 'Saved' : `Saved, then changed elsewhere: now ${mm(out.record.heightMm)}` };
    case 'busy':
      return { text: 'Busy, try again' };
    case 'unknown':
      return { text: 'Not known whether it was saved', check: true };
    case 'changed':
      return out.record === undefined ? { text: 'Changed elsewhere', check: true } : { text: `Changed elsewhere: now ${mm(out.record.heightMm)}` };
    case 'stands':
      return { text: `On record now: ${mm(out.record.heightMm)}` };
    case 'denied':
      if ('heightMm' in out) return { text: `${NO_RIGHT} On record now: ${mm(out.heightMm ?? undefined)}` };
      return { text: out.lost ? `${NO_RIGHT} Not known whether it was saved.` : 'Not saved: you can no longer correct heights.' };
    case 'reload':
      return { text: out.lost ? 'Not known whether it was saved: reload the app, then look again.' : 'Not saved: reload the app first.' };
    case 'refused':
      return { text: out.code === Code.NotFound ? 'Not saved: the catalogue has no such product any more.' : out.code === Code.Unauthenticated ? 'Not saved: sign in again.' : 'Not saved.' };
  }
}

export function HeightPanel({ account, headId, figures, noFit, onClose }: HeightPanelProps) {
  const session = useRef(requireSession()).current;
  const client = useRef(session.clients.curation(account)).current;
  // every call asks by the id the figure was tapped under, also when an answer names another (the product was merged away): the old
  // id reaches the survivor, and the survivor's card then names the old id, so it takes the place of the card kept here
  const figure = figures.find((f) => f.local.heads.includes(headId));
  const shown = useRef(figure);
  shown.current = figure ?? shown.current;
  const name = shown.current?.name ?? '';
  const size = useCaseSize(figure?._id ?? '');

  const [record, setRecord] = useState<HeightRecord | null>(null);
  const [typed, setTyped] = useState('');
  const [said, setSaid] = useState<{ text: string; check?: true }>({ text: '' });
  const [question, setQuestion] = useState<string | null>(null);
  const [working, setWorking] = useState(true);
  /** Set at once, not at the next render: a second tap in the same moment finds it. */
  const busy = useRef(false);
  const open = useRef(true);
  /** The change the server was too busy for: the same one goes again, with its request id. */
  const waiting = useRef<Wish | null>(null);

  /** Keep a card, unless another account's store is the device's by now. */
  const keep = (card: ProductCard, askedAt?: number) =>
    session.engine.write(async (store) => {
      if (store.sub === account) await store.putCorrectedCard(card, askedAt);
    });
  const fetchCard = async (): Promise<ProductCard> => {
    const askedAt = Date.now();
    const refs = [{ ref: { case: 'headId' as const, value: headId } }];
    const card = (await session.clients.catalog.getProducts({ refs }, { timeoutMs: READ_TIMEOUT_MS })).products[0];
    if (card === undefined) throw new Error('no card in the answer');
    await keep(card, askedAt);
    return card;
  };
  /**
   * Show what stands on record, and have the store hold the card of it: the one given, else a fetched one. As the panel opens it is
   * fetched only where the record and the figure differ; later the figure may be one not drawn again yet, and proves nothing.
   */
  const adopt = async (next: HeightRecord, { card, opening = false }: { card?: ProductCard; opening?: boolean } = {}): Promise<boolean> => {
    setRecord(next);
    setTyped(next.heightMm === undefined ? '' : String(next.heightMm));
    const held = shown.current;
    const same = held?.dimensions?.heightMm === next.heightMm && (held?.local.heightCorrected === true) === (next.origin === HeightOrigin.CORRECTED);
    try {
      if (card !== undefined) await keep(card);
      else if (!opening || !same) await fetchCard();
      return true;
    } catch {
      return false;
    }
  };
  /** One thing at a time; what it has to say goes to the panel, or to a toast once the panel is closed. */
  const run = async (work: () => Promise<{ text: string; check?: true }>) => {
    if (busy.current) return;
    busy.current = true;
    setWorking(true);
    setQuestion(null);
    setSaid({ text: '' });
    const words = await work().catch(() => ({ text: 'Something went wrong here. Check the height.', check: true as const }));
    busy.current = false;
    setWorking(false);
    setSaid(words);
    if (!open.current && words.text !== '') showToast(`${name}: ${words.text}`);
  };
  const leave = (text: string) => {
    showToast(text, 'error');
    dropHeightRight(account);
    return { text: '' };
  };

  const read = (after: (now: HeightRecord) => string, failed: string) =>
    run(async () => {
      try {
        const now = await readHeight(client, headId);
        await adopt(now, { opening: record === null });
        return { text: after(now) };
      } catch (err) {
        return ConnectError.from(err).code === Code.PermissionDenied ? leave(NO_RIGHT) : { text: failed, check: true };
      }
    });
  useEffect(() => {
    void read(() => '', 'The height could not be read.');
    return () => {
      open.current = false;
    };
    // read once as it opens: another figure is another panel (its key)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const send = (wish: Wish) =>
    run(async () => {
      if (!session.current()) return wordsFor({ kind: 'reload', lost: false }, wish);
      waiting.current = null;
      const cardHeight = async () => (await fetchCard()).heightMm ?? null;
      const pause = () => new Promise<void>((res) => setTimeout(res, REPEAT_AFTER_MS));
      const out = await sendChange({ client, cardHeight, pause }, wish);
      const words = wordsFor(out, wish);
      if (out.kind === 'denied') return leave(words.text);
      if (out.kind === 'busy') waiting.current = wish;
      if ('record' in out && out.record !== undefined) {
        const kept = await adopt(out.record, out.kind === 'done' ? { card: out.card } : {});
        if (!kept) return { ...words, text: `${words.text}. Pull the page down to see it in the case.` };
      }
      return words;
    });

  const height = typedHeight(typed);
  const mayChange = record !== null && !working && said.check === undefined;
  const maySave = mayChange && height !== undefined && !(record.heightMm === height && record.origin === HeightOrigin.CORRECTED);
  const save = (asked: boolean) => {
    if (!maySave || busy.current) return;
    const ask = asked ? undefined : heightQuestion(height, size?.fitsAt(height) ?? true);
    if (ask !== undefined) {
      setQuestion(ask);
      return;
    }
    const held = waiting.current;
    void send(held?.kind === 'set' && held.heightMm === height ? held : { kind: 'set', headId, heightMm: height, expectedState: record.state, requestId: crypto.randomUUID() });
  };
  const undo = () => {
    const held = waiting.current;
    void send(held?.kind === 'undo' ? held : { kind: 'undo', headId, changeId: record!.undoChangeId, expectedState: record!.state, requestId: crypto.randomUUID() });
  };

  return (
    <section class="height-panel" role="dialog" aria-label={`Height of ${name}`}>
      <BackToClose onClose={onClose} />
      <div class="height-panel__head">
        <span class="height-panel__name">{name}</span>
        <button type="button" class="height-panel__close" aria-label="Close" onClick={onClose}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      </div>
      <p class="height-panel__sizes">
        {record !== null && <span>On record {mm(record.heightMm)}</span>}
        {noFit ? <span>Fits no shelf</span> : size !== undefined && <span>Drawn {mm(Math.round(size.heightMm))}</span>}
        {size !== undefined && <span class="height-panel__word">{size.word}</span>}
      </p>
      <form
        class="height-panel__form"
        onSubmit={(e) => {
          e.preventDefault();
          save(false);
        }}
      >
        <label class="height-panel__label">
          Height in mm
          <input
            class="height-panel__field"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            maxLength={4}
            aria-invalid={typed !== '' && height === undefined}
            value={typed}
            disabled={record === null}
            onInput={(e) => {
              setTyped(e.currentTarget.value);
              setQuestion(null);
              if (said.check === undefined) setSaid({ text: '' });
            }}
          />
        </label>
        <button type="submit" class="height-panel__btn height-panel__btn--save" disabled={!maySave || question !== null}>
          Save
        </button>
        {record !== null && record.undoChangeId !== '' && (
          <button type="button" class="height-panel__btn" disabled={!mayChange} onClick={undo}>
            Undo
          </button>
        )}
      </form>
      {typed !== '' && height === undefined && (
        <p class="height-panel__note">
          Whole numbers from {MIN_HEIGHT_MM} to {MAX_HEIGHT_MM}
        </p>
      )}
      {question !== null && (
        <div class="height-panel__ask" role="alert">
          <span>{question}</span>
          <button type="button" class="height-panel__btn" onClick={() => save(true)}>
            Save it
          </button>
        </div>
      )}
      <div class="height-panel__said">
        <span role="status">{working ? 'One moment' : said.text}</span>
        {said.check && (
          <button type="button" class="height-panel__btn" disabled={working} onClick={() => void read((now) => `On record now: ${mm(now.heightMm)}`, said.text)}>
            Check
          </button>
        )}
      </div>
      <Style css={styles} />
    </section>
  );
}

const styles = `
  .height-panel {
    position: absolute;
    top: var(--space-2);
    left: var(--space-2);
    width: min(360px, calc(100% - 2 * var(--space-2)));
    box-sizing: border-box;
    padding: var(--space-1) var(--space-3) var(--space-3);
    border-radius: var(--radius-lg);
    background: var(--surface-secondary);
    border: 1px solid var(--border-subtle);
    box-shadow: var(--shadow-lg);
    color: var(--text-primary);
    font-size: var(--font-sm);
  }

  .height-panel__head,
  .height-panel__form,
  .height-panel__ask,
  .height-panel__said {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .height-panel__name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: var(--font-weight-semibold);
  }

  .height-panel__close {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    margin-right: calc(-1 * var(--space-2));
    color: var(--text-secondary);
  }

  .height-panel__sizes {
    display: flex;
    flex-wrap: wrap;
    gap: 0 var(--space-3);
    min-height: 1.5em;
    margin: 0 0 var(--space-2);
    color: var(--text-secondary);
  }

  .height-panel__word {
    color: var(--brand-400);
  }

  .height-panel__label {
    flex: 1;
    display: flex;
    align-items: center;
    gap: var(--space-2);
    white-space: nowrap;
  }

  .height-panel__field {
    flex: 1;
    min-width: 0;
    width: 4em;
    height: 44px;
    box-sizing: border-box;
    padding: 0 var(--space-2);
    border-radius: var(--radius-md);
    border: 1px solid var(--border-subtle);
    background: var(--surface-primary);
    color: var(--text-primary);
    /* under 16 px a phone zooms the page in on the field */
    font-size: 16px;
  }

  .height-panel__field[aria-invalid='true'] {
    border-color: var(--color-error, #e5484d);
  }

  .height-panel__btn {
    flex: none;
    min-width: 44px;
    height: 44px;
    padding: 0 var(--space-3);
    border-radius: var(--radius-md);
    background: var(--surface-tertiary);
    color: var(--text-primary);
    font-weight: var(--font-weight-semibold);
  }

  .height-panel__btn--save {
    background: var(--brand-500);
    color: #fff;
  }

  .height-panel__btn:disabled {
    opacity: 0.45;
  }

  .height-panel__ask,
  .height-panel__said {
    justify-content: space-between;
    margin-top: var(--space-2);
  }

  .height-panel__said {
    min-height: 1.5em;
  }

  .height-panel__note {
    margin: var(--space-2) 0 0;
    color: var(--text-secondary);
  }
`;
