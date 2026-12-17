/*
 * The paper's pages as pictures for the board.
 *
 * Scene units are CSS pixels at 100% zoom: a PDF point is 96/72 of a unit, so a US Letter page is
 * 816 x 1056 on the board. Pictures are rendered at RENDER_SCALE pixels per unit so they stay sharp
 * when zoomed in. They are never saved in board.excalidraw (that would make the file huge); they are
 * re-rendered from the PDF each time the board opens.
 */
import { AnnotationMode, getDocument, GlobalWorkerOptions, type PDFDocumentLoadingTask, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { BOARD_PAGE_FILE_PREFIX } from '@paper-reader/core';
import { workerSrc } from '../worker.js';
import { computeHorizontalTrim, INK_THRESHOLD, scanHorizontalBounds, selectSamplePages, type HorizontalBounds, type VerticalSpan } from './page-crop.js';

export const UNITS_PER_POINT = 96 / 72;
export const RENDER_SCALE = 2;
export const PAGE_GAP = 64;
const DETECT_SCALE = 0.25;

export interface PageSize {
  page: number;
  width: number;
  height: number;
  trimLeft: number;
  trimRight: number;
  fullWidth: number;
}

/**
 * A link in the PDF (LaTeX's hyperref puts one on every citation, cross-reference and URL).
 * `rect` is [x, y, w, h] in scene units from the page's top-left corner. An internal link has a
 * `target` (page, and position in the same units when the PDF gives one); a web link has a `url`.
 */
export interface PdfLink {
  page: number;
  rect: [number, number, number, number];
  url?: string;
  target?: LinkTarget;
}
export interface LinkTarget {
  page: number;
  x: number | null;
  y: number;
}

/** The text at a link's target (a reference entry, a section heading, ...) and where it is on its page. */
export interface TargetText {
  text: string;
  /** [x, y, w, h] in scene units from the page's top-left corner. */
  box: [number, number, number, number] | null;
}

export class PaperPdf {
  private constructor(
    readonly doc: PDFDocumentProxy,
    private task: PDFDocumentLoadingTask,
    readonly sizes: PageSize[],
  ) {}

  static async open(url: string, worker?: string | null): Promise<PaperPdf> {
    GlobalWorkerOptions.workerSrc = worker || workerSrc();
    const task = getDocument({ url });
    const doc = await task.promise;
    const raw: { page: number; fullWidth: number; height: number }[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const vp = (await doc.getPage(i)).getViewport({ scale: UNITS_PER_POINT });
      raw.push({ page: i, fullWidth: Math.round(vp.width), height: Math.round(vp.height) });
    }
    const trims = await detectHorizontalTrims(doc, raw);
    const sizes: PageSize[] = raw.map((r) => {
      const t = trims.get(r.page) ?? { trimLeft: 0, trimRight: 0 };
      return {
        page: r.page,
        width: r.fullWidth - t.trimLeft - t.trimRight,
        height: r.height,
        trimLeft: t.trimLeft,
        trimRight: t.trimRight,
        fullWidth: r.fullWidth,
      };
    });
    return new PaperPdf(doc, task, sizes);
  }

  get pageCount(): number {
    return this.doc.numPages;
  }

  /** Renders a page to a canvas at `scale` pixels per scene unit (with left/right margins trimmed). */
  async canvas(n: number, scale = RENDER_SCALE): Promise<HTMLCanvasElement> {
    const page = await this.doc.getPage(n);
    const size = this.sizes[n - 1];
    const trimLeft = size?.trimLeft ?? 0;
    const vp = page.getViewport({ scale: UNITS_PER_POINT * scale, offsetX: -trimLeft * scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor((size ? size.width : vp.width / scale) * scale));
    canvas.height = Math.max(1, Math.floor((size ? size.height : vp.height / scale) * scale));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport: vp }).promise;
    return canvas;
  }

  async pageImage(n: number): Promise<string> {
    const c = await this.canvas(n);
    const url = c.toDataURL('image/jpeg', 0.9);
    c.width = c.height = 0; // free the pixels now rather than at the next GC
    return url;
  }

  /**
   * A picture of part of a page, for sending to a model: `rect` is [x, y, w, h] in fractions of the
   * page. Returns base64 JPEG (no data: prefix), at most `maxSide` pixels on its longer side.
   */
  async crop(n: number, rect: [number, number, number, number], maxSide = 1568): Promise<string> {
    const pad = 0.01;
    const [x, y, w, h] = [Math.max(0, rect[0] - pad), Math.max(0, rect[1] - pad), Math.min(1, rect[2] + 2 * pad), Math.min(1, rect[3] + 2 * pad)];
    const src = await this.canvas(n, 2.5);
    const sx = Math.floor(x * src.width);
    const sy = Math.floor(y * src.height);
    const sw = Math.max(1, Math.min(src.width - sx, Math.floor(w * src.width)));
    const sh = Math.max(1, Math.min(src.height - sy, Math.floor(h * src.height)));
    const k = Math.min(1, maxSide / Math.max(sw, sh));
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(sw * k));
    out.height = Math.max(1, Math.round(sh * k));
    out.getContext('2d')!.drawImage(src, sx, sy, sw, sh, 0, 0, out.width, out.height);
    src.width = src.height = 0;
    return out.toDataURL('image/jpeg', 0.9).replace(/^data:image\/jpeg;base64,/, '');
  }

  private linkCache = new Map<number, Promise<PdfLink[]>>();
  private targetCache = new Map<string, Promise<TargetText>>();

  /** The links on page `n`. */
  links(n: number): Promise<PdfLink[]> {
    let p = this.linkCache.get(n);
    if (!p) this.linkCache.set(n, (p = this.readLinks(n).catch(() => [])));
    return p;
  }

  private async readLinks(n: number): Promise<PdfLink[]> {
    const page = await this.doc.getPage(n);
    const trimLeft = this.sizes[n - 1]?.trimLeft ?? 0;
    const vp = page.getViewport({ scale: UNITS_PER_POINT, offsetX: -trimLeft });
    const out: PdfLink[] = [];
    for (const a of await page.getAnnotations({ intent: 'display' })) {
      if (a.subtype !== 'Link' || !Array.isArray(a.rect)) continue;
      const r = a.rect as number[];
      const [x1, y1] = vp.convertToViewportPoint(r[0]!, r[1]!) as [number, number];
      const [x2, y2] = vp.convertToViewportPoint(r[2]!, r[3]!) as [number, number];
      const rect: PdfLink['rect'] = [Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)];
      if (rect[2] < 1 || rect[3] < 1) continue;
      const url = (a.url ?? a.unsafeUrl) as string | undefined;
      if (url && /^https?:|^mailto:/i.test(url)) {
        out.push({ page: n, rect, url });
        continue;
      }
      if (a.dest) {
        const target = await this.resolve(a.dest).catch(() => null);
        if (target) out.push({ page: n, rect, target });
      }
    }
    return out;
  }

  /** Where a named or explicit PDF destination points, in scene units from its page's top-left. */
  private async resolve(dest: unknown): Promise<LinkTarget | null> {
    const arr = (typeof dest === 'string' ? await this.doc.getDestination(dest) : dest) as unknown[] | null;
    if (!Array.isArray(arr) || !arr.length) return null;
    const ref = arr[0];
    const index = typeof ref === 'number' ? ref : ref && typeof ref === 'object' ? await this.doc.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0]) : null;
    if (index === null || index < 0 || index >= this.doc.numPages) return null;
    const page = await this.doc.getPage(index + 1);
    const trimLeft = this.sizes[index]?.trimLeft ?? 0;
    const vp = page.getViewport({ scale: UNITS_PER_POINT, offsetX: -trimLeft });
    const kind = (arr[1] as { name?: string } | undefined)?.name;
    const num = (v: unknown) => (typeof v === 'number' ? v : null);
    let px: number | null = null;
    let py: number | null = null;
    if (kind === 'XYZ') [px, py] = [num(arr[2]), num(arr[3])];
    else if (kind === 'FitH' || kind === 'FitBH') py = num(arr[2]);
    else if (kind === 'FitR') [px, py] = [num(arr[2]), num(arr[5])];
    const [vx, vy] = vp.convertToViewportPoint(px ?? page.view[0]!, py ?? page.view[3]!) as [number, number];
    return { page: index + 1, x: px === null ? null : Math.max(0, vx), y: py === null ? 0 : Math.max(0, vy) };
  }

  /**
   * The text where a link points: for a citation, its reference entry. Reads the lines from the
   * target down, in the target's column, until the entry ends (the next entry starts at the same
   * indent, or with its own [n], or after a wider gap), at most eight lines.
   */
  targetText(t: LinkTarget): Promise<TargetText> {
    const key = `${t.page}:${Math.round(t.x ?? -1)}:${Math.round(t.y)}`;
    let p = this.targetCache.get(key);
    if (!p) this.targetCache.set(key, (p = this.readTargetText(t).catch(() => ({ text: '', box: null }))));
    return p;
  }

  private async readTargetText(t: LinkTarget): Promise<TargetText> {
    const page = await this.doc.getPage(t.page);
    const size = this.sizes[t.page - 1];
    const vp = page.getViewport({ scale: UNITS_PER_POINT, offsetX: -(size?.trimLeft ?? 0) });
    const W = size?.width ?? vp.width;
    const items = (await page.getTextContent()).items
      .filter((i): i is (typeof i) & { str: string; transform: number[]; width: number } => 'str' in i && !!i.str.trim())
      .map((i) => {
        const [x, base] = vp.convertToViewportPoint(i.transform[4]!, i.transform[5]!) as [number, number];
        const size = Math.hypot(i.transform[2]!, i.transform[3]!) * UNITS_PER_POINT;
        return { s: i.str, x, base, size, w: i.width * UNITS_PER_POINT };
      })
      .filter((i) => i.size > 0);
    if (!items.length) return { text: '', box: null };

    // the target's column: from its left edge to where, on the first line, a wide gap starts the other column
    const left = t.x === null ? 0 : t.x - 6;
    const lineOf = (a: { base: number }, b: { base: number }) => Math.abs(a.base - b.base) < 2;
    const start = items.filter((i) => i.x >= left && i.base >= t.y - 2).sort((a, b) => a.base - b.base || a.x - b.x)[0];
    if (!start) return { text: '', box: null };
    let right = W;
    const row = items.filter((i) => lineOf(i, start) && i.x >= left).sort((a, b) => a.x - b.x);
    for (let k = 1; k < row.length; k++) {
      const gap = row[k]!.x - (row[k - 1]!.x + row[k - 1]!.w);
      if (gap > 14 && row[k]!.x > W * 0.4) {
        right = row[k]!.x - 2;
        break;
      }
    }
    if (t.x !== null && t.x > W * 0.4) right = W;

    // lines of that column, from the target down
    const inCol = items.filter((i) => i.x >= left && i.x < right && i.base >= start.base - 1).sort((a, b) => a.base - b.base || a.x - b.x);
    const lines: { x: number; base: number; size: number; text: string; end: number }[] = [];
    for (const i of inCol) {
      const l = lines[lines.length - 1];
      if (l && lineOf(l, i)) {
        l.text += (i.x - l.end > 1.5 && !l.text.endsWith(' ') && !i.s.startsWith(' ') ? ' ' : '') + i.s;
        l.end = Math.max(l.end, i.x + i.w);
        l.size = Math.max(l.size, i.size);
      } else lines.push({ x: i.x, base: i.base, size: i.size, text: i.s, end: i.x + i.w });
    }
    const first = lines[0]!;
    const take = [first];
    const hanging = lines[1] ? lines[1].x > first.x + 3 : false;
    for (let k = 1; k < lines.length && take.length < 8; k++) {
      const l = lines[k]!;
      const step = l.base - lines[k - 1]!.base;
      const usual = take.length > 1 ? take[1]!.base - take[0]!.base : first.size * 1.25;
      if (step > Math.max(usual * 1.35, first.size * 1.6)) break; // a gap: the entry ended
      if (/^\s*(\[\d+\]|\d+\.\s)/.test(l.text)) break; // the next numbered entry
      if (hanging && l.x <= first.x + 1.5) break; // back at the entry's indent: the next entry
      take.push(l);
    }
    const text = take
      .map((l) => l.text.trim())
      .reduce((acc, l) => (acc.endsWith('-') && /^[a-z]/.test(l) ? acc.slice(0, -1) + l : acc ? `${acc} ${l}` : l), '')
      .replace(/\s+/g, ' ')
      .slice(0, 700);
    const x0 = Math.min(...take.map((l) => l.x));
    const y0 = first.base - first.size;
    const x1 = Math.max(...take.map((l) => l.end));
    const y1 = take[take.length - 1]!.base + first.size * 0.25;
    return { text, box: [x0, y0, x1 - x0, y1 - y0] };
  }

  async text(n: number): Promise<string> {
    if (n < 1 || n > this.doc.numPages) return '';
    const tc = await (await this.doc.getPage(n)).getTextContent();
    return tc.items.map((it) => ('str' in it ? it.str + (it.hasEOL ? '\n' : '') : '')).join('');
  }

  async destroy(): Promise<void> {
    await this.task.destroy();
  }
}

