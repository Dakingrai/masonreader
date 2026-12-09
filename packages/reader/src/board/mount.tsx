/* Mounts the board into the element's shadow root. Loaded on demand, so the Ask view never loads React or Excalidraw. */
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import excalidrawCss from '@excalidraw/excalidraw/index.css?inline';
import type { AnnotationStore } from '@paper-reader/core';
import { createRoot } from 'react-dom/client';
import { bridgeClipboard } from './clipboard.js';
import type { BoardStore } from '../api.js';
import { IS_LIB_BUILD } from '../worker.js';
import { Board } from './Board.js';
import { PaperPdf } from './pages.js';

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string | string[];
  }
}

/**
 * Excalidraw puts its layer order (--zIndex-canvas, --zIndex-layerUI, ...) and a few direction rules
 * on :root, which matches nothing inside a shadow root. Without this the drawing canvas sits above the
 * toolbar and every click lands on the canvas. See docs/adr/0003.
 */
export function shadowSafe(css: string): string {
  return css
    .replace(/:root\[dir=ltr\]/g, ':host')
    .replace(/:root\[dir=rtl\]/g, ':host([dir=rtl])')
    .replace(/:root\b/g, ':host');
}

export const EXCALIDRAW_CSS = shadowSafe(excalidrawCss);

export interface MountOptions {
  slug: string;
  server: string;
  pdfUrl: string;
  workerSrc: string | null;
  readonly: boolean;
  boardStore: BoardStore;
  annotations: AnnotationStore;
  emit: (name: string, detail: unknown) => void;
  onApi?: (api: ExcalidrawImperativeAPI) => void;
}

export async function mountBoard(container: HTMLElement, opts: MountOptions): Promise<() => void> {
  // The built element ships Excalidraw's fonts beside itself; elsewhere Excalidraw uses its CDN.
  if (IS_LIB_BUILD && !window.EXCALIDRAW_ASSET_PATH) window.EXCALIDRAW_ASSET_PATH = new URL('./', import.meta.url).href;

  const [pdf, board, ann] = await Promise.all([
    PaperPdf.open(opts.pdfUrl, opts.workerSrc),
    opts.boardStore.load(opts.slug),
    opts.annotations.load(opts.slug).catch(() => null),
  ]);
  const title = ann?.doc.paper.title ?? opts.slug;
  const shadow = container.getRootNode();
  const unbridge = shadow instanceof ShadowRoot ? bridgeClipboard(shadow) : () => {};
  const root = createRoot(container);
  root.render(
    <Board
      slug={opts.slug}
      server={opts.server}
      title={title}
      readonly={opts.readonly}
      pdf={pdf}
      boardStore={opts.boardStore}
      annotations={opts.annotations}
      initialBoard={board.board}
      initialEtag={board.etag}
      initialStoredArtifacts={board.storedArtifacts ?? []}
      initialAnnotations={ann?.doc ?? null}
      initialAnnotationsEtag={ann?.etag ?? null}
      emit={opts.emit}
      {...(opts.onApi ? { onApi: opts.onApi } : {})}
    />,
  );
  return () => {
    unbridge();
    root.unmount();
    void pdf.destroy();
  };
}
