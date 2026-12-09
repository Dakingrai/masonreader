/*
 * <paper-reader> — the reader as a custom element. This is the public contract other apps embed.
 *
 * Attributes
 *   paper            the paper's slug (required)
 *   mode             "board" (default): an endless Excalidraw canvas with the pages on it;
 *                    "ask": the page-by-page reader with text highlights
 *   board-src        URL of an exported .excalidraw board; makes the board read-only
 *   server           base URL of the paper-reader server ("" = same origin). Default "".
 *   src              PDF URL, overriding the server's copy (e.g. a static site's own PDF)
 *   annotations-src  JSON URL of exported annotations; makes the reader read-only
 *   readonly         no selecting-to-save, no asking
 *   worker-src       URL of pdf.worker.min.mjs, if the bundled one cannot be served
 *
 * Events (bubble and cross shadow boundaries; detail in brackets)
 *   paper-reader:ready       { slug, pages }
 *   paper-reader:saved       { slug, count }
 *   paper-reader:annotation  { annotation }   created or changed
 *   paper-reader:error       { message }
 *
 * Methods
 *   scrollToAnnotation(id)
 *   annotations              (getter) the current annotations
 */
import {
  ConflictError,
  describeQuote,
  getSelector,
  makeAnnotation,
  makeBody,
  mergeDocs,
  remove,
  resolveQuote,
  upsert,
  type Annotation,
  type AnnotationDoc,
  type AnnotationStore,
  type AskAction,
  type ModelId,
  type NormRect,
} from '@paper-reader/core';
import { askStream, reportReadingTime, ServerBoardStore, ServerStore, StaticBoardStore, StaticStore } from './api.js';
import { PdfView, type PageView } from './pdf-view.js';
import { startReadingTimer } from './reading-time.js';
import { BOARD_STYLES, STYLES } from './styles.js';
import { layerText, offsetsFromRange, rangeFromOffsets, rectsFromRange, selectionRange } from './text-map.js';

const ME = { type: 'Person' as const, name: 'me' };
const ACTION_LABEL: Record<AskAction, string> = {
  ask: 'Ask',
  explain: 'Explain',
  intuition: 'Intuition',
  derive: 'Derive step by step',
  supported: 'Is this supported?',
  define: 'Define',
};

interface PendingSelection {
  page: number;
  start: number;
  end: number;
  rects: NormRect[];
  exact: string;
  prefix: string;
  suffix: string;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids);
  return el;
}

export class PaperReaderElement extends HTMLElement {
  static observedAttributes = ['paper', 'server', 'src', 'annotations-src', 'readonly', 'mode', 'board-src'];

  private root: ShadowRoot;
  private view: PdfView | null = null;
  private store: AnnotationStore | null = null;
  private doc: AnnotationDoc | null = null;
  private etag: string | null = null;
  private deletedSinceSave = new Set<string>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> | null = null;
  private placed = new Map<string, { page: number; rects: NormRect[] }>();
  private layerTextCache = new WeakMap<HTMLElement, string>();
  private pending: PendingSelection | null = null;
  private activeId: string | null = null;
  private streams = new Map<string, AbortController>();
  private model: ModelId = 'claude';
  private paperTitle = '';
  private loadToken = 0;
  private unmountBoard: (() => void) | null = null;
  private boardToken = 0;
  private stopReadingTimer: (() => void) | null = null;
  /** The board's Excalidraw API, once it is up (for tests and host pages that need it). */
  boardApi: unknown = null;

  private els!: {
    title: HTMLElement;
    page: HTMLElement;
    zoom: HTMLElement;
    status: HTMLElement;
    scroller: HTMLElement;
    pages: HTMLElement;
    list: HTMLElement;
    count: HTMLElement;
    popover: HTMLElement | null;
  };

  constructor() {
    super();
    this.root = this.attachShadow({ mode: 'open' });
  }

  get slug(): string {
    return this.getAttribute('paper') ?? '';
  }
  private get server(): string {
    return this.getAttribute('server') ?? '';
  }
  get isReadonly(): boolean {
    return this.hasAttribute('readonly') || this.hasAttribute('annotations-src') || !!this.store?.readonly;
  }
  get annotations(): Annotation[] {
    return this.doc?.annotations ?? [];
  }