export function pageFileId(slug: string, n: number): string {
  return `${BOARD_PAGE_FILE_PREFIX}${slug}:${n}`;
}

interface TextItemLike {
  str: string;
  transform: number[];
  width: number;
  height?: number;
}

/**
 * Returns the viewport bounding box [minX, minY, maxX, maxY] of a text item if it is written
 * vertically on the rendered page (rotated ~90°/270° in viewport space), or null if horizontal.
 */
function verticalTextBox(
  item: TextItemLike,
  vp: { convertToViewportPoint(x: number, y: number): number[] },
): [number, number, number, number] | null {
  const [a, b, c, d, tx, ty] = item.transform;
  const len = Math.hypot(a!, b!);
  if (!len) return null;
  const [x0, y0] = vp.convertToViewportPoint(tx!, ty!) as [number, number];
  const [x1, y1] = vp.convertToViewportPoint(tx! + a!, ty! + b!) as [number, number];
  if (Math.abs(y1 - y0) <= Math.abs(x1 - x0)) return null;
  const ux = a! / len;
  const uy = b! / len;
  const adv = Math.max(item.width, item.height ?? 0, len * Math.max(1, item.str.length * 0.6));
  const pts: [number, number][] = [
    vp.convertToViewportPoint(tx! - 0.45 * c!, ty! - 0.45 * d!) as [number, number],
    vp.convertToViewportPoint(tx! + ux * adv - 0.45 * c!, ty! + uy * adv - 0.45 * d!) as [number, number],
    vp.convertToViewportPoint(tx! + 1.25 * c!, ty! + 1.25 * d!) as [number, number],
    vp.convertToViewportPoint(tx! + ux * adv + 1.25 * c!, ty! + uy * adv + 1.25 * d!) as [number, number],
  ];
  return [
    Math.min(pts[0]![0], pts[1]![0], pts[2]![0], pts[3]![0]),
    Math.min(pts[0]![1], pts[1]![1], pts[2]![1], pts[3]![1]),
    Math.max(pts[0]![0], pts[1]![0], pts[2]![0], pts[3]![0]),
    Math.max(pts[0]![1], pts[1]![1], pts[2]![1], pts[3]![1]),
  ];
}

