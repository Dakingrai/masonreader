/*
 * Mapping between a page's text layer (the invisible, selectable spans PDF.js lays over the canvas)
 * and plain character offsets, which is what the anchoring code in core works with.
 *
 * The page text is: every text node in document order, with each <br> counted as "\n". The same
 * walk is used in every direction (layer -> text, selection -> offsets, offsets -> range), so the
 * offsets always agree with each other.
 */
import type { NormRect } from '@paper-reader/core';

interface Segment {
  node: Node;
  pos: number;
  len: number;
  text: boolean;
}

function segments(root: Node): Segment[] {
  const out: Segment[] = [];
  let pos = 0;
  const visit = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) {
      const len = (n as Text).data.length;
      if (len) out.push({ node: n, pos, len, text: true });
      pos += len;
      return;
    }
    if (n.nodeType === Node.ELEMENT_NODE) {
      const el = n as Element;
      if (el.classList?.contains('endOfContent')) return;
      if (el.tagName === 'BR') {
        out.push({ node: n, pos, len: 1, text: false });
        pos += 1;
        return;
      }
    }
    for (let c = n.firstChild; c; c = c.nextSibling) visit(c);
  };
  visit(root);
  return out;
}

export function layerText(layer: Node): string {
  let s = '';
  for (const seg of segments(layer)) s += seg.text ? (seg.node as Text).data : '\n';
  return s;
}

function textLength(root: Node): number {
  return segments(root).reduce((n, s) => n + s.len, 0);
}

/** Character offsets of a range inside the layer, or null if the range is not inside it. */
export function offsetsFromRange(layer: HTMLElement, range: Range): { start: number; end: number } | null {
  if (!layer.contains(range.startContainer) || !layer.contains(range.endContainer)) return null;
  const pre = document.createRange();
  pre.selectNodeContents(layer);
  pre.setEnd(range.startContainer, range.startOffset);
  const start = textLength(pre.cloneContents());
  const end = start + textLength(range.cloneContents());
  return end > start ? { start, end } : null;
}

/** A DOM range covering the given offsets of the layer's text. */
export function rangeFromOffsets(layer: HTMLElement, start: number, end: number): Range | null {
  const segs = segments(layer).filter((s) => s.text);
  let startSeg: Segment | undefined;
  let endSeg: Segment | undefined;
  for (const s of segs) {
    if (!startSeg && start < s.pos + s.len) startSeg = s;
    if (end > s.pos) endSeg = s;
  }
  if (!startSeg || !endSeg) return null;
  const r = document.createRange();
  r.setStart(startSeg.node, Math.max(0, start - startSeg.pos));
  r.setEnd(endSeg.node, Math.min(endSeg.len, end - endSeg.pos));
  return r.collapsed ? null : r;
}

/**
 * The range's boxes as fractions of the page, merged into one box per line. Browsers report
 * overlapping boxes for a span and its text, so boxes on the same line that touch are unioned.
 */
export function rectsFromRange(range: Range, page: HTMLElement): NormRect[] {
  const pr = page.getBoundingClientRect();
  if (!pr.width || !pr.height) return [];
  const boxes = Array.from(range.getClientRects())
    .filter((r) => r.width > 0.5 && r.height > 0.5)
    .map((r) => ({ l: r.left - pr.left, t: r.top - pr.top, r: r.right - pr.left, b: r.bottom - pr.top }))
    .sort((a, b) => a.t - b.t || a.l - b.l);

  const merged: typeof boxes = [];
  for (const b of boxes) {
    const m = merged.find((x) => {
      const overlapY = Math.min(x.b, b.b) - Math.max(x.t, b.t);
      const minH = Math.min(x.b - x.t, b.b - b.t);
      const gapX = Math.max(b.l - x.r, x.l - b.r);
      return overlapY > minH * 0.5 && gapX < 6;
    });
    if (m) {
      m.l = Math.min(m.l, b.l);
      m.t = Math.min(m.t, b.t);
      m.r = Math.max(m.r, b.r);
      m.b = Math.max(m.b, b.b);
    } else merged.push({ ...b });
  }
  const round = (n: number) => Math.round(n * 1e5) / 1e5;
  return merged.map((m) => [round(m.l / pr.width), round(m.t / pr.height), round((m.r - m.l) / pr.width), round((m.b - m.t) / pr.height)]);
}

/**
 * The current selection's range, including inside a shadow root. Browsers differ here:
 * getComposedRanges (the standard, newest browsers), shadowRoot.getSelection (Chromium), and
 * document selection (Firefox exposes shadow ranges directly).
 */
export function selectionRange(root: ShadowRoot): Range | null {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed) {
    const legacy = (root as unknown as { getSelection?: () => Selection | null }).getSelection?.();
    if (!legacy || legacy.isCollapsed || !legacy.rangeCount) return null;
    return legacy.getRangeAt(0);
  }
  const composed = (sel as unknown as { getComposedRanges?: (o: unknown) => StaticRange[] }).getComposedRanges;
  if (composed) {
    try {
      const [sr] = composed.call(sel, { shadowRoots: [root] });
      if (sr && !sr.collapsed) {
        const r = document.createRange();
        r.setStart(sr.startContainer, sr.startOffset);
        r.setEnd(sr.endContainer, sr.endOffset);
        return r;
      }
    } catch {
      /* older signature or unsupported; try the next way */
    }
  }
  const legacy = (root as unknown as { getSelection?: () => Selection | null }).getSelection?.();
  if (legacy && !legacy.isCollapsed && legacy.rangeCount) return legacy.getRangeAt(0);
  return sel.rangeCount ? sel.getRangeAt(0) : null;
}
