/*
 * The PDF's own links on the board: citations, cross-references and web links.
 *
 * The pages on the board are pictures, so their links are read from the PDF (pages.ts) and laid
 * over them here. In Text mode, hovering a link shows where it goes (for a citation, the reference
 * itself), and a click (not a drag, which still selects text) follows it: an internal link glides
 * the board to its target and flashes it, with a Back button to return; a web link opens in a new
 * tab. Board.tsx sends clicks here first (`follow`), before its highlight hit test.
 */
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { PaperPdf, PdfLink, TargetText } from './pages.js';

type El = ExcalidrawElement;

export interface LinksHandle {
  /** Follows the link at a scene point, if there is one; true when it did. */
  follow(x: number, y: number): boolean;
}

interface PageAt {
  el: El;
  n: number;
  k: number;
}

const pageNo = (e: El) => {
  const d = (e.customData as { paperReader?: { kind?: string; page?: number } } | undefined)?.paperReader;
  return d?.kind === 'page' && !e.isDeleted ? d.page ?? null : null;
};

export const Links = forwardRef<LinksHandle, { api: ExcalidrawImperativeAPI; pdf: PaperPdf; active: boolean }>(function Links({ api, pdf, active }, ref) {
  const rootRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<HTMLDivElement>(null);
  const links = useRef(new Map<number, PdfLink[]>());
  const [hover, setHover] = useState<{ link: PdfLink; at: { x: number; y: number }; text: TargetText | null } | null>(null);
  const [flash, setFlash] = useState<{ x: number; y: number; w: number; h: number; n: number } | null>(null);
  const [back, setBack] = useState<{ scrollX: number; scrollY: number; page: number | null }[]>([]);
  const activeRef = useRef(active);
  activeRef.current = active;

  // read every page's links once
  useEffect(() => {
    let live = true;
    void Promise.all(Array.from({ length: pdf.pageCount }, (_, i) => pdf.links(i + 1).then((l) => live && links.current.set(i + 1, l))));
    return () => {
      live = false;
    };
  }, [pdf]);

  /** The page under a scene point, with the scale from its picture to the PDF's units. */
  const pageAt = (x: number, y: number): PageAt | null => {
    for (const el of api.getSceneElements()) {
      const n = pageNo(el);
      if (n === null || x < el.x || x > el.x + el.width || y < el.y || y > el.y + el.height) continue;
      const size = pdf.sizes[n - 1];
      return size ? { el, n, k: el.width / size.width } : null;
    }
    return null;
  };

  const linkAt = (x: number, y: number): PdfLink | null => {
    const p = pageAt(x, y);
    if (!p) return null;
    const lx = (x - p.el.x) / p.k;
    const ly = (y - p.el.y) / p.k;
    return (links.current.get(p.n) ?? []).find((l) => lx >= l.rect[0] - 1 && lx <= l.rect[0] + l.rect[2] + 1 && ly >= l.rect[1] - 1 && ly <= l.rect[1] + l.rect[3] + 1) ?? null;
  };

  const pageEl = (n: number) => api.getSceneElements().find((e) => pageNo(e) === n) ?? null;

  /** Glides the board so (x, y) in the scene sits a quarter of the way down the view. */
  const glide = (to: { scrollX: number; scrollY: number }) => {
    const st = api.getAppState();
    const from = { x: st.scrollX, y: st.scrollY };
    const t0 = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / 280);
      const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      api.updateScene({ appState: { scrollX: from.x + (to.scrollX - from.x) * e, scrollY: from.y + (to.scrollY - from.y) * e } });
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };

  const go = (link: PdfLink) => {
    if (link.url) {
      window.open(link.url, '_blank', 'noopener,noreferrer');
      return;
    }
    const t = link.target!;
    const el = pageEl(t.page);
    if (!el) return;
    const st = api.getAppState();
    const z = st.zoom.value;
    const k = el.width / (pdf.sizes[t.page - 1]?.width ?? el.width);
    const sx = el.x + (t.x ?? 0) * k;
    const sy = el.y + t.y * k;
    const viewLeft = -st.scrollX;
    const viewRight = viewLeft + st.width / z;
    const here = pageAt(-st.scrollX + st.width / z / 2, -st.scrollY + st.height / z / 3);
    setBack((b) => [...b.slice(-19), { scrollX: st.scrollX, scrollY: st.scrollY, page: here?.n ?? null }]);
    glide({
      scrollX: sx >= viewLeft + 20 && sx <= viewRight - 200 ? st.scrollX : st.width / z / 2 - (el.x + el.width / 2),
      scrollY: st.height / z / 4 - sy,
    });
    void pdf.targetText(t).then((found) => {
      const b = found.box;
      const n = Date.now();
      setFlash(b ? { x: el.x + b[0] * k - 6, y: el.y + b[1] * k - 4, w: b[2] * k + 12, h: b[3] * k + 8, n } : { x: el.x + (t.x ?? 0) * k - 6, y: sy - 4, w: (el.width - (t.x ?? 0) * k) / 2, h: 36, n });
      setTimeout(() => setFlash((f) => (f?.n === n ? null : f)), 1800);
    });
    setHover(null);
  };

  useImperativeHandle(ref, () => ({
    follow(x, y) {
      const link = linkAt(x, y);
      if (!link) return false;
      go(link);
      return true;
    },
  }));

  // follow the board's scroll and zoom; show where a hovered link goes
  useEffect(() => {
    const area = rootRef.current!.parentElement!;
    let frame = 0;
    const sync = () => {
      frame = 0;
      const st = api.getAppState();
      if (sceneRef.current) sceneRef.current.style.transform = `scale(${st.zoom.value}) translate(${st.scrollX}px, ${st.scrollY}px)`;
    };
    sync();
    const off = api.onChange(() => {
      if (!frame) frame = requestAnimationFrame(sync);
    });
    let timer: ReturnType<typeof setTimeout> | null = null;
    let current: PdfLink | null = null;
    const onMove = (ev: PointerEvent) => {
      if (!activeRef.current || ev.buttons) return;
      const st = api.getAppState();
      const r = area.getBoundingClientRect();
      const x = (ev.clientX - r.left) / st.zoom.value - st.scrollX;
      const y = (ev.clientY - r.top) / st.zoom.value - st.scrollY;
      const link = linkAt(x, y);
      area.classList.toggle('on-link', !!link);
      if (link === current) return;
      current = link;
      if (timer) clearTimeout(timer);
      if (!link) {
        setHover(null);
        return;
      }
      const at = { x: ev.clientX - r.left, y: ev.clientY - r.top };
      timer = setTimeout(() => {
        setHover({ link, at, text: null });
        if (link.target) void pdf.targetText(link.target).then((text) => setHover((h) => (h?.link === link ? { ...h, text } : h)));
      }, 220);
    };
    const onLeave = () => {
      if (timer) clearTimeout(timer);
      current = null;
      area.classList.remove('on-link');
      setHover(null);
    };
    area.addEventListener('pointermove', onMove, { capture: true, passive: true });
    area.addEventListener('pointerleave', onLeave);
    area.addEventListener('pointerdown', onLeave, { capture: true });
    return () => {
      off();
      if (frame) cancelAnimationFrame(frame);
      if (timer) clearTimeout(timer);
      area.removeEventListener('pointermove', onMove, { capture: true });
      area.removeEventListener('pointerleave', onLeave);
      area.removeEventListener('pointerdown', onLeave, { capture: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, pdf]);

  useEffect(() => {
    if (!active) setHover(null);
  }, [active]);

  const last = back[back.length - 1];
  const where = hover?.link.target ? `p. ${hover.link.target.page}` : null;

  return (
    <div ref={rootRef} className="link-layer">
      <div ref={sceneRef} className="link-scene">
        {flash && <div key={flash.n} className="link-flash" style={{ left: flash.x, top: flash.y, width: flash.w, height: flash.h }} />}
      </div>
      {hover && (
        <div className="link-tip" role="tooltip" style={{ left: hover.at.x + 14, top: hover.at.y + 18 }}>
          {hover.link.url ? (
            <>
              <span className="link-url">{hover.link.url}</span>
              <span className="link-hint">Click to open in a new tab</span>
            </>
          ) : (
            <>
              <span className="link-ref">{hover.text ? hover.text.text || 'Somewhere else in the paper' : '…'}</span>
              <span className="link-hint">Click to go there{where ? ` · ${where}` : ''}</span>
            </>
          )}
        </div>
      )}
      {last && (
        <button
          type="button"
          className="link-back"
          onClick={() => {
            setBack((b) => b.slice(0, -1));
            glide(last);
          }}
        >
          ← Back{last.page ? ` to p. ${last.page}` : ''}
        </button>
      )}
    </div>
  );
});