/** Returns true if any pixel in the clamped [x0..x1] × [y0..y1] rectangle is non-white ink. */
function rectHasInk(rgba: Uint8ClampedArray, w: number, h: number, x0: number, y0: number, x1: number, y1: number): boolean {
  const rx0 = Math.max(0, Math.floor(x0));
  const ry0 = Math.max(0, Math.floor(y0));
  const rx1 = Math.min(w - 1, Math.ceil(x1));
  const ry1 = Math.min(h - 1, Math.ceil(y1));
  if (rx0 > rx1 || ry0 > ry1) return false;
  for (let y = ry0; y <= ry1; y++) {
    for (let x = rx0; x <= rx1; x++) {
      const i = (y * w + x) * 4;
      if (rgba[i]! < INK_THRESHOLD || rgba[i + 1]! < INK_THRESHOLD || rgba[i + 2]! < INK_THRESHOLD) return true;
    }
  }
  return false;
}

/**
 * Measures the horizontal content bounds of a single page via a fast low-res render, skipping
 * annotation appearance streams and masking out vertical text (e.g. arXiv stamps or rotated
 * margin notices) so they do not prevent trimming.
 */
async function scanPagePixels(page: PDFPageProxy, canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D): Promise<HorizontalBounds | null> {
  const vp = page.getViewport({ scale: UNITS_PER_POINT * DETECT_SCALE });
  const w = Math.max(1, Math.floor(vp.width));
  const h = Math.max(1, Math.floor(vp.height));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  const [, tc] = await Promise.all([
    page.render({ canvas, canvasContext: ctx, viewport: vp, annotationMode: AnnotationMode.DISABLE }).promise,
    page.getTextContent().catch(() => null),
  ]);

  const verticalSpans: VerticalSpan[] = [];
  const horizItems: { x0: number; x1: number; y0: number; y1: number }[] = [];
  if (tc) {
    ctx.fillStyle = '#ffffff';
    for (const raw of tc.items) {
      if (!('str' in raw) || !raw.str.trim()) continue;
      const item = raw as TextItemLike;
      const box = verticalTextBox(item, vp);
      if (box) {
        const minX = Math.max(0, Math.floor(box[0]) - 3);
        const minY = Math.max(0, Math.floor(box[1]) - 3);
        const maxX = Math.min(w, Math.ceil(box[2]) + 3);
        const maxY = Math.min(h, Math.ceil(box[3]) + 3);
        ctx.fillRect(minX, minY, maxX - minX, maxY - minY);
        verticalSpans.push({ left: Math.max(0, box[0] / DETECT_SCALE), right: box[2] / DETECT_SCALE });
      } else {
        const [a, b, c, d, tx, ty] = item.transform;
        const len = Math.hypot(a!, b!);
        if (!len) continue;
        const [x0, y0] = vp.convertToViewportPoint(tx!, ty!) as [number, number];
        const [x1, y1] = vp.convertToViewportPoint(tx! + (a! / len) * item.width, ty! + (b! / len) * item.width) as [number, number];
        const [, yTop] = vp.convertToViewportPoint(tx! + c!, ty! + d!) as [number, number];
        horizItems.push({
          x0: Math.min(x0, x1),
          x1: Math.max(x0, x1),
          y0: Math.min(y0, y1, yTop) - 2,
          y1: Math.max(y0, y1, yTop) + 2,
        });
      }
    }
  }

  const rgba = ctx.getImageData(0, 0, w, h).data;
  const bounds = scanHorizontalBounds(rgba, w, h, DETECT_SCALE);
  if (!bounds) return null;

  // Only count horizontal text whose edges actually render visible ink (ignores clipped/invisible text).
  let minHorizTextX = Infinity;
  let maxHorizTextX = 0;
  for (const it of horizItems) {
    if (it.x0 >= -1 && it.x0 < w && rectHasInk(rgba, w, h, it.x0 - 2, it.y0, it.x0 + 4, it.y1)) {
      minHorizTextX = Math.min(minHorizTextX, it.x0 / DETECT_SCALE);
    }
    if (it.x1 > 0 && it.x1 <= w + 1 && rectHasInk(rgba, w, h, it.x1 - 4, it.y0, it.x1 + 2, it.y1)) {
      maxHorizTextX = Math.max(maxHorizTextX, it.x1 / DETECT_SCALE);
    }
  }

  return {
    ...bounds,
    minHorizTextX: Number.isFinite(minHorizTextX) ? Math.max(0, Math.floor(minHorizTextX)) : null,
    maxHorizTextX: maxHorizTextX > 0 ? Math.ceil(maxHorizTextX) : null,
    ...(verticalSpans.length ? { verticalSpans } : {}),
  };
}

