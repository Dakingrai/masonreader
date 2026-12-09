/*
 * Renders a PDF as a column of pages. Each page has three layers, bottom to top:
 *   canvas      the rendered page
 *   .textLayer  invisible selectable text from PDF.js, used for selection and anchoring
 *   .marks      highlights, positioned in % of the page so they need no work on zoom
 * Pages render lazily when they come near the viewport. Zooming re-renders visible pages only.
 */
import { getDocument, GlobalWorkerOptions, TextLayer, type PDFDocumentLoadingTask, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { workerSrc } from './worker.js';

export interface PageView {
  /** 1-based */
  number: number;
  el: HTMLElement;
  canvas: HTMLCanvasElement;
  textLayer: HTMLElement;
  marks: HTMLElement;
  width: number;
  height: number;
  /** Resolves when the text layer for the current scale is in the DOM. */
  textReady: Promise<void> | null;
  renderedScale: number;
  task: RenderTask | null;
  textLayerObj: TextLayer | null;
}

export interface PdfViewOptions {
  workerSrc?: string;
  /** Called each time a page's text layer has (re)rendered, to draw highlights on it. */
  onTextLayer?: (page: PageView) => void;
}

export class PdfView {
  doc: PDFDocumentProxy | null = null;
  private loading: PDFDocumentLoadingTask | null = null;
  pages: PageView[] = [];
  scale = 1.25;
  private io: IntersectionObserver | null = null;
  private visible = new Set<number>();
  private pageText = new Map<number, Promise<string>>();

  constructor(private scroller: HTMLElement, private host: HTMLElement, private opts: PdfViewOptions = {}) {
    GlobalWorkerOptions.workerSrc = opts.workerSrc || workerSrc();
  }

  async open(src: string | Uint8Array): Promise<void> {
    this.destroy();
    const task = typeof src === 'string' ? getDocument({ url: src }) : getDocument({ data: src });
    this.loading = task;
    this.doc = await task.promise;

    // Measure every page up front so the scroll height is right before anything renders.
    const sizes: { w: number; h: number }[] = [];
    for (let i = 1; i <= this.doc.numPages; i++) {
      const p = await this.doc.getPage(i);
      const vp = p.getViewport({ scale: 1 });
      sizes.push({ w: vp.width, h: vp.height });
    }
    this.io = new IntersectionObserver((entries) => this.onIntersect(entries), { root: this.scroller, rootMargin: '800px 0px' });
    sizes.forEach((s, i) => {
      const el = document.createElement('div');
      el.className = 'page';
      el.dataset.page = String(i + 1);
      const canvas = document.createElement('canvas');
      canvas.setAttribute('role', 'presentation');
      const textLayer = document.createElement('div');
      textLayer.className = 'textLayer';
      const marks = document.createElement('div');
      marks.className = 'marks';
      el.append(canvas, marks, textLayer);
      this.host.append(el);
      const pv: PageView = { number: i + 1, el, canvas, textLayer, marks, width: s.w, height: s.h, textReady: null, renderedScale: 0, task: null, textLayerObj: null };
      this.pages.push(pv);
      this.layout(pv);
      this.io!.observe(el);
    });
  }

  get pageCount(): number {
    return this.doc?.numPages ?? 0;
  }

  private layout(p: PageView) {
    const s = this.scale;
    p.el.style.width = `${Math.floor(p.width * s)}px`;
    p.el.style.height = `${Math.floor(p.height * s)}px`;
    p.el.style.setProperty('--scale-factor', String(s));
    p.el.style.setProperty('--total-scale-factor', String(s));
    p.el.style.setProperty('--scale-round-x', '1px');
    p.el.style.setProperty('--scale-round-y', '1px');
  }

  setScale(scale: number): void {
    const clamped = Math.min(4, Math.max(0.5, Math.round(scale * 100) / 100));
    if (clamped === this.scale) return;
    // keep the same spot in view
    const ratio = this.scroller.scrollTop / Math.max(1, this.scroller.scrollHeight);
    this.scale = clamped;
    for (const p of this.pages) {
      this.layout(p);
      if (p.renderedScale && !this.visible.has(p.number)) {
        p.renderedScale = 0; // re-render when it comes back into view
      }
    }
    this.scroller.scrollTop = ratio * this.scroller.scrollHeight;
    for (const n of this.visible) void this.render(this.pages[n - 1]!);
  }

  private onIntersect(entries: IntersectionObserverEntry[]) {
    for (const e of entries) {
      const n = Number((e.target as HTMLElement).dataset.page);
      if (e.isIntersecting) {
        this.visible.add(n);
        void this.render(this.pages[n - 1]!);
      } else this.visible.delete(n);
    }
  }

  /** Renders a page now (if not already at this scale) and resolves when its text layer is ready. */
  ensureRendered(n: number): Promise<void> {
    const p = this.pages[n - 1];
    if (!p) return Promise.resolve();
    return this.render(p);
  }

  private render(p: PageView): Promise<void> {
    if (p.renderedScale === this.scale && p.textReady) return p.textReady;
    p.renderedScale = this.scale;
    p.task?.cancel();
    p.textLayerObj?.cancel();
    const scale = this.scale;
    p.textReady = (async () => {
      const page: PDFPageProxy = await this.doc!.getPage(p.number);
      const vp = page.getViewport({ scale });
      const dpr = Math.min(window.devicePixelRatio || 1, 3);
      const canvas = document.createElement('canvas');
      canvas.setAttribute('role', 'presentation');
      canvas.width = Math.floor(vp.width * dpr);
      canvas.height = Math.floor(vp.height * dpr);
      canvas.style.width = `${Math.floor(vp.width)}px`;
      canvas.style.height = `${Math.floor(vp.height)}px`;
      const ctx = canvas.getContext('2d')!;
      p.task = page.render({ canvas, canvasContext: ctx, viewport: vp, ...(dpr !== 1 ? { transform: [dpr, 0, 0, dpr, 0, 0] } : {}) });
      try {
        await p.task.promise;
      } catch (err) {
        if ((err as Error)?.name === 'RenderingCancelledException') return;
        throw err;
      }
      if (p.renderedScale !== scale) return;
      p.canvas.replaceWith(canvas);
      p.canvas = canvas;

      const layer = document.createElement('div');
      layer.className = 'textLayer';
      const tl = new TextLayer({ textContentSource: page.streamTextContent({ includeMarkedContent: true }), container: layer, viewport: vp });
      p.textLayerObj = tl;
      try {
        await tl.render();
      } catch {
        return;
      }
      if (p.renderedScale !== scale) return;
      const end = document.createElement('div');
      end.className = 'endOfContent';
      layer.append(end);
      layer.addEventListener('pointerdown', () => layer.classList.add('selecting'));
      p.textLayer.replaceWith(layer);
      p.textLayer = layer;
      this.opts.onTextLayer?.(p);
    })();
    return p.textReady;
  }

  /** Plain text of a page from the PDF itself, for giving models context. */
  text(n: number): Promise<string> {
    if (!this.doc || n < 1 || n > this.doc.numPages) return Promise.resolve('');
    let t = this.pageText.get(n);
    if (!t) {
      t = this.doc.getPage(n).then(async (page) => {
        const tc = await page.getTextContent();
        return tc.items.map((it) => ('str' in it ? it.str + (it.hasEOL ? '\n' : '') : '')).join('');
      });
      this.pageText.set(n, t);
    }
    return t;
  }

  /** The page most of the viewport is showing. */
  currentPage(): number {
    const top = this.scroller.getBoundingClientRect().top;
    const mid = top + this.scroller.clientHeight / 3;
    for (const p of this.pages) {
      const r = p.el.getBoundingClientRect();
      if (r.bottom >= mid) return p.number;
    }
    return this.pages.length;
  }

  destroy(): void {
    this.io?.disconnect();
    this.io = null;
    for (const p of this.pages) {
      p.task?.cancel();
      p.textLayerObj?.cancel();
      p.el.remove();
    }
    this.pages = [];
    this.visible.clear();
    this.pageText.clear();
    void this.loading?.destroy();
    this.loading = null;
    this.doc = null;
  }
}
