/*
 * The Notes panel beside the board, like the page-by-page reader's notes rail: one entry per
 * highlight, question or note, in page order. Click the quote to find it on the board, write why it
 * matters, or delete it (which also removes its highlight, card and arrow from the board).
 */
import { getSelector, type Annotation, type AnnotationDoc } from '@paper-reader/core';
import { useEffect, useRef, useState } from 'react';

const COLOR: Record<string, string> = { mark: '#ffd43b', red: '#ff8787', green: '#69db7c', blue: '#74c0fc' };

export function NotesRail({
  doc,
  activeId,
  readonly,
  onJump,
  onNote,
  onDelete,
  onClose,
}: {
  doc: AnnotationDoc;
  activeId: string | null;
  readonly: boolean;
  onJump: (id: string) => void;
  onNote: (id: string, text: string) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const items = [...doc.annotations].sort((a, b) => {
    if (a.target.page !== b.target.page) return a.target.page - b.target.page;
    const ay = getSelector(a, 'PageRectSelector')?.rects[0]?.[1] ?? 0;
    const by = getSelector(b, 'PageRectSelector')?.rects[0]?.[1] ?? 0;
    return ay - by;
  });

  // bring the active entry into view (e.g. after clicking its highlight on a page)
  useEffect(() => {
    if (!activeId) return;
    const el = list.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(activeId)}"]`);
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    el?.querySelector('textarea')?.focus({ preventScroll: true });
  }, [activeId]);

  return (
    <aside className="notes-rail" aria-label="Notes">
      <header>
        <h2>Notes</h2>
        <span className="muted">{items.length || ''}</span>
        <button type="button" className="close" aria-label="Hide notes" onClick={onClose}>
          ×
        </button>
      </header>
      <div className="list" ref={list}>
        {!items.length && <p className="empty">Select words on a page to highlight them, ask about them or take a note. Everything you mark shows up here.</p>}
        {items.map((a) => (
          <NoteEntry key={a.id} a={a} active={a.id === activeId} readonly={readonly} onJump={onJump} onNote={onNote} onDelete={onDelete} />
        ))}
      </div>
    </aside>
  );
}

function NoteEntry({ a, active, readonly, onJump, onNote, onDelete }: { a: Annotation; active: boolean; readonly: boolean; onJump: (id: string) => void; onNote: (id: string, text: string) => void; onDelete: (id: string) => void }) {
  const quote = getSelector(a, 'TextQuoteSelector');
  const question = a.body.find((b) => b.purpose === 'questioning');
  const reply = a.body.find((b) => b.purpose === 'replying');
  const comment = a.body.find((b) => b.purpose === 'commenting');
  const [text, setText] = useState(comment?.value ?? '');
  const lastSaved = useRef(comment?.value ?? '');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // the entry can change from outside (a note added from the selection menu)
  useEffect(() => {
    if ((comment?.value ?? '') !== lastSaved.current) {
      lastSaved.current = comment?.value ?? '';
      setText(lastSaved.current);
    }
  }, [comment?.value]);

  const flush = (value: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (value.trim() === lastSaved.current.trim()) return;
    lastSaved.current = value;
    onNote(a.id, value);
  };

  const color = a.color ?? (a.motivation === 'questioning' ? 'blue' : 'mark');
  return (
    <article className={`note${active ? ' active' : ''}`} data-id={a.id}>
      <div className="meta">
        <span>p. {a.target.page}</span>
        <span className="spacer" />
        {!readonly && (
          <button type="button" aria-label="Delete this note and its highlight" onClick={() => onDelete(a.id)}>
            Delete
          </button>
        )}
      </div>
      <button type="button" className="quote" onClick={() => onJump(a.id)} aria-label={`Show on the board, page ${a.target.page}`}>
        <i style={{ background: COLOR[color] }} />
        <span>{quote ? quote.exact : 'A region of the page'}</span>
      </button>
      {question && <div className="question">{question.value}</div>}
      {reply && <div className="answer">{reply.value}</div>}
      {readonly ? (
        comment && <div className="answer">{comment.value}</div>
      ) : (
        <textarea
          value={text}
          placeholder="Why does this matter? Add a note…"
          aria-label="Your note"
          rows={2}
          onChange={(e) => {
            setText(e.target.value);
            if (timer.current) clearTimeout(timer.current);
            const v = e.target.value;
            timer.current = setTimeout(() => flush(v), 1200);
          }}
          onBlur={(e) => flush(e.target.value)}
        />
      )}
    </article>
  );
}