  get mode(): 'board' | 'ask' {
    return this.getAttribute('mode') === 'ask' ? 'ask' : 'board';
  }

  connectedCallback() {
    if (this.mode === 'board') return void this.startBoard();
    if (!this.els) this.build();
    void this.load();
  }

  disconnectedCallback() {
    this.stopReading();
    this.unmountBoard?.();
    this.unmountBoard = null;
    if (!this.els) return;
    this.flushSave();
    for (const c of this.streams.values()) c.abort();
    this.view?.destroy();
    this.view = null;
  }

  attributeChangedCallback(_name: string, oldV: string | null, newV: string | null) {
    if (oldV === newV || !this.isConnected) return;
    if (this.mode === 'board') void this.startBoard();
    else if (this.els) void this.load();
  }

  // ---------------------------------------------------------------- board mode

  private async startBoard() {
    const slug = this.slug;
    const token = ++this.boardToken;
    this.stopReading();
    this.unmountBoard?.();
    this.unmountBoard = null;
    const { EXCALIDRAW_CSS, mountBoard } = await import('./board/mount.js');
    if (token !== this.boardToken) return;
    const style = h('style', { text: STYLES + BOARD_STYLES + EXCALIDRAW_CSS });
    const container = h('div', { style: 'height:100%' });
    this.root.replaceChildren(style, container);
    if (!slug) return void container.append(h('div', { class: 'banner error', text: 'No paper given. Set the "paper" attribute.' }));
    container.append(h('div', { class: 'banner', text: 'Opening the paper…' }));

    const boardSrc = this.getAttribute('board-src');
    const readonly = this.hasAttribute('readonly') || boardSrc !== null;
    const server = this.server;
    try {
      const unmount = await mountBoard(container, {
        slug,
        server,
        pdfUrl: this.getAttribute('src') ?? `${server.replace(/\/+$/, '')}/api/papers/${encodeURIComponent(slug)}/pdf`,
        workerSrc: this.getAttribute('worker-src'),
        readonly,
        boardStore: readonly ? new StaticBoardStore(boardSrc) : new ServerBoardStore(server),
        annotations: readonly ? new StaticStore(this.getAttribute('annotations-src')) : new ServerStore(server),
        emit: (name, detail) => this.emit(name, detail),
        onApi: (api) => (this.boardApi = api),
      });
      if (token !== this.boardToken) return unmount();
      container.querySelector('.banner')?.remove();
      this.unmountBoard = unmount;
      if (!readonly) this.startReading(slug);
    } catch (err) {
      if (token !== this.boardToken) return;
      const message = err instanceof Error ? err.message : String(err);
      container.replaceChildren(h('div', { class: 'banner error', text: `Could not open this paper: ${message}` }));
      this.emit('error', { message });
    }
  }

  // ---------------------------------------------------------------- structure

