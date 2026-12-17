/*
 * Cross-paper synthesis note workspace (/?note=<slug>).
 *
 * Three-pane Distill.pub-inspired editorial layout:
 *   Left rail   — All notes link, live Contents outline, linked Papers (A, B, C...)
 *   Center      — Editable Distill.pub article with numbered claims/tensions, highlighted clips,
 *                 comparison tables, figures, equations, slash-command block menu, Explain-it-back AI check
 *   Right pane  — Resizable companion Excalidraw board that accepts dragged quotes and figures
 */
import {
  formatPaperCitation,
  getSelector,
  inlineMarkdownToHtml,
  newBlockId,
  nextPaperBadge,
  noteToDistillHtml,
  noteToMarkdown,
  type AnnotationDoc,
  type ClipBlock,
  type ClipHighlightColor,
  type EquationBlock,
  type FigureBlock,
  type ListBlock,
  type NoteBlock,
  type NoteDoc,
  type NotePaperLink,
  type PaperMeta,
  type SectionBadge,
  type SectionBlock,
  type TableBlock,
  type TextBlock,
} from '@paper-reader/core';
import { askStream, mountNoteBoard, NOTE_DRAG_MIME, type DraggedPaperPayload, type NoteBoardHandle } from '@paper-reader/reader';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...kids: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}

function svg(markup: string): SVGElement {
  const wrap = document.createElement('span');
  wrap.innerHTML = markup;
  return wrap.firstElementChild as SVGElement;
}

function autoResize(ta: HTMLTextAreaElement): void {
  ta.style.height = 'auto';
  ta.style.height = `${Math.max(ta.scrollHeight, 24)}px`;
}

function makeAutoTextarea(opts: {
  className: string;
  value: string;
  placeholder?: string;
  ariaLabel: string;
  onInput: (val: string) => void;
  onKeyDown?: (e: KeyboardEvent, ta: HTMLTextAreaElement) => void;
}): HTMLTextAreaElement {
  const ta = el('textarea', {
    className: `ed-field ${opts.className}`,
    rows: 1,
    value: opts.value,
    placeholder: opts.placeholder ?? '',
  });
  ta.setAttribute('aria-label', opts.ariaLabel);
  ta.addEventListener('input', () => {
    autoResize(ta);
    opts.onInput(ta.value);
  });
  if (opts.onKeyDown) {
    ta.addEventListener('keydown', (e) => opts.onKeyDown!(e, ta));
  }
  requestAnimationFrame(() => autoResize(ta));
  return ta;
}

function wrapInlineMarker(text: string, marker: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  if (!m || !m[2]) return text;
  return `${m[1]}${marker}${m[2]}${marker}${m[3]}`;
}

/** Converts a contenteditable DOM tree into clean inline Markdown (**bold**, *italic*, \n). */
function domToInlineMarkdown(root: HTMLElement): string {
  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.nodeValue ?? '').replace(/\u00a0/g, ' ');
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const elem = node as HTMLElement;
    const tag = elem.tagName.toLowerCase();
    if (tag === 'br') return '\n';

    let inner = '';
    for (const child of Array.from(elem.childNodes)) {
      inner += walk(child);
    }

    const fw = elem.style?.fontWeight ?? '';
    const isBold = tag === 'strong' || tag === 'b' || fw === 'bold' || Number(fw) >= 600;
    const isItalic = tag === 'em' || tag === 'i' || elem.style?.fontStyle === 'italic';

    if (isBold && isItalic) inner = wrapInlineMarker(inner, '***');
    else if (isBold) inner = wrapInlineMarker(inner, '**');
    else if (isItalic) inner = wrapInlineMarker(inner, '*');

    if (tag === 'div' || tag === 'p') {
      return `\n${inner}`;
    }
    return inner;
  };

  let out = '';
  const children = Array.from(root.childNodes);
  for (let i = 0; i < children.length; i += 1) {
    const ch = children[i]!;
    // Ignore browser-inserted trailing sentinel <br> in empty/end-of-line contenteditable
    if (i === children.length - 1 && ch.nodeType === Node.ELEMENT_NODE && (ch as HTMLElement).tagName === 'BR') {
      continue;
    }
    const piece = walk(ch);
    if (i === 0 && piece.startsWith('\n') && ch.nodeType === Node.ELEMENT_NODE && ['DIV', 'P'].includes((ch as HTMLElement).tagName)) {
      out += piece.slice(1);
    } else {
      out += piece;
    }
  }
  return out;
}

function makeRichEditable(opts: {
  className: string;
  value: string;
  placeholder?: string;
  ariaLabel: string;
  onInput: (val: string) => void;
  onKeyDown?: (e: KeyboardEvent, node: HTMLElement) => void;
}): HTMLElement {
  const div = el('div', {
    className: `ed-field ed-rich ${opts.className}`.trim(),
    contentEditable: 'true',
  });
  div.setAttribute('role', 'textbox');
  div.setAttribute('aria-multiline', 'true');
  div.setAttribute('aria-label', opts.ariaLabel);
  if (opts.placeholder) div.dataset.placeholder = opts.placeholder;
  div.innerHTML = opts.value ? inlineMarkdownToHtml(opts.value) : '';

  const emit = () => {
    const val = domToInlineMarkdown(div);
    if (!val && div.innerHTML) div.innerHTML = '';
    opts.onInput(val);
  };

  div.addEventListener('input', emit);
  div.addEventListener('paste', (e) => {
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain') ?? '';
    document.execCommand('insertText', false, text);
  });
  div.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'b') {
        e.preventDefault();
        document.execCommand('bold');
        emit();
        return;
      }
      if (k === 'i') {
        e.preventDefault();
        document.execCommand('italic');
        emit();
        return;
      }
    }
    opts.onKeyDown?.(e, div);
  });
  return div;
}

/** Lightweight LaTeX -> readable typographic math preview for Distill equation blocks. */
function formatMathPreview(latex: string): string {
  const trimmed = latex.trim();
  if (!trimmed) return 'E = mc²';
  const symbols: [RegExp, string][] = [
    [/\\text\{([^}]*)\}/g, '$1'],
    [/\\mathrm\{([^}]*)\}/g, '$1'],
    [/\\mathbf\{([^}]*)\}/g, '$1'],
    [/\\frac\{([^}]*)\}\{([^}]*)\}/g, '($1) / ($2)'],
    [/\\sqrt\{([^}]*)\}/g, '√($1)'],
    [/\\sum/g, '∑'],
    [/\\prod/g, '∏'],
    [/\\int/g, '∫'],
    [/\\partial/g, '∂'],
    [/\\nabla/g, '∇'],
    [/\\infty/g, '∞'],
    [/\\Delta/g, 'Δ'],
    [/\\Sigma/g, 'Σ'],
    [/\\Omega/g, 'Ω'],
    [/\\Lambda/g, 'Λ'],
    [/\\alpha/g, 'α'],
    [/\\beta/g, 'β'],
    [/\\gamma/g, 'γ'],
    [/\\delta/g, 'δ'],
    [/\\epsilon|\\varepsilon/g, 'ε'],
    [/\\theta/g, 'θ'],
    [/\\lambda/g, 'λ'],
    [/\\mu/g, 'μ'],
    [/\\pi/g, 'π'],
    [/\\sigma/g, 'σ'],
    [/\\tau/g, 'τ'],
    [/\\phi|\\varphi/g, 'φ'],
    [/\\omega/g, 'ω'],
    [/\\cdot/g, '·'],
    [/\\times/g, '×'],
    [/\\pm/g, '±'],
    [/\\approx/g, '≈'],
    [/\\neq/g, '≠'],
    [/\\leq|\\le/g, '≤'],
    [/\\geq|\\ge/g, '≥'],
    [/\\to|\\rightarrow/g, '→'],
    [/\\leftarrow/g, '←'],
    [/\\Rightarrow/g, '⇒'],
    [/\\in\b/g, '∈'],
    [/\\forall/g, '∀'],
    [/\\exists/g, '∃'],
    [/\\ell/g, 'ℓ'],
    [/\\mathbb\{E\}/g, '𝔼'],
    [/\\mathbb\{R\}/g, 'ℝ'],
    [/\\left|\\right/g, ''],
  ];
  let out = trimmed;
  for (const [re, rep] of symbols) out = out.replace(re, rep);
  return out.replace(/[{}]/g, '');
}

function shortVenue(p: NotePaperLink): string {
  if (p.venue) return p.venue;
  if (p.published) return p.published.slice(0, 4);
  return '';
}

