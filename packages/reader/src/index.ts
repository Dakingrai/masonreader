import { PaperReaderElement } from './element.js';
import type { MountNoteBoardOptions } from './board/mount-note-board.js';

export { PaperReaderElement };
export { ServerStore, StaticStore, askStream } from './api.js';
export type { DraggedClipPayload, DraggedFigurePayload, DraggedPaperPayload, MountNoteBoardOptions, NoteBoardHandle, NoteDragPayload } from './board/mount-note-board.js';

export const NOTE_DRAG_MIME = 'application/x-paper-reader-note-item';

/** Lazily loads React + Excalidraw and mounts a companion NoteBoard into `container`. */
export async function mountNoteBoard(container: HTMLElement, opts: MountNoteBoardOptions): Promise<() => void> {
  const { mountNoteBoardImpl } = await import('./board/mount-note-board.js');
  return mountNoteBoardImpl(container, opts);
}

if (!customElements.get('paper-reader')) customElements.define('paper-reader', PaperReaderElement);

declare global {
  interface HTMLElementTagNameMap {
    'paper-reader': PaperReaderElement;
  }
}