/** Fast text-only horizontal bounds check for unsampled pages in long PDFs (ignores vertical text). */
async function scanPageText(page: PDFPageProxy, fullWidth: number): Promise<HorizontalBounds | null> {
  const vp = page.getViewport({ scale: UNITS_PER_POINT });
  const tc = await page.getTextContent();
  let left = Infinity;
  let right = 0;
  const verticalSpans: VerticalSpan[] = [];
  for (const raw of tc.items) {
    if (!('str' in raw) || !raw.str.trim()) continue;
    const item = raw as TextItemLike;
    const vBox = verticalTextBox(item, vp);
    if (vBox) {
      verticalSpans.push({ left: Math.max(0, vBox[0]), right: Math.min(fullWidth, vBox[2]) });
      continue;
    }
    const [a, b, , , tx, ty] = item.transform;
    const len = Math.hypot(a!, b!);
    if (!len) continue;
    const [x0] = vp.convertToViewportPoint(tx!, ty!) as [number, number];
    const [x1] = vp.convertToViewportPoint(tx! + (a! / len) * item.width, ty! + (b! / len) * item.width) as [number, number];
    left = Math.min(left, x0, x1);
    right = Math.max(right, x0, x1);
  }
  if (!Number.isFinite(left) || right <= 0) return null;
  return {
    left: Math.max(0, Math.floor(left)),
    right: Math.min(fullWidth, Math.ceil(right)),
    leftStampEnd: null,
    leftAfterStamp: null,
    rightStampStart: null,
    rightBeforeStamp: null,
    minHorizTextX: Math.max(0, Math.floor(left)),
    maxHorizTextX: Math.min(fullWidth, Math.ceil(right)),
    ...(verticalSpans.length ? { verticalSpans } : {}),
  };
}