function downloadBlob(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const BADGE_CYCLE: (SectionBadge | undefined)[] = [undefined, 'tension', 'claim', 'settled'];
const CLIP_COLORS: { id: ClipHighlightColor; hex: string; label: string }[] = [
  { id: 'yellow', hex: '#FFF1B8', label: 'Yellow' },
  { id: 'green', hex: '#DDF3E2', label: 'Green' },
  { id: 'pink', hex: '#FBE0E7', label: 'Pink' },
  { id: 'blue', hex: '#E6EBFB', label: 'Blue' },
];

type SlashBlockKind = 'text' | 'header' | 'subheader' | 'clip' | 'table' | 'figure' | 'sketch' | 'equation' | 'list';

interface SlashMenuItem {
  kind: SlashBlockKind;
  label: string;
  hint?: string;
  icon: () => Node;
}

const SLASH_ITEMS: SlashMenuItem[] = [
  {
    kind: 'text',
    label: 'Text',
    hint: 'just start writing',
    icon: () => svg('<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 6h14M12 6v13M9 19h6"/></svg>'),
  },
  {
    kind: 'header',
    label: 'Header',
    hint: 'numbered section',
    icon: () => svg('<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 5v14M14 5v14M5 12h9M19 9v10"/></svg>'),
  },
  {
    kind: 'subheader',
    label: 'Subheader',
    hint: 'nested under a header',
    icon: () => svg('<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6v12M12 6v12M4 12h8M16 11a2 2 0 0 1 4 0c0 2-4 3-4 6h4"/></svg>'),
  },
  {
    kind: 'clip',
    label: 'Clip',
    hint: 'from your highlights',
    icon: () => {
      const s = document.createElement('span');
      s.style.cssText = 'width:13px;height:13px;border-radius:3px;background:#FFE27A;display:inline-block;flex:none';
      return s;
    },
  },
  {
    kind: 'table',
    label: 'Comparison table',
    icon: () => svg('<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="14" rx="1.5"/><path d="M3 10h18M9 10v9"/></svg>'),
  },
  {
    kind: 'figure',
    label: 'Figure crop',
    icon: () => svg('<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="14" rx="1.5"/><path d="M4 16l5-5 4 4 3-3 4 4"/></svg>'),
  },
  {
    kind: 'sketch',
    label: 'Sketch',
    hint: 'on the side board',
    icon: () => svg('<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17c3 0 3.5-5 7-5s3 5 6 5 3-3 5-3"/></svg>'),
  },
  {
    kind: 'equation',
    label: 'Equation',
    icon: () => svg('<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 5H7l6 7-6 7h10"/></svg>'),
  },
  {
    kind: 'list',
    label: 'Open questions',
    hint: 'bullet list',
    icon: () => svg('<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/></svg>'),
  },
];

export async function showNoteView(main: HTMLElement, crumb: HTMLElement, slug: string): Promise<() => void> {
  main.replaceChildren(
    el('div', { className: 'notes-index' }, el('p', { className: 'lede', textContent: 'Loading note…' })),
  );

  const [noteRes, libraryPapers] = await Promise.all([
    fetch(`/api/notes/${encodeURIComponent(slug)}`).catch(() => null),
    fetch('/api/papers').then((r) => (r.ok ? r.json() : [])).catch(() => []) as Promise<PaperMeta[]>,
  ]);

  if (!noteRes?.ok) {
    crumb.textContent = '/ Note not found';
    main.replaceChildren(
      el(
        'div',
        { className: 'notes-index' },
        el('h1', { textContent: 'Note not found' }),
        el('p', { className: 'lede', textContent: 'This synthesis note could not be loaded.' }),
        el('a', { href: '/?view=notes', textContent: '← Back to all notes' }),
      ),
    );
    return () => {};
  }

  let note = (await noteRes.json()) as NoteDoc;
  let etag = noteRes.headers.get('etag')?.replace(/^W\//, '').replace(/"/g, '') ?? null;
  let saveTimer: number | null = null;
  let saving = false;
  let pendingSave = false;
  let activeTocId = '';
  let railVisible = true;
  let railPapersOpen = false;
  let noteVisible = true;
  let boardVisible = true;
  let savedBoardWidth = '';
  let boardHandle: NoteBoardHandle | null = null;
  let unmountBoard: (() => void) | null = null;
  let explainAbort: AbortController | null = null;
  let slashOpen = false;
  let slashInsertAfterIdx: number | null = null;
  let exportMenuOpen = false;
  let draggingPaper: DraggedPaperPayload | null = null;

  const updatePageTitle = () => {
    const t = note.title.trim() || 'Untitled note';
    crumb.textContent = `/ ${t}`;
    document.title = `${t} · Notes · Paper reader`;
  };
  updatePageTitle();

  // ---- Workspace Skeleton ----
  const workspace = el('div', { className: 'note-workspace' });
  const rail = el('nav', { className: 'note-rail' });
  rail.setAttribute('aria-label', 'Contents');

  const railExpandStrip = el(
    'button',
    { type: 'button', className: 'pane-collapsed-strip left', hidden: true, title: 'Expand Contents & Papers' },
    svg('<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>'),
    el('span', { className: 'pane-strip-label', textContent: 'Contents' }),
  );
  railExpandStrip.setAttribute('aria-label', 'Expand Contents and Papers');
  railExpandStrip.addEventListener('click', () => toggleRail(true));

  const mainCol = el('div', { className: 'note-main' });
  const article = el('article', { className: 'note-article' });
  mainCol.append(article);

  const noteExpandStrip = el(
    'button',
    { type: 'button', className: 'pane-collapsed-strip center', hidden: true, title: 'Expand Note' },
    svg('<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>'),
    el('span', { className: 'pane-strip-label', textContent: 'Note' }),
  );
  noteExpandStrip.setAttribute('aria-label', 'Expand Note');
  noteExpandStrip.addEventListener('click', () => toggleNote(true));

  const resizer = el('div', { className: 'note-resizer', title: 'Drag to resize board' });
  const boardPane = el('section', { className: 'note-board-pane' });
  boardPane.setAttribute('aria-label', 'Board for this note');

  const boardExpandStrip = el(
    'button',
    { type: 'button', className: 'pane-collapsed-strip right', hidden: true, title: 'Expand Board' },
    svg('<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>'),
    el('span', { className: 'pane-strip-label', textContent: 'Board' }),
  );
  boardExpandStrip.setAttribute('aria-label', 'Expand Board');
  boardExpandStrip.addEventListener('click', () => toggleBoard(true));

  workspace.append(rail, railExpandStrip, mainCol, noteExpandStrip, resizer, boardPane, boardExpandStrip);
  main.replaceChildren(workspace);

  // ---- Save State ----
  const saveStateEl = el('span', { className: 'note-save-state', textContent: 'Saved' });

  function setSaveIndicator(state: 'saved' | 'saving' | 'error', text?: string) {
    saveStateEl.dataset.state = state;
    saveStateEl.textContent = text ?? (state === 'saving' ? 'Saving…' : state === 'error' ? 'Save failed' : 'Saved');
  }

  async function flushSave() {
    if (saving) {
      pendingSave = true;
      return;
    }
    saving = true;
    setSaveIndicator('saving');
    try {
      const send = (matchTag: string | null) =>
        fetch(`/api/notes/${encodeURIComponent(note.slug)}`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            ...(matchTag ? { 'If-Match': `"${matchTag}"` } : {}),
          },
          body: JSON.stringify(note),
        });

      let res = await send(etag);
      if (res.status === 409) {
        const latest = await fetch(`/api/notes/${encodeURIComponent(note.slug)}`);
        etag = latest.headers.get('etag')?.replace(/^W\//, '').replace(/"/g, '') ?? null;
        res = await send(etag);
      }
      if (!res.ok) throw new Error('Could not save note');
      etag = res.headers.get('etag')?.replace(/^W\//, '').replace(/"/g, '') ?? etag;
      const saved = (await res.json()) as NoteDoc;
      note.updatedAt = saved.updatedAt;
      setSaveIndicator('saved');
    } catch (err) {
      setSaveIndicator('error', err instanceof Error ? err.message : 'Save failed');
    } finally {
      saving = false;
      if (pendingSave) {
        pendingSave = false;
        void flushSave();
      }
    }
  }

  function scheduleSave() {
    setSaveIndicator('saving');
    if (saveTimer !== null) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      saveTimer = null;
      void flushSave();
    }, 450);
  }

  function paperFor(slugOrLabel?: string): NotePaperLink | undefined {
    if (!slugOrLabel) return undefined;
    return note.papers.find((p) => p.slug === slugOrLabel || p.label === slugOrLabel);
  }

  function ensurePaperLinked(meta: PaperMeta): NotePaperLink {
    const existing = note.papers.find((p) => p.slug === meta.slug);
    if (existing) return existing;
    const { label, color } = nextPaperBadge(note.papers);
    const link: NotePaperLink = {
      slug: meta.slug,
      label,
      color,
      title: meta.title,
      ...(meta.authors?.length ? { authors: meta.authors } : {}),
      ...(meta.venue ? { venue: meta.venue } : {}),
      ...(meta.published ? { published: meta.published } : {}),
    };
    note.papers = [...note.papers, link];
    boardHandle?.setPapers(note.papers);
    scheduleSave();
    renderRail();
    return link;
  }

  function resolvePaperDetails(p: NotePaperLink): NotePaperLink {
    const meta = libraryPapers.find((m) => m.slug === p.slug);
    if (!meta) return p;
    return {
      ...p,
      authors: p.authors?.length ? p.authors : meta.authors,
      venue: p.venue ?? meta.venue,
      published: p.published ?? meta.published,
    };
  }

  // ---- Left Rail (Contents + Papers) ----
  function renderRail() {
    const back = el(
      'a',
      { className: 'note-back-link', href: '/?view=notes' },
      svg('<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>'),
      'All notes',
    );
    const collapseRailBtn = el(
      'button',
      { type: 'button', className: 'rail-collapse-btn', title: 'Collapse Contents & Papers' },
      svg('<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/><path d="M15 10l-2 2 2 2"/></svg>'),
    );
    collapseRailBtn.setAttribute('aria-label', 'Collapse Contents and Papers');
    collapseRailBtn.addEventListener('click', () => toggleRail(false));
    const railTop = el('div', { className: 'rail-top-row' }, back, collapseRailBtn);

    const tocList = el('div', { className: 'toc-list' });
    let secNum = 0;
    let subNum = 0;
    let hasHeaders = false;
    for (const b of note.blocks) {
      if (b.archived || b.type !== 'section') continue;
      hasHeaders = true;
      const isSub = b.level === 2;
      let numLabel: string;
      if (isSub) {
        subNum += 1;
        numLabel = secNum > 0 ? `${secNum}.${subNum}` : `${subNum}`;
      } else {
        secNum += 1;
        subNum = 0;
        numLabel = String(secNum);
      }
      const btn = el(
        'button',
        {
          type: 'button',
          className: `toc-item${isSub ? ' sub' : ''}${activeTocId === b.id ? ' active' : ''}`,
        },
        el('span', { className: 'toc-num', textContent: numLabel }),
        el('span', { textContent: b.heading.trim() || (isSub ? `Subheader ${numLabel}` : `Header ${numLabel}`) }),
      );
      btn.addEventListener('click', () => {
        activeTocId = b.id;
        if (!noteVisible) toggleNote(true);
        const target = article.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(b.id)}"]`);
        target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        renderRail();
      });
      tocList.append(btn);
    }
    if (!hasHeaders) {
      tocList.append(el('span', { className: 'toc-empty', textContent: 'Add a header block to build contents' }));
    }

    const papersWrap = el('div', { className: 'rail-papers' });
    for (const p of note.papers) {
      const badge = el('span', { className: 'paper-badge', textContent: p.label });
      badge.style.background = p.color;
      const venue = shortVenue(p);
      const link = el(
        'a',
        {
          href: `/?paper=${encodeURIComponent(p.slug)}`,
          target: '_blank',
          rel: 'noopener noreferrer',
          draggable: false,
          title: `Click to open · Drag to tag a note block or the board`,
        },
        p.title,
        ...(venue ? [el('span', { className: 'rail-paper-venue', textContent: ` · ${venue}` })] : []),
      );
      const rm = el('button', { type: 'button', className: 'rail-paper-rm', textContent: '×', title: 'Unlink paper' });
      rm.addEventListener('click', () => {
        note.papers = note.papers.filter((x) => x.slug !== p.slug);
        boardHandle?.setPapers(note.papers);
        for (const b of note.blocks) {
          if (b.paperTags?.includes(p.slug)) {
            const next = b.paperTags.filter((s) => s !== p.slug);
            if (next.length) b.paperTags = next;
            else delete b.paperTags;
          }
        }
        scheduleSave();
        renderRail();
        renderBlocks();
      });
      const row = el('div', { className: 'rail-paper', draggable: true }, badge, link, rm);
      row.addEventListener('dragstart', (e) => {
        const payload: DraggedPaperPayload = {
          kind: 'paper',
          slug: p.slug,
          label: p.label,
          color: p.color,
          title: p.title,
          ...(p.venue ? { venue: p.venue } : {}),
          ...(p.published ? { published: p.published } : {}),
        };
        draggingPaper = payload;
        workspace.classList.add('dragging-paper');
        e.dataTransfer?.setData(NOTE_DRAG_MIME, JSON.stringify(payload));
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
      });
      row.addEventListener('dragend', () => {
        draggingPaper = null;
        workspace.classList.remove('dragging-paper');
        for (const n of article.querySelectorAll('.paper-drop-over')) n.classList.remove('paper-drop-over');
      });
      papersWrap.append(row);
    }

    if (note.papers.length) {
      papersWrap.append(
        el('span', { className: 'rail-drag-hint', textContent: 'Drag a paper onto any block or the board to tag it' }),
      );
    }

    const addPaperBtn = el('button', { type: 'button', className: 'rail-add-paper', textContent: '+ Link paper' });
    addPaperBtn.addEventListener('click', () => {
      void openPaperPicker();
    });
    papersWrap.append(addPaperBtn);

    const papersToggle = el(
      'button',
      { type: 'button', className: 'rail-heading-toggle', title: railPapersOpen ? 'Collapse papers list' : 'Expand papers list' },
      svg(
        railPapersOpen
          ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>'
          : '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
      ),
      el('span', { textContent: note.papers.length ? `Papers · ${note.papers.length}` : 'Papers' }),
    );
    papersToggle.setAttribute('aria-expanded', String(railPapersOpen));
    papersToggle.addEventListener('click', () => {
      railPapersOpen = !railPapersOpen;
      renderRail();
    });

    rail.replaceChildren(
      railTop,
      el('div', { className: 'rail-section' }, el('h2', { className: 'rail-heading', textContent: 'Contents' }), tocList),
      el('div', { className: 'rail-section' }, papersToggle, ...(railPapersOpen ? [papersWrap] : [])),
    );
  }

  // ---- Wide Paper Search & Link Modal ----
  async function openPaperPicker() {
    const fresh = (await fetch('/api/papers').then((r) => (r.ok ? r.json() : null)).catch(() => null)) as PaperMeta[] | null;
    if (fresh) {
      libraryPapers.splice(0, libraryPapers.length, ...fresh);
    }

    const backdrop = el('div', { className: 'clip-modal-backdrop' });
    const close = () => {
      document.removeEventListener('keydown', onEsc);
      backdrop.remove();
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener('keydown', onEsc);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });

    const searchInput = el('input', {
      type: 'search',
      className: 'paper-search-input',
      placeholder: 'Search papers by title, author, venue, year, or tag…',
      autocomplete: 'off',
    });
    searchInput.setAttribute('aria-label', 'Search library papers');

    let selectedTag: string | null = null;
    const tagCounts = new Map<string, { label: string; count: number }>();
    for (const p of libraryPapers) {
      for (const rawTag of p.tags ?? []) {
        const key = rawTag.toLowerCase();
        const cur = tagCounts.get(key);
        if (cur) cur.count += 1;
        else tagCounts.set(key, { label: rawTag, count: 1 });
      }
    }
    const allTags = [...tagCounts.entries()].sort((a, b) => b[1].count - a[1].count || a[1].label.localeCompare(b[1].label));
    const tagBar = el('div', { className: 'paper-picker-tags' });

    const listEl = el('div', { className: 'clip-modal-list' });
    const closeBtn = el('button', { type: 'button', className: 'clip-modal-close', textContent: '×' });
    closeBtn.setAttribute('aria-label', 'Close paper picker');
    closeBtn.addEventListener('click', close);

    const doneBtn = el('button', { type: 'button', className: 'note-action-btn', textContent: 'Done' });
    doneBtn.addEventListener('click', close);

    const countEl = el('span', { className: 'paper-picker-count' });

    const renderTagBar = () => {
      if (!allTags.length) {
        tagBar.hidden = true;
        return;
      }
      tagBar.hidden = false;
      const allBtn = el(
        'button',
        {
          type: 'button',
          className: `paper-picker-tag-pill${selectedTag === null ? ' active' : ''}`,
          textContent: 'All',
        },
      );
      allBtn.addEventListener('click', () => {
        selectedTag = null;
        renderTagBar();
        renderList();
      });

      const tagBtns = allTags.map(([key, info]) => {
        const active = selectedTag === key;
        const btn = el(
          'button',
          { type: 'button', className: `paper-picker-tag-pill${active ? ' active' : ''}` },
          el('span', { textContent: `#${info.label}` }),
          el('span', { className: 'paper-picker-tag-count', textContent: String(info.count) }),
        );
        btn.addEventListener('click', () => {
          selectedTag = active ? null : key;
          renderTagBar();
          renderList();
        });
        return btn;
      });
      tagBar.replaceChildren(allBtn, ...tagBtns);
    };

    const renderList = () => {
      const q = searchInput.value.trim().toLowerCase();
      const linkedMap = new Map(note.papers.map((p) => [p.slug, p]));
      const matched = libraryPapers.filter((p) => {
        if (selectedTag && !(p.tags ?? []).some((t) => t.toLowerCase() === selectedTag)) {
          return false;
        }
        if (!q) return true;
        const hay = [p.title, ...(p.authors ?? []), ...(p.tags ?? []), p.affiliation ?? '', p.venue ?? '', p.published ?? '']
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      });

      countEl.textContent = `${note.papers.length} linked · ${matched.length} of ${libraryPapers.length} papers`;

      if (!matched.length) {
        listEl.replaceChildren(
          el('div', {
            className: 'paper-link-empty',
            textContent: libraryPapers.length ? 'No papers match your filter.' : 'Add papers in the Papers tab first.',
          }),
        );
        return;
      }

      listEl.replaceChildren(
        ...matched.map((p) => {
          const linked = linkedMap.get(p.slug);
          const metaParts: string[] = [];
          if (p.authors?.length) metaParts.push(p.authors.length > 3 ? `${p.authors[0]} et al.` : p.authors.join(', '));
          if (p.venue) metaParts.push(p.venue);
          if (p.published) metaParts.push(p.published.slice(0, 4));

          const rowTags = p.tags?.length
            ? el(
                'span',
                { className: 'paper-picker-row-tags' },
                ...p.tags.map((t) => {
                  const chip = el('span', {
                    className: `paper-picker-row-tag${selectedTag === t.toLowerCase() ? ' active' : ''}`,
                    textContent: `#${t}`,
                  });
                  chip.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const key = t.toLowerCase();
                    selectedTag = selectedTag === key ? null : key;
                    renderTagBar();
                    renderList();
                  });
                  return chip;
                }),
              )
            : null;

          const status = linked
            ? (() => {
                const badge = el('span', { className: 'paper-badge sm', textContent: linked.label });
                badge.style.background = linked.color;
                return el('span', { className: 'paper-pick-status linked' }, badge, el('span', { textContent: 'Linked' }));
              })()
            : el('span', { className: 'paper-pick-status', textContent: '+ Link' });

          const row = el(
            'button',
            { type: 'button', className: `paper-picker-row${linked ? ' is-linked' : ''}` },
            el(
              'span',
              { className: 'paper-picker-info' },
              el('span', { className: 'paper-picker-title', textContent: p.title }),
              ...(metaParts.length ? [el('span', { className: 'paper-picker-meta', textContent: metaParts.join(' · ') })] : []),
              ...(rowTags ? [rowTags] : []),
            ),
            status,
          );
          row.addEventListener('click', () => {
            if (linked) {
              note.papers = note.papers.filter((x) => x.slug !== p.slug);
              boardHandle?.setPapers(note.papers);
              scheduleSave();
              renderRail();
              renderBlocks();
            } else {
              ensurePaperLinked(p);
              renderBlocks();
            }
            renderList();
          });
          return row;
        }),
      );
    };

    searchInput.addEventListener('input', renderList);
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const firstUnlinked = listEl.querySelector<HTMLButtonElement>('.paper-picker-row:not(.is-linked)');
        if (firstUnlinked) {
          e.preventDefault();
          firstUnlinked.click();
        }
      }
    });

    const modal = el(
      'div',
      { className: 'clip-modal paper-picker-modal', role: 'dialog' },
      el('div', { className: 'clip-modal-head' }, el('h3', { textContent: 'Link papers to this note' }), closeBtn),
      el('div', { className: 'clip-modal-bar paper-picker-bar' }, searchInput, tagBar),
      listEl,
      el('div', { className: 'clip-modal-foot' }, countEl, doneBtn),
    );
    backdrop.append(modal);
    document.body.append(backdrop);
    renderTagBar();
    renderList();
    searchInput.focus();
  }

  // ---- Explain It Back (Claude synthesis review) ----
  const explainSlot = el('div');

  function openExplainItBack() {
    explainAbort?.abort();
    const ac = new AbortController();
    explainAbort = ac;

    const modelSpan = el('span', { className: 'explain-model', textContent: 'thinking…' });
    const bodyEl = el('div', { className: 'explain-body', textContent: '' });

    const addQsBtn = el('button', { type: 'button', className: 'explain-mini-btn', textContent: '+ Add to Open questions', hidden: true });
    const closeBtn = el('button', { type: 'button', className: 'explain-mini-btn', textContent: 'Close' });
    closeBtn.addEventListener('click', () => {
      ac.abort();
      explainSlot.replaceChildren();
    });

    const card = el(
      'div',
      { className: 'explain-card' },
      el(
        'div',
        { className: 'explain-card-head' },
        svg('<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.8 4.6L18 9l-4.2 1.4L12 15l-1.8-4.6L6 9l4.2-1.4z"/></svg>'),
        el('span', { textContent: 'Explain it back' }),
        modelSpan,
        el('div', { className: 'explain-card-actions' }, addQsBtn, closeBtn),
      ),
      bodyEl,
    );
    explainSlot.replaceChildren(card);

    const md = noteToMarkdown(note);
    const prompt =
      'I am consolidating my understanding across multiple research papers. Read my synthesis note below and:\n' +
      '1. Explain my main thesis back to me in 2-3 crisp sentences so I can see if my argument is clear.\n' +
      '2. Flag any subtle tensions, unstated assumptions, or gaps between my prose and the cited quotes/table.\n' +
      '3. Propose 2-3 sharp open questions (each starting with "- ") that would test or deepen my understanding.\n' +
      'Keep it direct, concise, and concrete.';

    let fullText = '';
    void (async () => {
      try {
        await askStream(
          '',
          {
            slug: note.slug,
            model: 'claude',
            action: 'ask',
            question: prompt,
            selection: { exact: md, page: null },
            context: { title: note.title || 'Synthesis note', format: 'plain' },
          },
          (ev) => {
            if (ev.type === 'start' || ev.type === 'done') {
              modelSpan.textContent = ev.model;
            } else if (ev.type === 'delta') {
              fullText += ev.text;
              bodyEl.textContent = fullText;
            } else if (ev.type === 'error') {
              bodyEl.className = 'explain-body error';
              bodyEl.textContent = ev.message;
            }
          },
          ac.signal,
        );
        if (ac.signal.aborted) return;
        const bulletLines = fullText
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => /^[-•*]\s+.+\?/.test(l))
          .map((l) => l.replace(/^[-•*]\s+/, '').trim());
        if (bulletLines.length) {
          addQsBtn.hidden = false;
          addQsBtn.addEventListener('click', () => {
            const listBlock = [...note.blocks].reverse().find((b): b is ListBlock => b.type === 'list');
            if (listBlock) {
              listBlock.items = [...listBlock.items.filter((x) => x.trim()), ...bulletLines];
            } else {
              note.blocks = [
                ...note.blocks,
                { id: newBlockId(), type: 'section', heading: 'Open questions' },
                { id: newBlockId(), type: 'list', items: bulletLines },
              ];
            }
            scheduleSave();
            renderRail();
            renderBlocks();
            addQsBtn.textContent = 'Added';
            addQsBtn.disabled = true;
          });
        }
      } catch (err) {
        if (ac.signal.aborted) return;
        bodyEl.className = 'explain-body error';
        bodyEl.textContent = err instanceof Error ? err.message : 'Could not reach model.';
      }
    })();
  }

  // ---- Clip Picker Modal (pulls real highlights/notes/Q&A from annotations.json) ----
  async function openClipPicker(insertAfterIdx: number | null) {
    interface ClipCandidate {
      paper: PaperMeta;
      quote: string;
      page: number;
      note?: string;
      annotationId: string;
      color: ClipHighlightColor;
    }

    const backdrop = el('div', { className: 'clip-modal-backdrop' });
    const close = () => backdrop.remove();
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });

    const searchInput = el('input', { type: 'search', placeholder: 'Filter highlights, notes, or answers…' });
    const paperSelect = el('select');
    paperSelect.append(el('option', { value: 'all', textContent: 'All papers' }));
    for (const p of libraryPapers) {
      paperSelect.append(el('option', { value: p.slug, textContent: p.title }));
    }

    const listEl = el('div', { className: 'clip-modal-list' }, el('div', { className: 'paper-link-empty', textContent: 'Loading highlights…' }));

    const customBtn = el('button', { type: 'button', className: 'note-action-btn', textContent: '+ Write custom quote' });
    customBtn.addEventListener('click', () => {
      const firstPaper = note.papers[0];
      insertBlockAt(
        {
          id: newBlockId(),
          type: 'clip',
          quote: '',
          ...(firstPaper ? { paperSlug: firstPaper.slug, paperLabel: firstPaper.label } : {}),
          color: 'yellow',
        },
        insertAfterIdx,
      );
      close();
    });

    const closeBtn = el('button', { type: 'button', className: 'clip-modal-close', textContent: '×' });
    closeBtn.setAttribute('aria-label', 'Close clip picker');
    closeBtn.addEventListener('click', close);

    const modal = el(
      'div',
      { className: 'clip-modal', role: 'dialog' },
      el('div', { className: 'clip-modal-head' }, el('h3', { textContent: 'Insert clip from your highlights' }), closeBtn),
      el('div', { className: 'clip-modal-bar' }, searchInput, paperSelect),
      listEl,
      el(
        'div',
        { className: 'clip-modal-foot' },
        el('span', { style: 'font-size:12px;color:#5b6370', textContent: 'Picking from a paper automatically links it to this note.' }),
        customBtn,
      ),
    );
    backdrop.append(modal);
    document.body.append(backdrop);
    searchInput.focus();

    const colorMap: Record<string, ClipHighlightColor> = { mark: 'yellow', green: 'green', red: 'pink', blue: 'blue' };
    const candidates: ClipCandidate[] = [];

    // Load annotations for linked papers first, then remaining library papers
    const linkedSet = new Set(note.papers.map((p) => p.slug));
    const orderedPapers = [...libraryPapers].sort((a, b) => Number(linkedSet.has(b.slug)) - Number(linkedSet.has(a.slug)));

    await Promise.all(
      orderedPapers.slice(0, 24).map(async (p) => {
        try {
          const res = await fetch(`/api/papers/${encodeURIComponent(p.slug)}/annotations`);
          if (!res.ok) return;
          const doc = (await res.json()) as AnnotationDoc;
          for (const ann of doc.annotations) {
            const qSel = getSelector(ann, 'TextQuoteSelector');
            const quote = qSel?.exact?.trim() || ann.body.find((b) => b.purpose === 'replying')?.value?.trim() || ann.body[0]?.value?.trim() || '';
            if (!quote) continue;
            const userNote = ann.body.find((b) => b.purpose === 'commenting')?.value?.trim();
            candidates.push({
              paper: p,
              quote,
              page: ann.target.page,
              ...(userNote ? { note: userNote } : {}),
              annotationId: ann.id,
              color: colorMap[ann.color ?? 'mark'] ?? 'yellow',
            });
          }
        } catch {
          // ignore papers whose annotations fail to load
        }
      }),
    );

    const renderList = () => {
      const q = searchInput.value.trim().toLowerCase();
      const filterSlug = paperSelect.value;
      const matched = candidates.filter((c) => {
        if (filterSlug !== 'all' && c.paper.slug !== filterSlug) return false;
        if (!q) return true;
        return (
          c.quote.toLowerCase().includes(q) ||
          (c.note ?? '').toLowerCase().includes(q) ||
          c.paper.title.toLowerCase().includes(q)
        );
      });

      if (!matched.length) {
        listEl.replaceChildren(
          el('div', {
            className: 'paper-link-empty',
            textContent: candidates.length
              ? 'No matching highlights.'
              : 'No highlights found yet. Highlight text in a paper, or click "Write custom quote" below.',
          }),
        );
        return;
      }

      listEl.replaceChildren(
        ...matched.map((c) => {
          const linked = paperFor(c.paper.slug);
          const badge = el('span', { className: 'paper-badge sm', textContent: linked?.label ?? '·' });
          badge.style.background = linked?.color ?? '#8a929e';
          const item = el(
            'button',
            { type: 'button', className: 'clip-pick-item' },
            el('span', { className: 'clip-pick-quote', textContent: `“${c.quote}”` }),
            el(
              'span',
              { className: 'clip-pick-meta' },
              badge,
              el('span', { textContent: `${c.paper.title} · p. ${c.page}${c.note ? ` · “${c.note}”` : ''}` }),
            ),
          );
          item.addEventListener('click', () => {
            const pLink = ensurePaperLinked(c.paper);
            insertBlockAt(
              {
                id: newBlockId(),
                type: 'clip',
                quote: c.quote,
                paperSlug: pLink.slug,
                paperLabel: pLink.label,
                page: c.page,
                annotationId: c.annotationId,
                color: c.color,
                ...(c.note ? { note: c.note } : {}),
              },
              insertAfterIdx,
            );
            close();
          });
          return item;
        }),
      );
    };

    searchInput.addEventListener('input', renderList);
    paperSelect.addEventListener('change', renderList);
    renderList();
  }

  // ---- Block CRUD, Collapse, Archive & Undo helpers ----
  let archiveOpen = false;
  let undoState: { block: NoteBlock; index: number; timer: number } | null = null;
  const undoSlot = el('div', { className: 'undo-toast-slot' });

  function showUndoToast(block: NoteBlock, index: number) {
    if (undoState) window.clearTimeout(undoState.timer);
    const timer = window.setTimeout(() => {
      undoState = null;
      undoSlot.replaceChildren();
    }, 6000);
    undoState = { block, index, timer };
    const undoBtn = el('button', { type: 'button', className: 'undo-toast-btn', textContent: 'Undo' });
    undoBtn.addEventListener('click', () => {
      if (!undoState) return;
      window.clearTimeout(undoState.timer);
      const { block: restored, index: at } = undoState;
      undoState = null;
      undoSlot.replaceChildren();
      const clamped = Math.min(at, note.blocks.length);
      note.blocks = [...note.blocks.slice(0, clamped), restored, ...note.blocks.slice(clamped)];
      scheduleSave();
      renderRail();
      renderBlocks(restored.id);
      renderArchiveDock();
    });
    undoSlot.replaceChildren(
      el('div', { className: 'undo-toast', role: 'status' }, el('span', { textContent: 'Block deleted' }), undoBtn),
    );
  }

  function blockSummary(block: NoteBlock): { label: string; preview: string } {
    const clip = (s: string, n = 84) => {
      const clean = s.replace(/\s+/g, ' ').trim();
      return clean.length > n ? `${clean.slice(0, n).trimEnd()}…` : clean;
    };
    switch (block.type) {
      case 'section':
        return { label: block.level === 2 ? 'Subheader' : 'Header', preview: clip(block.heading) || 'Untitled header' };
      case 'text':
        return { label: 'Text', preview: clip(block.text) || 'Empty paragraph' };
      case 'clip': {
        const ref = [block.paperLabel ? `[${block.paperLabel}]` : '', block.page ? `p. ${block.page}` : ''].filter(Boolean).join(' ');
        const q = clip(block.quote, 72);
        return { label: 'Clip', preview: [ref, q ? `“${q}”` : 'Empty quote'].filter(Boolean).join(' · ') };
      }
      case 'table':
        return { label: 'Table', preview: `${block.rows.length} rows × ${block.columns.length} cols` };
      case 'list': {
        const nonEmpty = block.items.map((x) => x.trim()).filter(Boolean);
        return {
          label: 'List',
          preview: nonEmpty.length ? `${nonEmpty.length} item${nonEmpty.length === 1 ? '' : 's'} · ${clip(nonEmpty[0]!, 56)}` : 'Empty list',
        };
      }
      case 'figure':
        return { label: 'Figure', preview: clip(block.caption) || (block.artifactId ? 'Image figure' : 'Empty figure') };
      case 'equation':
        return { label: 'Equation', preview: clip(formatMathPreview(block.latex), 64) };
    }
  }

  function visibleIndices(): number[] {
    const out: number[] = [];
    let collapsedLevel: 1 | 2 | null = null;
    for (let i = 0; i < note.blocks.length; i++) {
      const b = note.blocks[i]!;
      if (b.archived) continue;
      if (b.type === 'section') {
        const lvl: 1 | 2 = b.level === 2 ? 2 : 1;
        if (collapsedLevel === 1 && lvl === 2) continue;
        out.push(i);
        collapsedLevel = b.collapsed ? lvl : null;
      } else if (collapsedLevel === null) {
        out.push(i);
      }
    }
    return out;
  }

  /** Returns [start, endExclusive] slice in note.blocks for a collapsed header/subheader (itself + nested active children). */
  function blockGroupRange(idx: number): [number, number] {
    const b = note.blocks[idx];
    if (!b || b.type !== 'section' || !b.collapsed) return [idx, idx + 1];
    const myLevel: 1 | 2 = b.level === 2 ? 2 : 1;
    let end = idx + 1;
    while (end < note.blocks.length) {
      const next = note.blocks[end]!;
      if (!next.archived && next.type === 'section') {
        const nextLevel: 1 | 2 = next.level === 2 ? 2 : 1;
        if (nextLevel <= myLevel) break;
      }
      end += 1;
    }
    return [idx, end];
  }

  function insertBlockAt(block: NoteBlock, afterIdx: number | null, focusId?: string) {
    const idx = afterIdx === null ? note.blocks.length : Math.min(afterIdx + 1, note.blocks.length);
    note.blocks = [...note.blocks.slice(0, idx), block, ...note.blocks.slice(idx)];
    scheduleSave();
    renderRail();
    renderBlocks(focusId ?? block.id);
    renderArchiveDock();
  }

  function moveBlock(idx: number, delta: -1 | 1, preserveFocus = false) {
    const vis = visibleIndices();
    const pos = vis.indexOf(idx);
    if (pos === -1) return;
    const targetPos = pos + delta;
    if (targetPos < 0 || targetPos >= vis.length) return;
    const neighborIdx = vis[targetPos]!;

    const [gStart, gEnd] = blockGroupRange(idx);
    const [nStart, nEnd] = blockGroupRange(neighborIdx);
    const movedId = note.blocks[idx]!.id;

    const copy = [...note.blocks];
    const group = copy.slice(gStart, gEnd);
    if (delta === -1) {
      copy.splice(gStart, gEnd - gStart);
      copy.splice(nStart, 0, ...group);
    } else {
      const insertAt = nEnd - (gEnd - gStart);
      copy.splice(gStart, gEnd - gStart);
      copy.splice(insertAt, 0, ...group);
    }
    note.blocks = copy;
    scheduleSave();
    renderRail();
    renderBlocks(preserveFocus ? movedId : undefined);
  }

  function toggleCollapseBlock(idx: number) {
    const b = note.blocks[idx];
    if (!b) return;
    if (b.collapsed) delete b.collapsed;
    else b.collapsed = true;
    scheduleSave();
    renderBlocks();
  }

  function archiveBlock(idx: number) {
    const b = note.blocks[idx];
    if (!b) return;
    b.archived = true;
    scheduleSave();
    renderRail();
    renderBlocks();
    renderArchiveDock();
  }

  function restoreBlock(idx: number) {
    const b = note.blocks[idx];
    if (!b) return;
    delete b.archived;
    scheduleSave();
    renderRail();
    renderBlocks(b.id);
    renderArchiveDock();
  }

  function removeBlock(idx: number, withUndo = true) {
    const removed = note.blocks[idx];
    if (!removed) return;
    note.blocks = note.blocks.filter((_, i) => i !== idx);
    scheduleSave();
    renderRail();
    renderBlocks();
    renderArchiveDock();
    if (withUndo) showUndoToast(removed, idx);
  }

  function triggerSlashAction(kind: SlashBlockKind, afterIdx: number | null) {
    slashOpen = false;
    slashInsertAfterIdx = null;
    renderSlashDock();

    switch (kind) {
      case 'text':
        insertBlockAt({ id: newBlockId(), type: 'text', text: '' }, afterIdx);
        break;
      case 'header':
        insertBlockAt({ id: newBlockId(), type: 'section', level: 1, heading: '' }, afterIdx);
        break;
      case 'subheader':
        insertBlockAt({ id: newBlockId(), type: 'section', level: 2, heading: '' }, afterIdx);
        break;
      case 'clip':
        void openClipPicker(afterIdx);
        break;
      case 'table': {
        const rows = note.papers.length
          ? note.papers.map((p) => [p.label, '', '', ''])
          : [
              ['A', '', '', ''],
              ['B', '', '', ''],
            ];
        insertBlockAt({ id: newBlockId(), type: 'table', columns: ['Paper', 'Model', 'Method', 'Finding'], rows }, afterIdx);
        break;
      }
      case 'figure':
        insertBlockAt({ id: newBlockId(), type: 'figure', caption: '' }, afterIdx);
        break;
      case 'sketch':
        if (!boardVisible) toggleBoard(true);
        boardHandle?.addSticky('Sketch idea here…');
        break;
      case 'equation':
        insertBlockAt({ id: newBlockId(), type: 'equation', latex: '' }, afterIdx);
        break;
      case 'list':
        insertBlockAt({ id: newBlockId(), type: 'list', items: [''] }, afterIdx);
        break;
    }
  }

  // ---- Header (Kicker, Title, Lede, Distill Metadata Bar) ----
  const kickerInput = el('input', {
    type: 'text',
    className: 'ed-field note-kicker',
    value: note.kicker,
    placeholder: '',
    hidden: !note.kicker.trim(),
  });
  kickerInput.setAttribute('aria-label', 'Note label');
  kickerInput.addEventListener('input', () => {
    note.kicker = kickerInput.value;
    scheduleSave();
  });

  const titleTa = makeAutoTextarea({
    className: 'note-title',
    value: note.title,
    placeholder: 'What question are you consolidating?',
    ariaLabel: 'Note title',
    onInput: (val) => {
      note.title = val;
      updatePageTitle();
      scheduleSave();
    },
    onKeyDown: (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        ledeTa.focus();
      }
    },
  });

  const ledeTa = makeAutoTextarea({
    className: 'note-lede',
    value: note.lede,
    placeholder: 'Write a crisp two-sentence synthesis of what these papers say and where they disagree…',
    ariaLabel: 'Note summary',
    onInput: (val) => {
      note.lede = val;
      scheduleSave();
    },
  });

  const explainBtn = el(
    'button',
    { type: 'button', className: 'note-action-btn' },
    svg('<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.8 4.6L18 9l-4.2 1.4L12 15l-1.8-4.6L6 9l4.2-1.4z"/></svg>'),
    'Explain it back',
  );
  explainBtn.addEventListener('click', () => openExplainItBack());

  const exportWrap = el('div', { className: 'export-wrap' });
  const exportBtn = el(
    'button',
    { type: 'button', className: 'note-action-btn' },
    svg('<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>'),
    'Export',
  );
  const exportMenu = el('div', { className: 'export-menu', hidden: true });
  const dlMd = el('button', { type: 'button', textContent: 'Download Markdown (.md)' });
  dlMd.addEventListener('click', () => {
    downloadBlob(`${note.slug}.md`, noteToMarkdown(note), 'text/markdown;charset=utf-8');
    exportMenuOpen = false;
    exportMenu.hidden = true;
  });
  const dlHtml = el('button', { type: 'button', textContent: 'Download Distill HTML (.html)' });
  dlHtml.addEventListener('click', () => {
    const artifactUrls: Record<string, string> = {};
    for (const b of note.blocks) {
      if (b.type === 'figure' && b.artifactId) {
        artifactUrls[b.artifactId] = `${location.origin}/api/notes/${encodeURIComponent(note.slug)}/artifacts/${encodeURIComponent(b.artifactId)}`;
      }
    }
    downloadBlob(`${note.slug}.html`, noteToDistillHtml(note, artifactUrls), 'text/html;charset=utf-8');
    exportMenuOpen = false;
    exportMenu.hidden = true;
  });
  const copyMd = el('button', { type: 'button', textContent: 'Copy Markdown' });
  copyMd.addEventListener('click', async () => {
    await navigator.clipboard?.writeText(noteToMarkdown(note)).catch(() => {});
    exportMenuOpen = false;
    exportMenu.hidden = true;
    setSaveIndicator('saved', 'Copied Markdown');
    window.setTimeout(() => setSaveIndicator('saved'), 1800);
  });
  exportMenu.append(dlMd, dlHtml, copyMd);
  exportBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    exportMenuOpen = !exportMenuOpen;
    exportMenu.hidden = !exportMenuOpen;
  });
  exportWrap.append(exportBtn, exportMenu);

  const noteCollapseBtn = el(
    'button',
    { type: 'button', className: 'note-action-btn', title: 'Collapse note to focus on the board' },
    svg('<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>'),
    'Hide note',
  );

  const boardToggleBtn = el(
    'button',
    { type: 'button', className: 'note-action-btn active' },
    svg('<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/></svg>'),
    'Board',
  );

  function syncPaneLayout() {
    rail.classList.toggle('hidden', !railVisible);
    railExpandStrip.hidden = railVisible;

    mainCol.classList.toggle('hidden', !noteVisible);
    noteExpandStrip.hidden = noteVisible;

    boardPane.classList.toggle('hidden', !boardVisible);
    boardExpandStrip.hidden = boardVisible;
    boardPane.classList.toggle('expanded-full', boardVisible && !noteVisible);

    if (boardVisible && !noteVisible) {
      if (boardPane.style.flexBasis) savedBoardWidth = boardPane.style.flexBasis;
      boardPane.style.flexBasis = '';
    } else if (boardVisible && noteVisible && savedBoardWidth) {
      boardPane.style.flexBasis = savedBoardWidth;
    }

    resizer.style.display = noteVisible && boardVisible ? '' : 'none';
    boardToggleBtn.classList.toggle('active', boardVisible);

    requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'));
      if (noteVisible) resizeAllTextareas();
    });
  }

  function toggleRail(next: boolean) {
    railVisible = next;
    syncPaneLayout();
  }

  function toggleNote(next: boolean) {
    noteVisible = next;
    if (!noteVisible && !boardVisible) boardVisible = true;
    syncPaneLayout();
  }

  function toggleBoard(next: boolean) {
    boardVisible = next;
    if (!boardVisible && !noteVisible) noteVisible = true;
    syncPaneLayout();
  }

  noteCollapseBtn.addEventListener('click', () => toggleNote(false));
  boardToggleBtn.addEventListener('click', () => toggleBoard(!boardVisible));

  const metaBar = el(
    'div',
    { className: 'note-meta-bar' },
    saveStateEl,
    el('span', { className: 'note-meta-spacer' }),
    explainBtn,
    exportWrap,
    noteCollapseBtn,
    boardToggleBtn,
  );

  // ---- Blocks Rendering ----
  const blocksEl = el('div', { className: 'note-blocks' });

  function collapseChevron(block: NoteBlock, idx: number): HTMLButtonElement {
    const isCollapsed = Boolean(block.collapsed);
    const btn = el(
      'button',
      {
        type: 'button',
        className: `blk-collapse-gutter${isCollapsed ? ' collapsed' : ''}`,
        title: isCollapsed ? 'Expand block' : 'Collapse block',
      },
      svg(
        isCollapsed
          ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>'
          : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
      ),
    );
    btn.setAttribute('aria-label', isCollapsed ? 'Expand block' : 'Collapse block');
    btn.setAttribute('aria-expanded', String(!isCollapsed));
    btn.addEventListener('click', () => toggleCollapseBlock(idx));
    return btn;
  }

  function blockControls(idx: number, extra: Node[] = []): HTMLElement {
    const block = note.blocks[idx]!;
    const vis = visibleIndices();
    const visPos = vis.indexOf(idx);

    const collapseBtn = el(
      'button',
      {
        type: 'button',
        className: 'blk-btn',
        title: block.collapsed ? 'Expand block' : 'Collapse block',
      },
      svg(
        block.collapsed
          ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>'
          : '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
      ),
    );
    collapseBtn.addEventListener('click', () => toggleCollapseBlock(idx));

    const up = el('button', { type: 'button', className: 'blk-btn', textContent: '↑', title: 'Move block up (Alt+↑)' });
    up.disabled = visPos <= 0;
    up.addEventListener('click', () => moveBlock(idx, -1));

    const down = el('button', { type: 'button', className: 'blk-btn', textContent: '↓', title: 'Move block down (Alt+↓)' });
    down.disabled = visPos === -1 || visPos >= vis.length - 1;
    down.addEventListener('click', () => moveBlock(idx, 1));

    const archiveBtn = el(
      'button',
      { type: 'button', className: 'blk-btn', title: 'Archive block (hide without deleting)' },
      svg('<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>'),
    );
    archiveBtn.setAttribute('aria-label', 'Archive block');
    archiveBtn.addEventListener('click', () => archiveBlock(idx));

    const del = el(
      'button',
      { type: 'button', className: 'blk-btn del', title: 'Delete block' },
      svg('<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/></svg>'),
    );
    del.setAttribute('aria-label', 'Delete block');
    del.addEventListener('click', () => removeBlock(idx));

    return el('div', { className: 'block-tools' }, ...extra, collapseBtn, up, down, archiveBtn, del);
  }

  function tagBlockWithPaper(block: NoteBlock, paper: DraggedPaperPayload) {
    if ((block.type === 'clip' || block.type === 'figure') && !block.paperSlug) {
      block.paperSlug = paper.slug;
      block.paperLabel = paper.label;
    } else if ((block.type === 'clip' || block.type === 'figure') && block.paperSlug === paper.slug) {
      return;
    } else {
      const cur = block.paperTags ?? [];
      if (cur.includes(paper.slug)) return;
      block.paperTags = [...cur, paper.slug];
    }
    scheduleSave();
    renderBlocks();
  }

  function untagBlockPaper(block: NoteBlock, paperSlug: string) {
    const next = (block.paperTags ?? []).filter((s) => s !== paperSlug);
    if (next.length) block.paperTags = next;
    else delete block.paperTags;
    scheduleSave();
    renderBlocks();
  }

  function renderBlockPaperTags(block: NoteBlock): HTMLElement | null {
    const linked = (block.paperTags ?? [])
      .map((slug) => note.papers.find((p) => p.slug === slug))
      .filter((p): p is NotePaperLink => Boolean(p));
    if (!linked.length) return null;

    const wrap = el('div', { className: 'block-paper-tags' });
    for (const raw of linked) {
      const p = resolvePaperDetails(raw);
      const citation = formatPaperCitation(p);
      const dot = el('span', { className: 'block-paper-tag-dot' });
      dot.style.background = p.color;
      dot.setAttribute('aria-hidden', 'true');

      const link = el(
        'a',
        {
          className: 'block-paper-tag-link',
          href: `/?paper=${encodeURIComponent(p.slug)}`,
          target: '_blank',
          rel: 'noopener noreferrer',
        },
        dot,
        el('span', { className: 'block-paper-tag-cite', textContent: citation }),
      );
      link.setAttribute('aria-label', `Open ${p.title}`);

      const rm = el('button', {
        type: 'button',
        className: 'block-paper-tag-rm',
        textContent: '×',
        title: `Remove ${citation} reference`,
      });
      rm.setAttribute('aria-label', `Remove ${citation} reference`);
      rm.addEventListener('click', (e) => {
        e.stopPropagation();
        untagBlockPaper(block, p.slug);
      });

      const popBadge = el('span', { className: 'paper-badge sm', textContent: p.label });
      popBadge.style.background = p.color;
      const authorLine = p.authors?.length
        ? p.authors.length > 3
          ? `${p.authors.slice(0, 3).join(', ')} et al.`
          : p.authors.join(', ')
        : '';
      const venueLine = shortVenue(p);
      const popBody = el(
        'div',
        { className: 'block-paper-tag-popover-body' },
        el('div', { className: 'block-paper-tag-popover-title', textContent: p.title }),
        ...(authorLine ? [el('div', { className: 'block-paper-tag-popover-authors', textContent: authorLine })] : []),
        ...(venueLine ? [el('div', { className: 'block-paper-tag-popover-meta', textContent: venueLine })] : []),
      );
      const popover = el('div', { className: 'block-paper-tag-popover', role: 'tooltip' }, popBadge, popBody);

      const chip = el('span', { className: 'block-paper-tag' }, link, rm, popover);
      chip.style.setProperty('--tag-color', p.color);
      wrap.append(chip);
    }
    return wrap;
  }

  function attachPaperDropTarget(node: HTMLElement, block: NoteBlock) {
    node.addEventListener('dragover', (e) => {
      if (!draggingPaper) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      node.classList.add('paper-drop-over');
    });
    node.addEventListener('dragleave', (e) => {
      if (!node.contains(e.relatedTarget as Node | null)) {
        node.classList.remove('paper-drop-over');
      }
    });
    node.addEventListener('drop', (e) => {
      node.classList.remove('paper-drop-over');
      const raw = e.dataTransfer?.getData(NOTE_DRAG_MIME);
      const payload = raw ? (JSON.parse(raw) as { kind?: string }) : draggingPaper;
      if (!payload || payload.kind !== 'paper') return;
      e.preventDefault();
      e.stopPropagation();
      tagBlockWithPaper(block, payload as DraggedPaperPayload);
    });
  }

  function renderCollapsedBlock(block: NoteBlock, idx: number): HTMLElement {
    const { label, preview } = blockSummary(block);
    const bar = el(
      'button',
      { type: 'button', className: 'block-collapsed-bar' },
      svg('<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>'),
      el('span', { className: 'collapsed-kind', textContent: label }),
      el('span', { className: 'collapsed-preview', textContent: preview }),
    );
    const miniBadges = (block.paperTags ?? [])
      .map((s) => note.papers.find((p) => p.slug === s))
      .filter((p): p is NotePaperLink => Boolean(p));
    for (const p of miniBadges) {
      const b = el('span', { className: 'paper-badge sm', textContent: p.label, title: p.title });
      b.style.background = p.color;
      bar.append(b);
    }
    bar.addEventListener('click', () => toggleCollapseBlock(idx));
    const wrap = el('div', { className: 'note-block is-collapsed' }, bar, blockControls(idx));
    wrap.dataset.blockId = block.id;
    attachPaperDropTarget(wrap, block);
    return wrap;
  }

  function renderSectionBlock(block: SectionBlock, idx: number, numLabel: string, hiddenCount: number): HTMLElement {
    const isSub = block.level === 2;
    const input = el('input', {
      type: 'text',
      className: `ed-field block-section-input${isSub ? ' is-sub' : ''}`,
      value: block.heading,
      placeholder: isSub ? 'Subheader…' : 'Header…',
    });
    input.setAttribute('aria-label', `${isSub ? 'Subheader' : 'Header'} ${numLabel}`);
    input.addEventListener('input', () => {
      block.heading = input.value;
      scheduleSave();
      renderRail();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        insertBlockAt({ id: newBlockId(), type: 'text', text: '' }, idx);
      }
    });

    const levelBtn = el('button', {
      type: 'button',
      className: 'blk-btn board-send',
      textContent: isSub ? 'H2' : 'H1',
      title: isSub ? 'Promote to Header (H1)' : 'Demote to Subheader (H2)',
    });
    levelBtn.addEventListener('click', () => {
      block.level = isSub ? 1 : 2;
      scheduleSave();
      renderRail();
      renderBlocks();
    });

    const badgeBtn = el('button', {
      type: 'button',
      className: `section-badge-btn ${block.badge ?? 'none'}`,
      textContent: block.badge ?? '+ tag',
      title: 'Cycle tag: none · tension · claim · settled',
    });
    badgeBtn.addEventListener('click', () => {
      const cur = BADGE_CYCLE.indexOf(block.badge);
      const next = BADGE_CYCLE[(cur + 1) % BADGE_CYCLE.length];
      if (next) block.badge = next;
      else delete block.badge;
      scheduleSave();
      renderBlocks();
    });

    const collapsedPill =
      block.collapsed && hiddenCount > 0
        ? (() => {
            const p = el('button', {
              type: 'button',
              className: 'section-collapsed-pill',
              textContent: `${hiddenCount} block${hiddenCount === 1 ? '' : 's'} hidden`,
              title: 'Click to expand section',
            });
            p.addEventListener('click', () => toggleCollapseBlock(idx));
            return p;
          })()
        : null;

    const wrap = el(
      'div',
      { className: `note-block block-section${isSub ? ' is-sub' : ''}${block.collapsed ? ' is-collapsed' : ''}` },
      collapseChevron(block, idx),
      el('span', { className: `block-section-num${isSub ? ' is-sub' : ''}`, textContent: numLabel }),
      input,
      badgeBtn,
      ...(collapsedPill ? [collapsedPill] : []),
      blockControls(idx, [levelBtn]),
    );
    wrap.dataset.blockId = block.id;
    return wrap;
  }

  function makeFormatButtons(getTarget: () => HTMLElement | null): HTMLElement[] {
    const apply = (cmd: 'bold' | 'italic') => {
      const target = getTarget();
      if (!target) return;
      const sel = window.getSelection();
      const inside = sel && sel.rangeCount > 0 && target.contains(sel.anchorNode);
      if (!inside) target.focus();
      document.execCommand(cmd);
      target.dispatchEvent(new Event('input', { bubbles: true }));
    };

    const boldBtn = el('button', {
      type: 'button',
      className: 'blk-btn blk-fmt-btn',
      textContent: 'B',
      title: 'Bold (⌘B)',
    });
    boldBtn.style.fontWeight = '700';
    boldBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      apply('bold');
    });

    const italicBtn = el('button', {
      type: 'button',
      className: 'blk-btn blk-fmt-btn',
      textContent: 'I',
      title: 'Italic (⌘I)',
    });
    italicBtn.style.fontStyle = 'italic';
    italicBtn.style.fontFamily = 'var(--serif)';
    italicBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      apply('italic');
    });

    return [boldBtn, italicBtn];
  }

  function renderTextBlock(block: TextBlock, idx: number): HTMLElement {
    const ed = makeRichEditable({
      className: 'block-text',
      value: block.text,
      placeholder: 'Write your synthesis… (type / to insert a block)',
      ariaLabel: 'Paragraph',
      onInput: (val) => {
        if (val === '/') {
          block.text = '';
          ed.innerHTML = '';
          slashOpen = true;
          slashInsertAfterIdx = idx;
          renderSlashDock();
          return;
        }
        block.text = val;
        scheduleSave();
      },
      onKeyDown: (e) => {
        if (e.key === 'Backspace' && !block.text && note.blocks.length > 1) {
          e.preventDefault();
          removeBlock(idx);
        }
      },
    });
    const wrap = el('div', { className: 'note-block' }, ed, blockControls(idx, makeFormatButtons(() => ed)));
    wrap.dataset.blockId = block.id;
    return wrap;
  }

  function renderClipBlock(block: ClipBlock, idx: number): HTMLElement {
    const pLink = paperFor(block.paperSlug) ?? paperFor(block.paperLabel);
    const quoteMark = el('div', { className: 'clip-quote-mark' });
    quoteMark.dataset.color = block.color ?? 'yellow';
    const quoteTa = makeAutoTextarea({
      className: 'clip-quote-wrap',
      value: block.quote,
      placeholder: 'Paste or type a quote from a paper…',
      ariaLabel: 'Quoted text',
      onInput: (val) => {
        block.quote = val;
        scheduleSave();
      },
    });
    quoteMark.append(quoteTa);

    const badge = el('span', { className: 'paper-badge sm', textContent: pLink?.label ?? block.paperLabel ?? '?' });
    badge.style.background = pLink?.color ?? '#2f5bea';

    const paperSelect = el('select', { className: 'clip-inline-input clip-paper-select' });
    paperSelect.append(el('option', { value: '', textContent: 'Paper…' }));
    for (const p of note.papers) {
      const shortTitle = p.title.length > 26 ? `${p.title.slice(0, 26).trimEnd()}…` : p.title;
      const opt = el('option', { value: p.slug, textContent: `${p.label} · ${shortTitle}` });
      if (p.slug === pLink?.slug) opt.selected = true;
      paperSelect.append(opt);
    }
    paperSelect.addEventListener('change', () => {
      const chosen = note.papers.find((p) => p.slug === paperSelect.value);
      if (chosen) {
        block.paperSlug = chosen.slug;
        block.paperLabel = chosen.label;
      } else {
        delete block.paperSlug;
        delete block.paperLabel;
      }
      scheduleSave();
      renderBlocks();
    });

    const pageInput = el('input', {
      type: 'text',
      className: 'clip-inline-input',
      value: block.page ? `p. ${block.page}` : '',
      placeholder: 'p. 5',
    });
    pageInput.setAttribute('aria-label', 'Page number');
    pageInput.addEventListener('change', () => {
      const num = parseInt(pageInput.value.replace(/[^0-9]/g, ''), 10);
      if (Number.isFinite(num) && num > 0) {
        block.page = num;
        pageInput.value = `p. ${num}`;
      } else {
        delete block.page;
        pageInput.value = '';
      }
      scheduleSave();
    });

    const secInput = el('input', {
      type: 'text',
      className: 'clip-inline-input',
      value: block.section ?? '',
      placeholder: '§4.1',
    });
    secInput.setAttribute('aria-label', 'Section reference');
    secInput.addEventListener('input', () => {
      const v = secInput.value.trim();
      if (v) block.section = v;
      else delete block.section;
      scheduleSave();
    });

    const openLink = pLink
      ? el('a', {
          className: 'clip-cite-link',
          href: `/?paper=${encodeURIComponent(pLink.slug)}`,
          target: '_blank',
          rel: 'noopener noreferrer',
          textContent: '↗',
          title: `Open ${pLink.title}`,
        })
      : el('span');

    const dots = el('span', { className: 'clip-colors' });
    for (const c of CLIP_COLORS) {
      const dot = el('button', { type: 'button', className: 'clip-color-dot', title: c.label });
      dot.style.background = c.hex;
      dot.dataset.active = String((block.color ?? 'yellow') === c.id);
      dot.addEventListener('click', () => {
        block.color = c.id;
        scheduleSave();
        renderBlocks();
      });
      dots.append(dot);
    }

    const bq = el(
      'blockquote',
      { className: 'block-clip', draggable: true },
      quoteMark,
      el('div', { className: 'clip-meta-row' }, badge, paperSelect, pageInput, secInput, openLink, dots),
    );

    const dragPayload = () => ({
      kind: 'clip' as const,
      quote: block.quote || 'Quote',
      ...(pLink ? { paperLabel: pLink.label, paperColor: pLink.color } : block.paperLabel ? { paperLabel: block.paperLabel } : {}),
      ...(block.page ? { page: block.page } : {}),
      ...(block.section ? { section: block.section } : {}),
    });

    bq.addEventListener('dragstart', (e) => {
      e.dataTransfer?.setData(NOTE_DRAG_MIME, JSON.stringify(dragPayload()));
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
    });

    const sendBtn = el('button', { type: 'button', className: 'blk-btn board-send', textContent: '→ Board', title: 'Place quote on the side board' });
    sendBtn.addEventListener('click', () => {
      if (!boardVisible) toggleBoard(true);
      boardHandle?.addClip(dragPayload());
    });

    const wrap = el('div', { className: 'note-block' }, bq, blockControls(idx, [sendBtn]));
    wrap.dataset.blockId = block.id;
    return wrap;
  }

  function renderTableBlock(block: TableBlock, idx: number): HTMLElement {
    const table = el('table', { className: 'cmp' });
    const theadRow = el('tr');
    block.columns.forEach((col, ci) => {
      const th = el('th', { scope: 'col' });
      const inp = el('input', { type: 'text', value: col, placeholder: 'Column' });
      inp.addEventListener('input', () => {
        block.columns[ci] = inp.value;
        scheduleSave();
      });
      th.append(inp);
      theadRow.append(th);
    });
    theadRow.append(el('th', { style: 'width:24px' }));
    table.append(el('thead', {}, theadRow));

    const tbody = el('tbody');
    block.rows.forEach((row, ri) => {
      const tr = el('tr');
      block.columns.forEach((_, ci) => {
        const val = row[ci] ?? '';
        const cell = ci === 0 ? el('th', { scope: 'row' }) : el('td');
        const pLink = ci === 0 ? paperFor(val.trim()) : undefined;
        if (pLink) {
          cell.style.fontWeight = '700';
          cell.style.color = pLink.color;
        }
        const inp = makeAutoTextarea({
          className: '',
          value: val,
          placeholder: ci === 0 ? 'A' : '…',
          ariaLabel: `${block.columns[ci] || 'Cell'} row ${ri + 1}`,
          onInput: (nextVal) => {
            while (row.length < block.columns.length) row.push('');
            row[ci] = nextVal;
            if (ci === 0) {
              const matched = paperFor(nextVal.trim());
              cell.style.fontWeight = matched ? '700' : '';
              cell.style.color = matched ? matched.color : '';
            }
            scheduleSave();
          },
        });
        cell.append(inp);
        tr.append(cell);
      });
      const delRowBtn = el('button', { type: 'button', className: 'cmp-row-del', textContent: '×', title: 'Remove row' });
      delRowBtn.addEventListener('click', () => {
        block.rows.splice(ri, 1);
        scheduleSave();
        renderBlocks();
      });
      tr.append(el('td', {}, delRowBtn));
      tbody.append(tr);
    });
    table.append(tbody);

    const addRow = el('button', { type: 'button', className: 'table-mini-btn', textContent: '+ Row' });
    addRow.addEventListener('click', () => {
      block.rows.push(block.columns.map(() => ''));
      scheduleSave();
      renderBlocks();
    });
    const addCol = el('button', { type: 'button', className: 'table-mini-btn', textContent: '+ Column' });
    addCol.addEventListener('click', () => {
      block.columns.push('Dimension');
      for (const r of block.rows) r.push('');
      scheduleSave();
      renderBlocks();
    });

    const wrap = el(
      'div',
      { className: 'note-block block-table-wrap' },
      el('div', { className: 'cmp-scroll' }, table),
      el('div', { className: 'table-footer-actions' }, addRow, addCol),
      blockControls(idx),
    );
    wrap.dataset.blockId = block.id;
    return wrap;
  }

  function renderListBlock(block: ListBlock, idx: number): HTMLElement {
    const ul = el('ul', { className: 'block-list' });
    let lastFocusedItem: HTMLElement | null = null;
    block.items.forEach((item, ii) => {
      const ed = makeRichEditable({
        className: 'block-list-item',
        value: item,
        placeholder: 'Add an open question or point…',
        ariaLabel: `List item ${ii + 1}`,
        onInput: (val) => {
          block.items[ii] = val;
          scheduleSave();
        },
        onKeyDown: (e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            block.items.splice(ii + 1, 0, '');
            scheduleSave();
            renderBlocks(`${block.id}:${ii + 1}`);
          } else if (e.key === 'Backspace' && !block.items[ii] && block.items.length > 1) {
            e.preventDefault();
            block.items.splice(ii, 1);
            scheduleSave();
            renderBlocks(`${block.id}:${Math.max(0, ii - 1)}`);
          }
        },
      });
      ed.dataset.itemKey = `${block.id}:${ii}`;
      ed.addEventListener('focus', () => {
        lastFocusedItem = ed;
      });
      ul.append(el('li', {}, ed));
    });

    const addBtn = el('button', { type: 'button', className: 'block-list-add', textContent: '+ Add item' });
    addBtn.addEventListener('click', () => {
      block.items.push('');
      scheduleSave();
      renderBlocks(`${block.id}:${block.items.length - 1}`);
    });

    const fmtBtns = makeFormatButtons(() => lastFocusedItem ?? ul.querySelector<HTMLElement>('.ed-rich'));
    const wrap = el('div', { className: 'note-block' }, ul, addBtn, blockControls(idx, fmtBtns));
    wrap.dataset.blockId = block.id;
    return wrap;
  }

  function renderFigureBlock(block: FigureBlock, idx: number): HTMLElement {
    const pLink = paperFor(block.paperSlug) ?? paperFor(block.paperLabel);
    const imgUrl = block.artifactId
      ? `/api/notes/${encodeURIComponent(note.slug)}/artifacts/${encodeURIComponent(block.artifactId)}`
      : null;

    const uploadFile = async (file: File) => {
      const id = `fig_${crypto.randomUUID().slice(0, 10)}`;
      const res = await fetch(`/api/notes/${encodeURIComponent(note.slug)}/artifacts/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': file.type || 'image/png' },
        body: file,
      });
      if (!res.ok) return;
      block.artifactId = id;
      scheduleSave();
      renderBlocks();
    };

    const fileInput = el('input', { type: 'file', accept: 'image/*', hidden: true });
    fileInput.addEventListener('change', () => {
      const f = fileInput.files?.[0];
      if (f) void uploadFile(f);
    });

    const bodyNode = imgUrl
      ? el('img', { src: imgUrl, alt: block.caption || 'Figure crop' })
      : el('div', {
          className: 'figure-upload-zone',
          textContent: 'Click to upload a figure crop, or paste an image from your clipboard',
          tabIndex: 0,
        });

    if (!imgUrl) {
      bodyNode.addEventListener('click', () => fileInput.click());
      bodyNode.addEventListener('paste', (e) => {
        const file = Array.from((e as ClipboardEvent).clipboardData?.files ?? []).find((f) => f.type.startsWith('image/'));
        if (file) {
          e.preventDefault();
          void uploadFile(file);
        }
      });
    }

    const paperSelect = el('select');
    paperSelect.append(el('option', { value: '', textContent: 'Paper…' }));
    for (const p of note.papers) {
      const opt = el('option', { value: p.slug, textContent: `${p.label} · ${p.title}` });
      if (p.slug === pLink?.slug) opt.selected = true;
      paperSelect.append(opt);
    }
    paperSelect.addEventListener('change', () => {
      const chosen = note.papers.find((p) => p.slug === paperSelect.value);
      if (chosen) {
        block.paperSlug = chosen.slug;
        block.paperLabel = chosen.label;
      } else {
        delete block.paperSlug;
        delete block.paperLabel;
      }
      scheduleSave();
      renderBlocks();
    });

    const capInput = el('input', { type: 'text', value: block.caption, placeholder: 'Figure caption (e.g. Fig. 3, layer-wise patching)…' });
    capInput.addEventListener('input', () => {
      block.caption = capInput.value;
      scheduleSave();
    });

    const figEl = el(
      'figure',
      { className: 'block-figure', draggable: Boolean(imgUrl) },
      fileInput,
      bodyNode,
      el('figcaption', { className: 'figure-caption-row' }, paperSelect, capInput),
    );

    const extraBtns: Node[] = [];
    if (imgUrl) {
      const payload = () => ({
        kind: 'figure' as const,
        imageUrl: imgUrl,
        ...(block.artifactId ? { artifactId: block.artifactId } : {}),
        ...(block.caption ? { caption: block.caption } : {}),
        ...(pLink ? { paperLabel: pLink.label } : block.paperLabel ? { paperLabel: block.paperLabel } : {}),
        ...(block.page ? { page: block.page } : {}),
      });
      figEl.addEventListener('dragstart', (e) => {
        e.dataTransfer?.setData(NOTE_DRAG_MIME, JSON.stringify(payload()));
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
      });
      const sendBtn = el('button', { type: 'button', className: 'blk-btn board-send', textContent: '→ Board', title: 'Place figure on the side board' });
      sendBtn.addEventListener('click', () => {
        if (!boardVisible) toggleBoard(true);
        void boardHandle?.addFigure(payload());
      });
      extraBtns.push(sendBtn);
    }

    const wrap = el('div', { className: 'note-block' }, figEl, blockControls(idx, extraBtns));
    wrap.dataset.blockId = block.id;
    return wrap;
  }

  function renderEquationBlock(block: EquationBlock, idx: number): HTMLElement {
    const preview = el('div', { className: 'eq-preview', textContent: formatMathPreview(block.latex) });
    const srcTa = makeAutoTextarea({
      className: 'eq-source',
      value: block.latex,
      placeholder: '\\Delta L = L(\\text{clean}) - L(\\text{patched})',
      ariaLabel: 'Equation LaTeX',
      onInput: (val) => {
        block.latex = val;
        preview.textContent = formatMathPreview(val);
        scheduleSave();
      },
    });
    const capInput = el('input', {
      type: 'text',
      className: 'ed-field eq-caption',
      value: block.caption ?? '',
      placeholder: 'Optional equation note or variable key…',
    });
    capInput.addEventListener('input', () => {
      const v = capInput.value.trim();
      if (v) block.caption = v;
      else delete block.caption;
      scheduleSave();
    });

    const wrap = el('div', { className: 'note-block block-equation' }, preview, srcTa, capInput, blockControls(idx));
    wrap.dataset.blockId = block.id;
    return wrap;
  }

  function renderBlocks(focusKey?: string) {
    let secNum = 0;
    let subNum = 0;
    let collapsedLevel: 1 | 2 | null = null;
    const nodes: HTMLElement[] = [];

    for (let idx = 0; idx < note.blocks.length; idx++) {
      const b = note.blocks[idx]!;
      if (b.archived) continue;

      if (b.type === 'section') {
        const myLevel: 1 | 2 = b.level === 2 ? 2 : 1;
        let numLabel: string;
        if (myLevel === 2) {
          subNum += 1;
          numLabel = secNum > 0 ? `${secNum}.${subNum}` : `${subNum}`;
        } else {
          secNum += 1;
          subNum = 0;
          numLabel = String(secNum);
        }
        if (collapsedLevel === 1 && myLevel === 2) continue;

        let hiddenCount = 0;
        if (b.collapsed) {
          for (let j = idx + 1; j < note.blocks.length; j++) {
            const nb = note.blocks[j]!;
            if (nb.archived) continue;
            if (nb.type === 'section') {
              const nl: 1 | 2 = nb.level === 2 ? 2 : 1;
              if (nl <= myLevel) break;
            }
            hiddenCount += 1;
          }
        }
        collapsedLevel = b.collapsed ? myLevel : null;
        const secNode = renderSectionBlock(b, idx, numLabel, hiddenCount);
        const secTags = renderBlockPaperTags(b);
        if (secTags) {
          secNode.classList.add('has-paper-tags');
          secNode.append(secTags);
        }
        attachPaperDropTarget(secNode, b);
        nodes.push(secNode);
        continue;
      }

      if (collapsedLevel !== null) continue;

      if (b.collapsed) {
        nodes.push(renderCollapsedBlock(b, idx));
        continue;
      }

      let node: HTMLElement;
      switch (b.type) {
        case 'text':
          node = renderTextBlock(b, idx);
          break;
        case 'clip':
          node = renderClipBlock(b, idx);
          break;
        case 'table':
          node = renderTableBlock(b, idx);
          break;
        case 'list':
          node = renderListBlock(b, idx);
          break;
        case 'figure':
          node = renderFigureBlock(b, idx);
          break;
        case 'equation':
          node = renderEquationBlock(b, idx);
          break;
      }
      const tagsRow = renderBlockPaperTags(b);
      if (tagsRow) node.append(tagsRow);
      attachPaperDropTarget(node, b);
      node.prepend(collapseChevron(b, idx));
      nodes.push(node);
    }

    blocksEl.replaceChildren(...nodes);
    resizeAllTextareas();

    if (focusKey) {
      requestAnimationFrame(() => {
        const itemTarget = blocksEl.querySelector<HTMLElement>(`[data-item-key="${CSS.escape(focusKey)}"]`);
        if (itemTarget) {
          itemTarget.focus();
          return;
        }
        const blk = blocksEl.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(focusKey)}"]`);
        const field = blk?.querySelector<HTMLElement>('textarea, input, [contenteditable="true"]');
        field?.focus();
      });
    }
  }

  // Alt+Up / Alt+Down moves the focused block up or down
  blocksEl.addEventListener('keydown', (e) => {
    if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    const blkEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('.note-block[data-block-id]');
    if (!blkEl) return;
    const idx = note.blocks.findIndex((b) => b.id === blkEl.dataset.blockId);
    if (idx === -1) return;
    e.preventDefault();
    moveBlock(idx, e.key === 'ArrowUp' ? -1 : 1, true);
  });

  // ---- Archived Blocks Drawer ----
  const archiveDock = el('div', { className: 'archive-dock' });

  function renderArchiveDock() {
    const archivedEntries = note.blocks
      .map((block, idx) => ({ block, idx }))
      .filter(({ block }) => Boolean(block.archived));

    if (!archivedEntries.length) {
      archiveDock.hidden = true;
      archiveDock.replaceChildren();
      return;
    }

    archiveDock.hidden = false;
    const toggleBtn = el(
      'button',
      { type: 'button', className: 'archive-toggle' },
      svg(
        archiveOpen
          ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>'
          : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
      ),
      el('span', { textContent: `Archived (${archivedEntries.length})` }),
    );
    toggleBtn.setAttribute('aria-expanded', String(archiveOpen));
    toggleBtn.addEventListener('click', () => {
      archiveOpen = !archiveOpen;
      renderArchiveDock();
    });

    const kids: Node[] = [toggleBtn];
    if (archiveOpen) {
      const listWrap = el('div', { className: 'archive-list' });
      for (const { block, idx } of archivedEntries) {
        const { label, preview } = blockSummary(block);
        const restoreBtn = el('button', { type: 'button', className: 'archive-item-btn', textContent: 'Restore' });
        restoreBtn.addEventListener('click', () => restoreBlock(idx));
        const delBtn = el('button', { type: 'button', className: 'archive-item-btn del', textContent: 'Delete' });
        delBtn.addEventListener('click', () => removeBlock(idx, true));
        listWrap.append(
          el(
            'div',
            { className: 'archive-item' },
            el('span', { className: 'collapsed-kind', textContent: label }),
            el('span', { className: 'collapsed-preview', textContent: preview }),
            el('div', { className: 'archive-item-actions' }, restoreBtn, delBtn),
          ),
        );
      }
      kids.push(listWrap);
    }
    archiveDock.replaceChildren(...kids);
  }

  // ---- Slash Command Dock ----
  const slashDock = el('div', { className: 'slash-dock' });

  function renderSlashDock() {
    const trigger = el(
      'button',
      { type: 'button', className: 'slash-trigger' },
      el('span', { className: 'slash-char', textContent: '/' }),
      el('span', { textContent: 'Insert a block' }),
    );
    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      slashOpen = !slashOpen;
      slashInsertAfterIdx = null;
      renderSlashDock();
    });

    const kids: Node[] = [trigger];
    if (slashOpen) {
      const menu = el('div', { className: 'slash-menu', role: 'menu' });
      menu.setAttribute('aria-label', 'Insert a block');
      SLASH_ITEMS.forEach((item, i) => {
        const btn = el(
          'button',
          { type: 'button', role: 'menuitem', className: `slash-item${i === 0 ? ' active' : ''}` },
          item.icon(),
          el('span', { className: 'slash-item-name', textContent: item.label }),
          ...(item.hint ? [el('span', { className: 'slash-item-hint', textContent: item.hint })] : []),
        );
        btn.addEventListener('click', () => triggerSlashAction(item.kind, slashInsertAfterIdx));
        menu.append(btn);
      });
      kids.push(menu);
    }
    slashDock.replaceChildren(...kids);
  }

  function resizeAllTextareas() {
    requestAnimationFrame(() => {
      for (const ta of article.querySelectorAll<HTMLTextAreaElement>('textarea.ed-field')) {
        autoResize(ta);
      }
    });
  }

  article.append(kickerInput, titleTa, ledeTa, metaBar, explainSlot, blocksEl, slashDock, archiveDock, undoSlot);
  renderRail();
  renderBlocks();
  renderSlashDock();
  renderArchiveDock();
  resizeAllTextareas();
  void document.fonts?.ready.then(() => resizeAllTextareas());
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => resizeAllTextareas()) : null;
  ro?.observe(article);

  // ---- Global Click / Escape cleanup for popovers ----
  const onDocClick = (e: MouseEvent) => {
    const target = e.target as Node | null;
    if (exportMenuOpen && target && !exportWrap.contains(target)) {
      exportMenuOpen = false;
      exportMenu.hidden = true;
    }
    if (slashOpen && target && !slashDock.contains(target)) {
      slashOpen = false;
      slashInsertAfterIdx = null;
      renderSlashDock();
    }
  };
  const onDocKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (slashOpen) {
        slashOpen = false;
        slashInsertAfterIdx = null;
        renderSlashDock();
      }
      if (exportMenuOpen) {
        exportMenuOpen = false;
        exportMenu.hidden = true;
      }
    }
  };
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKey);

  // ---- Resizable Board Divider ----
  let resizing = false;
  const onPointerMove = (e: PointerEvent) => {
    if (!resizing) return;
    const totalW = workspace.getBoundingClientRect().width;
    const nextW = Math.max(320, Math.min(Math.round(totalW * 0.62), Math.round(totalW - e.clientX)));
    boardPane.style.flexBasis = `${nextW}px`;
  };
  const onPointerUp = () => {
    if (!resizing) return;
    resizing = false;
    resizer.classList.remove('dragging');
    document.body.style.userSelect = '';
  };
  resizer.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    resizing = true;
    resizer.classList.add('dragging');
    document.body.style.userSelect = 'none';
  });
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);

  // ---- Floating Selection Formatting Bubble (Bold / Italic) ----
  const fmtBoldBtn = el('button', { type: 'button', className: 'format-bubble-btn is-bold', textContent: 'B', title: 'Bold (⌘B)' });
  const fmtItalicBtn = el('button', { type: 'button', className: 'format-bubble-btn is-italic', textContent: 'I', title: 'Italic (⌘I)' });
  const formatBubble = el('div', { className: 'format-bubble', role: 'toolbar' }, fmtBoldBtn, fmtItalicBtn);
  formatBubble.setAttribute('aria-label', 'Text formatting');
  formatBubble.hidden = true;
  workspace.append(formatBubble);

  const updateFormatBubble = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      formatBubble.hidden = true;
      return;
    }
    const anchorEl = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
    const focusEl = sel.focusNode instanceof Element ? sel.focusNode : sel.focusNode?.parentElement;
    const rich = anchorEl?.closest<HTMLElement>('.ed-rich');
    if (!rich || !blocksEl.contains(rich) || focusEl?.closest('.ed-rich') !== rich) {
      formatBubble.hidden = true;
      return;
    }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (!rect.width && !rect.height) {
      formatBubble.hidden = true;
      return;
    }
    fmtBoldBtn.classList.toggle('active', document.queryCommandState('bold'));
    fmtItalicBtn.classList.toggle('active', document.queryCommandState('italic'));
    formatBubble.hidden = false;
    formatBubble.style.left = `${Math.max(12, Math.min(window.innerWidth - 96, rect.left + rect.width / 2))}px`;
    formatBubble.style.top = `${Math.max(12, rect.top - 42)}px`;
  };

  const applyBubbleFormat = (cmd: 'bold' | 'italic') => {
    const sel = window.getSelection();
    const anchorEl = sel?.anchorNode instanceof Element ? sel.anchorNode : sel?.anchorNode?.parentElement;
    const rich = anchorEl?.closest<HTMLElement>('.ed-rich');
    if (!rich) return;
    document.execCommand(cmd);
    rich.dispatchEvent(new Event('input', { bubbles: true }));
    updateFormatBubble();
  };

  fmtBoldBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    applyBubbleFormat('bold');
  });
  fmtItalicBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    applyBubbleFormat('italic');
  });
  document.addEventListener('selectionchange', updateFormatBubble);

  // ---- Scroll Spy for Left Contents Rail ----
  const onScroll = () => {
    formatBubble.hidden = true;
    const topOffset = mainCol.getBoundingClientRect().top + 80;
    let current = '';
    for (const b of note.blocks) {
      if (b.archived || b.type !== 'section') continue;
      const node = article.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(b.id)}"]`);
      if (node && node.getBoundingClientRect().top <= topOffset) current = b.id;
    }
    if (current !== activeTocId) {
      activeTocId = current;
      renderRail();
    }
  };
  mainCol.addEventListener('scroll', onScroll, { passive: true });

  // ---- Lazily Mount Companion Excalidraw Board ----
  let disposed = false;
  void mountNoteBoard(boardPane, {
    slug: note.slug,
    title: note.title || 'Note board',
    papers: note.papers,
    onSaveStatus: (st, msg) => setSaveIndicator(st, msg),
    onHandle: (h) => {
      boardHandle = h;
      h?.setPapers(note.papers);
    },
  }).then((unmount) => {
    if (disposed) unmount();
    else unmountBoard = unmount;
  });

  return () => {
    disposed = true;
    explainAbort?.abort();
    if (saveTimer !== null) window.clearTimeout(saveTimer);
    if (undoState) window.clearTimeout(undoState.timer);
    document.removeEventListener('click', onDocClick);
    document.removeEventListener('keydown', onDocKey);
    document.removeEventListener('selectionchange', updateFormatBubble);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    mainCol.removeEventListener('scroll', onScroll);
    ro?.disconnect();
    unmountBoard?.();
  };
}
