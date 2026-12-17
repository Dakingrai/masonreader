/*
 * Selectable text over the board's page pictures.
 *
 * Each page on the board gets a PDF.js text layer (invisible, selectable spans), rendered once at the
 * page's natural size in scene units and moved with a CSS transform so it stays exactly over the page
 * picture as the board pans and zooms. The layers only take the pointer while text selection is on;
 * otherwise they let every event through to Excalidraw.
 *
 * The layers sit above Excalidraw's canvases (z-index 1-2) and below its toolbars and menus (z-index 4),
 * which works because Excalidraw's container does not form its own stacking context.
 */
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { describeQuote, type NormRect, type TextQuoteSelector } from '@paper-reader/core';
import { TextLayer } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { useEffect, useRef } from 'react';
import { layerText, offsetsFromRange, rectsFromRange, selectionRange } from '../text-map.js';
import { UNITS_PER_POINT, type PaperPdf } from './pages.js';

type El = ExcalidrawElement;

export interface TextSelection {
  page: number;
  el: El;
  quote: TextQuoteSelector;
  start: number;
  end: number;
  /** Line boxes of the selection, as fractions of the page. */
  normRects: NormRect[];
  /** Where the selection ends on screen, relative to the board area (for placing the menu). */
  anchor: { x: number; y: number };
}

interface Layer {
  wrap: HTMLDivElement;
  layer: HTMLDivElement;
  page: number;
  width: number;
  height: number;
  rendered: boolean;
  text: string | null;
}

const isPage = (e: El) => (e.customData as { paperReader?: { kind?: string } } | undefined)?.paperReader?.kind === 'page' && !e.isDeleted;
const pageOf = (e: El) => (e.customData as { paperReader: { page: number } }).paperReader.page;

