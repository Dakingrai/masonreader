/* Mounts the companion Excalidraw NoteBoard into a light-DOM container. Loaded lazily on demand. */
import excalidrawCss from '@excalidraw/excalidraw/index.css?inline';
import type { BoardDoc, NotePaperLink } from '@paper-reader/core';
import { createRoot } from 'react-dom/client';
import { loadCardFonts } from './fonts.js';
import { NoteBoard, type NoteBoardHandle } from './NoteBoard.js';

export type { DraggedClipPayload, DraggedFigurePayload, DraggedPaperPayload, NoteBoardHandle, NoteDragPayload } from './NoteBoard.js';
export { NOTE_DRAG_MIME } from './NoteBoard.js';

let cssInjected = false;

function ensureExcalidrawLightCss(): void {
  if (cssInjected || typeof document === 'undefined') return;
  cssInjected = true;
  const style = document.createElement('style');
  style.dataset.paperReaderExcalidraw = 'true';
  style.textContent = excalidrawCss;
  document.head.appendChild(style);
}

export interface MountNoteBoardOptions {
  slug: string;
  title: string;
  papers?: NotePaperLink[];
  onSaveStatus?: (status: 'saved' | 'saving' | 'error', message?: string) => void;
  onHandle?: (handle: NoteBoardHandle | null) => void;
}

export async function mountNoteBoardImpl(container: HTMLElement, opts: MountNoteBoardOptions): Promise<() => void> {
  ensureExcalidrawLightCss();
  loadCardFonts();

  let initialBoard: BoardDoc | null = null;
  let initialEtag: string | null = null;
  let initialStoredArtifacts: string[] = [];

  try {
    const res = await fetch(`/api/notes/${encodeURIComponent(opts.slug)}/board`);
    if (res.ok) {
      const rawTag = res.headers.get('etag')?.replace(/^W\//, '').replace(/"/g, '') ?? null;
      initialEtag = rawTag === 'none' ? null : rawTag;
      initialStoredArtifacts = (res.headers.get('x-board-artifacts') ?? '').split(',').filter(Boolean);
      initialBoard = (await res.json()) as BoardDoc | null;
    }
  } catch {
    // Start with empty board if offline/unavailable
  }

  const root = createRoot(container);
  root.render(
    <NoteBoard
      slug={opts.slug}
      title={opts.title}
      {...(opts.papers ? { initialPapers: opts.papers } : {})}
      initialBoard={initialBoard}
      initialEtag={initialEtag}
      initialStoredArtifacts={initialStoredArtifacts}
      {...(opts.onSaveStatus ? { onSaveStatus: opts.onSaveStatus } : {})}
      {...(opts.onHandle ? { onHandle: opts.onHandle } : {})}
    />,
  );
  return () => {
    root.unmount();
  };
}
