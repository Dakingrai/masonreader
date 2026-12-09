# 0003 · Excalidraw inside the element's Shadow DOM: works, with two fixes

Status: accepted · 2026-12-07

## Context

Drawing is Excalidraw everywhere (a decision of the plan). `<paper-reader>` keeps its UI in a shadow root (0001). Excalidraw is a React component written for the light DOM, so before building on it we tested it inside a shadow root, over a PDF.js page.

Spike: `apps/spikes/excalidraw-shadow` (run `npm run spike:excalidraw`). Checks: `e2e/excalidraw_spike.py`. Versions: @excalidraw/excalidraw 0.18.1, React 18.3, pdfjs-dist 6.5 (legacy build), Chrome 158 headless.

## Results

| Check | Result |
|---|---|
| Styles: Excalidraw CSS injected into the shadow root styles its UI | works |
| Pointer: toolbar clicks and drawing on the canvas | works **after fix 1** |
| Keyboard: tool shortcuts (r, o, a) with the drawing focused | works |
| Keyboard: shortcuts right after drawing a shape | works (the reported issue was the test's fault, below) |
| Text tool: editor appears inside the shadow root and takes typing | works |
| Popovers: colour picker opens inside the shadow root, styled, usable | works |
| Overlay: transparent scene over the PDF canvas, page shows through | works |

## Fixes needed

1. **Rewrite `:root` to `:host` in Excalidraw's CSS** before injecting it. Excalidraw defines its layer order (`--zIndex-canvas`, `--zIndex-layerUI`, ...) on `:root`, which matches nothing inside a shadow root. Without the rewrite the drawing canvas sits above the toolbar: the tools are visible but every click lands on the canvas. (`:root[dir=ltr]` becomes `:host`, `:root[dir=rtl]` becomes `:host([dir=rtl])`.)
2. **One copy of React.** Excalidraw 0.18's dependencies resolve to React 18; a second React (19) in the workspace breaks hooks ("Cannot read properties of null (reading 'useEffect')"). Pin React 18 wherever Excalidraw is used until Excalidraw moves.

## The focus issue that wasn't

The first run reported that after drawing a shape, a click on empty canvas left focus in Excalidraw's hyperlink input, so the next shortcut was typed into it. Re-running the same steps with Excalidraw in the light DOM (`?light=1` in the spike) gave the same result, and clicking at other empty spots gave none. The cause was the test: with a shape selected, Excalidraw opens its properties panel on the left, and the test's "empty" click at that spot landed on the panel's link field. Not a Shadow DOM problem, not a bug.

## Decision

Keep Shadow DOM for the element and mount Excalidraw inside it, with fixes 1 and 2. Do not set `handleKeyboardGlobally`: across the shadow boundary every key event's target is the host element, so Excalidraw would take keystrokes meant for the reader's own text boxes. The iframe fallback (0001) is not needed.

Also for the drawing phase: Excalidraw loads its hand-drawn fonts from a CDN by default; self-host them (`window.EXCALIDRAW_ASSET_PATH`) so drawings look right offline and inside a lab.

## Copy, cut and paste

Excalidraw handles `copy`, `cut` and `paste` on the document, and acts only when `document.activeElement` is inside its container (and, for paste, when `document.elementFromPoint` at the mouse is its canvas). From the document, everything in a shadow root is the host element, so Ctrl+C / Ctrl+V did nothing on the board. `board/clipboard.ts` listens for those events on our shadow root, where they pass before reaching the document, and for that one event lets `document.activeElement` and `document.elementFromPoint` answer from inside the shadow root (our see-through page-text and card layers count as the canvas under them); it restores both when the event reaches the window. Events from a text field (a card's note, the title, Excalidraw's own text editor) are left alone, so text copy and paste behave normally there.
