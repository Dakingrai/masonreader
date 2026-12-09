/*
 * Spike for ADR 0003: can Excalidraw live inside the reader's Shadow DOM, drawn over a PDF page?
 * The answer decides whether <paper-reader> keeps Shadow DOM for drawing or renders an iframe.
 *
 * Checks (run e2e/excalidraw_spike.py, or open `npm run spike:excalidraw` and try them by hand):
 *   1. styles: Excalidraw's CSS, injected into the shadow root, styles its UI
 *   2. pointer: the toolbar and drawing on the canvas work
 *   3. keyboard: tool shortcuts (r, o, a...) reach Excalidraw through the shadow boundary
 *   4. text: the text tool's editor appears and takes typing
 *   5. popovers: menus Excalidraw portals out (colour picker) stay styled and usable
 *   6. overlay: a transparent scene sits over the PDF canvas and the page shows through
 */
import { Excalidraw } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import excalidrawCss from '@excalidraw/excalidraw/index.css?inline';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { createRoot } from 'react-dom/client';

GlobalWorkerOptions.workerSrc = workerUrl;

/**
 * Excalidraw puts its layer order (--zIndex-canvas, --zIndex-layerUI, ...) and a few direction
 * rules on :root. Inside a shadow root :root matches nothing, so without this the drawing canvas
 * ends up above the toolbar: you see the tools but every click lands on the canvas.
 */
function shadowSafe(css: string): string {
  return css
    .replace(/:root\[dir=ltr\]/g, ':host')
    .replace(/:root\[dir=rtl\]/g, ':host([dir=rtl])')
    .replace(/:root\b/g, ':host');
}

declare global {
  interface Window {
    spike: { api: ExcalidrawImperativeAPI | null };
  }
}
window.spike = { api: null };

class DrawSpike extends HTMLElement {
  connectedCallback() {
    // ?light=1 mounts in the light DOM, to compare behaviour with and without a shadow root
    const light = new URLSearchParams(location.search).has('light');
    const root: ShadowRoot | HTMLElement = light ? this : this.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `${light ? excalidrawCss : shadowSafe(excalidrawCss)}
      :host { display: block; position: relative; }
      .stage { position: relative; width: 100%; height: 100%; }
      canvas.pdf { position: absolute; left: 0; top: 0; box-shadow: 0 1px 4px rgba(0,0,0,.15); }
      .draw { position: absolute; inset: 0; }
      /* let the PDF show through the scene */
      .draw .excalidraw, .draw .excalidraw .layer-ui__wrapper { background: transparent; }
    `;
    const stage = document.createElement('div');
    stage.className = 'stage';
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf';
    const draw = document.createElement('div');
    draw.className = 'draw';
    stage.append(canvas, draw);
    root.append(style, stage);

    void (async () => {
      const doc = await getDocument({ url: '/two-column.pdf' }).promise;
      const page = await doc.getPage(1);
      const vp = page.getViewport({ scale: 1.4 });
      canvas.width = vp.width;
      canvas.height = vp.height;
      await page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport: vp }).promise;
      createRoot(draw).render(
        <Excalidraw
          excalidrawAPI={(api) => (window.spike.api = api)}
          initialData={{ appState: { viewBackgroundColor: 'transparent' } }}
          UIOptions={{ canvasActions: { changeViewBackgroundColor: false } }}
        />,
      );
      this.dataset.ready = 'true';
    })();
  }
}
customElements.define('draw-spike', DrawSpike);
