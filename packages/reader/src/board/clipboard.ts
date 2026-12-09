/*
 * Makes Excalidraw's copy, cut and paste work inside the shadow root.
 *
 * Excalidraw listens for `copy`, `cut` and `paste` on the document and acts only when
 * `document.activeElement` is inside its container, and, for paste, when
 * `document.elementFromPoint` at the mouse is its canvas. Seen from the document, everything inside
 * a shadow root is the host element, so both checks fail and Ctrl+C / Ctrl+V do nothing.
 *
 * While one of those events passes through our shadow root on its way to the document, this lets
 * the two answer from inside the shadow root (and treats our see-through layers over the board,
 * the page text and the cards, as the canvas they cover), then puts them back once the event has
 * reached the window. In a text field (a card's note, the title, Excalidraw's own text editing) the
 * event is left alone, so copying and pasting text works as usual.
 */

const WRITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

export function bridgeClipboard(root: ShadowRoot): () => void {
  let restore: (() => void) | null = null;

  const onEvent = (ev: Event) => {
    const target = ev.composedPath()[0];
    if (target instanceof Element && target.closest(WRITABLE)) return;
    if (restore) return;
    const doc = document as Document & { activeElement: Element | null; elementFromPoint: Document['elementFromPoint'] };
    const native = Document.prototype.elementFromPoint;
    Object.defineProperty(doc, 'activeElement', {
      configurable: true,
      get: () => root.activeElement ?? Object.getOwnPropertyDescriptor(Document.prototype, 'activeElement')!.get!.call(document),
    });
    doc.elementFromPoint = (x: number, y: number) => {
      const hit = root.elementFromPoint(x, y);
      if (hit && hit.closest('.text-overlay, .card-layer') && !hit.closest(WRITABLE)) return root.querySelector('canvas.interactive') ?? hit;
      return hit ?? native.call(document, x, y);
    };
    restore = () => {
      delete (doc as unknown as Record<string, unknown>).activeElement;
      delete (doc as unknown as Record<string, unknown>).elementFromPoint;
      window.removeEventListener(ev.type, done);
      restore = null;
    };
    // the document's listeners (Excalidraw's) run next; the window's after them
    const done = () => restore?.();
    window.addEventListener(ev.type, done, { once: true });
    setTimeout(done, 0); // in case something stops the event on the way
  };

  const types = ['copy', 'cut', 'paste'] as const;
  for (const t of types) root.addEventListener(t, onEvent);
  return () => {
    for (const t of types) root.removeEventListener(t, onEvent);
    restore?.();
  };
}