/**
 * Detects uniform safe left/right trims per page-width group.
 * Falls back gracefully to zero trim when canvas APIs are unavailable (e.g. non-browser tests).
 */
async function detectHorizontalTrims(
  doc: PDFDocumentProxy,
  raw: readonly { page: number; fullWidth: number; height: number }[],
): Promise<Map<number, { trimLeft: number; trimRight: number }>> {
  const trims = new Map<number, { trimLeft: number; trimRight: number }>();
  if (typeof document === 'undefined' || !raw.length) return trims;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return trims;

  const byWidth = new Map<number, number[]>();
  for (const r of raw) {
    const list = byWidth.get(r.fullWidth);
    if (list) list.push(r.page);
    else byWidth.set(r.fullWidth, [r.page]);
  }

  try {
    for (const [fullWidth, pages] of byWidth) {
      const sampled = new Set(selectSamplePages(pages, 16));
      const samples: { page: number; bounds: HorizontalBounds | null }[] = [];
      let baselineLeft = Infinity;
      let baselineRight = 0;

      // Pixel-scan representative pages first to establish true visible-ink margins.
      for (const n of pages) {
        if (!sampled.has(n)) continue;
        try {
          const page = await doc.getPage(n);
          const bounds = await scanPagePixels(page, canvas, ctx);
          samples.push({ page: n, bounds });
          if (bounds) {
            const left = bounds.leftAfterStamp ?? bounds.left;
            const right = bounds.rightBeforeStamp ?? bounds.right;
            if (left < baselineLeft) baselineLeft = left;
            if (right > baselineRight) baselineRight = right;
          }
        } catch {
          // Ignore individual page probe failures; other pages still inform the trim.
        }
      }

      // Fast text-scan remaining pages; verify any outlier with a pixel scan so clipped or
      // invisible figure text (common in matplotlib/LaTeX PDFs) cannot block margin trimming.
      for (const n of pages) {
        if (sampled.has(n)) continue;
        try {
          const page = await doc.getPage(n);
          let bounds = await scanPageText(page, fullWidth);
          if (bounds && (bounds.left < baselineLeft || bounds.right > baselineRight)) {
            bounds = await scanPagePixels(page, canvas, ctx);
          }
          samples.push({ page: n, bounds });
        } catch {
          // Ignore individual page probe failures; other pages still inform the trim.
        }
      }

      const trim = computeHorizontalTrim(samples, fullWidth);
      for (const n of pages) trims.set(n, trim);
    }
  } finally {
    canvas.width = canvas.height = 0;
  }
  return trims;
}
