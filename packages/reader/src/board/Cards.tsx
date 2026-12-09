/*
 * The cards beside the pages: one per highlight, note or question. Each card is an ordinary
 * Excalidraw rectangle (so it can be moved, selected and joined to its words by an arrow) with this
 * layer drawn on top of it: the quote, the answer, a handwritten note you can type into, and a
 * delete button that shows when the card is hovered or selected.
 *
 * The layer follows Excalidraw's scroll and zoom with one transform. Each card is laid out at its
 * scene size; its rectangle's height is kept equal to the card's content, so the outline Excalidraw
 * draws when it is selected fits the card.
 */
import { CaptureUpdateAction, newElementWith } from '@excalidraw/excalidraw';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import type { Annotation, AnnotationDoc } from '@paper-reader/core';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { loadCardFonts } from './fonts.js';

type El = ExcalidrawElement;

export interface CardData {
  kind: 'clip' | 'answer';
  page?: number;
  annotationId?: string;
  /** Only for an answer with no annotation behind it (a question about drawings, not a page). */
  text?: string;
}

export const DOT: Record<NonNullable<Annotation['color']>, string> = { mark: '#ffd43b', red: '#ff8787', green: '#69db7c', blue: '#74c0fc' };

export function cardData(e: El): CardData | undefined {
  const d = (e.customData as { paperReader?: CardData & { kind: string } } | undefined)?.paperReader;
  return d && (d.kind === 'clip' || d.kind === 'answer') ? d : undefined;
}

interface CardBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  data: CardData;
}

/** The first few words of a quote: the full passage is highlighted on the page, the arrow points to it. */
export function excerpt(text: string, words = 5): string {
  const w = text.replace(/\s+/g, ' ').trim().split(' ');
  return w.length > words + 1 ? `${w.slice(0, words).join(' ')} …` : w.join(' ');
}

const bodyOf = (a: Annotation, purpose: string) => a.body.find((b) => b.purpose === purpose)?.value ?? '';