export function TextLayers({
  api,
  pdf,
  active,
  onSelect,
  onClear,
  onPoint,
}: {
  api: ExcalidrawImperativeAPI;
  pdf: PaperPdf;
  active: boolean;
  onSelect: (s: TextSelection) => void;
  onClear: () => void;
  /** A click without a selection, in scene coordinates (to open the note of a highlight under it). */
  onPoint?: (x: number, y: number) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const layers = useRef(new Map<string, Layer>());
  const cb = useRef({ onSelect, onClear, onPoint, active });
  cb.current = { onSelect, onClear, onPoint, active };

  // keep every page's layer over its picture
  useEffect(() => {
    const root = rootRef.current!;
    let frame = 0;

    const render = async (l: Layer) => {
      l.rendered = true;
      const page = await pdf.doc.getPage(l.page);
      const vp = page.getViewport({ scale: UNITS_PER_POINT });
      l.layer.style.setProperty('--scale-factor', String(vp.scale));
      l.layer.style.setProperty('--total-scale-factor', String(vp.scale));
      l.layer.style.setProperty('--scale-round-x', '1px');
      l.layer.style.setProperty('--scale-round-y', '1px');
      const tl = new TextLayer({ textContentSource: page.streamTextContent({ includeMarkedContent: true }), container: l.layer, viewport: vp });
      await tl.render();
      const end = document.createElement('div');
      end.className = 'endOfContent';
      l.layer.append(end);
    };

    const sync = () => {
      frame = 0;
      const st = api.getAppState();
      const z = st.zoom.value;
      const pages = api.getSceneElements().filter(isPage);
      const seen = new Set<string>();
      // what part of the scene is on screen, with a margin, to render only nearby pages
      const vx1 = -st.scrollX - 400 / z;
      const vy1 = -st.scrollY - 400 / z;
      const vx2 = vx1 + (st.width + 800) / z;
      const vy2 = vy1 + (st.height + 800) / z;
      for (const el of pages) {
        seen.add(el.id);
        let l = layers.current.get(el.id);
        if (!l) {
          const size = pdf.sizes[pageOf(el) - 1];
          if (!size) continue;
          const wrap = document.createElement('div');
          wrap.className = 'page-text';
          wrap.dataset.page = String(pageOf(el));
          wrap.style.width = `${size.width}px`;
          wrap.style.height = `${size.height}px`;
          const layer = document.createElement('div');
          layer.className = 'textLayer';
          if (size.trimLeft) {
            layer.style.left = `${-size.trimLeft}px`;
            layer.style.right = 'auto';
          }
          layer.addEventListener('pointerdown', () => layer.classList.add('selecting'));
          wrap.append(layer);
          root.append(wrap);
          l = { wrap, layer, page: pageOf(el), width: size.width, height: size.height, rendered: false, text: null };
          layers.current.set(el.id, l);
        }
        const k = el.width / l.width;
        l.wrap.style.transform = `translate(${(el.x + st.scrollX) * z}px, ${(el.y + st.scrollY) * z}px) scale(${z * k}, ${(z * el.height) / l.height})`;
        const near = el.x < vx2 && el.x + el.width > vx1 && el.y < vy2 && el.y + el.height > vy1;
        if (near && !l.rendered) void render(l);
      }
      for (const [id, l] of layers.current) {
        if (!seen.has(id)) {
          l.wrap.remove();
          layers.current.delete(id);
        }
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(sync);
    };
    sync();
    const unsubscribe = api.onChange(schedule);
    const ro = new ResizeObserver(schedule);
    ro.observe(root);

    // scrolling and pinch-zooming over a page should still move the board
    const onWheel = (e: WheelEvent) => {
      if (!(e.target as Element).closest?.('.page-text')) return;
      e.preventDefault();
      const canvas = root.parentElement?.querySelector('canvas.interactive');
      canvas?.dispatchEvent(new WheelEvent('wheel', e));
    };
    root.addEventListener('wheel', onWheel, { passive: false });

    // a finished drag over text becomes a selection
    const onUp = (ev: PointerEvent) => {
      // read the target now: the browser clears it once the event has left the shadow root
      const onText = !!(ev.target as Element | null)?.closest?.('.page-text');
      const { clientX, clientY } = ev;
      setTimeout(() => {
        for (const l of layers.current.values()) l.layer.classList.remove('selecting');
        if (!cb.current.active) return;
        const shadow = root.getRootNode();
        const range = shadow instanceof ShadowRoot ? selectionRange(shadow) : document.getSelection()?.rangeCount ? document.getSelection()!.getRangeAt(0) : null;
        if (!range || range.collapsed) {
          cb.current.onClear();
          // a click on a page leaves the keyboard with the board (shortcuts, Ctrl+Z)
          if (onText) root.parentElement?.querySelector<HTMLElement>('.excalidraw-container')?.focus({ preventScroll: true });
          if (onText) {
            const st = api.getAppState();
            const z = st.zoom.value;
            cb.current.onPoint?.((clientX - st.offsetLeft) / z - st.scrollX, (clientY - st.offsetTop) / z - st.scrollY);
          }
          return;
        }
        const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
        const endEl = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
        const wrapA = startEl?.closest('.page-text');
        const wrapB = endEl?.closest('.page-text');
        if (!wrapA || wrapA !== wrapB) return cb.current.onClear();
        const entry = [...layers.current.entries()].find(([, l]) => l.wrap === wrapA);
        if (!entry) return;
        const [elId, l] = entry;
        const el = api.getSceneElements().find((e) => e.id === elId);
        if (!el) return;
        const offs = offsetsFromRange(l.layer, range);
        if (!offs) return cb.current.onClear();
        if (l.text === null) l.text = layerText(l.layer);
        const raw = l.text.slice(offs.start, offs.end);
        const start = offs.start + (raw.length - raw.trimStart().length);
        const end = offs.end - (raw.length - raw.trimEnd().length);
        if (end <= start) return cb.current.onClear();
        const rects = range.getClientRects();
        const last = rects[rects.length - 1] ?? range.getBoundingClientRect();
        const box = root.getBoundingClientRect();
        cb.current.onSelect({
          page: l.page,
          el,
          quote: describeQuote(l.text, start, end),
          start,
          end,
          normRects: rectsFromRange(range, l.wrap),
          anchor: { x: last.left - box.left, y: last.bottom - box.top },
        });
      }, 0);
    };
    root.addEventListener('pointerup', onUp);

    return () => {
      unsubscribe();
      ro.disconnect();
      if (frame) cancelAnimationFrame(frame);
      root.removeEventListener('wheel', onWheel);
      root.removeEventListener('pointerup', onUp);
      for (const l of layers.current.values()) l.wrap.remove();
      layers.current.clear();
    };
  }, [api, pdf]);

  return <div ref={rootRef} className={`text-overlay${active ? ' active' : ''}`} aria-hidden={!active} />;
}