  private build() {
    const style = h('style', { text: STYLES });
    const zoomOut = h('button', { 'aria-label': 'Zoom out', text: '−' });
    const zoomIn = h('button', { 'aria-label': 'Zoom in', text: '+' });
    const zoom = h('span', { class: 'muted', 'aria-live': 'polite' });
    const title = h('div', { class: 'title' });
    const page = h('span', { class: 'muted' });
    const status = h('span', { class: 'muted status', role: 'status' });
    const toolbar = h('div', { class: 'toolbar' }, title, page, h('div', { class: 'group' }, zoomOut, zoom, zoomIn), status);

    const pages = h('div', { class: 'pages' });
    const scroller = h('div', { class: 'scroller', tabindex: '0', 'aria-label': 'Paper' }, pages);
    const count = h('span', { class: 'muted' });
    const list = h('div', { class: 'list' });
    const rail = h('aside', { class: 'rail', 'aria-label': 'Notes' }, h('header', {}, h('h2', { text: 'Notes' }), count), list);
    const body = h('div', { class: 'body' }, scroller, rail);
    this.root.append(style, h('div', { class: 'shell' }, toolbar, body));
    this.els = { title, page, zoom, status, scroller, pages, list, count, popover: null };

    zoomOut.addEventListener('click', () => this.zoomBy(-0.15));
    zoomIn.addEventListener('click', () => this.zoomBy(0.15));
    scroller.addEventListener('scroll', () => this.updatePageIndicator(), { passive: true });
    scroller.addEventListener('pointerup', (e) => setTimeout(() => this.onPointerUp(e), 0));
    scroller.addEventListener('keyup', (e) => {
      if (e.shiftKey) setTimeout(() => this.onSelectionChanged(), 0);
    });
    this.root.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent;
      if (ke.key === 'Escape') this.closePopover();
    });
    document.addEventListener('pointerup', () => {
      for (const l of this.root.querySelectorAll('.textLayer.selecting')) l.classList.remove('selecting');
    });
  }

  // ---------------------------------------------------------------- loading

  private async load() {
    const slug = this.slug;
    this.stopReading();
    if (!slug) return this.showBanner('No paper given. Set the "paper" attribute.', true);
    const token = ++this.loadToken;
    this.flushSave();
    this.closePopover();
    this.placed.clear();
    this.activeId = null;
    this.view?.destroy();
    this.els.pages.replaceChildren();
    this.setStatus('Loading…');

    const annotationsSrc = this.getAttribute('annotations-src');
    this.store = annotationsSrc !== null || this.hasAttribute('readonly') ? new StaticStore(annotationsSrc) : new ServerStore(this.server);
    const pdfUrl = this.getAttribute('src') ?? `${this.server.replace(/\/+$/, '')}/api/papers/${encodeURIComponent(slug)}/pdf`;

    const workerSrc = this.getAttribute('worker-src');
    this.view = new PdfView(this.els.scroller, this.els.pages, { ...(workerSrc ? { workerSrc } : {}), onTextLayer: (p) => this.drawMarks(p) });
    try {
      const [{ doc, etag }] = await Promise.all([this.store.load(slug), this.view.open(pdfUrl)]);
      if (token !== this.loadToken) return;
      this.doc = doc;
      this.etag = etag;
      this.deletedSinceSave.clear();
      this.paperTitle = doc.paper.title ?? slug;
      this.els.title.textContent = this.paperTitle;
      this.updateZoom();
      this.updatePageIndicator();
      this.renderRail();
      this.setStatus(this.isReadonly ? 'Read-only' : '');
      if (!this.isReadonly) this.startReading(slug);
      this.emit('ready', { slug, pages: this.view.pageCount });
    } catch (err) {
      if (token !== this.loadToken) return;
      const message = err instanceof Error ? err.message : String(err);
      this.showBanner(`Could not open this paper: ${message}`, true);
      this.emit('error', { message });
    }
  }

  private showBanner(text: string, error = false) {
    this.els.pages.replaceChildren(h('div', { class: `banner${error ? ' error' : ''}`, text }));
    this.setStatus('');
  }

  // ---------------------------------------------------------------- zoom and page

  private zoomBy(d: number) {
    if (!this.view) return;
    this.view.setScale(this.view.scale + d);
    this.updateZoom();
  }

  private updateZoom() {
    if (this.view) this.els.zoom.textContent = `${Math.round(this.view.scale * 100)}%`;
  }

  private updatePageIndicator() {
    if (!this.view?.pageCount) return;
    this.els.page.textContent = `p. ${this.view.currentPage()} / ${this.view.pageCount}`;
  }

  // ---------------------------------------------------------------- highlights on pages

  private pageText(p: PageView): string {
    let t = this.layerTextCache.get(p.textLayer);
    if (t === undefined) {
      t = layerText(p.textLayer);
      this.layerTextCache.set(p.textLayer, t);
    }
    return t;
  }

  /** Finds each annotation on this page again and draws it. Called whenever the page's text layer renders. */
  private drawMarks(p: PageView) {
    p.marks.replaceChildren();
    if (!this.doc) return;
    const text = this.pageText(p);
    for (const a of this.doc.annotations) {
      if (a.target.page !== p.number) continue;
      let rects: NormRect[] | null = null;
      let approx = false;
      const quote = getSelector(a, 'TextQuoteSelector');
      if (quote) {
        const hint = getSelector(a, 'TextPositionSelector')?.start;
        const found = resolveQuote(text, quote, hint);
        const range = found && rangeFromOffsets(p.textLayer, found.start, found.end);
        if (range) rects = rectsFromRange(range, p.el);
      }
      if (!rects || !rects.length) {
        rects = getSelector(a, 'PageRectSelector')?.rects ?? [];
        approx = !!quote;
      }
      this.placed.set(a.id, { page: p.number, rects });
      for (const [x, y, w, hgt] of rects) {
        const m = h('div', { class: `mark${approx ? ' approx' : ''}${a.id === this.activeId ? ' active' : ''}` });
        m.dataset.id = a.id;
        if (a.color && a.color !== 'mark') m.dataset.color = a.color;
        m.style.left = `${x * 100}%`;
        m.style.top = `${y * 100}%`;
        m.style.width = `${w * 100}%`;
        m.style.height = `${hgt * 100}%`;
        p.marks.append(m);
      }
    }
  }

  private redrawPage(n: number) {
    const p = this.view?.pages[n - 1];
    if (p?.textReady) void p.textReady.then(() => this.drawMarks(p));
  }

  // ---------------------------------------------------------------- selecting

  private onPointerUp(e: PointerEvent) {
    if (this.els.popover?.contains(e.composedPath()[0] as Node)) return;
    const range = selectionRange(this.root);
    if (range && !range.collapsed) return this.onSelectionChanged();
    this.closePopover();
    // a click on a highlight selects its note
    const pageEl = (e.composedPath() as Element[]).find((n) => n instanceof HTMLElement && n.classList.contains('page')) as HTMLElement | undefined;
    if (!pageEl) return;
    const n = Number(pageEl.dataset.page);
    const r = pageEl.getBoundingClientRect();
    const px = (e.clientX - r.left) / r.width;
    const py = (e.clientY - r.top) / r.height;
    for (const [id, pl] of this.placed) {
      if (pl.page === n && pl.rects.some(([x, y, w, hh]) => px >= x && px <= x + w && py >= y && py <= y + hh)) {
        this.setActive(id, { scrollNote: true });
        return;
      }
    }
  }

  private onSelectionChanged() {
    if (this.isReadonly || !this.view) return;
    const range = selectionRange(this.root);
    if (!range || range.collapsed) return;
    const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
    const endEl = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
    const startPage = startEl?.closest('.page') as HTMLElement | null;
    const endPage = endEl?.closest('.page') as HTMLElement | null;
    if (!startPage) return;
    if (startPage !== endPage) {
      this.setStatus('Select within one page for now', 'error');
      return;
    }
    const p = this.view.pages[Number(startPage.dataset.page) - 1];
    if (!p) return;
    const offs = offsetsFromRange(p.textLayer, range);
    if (!offs) return;
    const text = this.pageText(p);
    const exactRaw = text.slice(offs.start, offs.end);
    // trim whitespace at the ends so quotes are stable
    const lead = exactRaw.length - exactRaw.trimStart().length;
    const trail = exactRaw.length - exactRaw.trimEnd().length;
    const start = offs.start + lead;
    const end = offs.end - trail;
    if (end <= start) return;
    const q = describeQuote(text, start, end);
    this.pending = { page: p.number, start, end, rects: rectsFromRange(range, p.el), exact: q.exact, prefix: q.prefix, suffix: q.suffix };
    this.openPopover(range);
  }

  // ---------------------------------------------------------------- the popover

  private openPopover(range: Range) {
    this.closePopover(false);
    const sc = this.els.scroller;
    const rects = range.getClientRects();
    const last = rects[rects.length - 1] ?? range.getBoundingClientRect();
    const sr = sc.getBoundingClientRect();
    const pagesLeft = this.els.pages.getBoundingClientRect().left;

    const chips = (['explain', 'intuition', 'derive', 'supported', 'define'] as AskAction[]).map((a) => {
      const b = h('button', { class: 'chip', type: 'button', text: ACTION_LABEL[a] });
      b.addEventListener('click', () => this.createQuestion(a, ''));
      return b;
    });
    const hl = h('button', { class: 'chip primary', type: 'button', text: 'Highlight' });
    hl.addEventListener('click', () => this.createHighlight('mark'));
    const colors = h('span', { class: 'colors', 'aria-label': 'Highlight colour' });
    for (const [c, label, varName] of [
      ['red', 'Red highlight', '--_red'],
      ['green', 'Green highlight', '--_green'],
      ['blue', 'Blue highlight', '--_blue'],
    ] as const) {
      const b = h('button', { type: 'button', 'aria-label': label });
      b.style.background = `var(${varName})`;
      b.addEventListener('click', () => this.createHighlight(c));
      colors.append(b);
    }

    const input = h('input', { type: 'text', placeholder: 'Ask about this selection…', 'aria-label': 'Question about the selection' });
    const send = h('button', { type: 'submit', text: 'Ask' });
    const form = h('form', { class: 'ask' }, input, send);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (input.value.trim()) this.createQuestion('ask', input.value.trim());
    });

    const models = h('div', { class: 'row models' }, 'Ask');
    for (const [id, label] of [
      ['claude', 'Claude'],
      ['gemini', 'Gemini'],
      ['agent', 'Coding agent'],
    ] as const) {
      const radio = h('input', { type: 'radio', name: 'model', value: id });
      radio.checked = this.model === id;
      radio.addEventListener('change', () => (this.model = id));
      models.append(h('label', {}, radio, label));
    }

    const pop = h('div', { class: 'popover', role: 'dialog', 'aria-label': 'Selection actions' }, h('div', { class: 'row' }, hl, ...chips, colors), form, models);
    pop.style.top = `${last.bottom - sr.top + sc.scrollTop + 8}px`;
    pop.style.left = `${Math.max(8, Math.min(last.left - pagesLeft, sc.scrollWidth - 580))}px`;
    this.els.pages.style.position = 'relative';
    this.els.pages.append(pop);
    this.els.popover = pop;
    // keep focus where the person is; the input is one Tab away
  }

  private closePopover(clearPending = true) {
    this.els?.popover?.remove();
    if (this.els) this.els.popover = null;
    if (clearPending) this.pending = null;
  }

  private takePending(): PendingSelection | null {
    const p = this.pending;
    this.closePopover();
    document.getSelection()?.removeAllRanges();
    return p;
  }

  private selectorsFor(p: PendingSelection) {
    return [
      { type: 'TextQuoteSelector' as const, exact: p.exact, prefix: p.prefix, suffix: p.suffix },
      { type: 'TextPositionSelector' as const, start: p.start, end: p.end },
      { type: 'PageRectSelector' as const, rects: p.rects },
    ];
  }

  // ---------------------------------------------------------------- creating annotations

  private createHighlight(color: Annotation['color']) {
    const p = this.takePending();
    if (!p || !this.doc) return;
    const a = makeAnnotation({ slug: this.slug, page: p.page, selector: this.selectorsFor(p), motivation: 'highlighting', color });
    this.commit(a);
    this.setActive(a.id, { scrollNote: true });
  }

  private createQuestion(action: AskAction, question: string) {
    const p = this.takePending();
    if (!p || !this.doc) return;
    const a = makeAnnotation({
      slug: this.slug,
      page: p.page,
      selector: this.selectorsFor(p),
      motivation: 'questioning',
      body: [makeBody('questioning', question || ACTION_LABEL[action], ME)],
    });
    this.commit(a);
    this.setActive(a.id, { scrollNote: true });
    void this.runAsk(a.id, action, question);
  }

  private async runAsk(id: string, action: AskAction, question: string) {
    const a = this.doc?.annotations.find((x) => x.id === id);
    const quote = a && getSelector(a, 'TextQuoteSelector');
    if (!a || !quote || !this.view) return;
    this.streams.get(id)?.abort();
    const ac = new AbortController();
    this.streams.set(id, ac);

    const page = a.target.page;
    const [pageText, before, after] = await Promise.all([this.view.text(page), this.view.text(page - 1), this.view.text(page + 1)]);
    let answer = '';
    let model = this.model as string;
    let failed: string | null = null;
    this.renderAnswer(id, '', true, null);

    await askStream(
      this.server,
      {
        slug: this.slug,
        model: this.model,
        action,
        question,
        selection: { exact: quote.exact, page },
        context: { pageText, before, after, title: this.paperTitle },
      },
      (ev) => {
        if (ev.type === 'start') model = ev.model;
        else if (ev.type === 'delta') {
          answer += ev.text;
          this.renderAnswer(id, answer, true, null);
        } else if (ev.type === 'error') failed = ev.message;
        else if (ev.type === 'done') model = ev.model;
      },
      ac.signal,
    );
    this.streams.delete(id);
    if (ac.signal.aborted) return;

    const current = this.doc?.annotations.find((x) => x.id === id);
    if (!current) return;
    const kept = current.body.filter((b) => b.purpose !== 'replying');
    if (answer.trim()) kept.push(makeBody('replying', answer.trim(), { type: 'Software', name: model }));
    this.commit({ ...current, body: kept });
    this.renderAnswer(id, answer.trim(), false, failed && !answer.trim() ? failed : null);
  }

  /** Adds or replaces an annotation, redraws it and schedules a save. */
  private commit(a: Annotation) {
    if (!this.doc) return;
    this.doc = upsert(this.doc, a);
    this.redrawPage(a.target.page);
    this.renderRail();
    this.emit('annotation', { annotation: a });
    this.scheduleSave();
  }

  private deleteAnnotation(id: string) {
    if (!this.doc) return;
    const a = this.doc.annotations.find((x) => x.id === id);
    if (!a) return;
    this.streams.get(id)?.abort();
    this.doc = remove(this.doc, id);
    this.deletedSinceSave.add(id);
    this.placed.delete(id);
    if (this.activeId === id) this.activeId = null;
    this.redrawPage(a.target.page);
    this.renderRail();
    this.scheduleSave();
  }

  // ---------------------------------------------------------------- the notes rail

  private renderRail() {
    const list = this.els.list;
    const anns = [...(this.doc?.annotations ?? [])].sort((a, b) => {
      if (a.target.page !== b.target.page) return a.target.page - b.target.page;
      const ay = getSelector(a, 'PageRectSelector')?.rects[0]?.[1] ?? 0;
      const by = getSelector(b, 'PageRectSelector')?.rects[0]?.[1] ?? 0;
      return ay - by;
    });
    this.els.count.textContent = anns.length ? String(anns.length) : '';
    if (!anns.length) {
      list.replaceChildren(
        h('p', {
          class: 'empty',
          text: this.isReadonly ? 'No notes on this paper.' : 'Select text in the paper to highlight it or ask about it. Your highlights and answers appear here and are saved to your library.',
        }),
      );
      return;
    }
    list.replaceChildren(...anns.map((a) => this.noteCard(a)));
  }

  private noteCard(a: Annotation): HTMLElement {
    const card = h('article', { class: `note${a.id === this.activeId ? ' active' : ''}` });
    card.dataset.id = a.id;
    if (a.color && a.color !== 'mark') card.dataset.color = a.color;
    const quote = getSelector(a, 'TextQuoteSelector');

    const meta = h('div', { class: 'meta' }, h('span', { text: `p. ${a.target.page}` }), h('span', { class: 'spacer' }));
    if (!this.isReadonly) {
      const del = h('button', { type: 'button', text: 'Delete', 'aria-label': 'Delete this note' });
      del.addEventListener('click', () => this.deleteAnnotation(a.id));
      meta.append(del);
    }
    card.append(meta);

    if (quote) {
      const q = h('button', { class: 'quote', type: 'button', 'aria-label': `Go to the highlight on page ${a.target.page}` }, h('span', { text: quote.exact }));
      q.addEventListener('click', () => this.scrollToAnnotation(a.id));
      card.append(q);
    }

    const question = a.body.find((b) => b.purpose === 'questioning');
    const reply = a.body.find((b) => b.purpose === 'replying');
    if (question) card.append(h('div', { class: 'question', text: question.value }));
    if (question || reply) {
      const ans = h('div', { class: 'answer', text: reply?.value ?? '' });
      ans.dataset.answerFor = a.id;
      if (this.streams.has(a.id)) ans.classList.add('pending');
      card.append(ans);
      if (reply) card.append(h('div', { class: 'meta' }, h('span', { class: 'who', text: reply.creator.name })));
      const err = h('div', { class: 'error', role: 'alert' });
      err.dataset.errorFor = a.id;
      card.append(err);
    }

    const comment = a.body.find((b) => b.purpose === 'commenting');
    if (!this.isReadonly) {
      const ta = h('textarea', { placeholder: 'Add a note…', 'aria-label': 'Your note' });
      ta.value = comment?.value ?? '';
      let t: ReturnType<typeof setTimeout> | null = null;
      ta.addEventListener('input', () => {
        if (t) clearTimeout(t);
        t = setTimeout(() => this.setComment(a.id, ta.value), 400);
      });
      ta.addEventListener('focus', () => this.setActive(a.id));
      card.append(ta);
    } else if (comment) {
      card.append(h('div', { class: 'answer', text: comment.value }));
    }
    return card;
  }

  private setComment(id: string, value: string) {
    if (!this.doc) return;
    const a = this.doc.annotations.find((x) => x.id === id);
    if (!a) return;
    const others = a.body.filter((b) => b.purpose !== 'commenting');
    const body = value.trim() ? [...others, makeBody('commenting', value, ME)] : others;
    // update without re-rendering the rail, so the textarea keeps focus
    this.doc = upsert(this.doc, { ...a, body });
    this.emit('annotation', { annotation: a });
    this.scheduleSave();
  }

  private renderAnswer(id: string, text: string, pending: boolean, error: string | null) {
    const el = this.els.list.querySelector<HTMLElement>(`[data-answer-for="${CSS.escape(id)}"]`);
    if (el) {
      el.textContent = text;
      el.classList.toggle('pending', pending);
    }
    const err = this.els.list.querySelector<HTMLElement>(`[data-error-for="${CSS.escape(id)}"]`);
    if (err) err.textContent = error ?? '';
  }

  private setActive(id: string | null, opts: { scrollNote?: boolean } = {}) {
    this.activeId = id;
    for (const m of this.root.querySelectorAll<HTMLElement>('.mark')) m.classList.toggle('active', m.dataset.id === id);
    for (const n of this.els.list.querySelectorAll<HTMLElement>('.note')) n.classList.toggle('active', n.dataset.id === id);
    if (id && opts.scrollNote) this.els.list.querySelector<HTMLElement>(`.note[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  async scrollToAnnotation(id: string): Promise<void> {
    const a = this.doc?.annotations.find((x) => x.id === id);
    if (!a || !this.view) return;
    const p = this.view.pages[a.target.page - 1];
    if (!p) return;
    await this.view.ensureRendered(a.target.page);
    const rect = this.placed.get(id)?.rects[0] ?? getSelector(a, 'PageRectSelector')?.rects[0];
    const sc = this.els.scroller;
    const y = p.el.offsetTop + (rect ? rect[1] * p.el.offsetHeight : 0) - sc.clientHeight / 3;
    sc.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
    this.setActive(id);
  }

  // ---------------------------------------------------------------- saving

  private scheduleSave() {
    if (this.isReadonly) return;
    this.setStatus('Saving…');
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), 500);
  }

  private flushSave() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      void this.save();
    }
  }

  private async save(): Promise<void> {
    this.saveTimer = null;
    if (this.saving) {
      await this.saving;
      return this.save();
    }
    const store = this.store;
    const slug = this.slug;
    if (!store || !this.doc || store.readonly) return;
    this.saving = (async () => {
      try {
        const doc = this.doc!;
        const { etag } = await store.save(slug, doc, this.etag);
        this.etag = etag;
        this.deletedSinceSave.clear();
        this.setStatus('Saved');
        this.emit('saved', { slug, count: doc.annotations.length });
      } catch (err) {
        if (err instanceof ConflictError) {
          // saved elsewhere (another tab?): merge both versions and try again
          const remote = await store.load(slug);
          this.doc = mergeDocs(this.doc!, remote.doc, this.deletedSinceSave);
          this.etag = remote.etag;
          for (const p of this.view?.pages ?? []) if (p.textReady) this.redrawPage(p.number);
          this.renderRail();
          this.saving = null;
          return this.save();
        }
        const message = err instanceof Error ? err.message : String(err);
        this.setStatus('Not saved', 'error');
        this.emit('error', { message });
      }
    })();
    try {
      await this.saving;
    } finally {
      this.saving = null;
    }
  }

  // ---------------------------------------------------------------- helpers

  private startReading(slug: string) {
    this.stopReading();
    const server = this.server;
    this.stopReadingTimer = startReadingTimer({
      send: (seconds, keepalive) => reportReadingTime(server, slug, seconds, keepalive),
    });
  }

  private stopReading() {
    this.stopReadingTimer?.();
    this.stopReadingTimer = null;
  }

  private setStatus(text: string, kind: 'info' | 'error' = 'info') {
    if (!this.els) return;
    this.els.status.textContent = text;
    this.els.status.dataset.kind = kind;
  }

  private emit(name: string, detail: unknown) {
    this.dispatchEvent(new CustomEvent(`paper-reader:${name}`, { detail, bubbles: true, composed: true }));
  }
}