export function Cards({
  api,
  doc,
  readonly,
  focus,
  onNote,
  onDelete,
}: {
  api: ExcalidrawImperativeAPI;
  doc: AnnotationDoc;
  readonly: boolean;
  /** Put the cursor in this annotation's note (after a highlight, or a click on one). */
  focus: { id: string; n: number } | null;
  onNote: (annotationId: string, text: string) => void;
  /** Deletes the card's annotation with its highlight, card and arrow. */
  onDelete: (card: { elementId: string; annotationId?: string }) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<HTMLDivElement>(null);
  const [cards, setCards] = useState<CardBox[]>([]);
  const [hover, setHover] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const cardsRef = useRef(cards);
  cardsRef.current = cards;

  useEffect(loadCardFonts, []);

  // follow the board: scroll and zoom move the whole layer; cards change only when their elements do
  useEffect(() => {
    let frame = 0;
    let sig = '';
    let selSig = '';
    const sync = () => {
      frame = 0;
      const st = api.getAppState();
      const z = st.zoom.value;
      if (sceneRef.current) sceneRef.current.style.transform = `scale(${z}) translate(${st.scrollX}px, ${st.scrollY}px)`;
      const els = api.getSceneElements().filter((e) => cardData(e));
      const s = els.map((e) => `${e.id}:${e.version}`).join();
      if (s !== sig) {
        sig = s;
        setCards(els.map((e) => ({ id: e.id, x: e.x, y: e.y, width: e.width, height: e.height, data: cardData(e)! })));
      }
      const sel = els.filter((e) => st.selectedElementIds[e.id]).map((e) => e.id);
      if (sel.join() !== selSig) {
        selSig = sel.join();
        setSelected(sel);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(sync);
    };
    sync();
    const off = api.onChange(schedule);

    // hovering a card shows its delete button (the card itself lets clicks through to Excalidraw)
    const area = rootRef.current!.parentElement!;
    const onMove = (ev: PointerEvent) => {
      const st = api.getAppState();
      const r = area.getBoundingClientRect();
      const x = (ev.clientX - r.left) / st.zoom.value - st.scrollX;
      const y = (ev.clientY - r.top) / st.zoom.value - st.scrollY;
      const hit = cardsRef.current.find((c) => x >= c.x && x <= c.x + c.width && y >= c.y && y <= c.y + c.height);
      setHover((h) => (h === (hit?.id ?? null) ? h : (hit?.id ?? null)));
    };
    const onLeave = () => setHover(null);
    area.addEventListener('pointermove', onMove, { capture: true, passive: true });
    area.addEventListener('pointerleave', onLeave);

    // the wheel over a card's own controls still scrolls the board
    const root = rootRef.current!;
    const onWheel = (e: WheelEvent) => {
      if (!(e.target as Element).closest?.('.card')) return;
      e.preventDefault();
      area.querySelector('canvas.interactive')?.dispatchEvent(new WheelEvent('wheel', e));
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      off();
      if (frame) cancelAnimationFrame(frame);
      area.removeEventListener('pointermove', onMove, { capture: true });
      area.removeEventListener('pointerleave', onLeave);
      root.removeEventListener('wheel', onWheel);
    };
  }, [api]);

  // keep each rectangle as tall as its card
  const pending = useRef(new Map<string, number>());
  const fitFrame = useRef(0);
  const fit = (id: string, height: number) => {
    pending.current.set(id, height);
    if (fitFrame.current) return;
    fitFrame.current = requestAnimationFrame(() => {
      fitFrame.current = 0;
      const want = new Map(pending.current);
      pending.current.clear();
      const all = api.getSceneElementsIncludingDeleted();
      if (!all.some((e) => want.has(e.id) && Math.abs(e.height - want.get(e.id)!) > 1)) return;
      api.updateScene({
        elements: all.map((e) => (want.has(e.id) && Math.abs(e.height - want.get(e.id)!) > 1 ? newElementWith(e, { height: want.get(e.id)! }) : e)),
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    });
  };
  useEffect(() => () => cancelAnimationFrame(fitFrame.current), []);

  const byId = new Map(doc.annotations.map((a) => [a.id, a]));

  return (
    <div ref={rootRef} className="card-layer">
      <div ref={sceneRef} className="card-scene">
        {cards.map((c) => {
          const ann = c.data.annotationId ? byId.get(c.data.annotationId) : undefined;
          return (
            <Card
              key={c.id}
              box={c}
              ann={ann}
              readonly={readonly}
              showDelete={!readonly && (hover === c.id || selected.includes(c.id))}
              focus={focus && ann && focus.id === ann.id ? focus.n : 0}
              onHeight={(h) => fit(c.id, h)}
              onNote={onNote}
              onDelete={() => {
                onDelete({ elementId: c.id, ...(c.data.annotationId ? { annotationId: c.data.annotationId } : {}) });
                // the button is gone with the card: give the keyboard back to the board, so Ctrl+Z undoes
                rootRef.current?.parentElement?.querySelector<HTMLElement>('.excalidraw-container')?.focus({ preventScroll: true });
              }}
            />
          );
        })}
      </div>
    </div>
  );
}

function Card({
  box,
  ann,
  readonly,
  showDelete,
  focus,
  onHeight,
  onNote,
  onDelete,
}: {
  box: CardBox;
  ann: Annotation | undefined;
  readonly: boolean;
  showDelete: boolean;
  focus: number;
  onHeight: (h: number) => void;
  onNote: (annotationId: string, text: string) => void;
  onDelete: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const saved = ann ? bodyOf(ann, 'commenting') : '';
  const [note, setNote] = useState(saved);
  const editing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // take in a note changed elsewhere (the Notes list), unless it is being typed here
  useEffect(() => {
    if (!editing.current) setNote(saved);
  }, [saved]);

  const flush = (text: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (ann && text.trim() !== saved) onNote(ann.id, text);
  };
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  useLayoutEffect(() => {
    const t = area.current;
    if (!t) return;
    t.style.height = '0px';
    t.style.height = `${t.scrollHeight}px`;
  }, [note]);

  useEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => onHeight(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (focus && area.current) area.current.focus({ preventScroll: true });
  }, [focus]);

  const { data } = box;
  const page = ann?.target.page ?? data.page ?? null;
  const quote = ann?.target.selector.find((s) => s.type === 'TextQuoteSelector');
  const question = ann ? bodyOf(ann, 'questioning') : '';
  const reply = ann?.body.find((b) => b.purpose === 'replying');
  const isAnswer = data.kind === 'answer';
  const label = `${isAnswer ? 'Answer' : quote ? 'Clip' : 'Note'}${page ? ` · p. ${page}` : ''}`;

  return (
    <div
      ref={ref}
      className={`card${isAnswer ? ' answer' : ''}${showDelete ? ' show-delete' : ''}`}
      data-element-id={box.id}
      data-annotation-id={ann?.id ?? ''}
      style={{ left: box.x, top: box.y, width: box.width }}
    >
      <div className="card-head">
        <i aria-hidden="true" style={{ background: DOT[ann?.color ?? (isAnswer ? 'blue' : 'mark')] }} />
        <span>{label}</span>
        {!readonly && (
          <button type="button" className="card-delete" onClick={onDelete} aria-label={isAnswer ? 'Delete this question, its answer and its highlight' : 'Delete this highlight and its note'} title="Delete">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />
            </svg>
          </button>
        )}
      </div>
      {quote && quote.type === 'TextQuoteSelector' && (
        <div className="card-quote" title={quote.exact.replace(/\s+/g, ' ').trim()}>
          “{excerpt(quote.exact)}”
        </div>
      )}
      {isAnswer && (question || reply || data.text) && (
        <div className="card-answer">
          {question && <strong>{question}</strong>}
          {reply ? <p>{reply.value}</p> : data.text ? <p>{data.text}</p> : null}
          {reply?.creator?.name && <span className="card-model">— {reply.creator.name}</span>}
        </div>
      )}
      {ann && (readonly ? (
        note.trim() && (
          <p className="card-note">
            <span aria-hidden="true">→ </span>
            {note}
          </p>
        )
      ) : (
        <label className="card-note">
          <span aria-hidden="true">→</span>
          <textarea
            ref={area}
            rows={1}
            value={note}
            placeholder="add a note…"
            aria-label="Your note"
            onFocus={() => (editing.current = true)}
            onChange={(e) => {
              setNote(e.target.value);
              if (timer.current) clearTimeout(timer.current);
              const v = e.target.value;
              timer.current = setTimeout(() => flush(v), 800);
            }}
            onBlur={(e) => {
              editing.current = false;
              flush(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') (e.target as HTMLTextAreaElement).blur();
            }}
          />
        </label>
      ))}
    </div>
  );
}
