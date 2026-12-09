# 0005 · The board is the default view

Status: accepted · 2026-12-07

## Decision

`<paper-reader>` opens on a **board**: an endless Excalidraw canvas with the paper's pages placed on it, top to bottom. The page-by-page reader (text highlights, notes rail) stays available as `mode="ask"` but is not shown in the app for now.

- **Pages are locked image elements.** Each carries `customData.paperReader = { kind: 'page', page: n }`, so code can tell pages from drawings. Scene units are CSS pixels at 100% zoom (a Letter page is 816 x 1056), so 100% zoom is the paper's real size. Unlock a page in Excalidraw to move or resize it.
- **Page pictures are never saved.** They are rendered from the PDF (JPEG, 2 pixels per unit) each time the board opens, and left out of `board.excalidraw` (files whose id starts with `page:`). The file stays small and is still a valid Excalidraw file; opened in Excalidraw itself, the pages show as missing images.
- **Saving:** `board.excalidraw` in the paper's library folder, 0.7 s after a change (Excalidraw's scene version decides what counts as a change), with the same If-Match conflict check as annotations; on a conflict the newer version of each element wins.
- **Asking about a selection:** whatever is selected (a box drawn over part of a page, sticky notes, text) is sent to the model as: the text of selected notes; a picture of the part of the page the selection covers (cropped from a fresh render, at most 1568 px); and that page's text plus its neighbours. The answer comes back as plain text (no Markdown, which a card cannot show), becomes a card to the right of the page with an arrow from the selection, and is saved as a `questioning` annotation on that page with a `PageRectSelector`, so other views can find it later. The card carries the annotation's id.
- **Cards use a system font** (Excalidraw's "Helvetica"), because text in a web font that has not loaded yet is measured wrongly and runs past the card's edge.
- **Fonts are served locally:** the element's build ships Excalidraw's fonts beside itself and the standalone app serves them at `/excalidraw/fonts/`, so drawings look right offline. Only the large CJK font falls back to Excalidraw's CDN.
- **React and Excalidraw load on demand** (`import('./board/mount.js')`), so a page using only `mode="ask"` never downloads them.

## Selecting text on the board (added the same day)

- **Two modes, switched in the toolbar.** *Text* (the default): drags over a page select words. *Shapes*: Excalidraw's own selection. Picking any Excalidraw drawing tool switches to Shapes, since a drag then means drawing.
- **A PDF.js text layer over each page picture**, rendered once at the page's natural size and moved with a CSS transform on every Excalidraw change (scroll, zoom, a moved or resized page), so the words line up with the picture at any zoom. Layers are rendered only for pages near the view. They sit between Excalidraw's canvases and its toolbars (z-index 3), which works because Excalidraw's container is not its own stacking context.
- **Wheel and pinch over a page still move the board:** the overlay forwards wheel events to Excalidraw's canvas.
- **The selection menu** opens at the selection: Highlight (four colours), the quick questions, a typed question, and a note. Highlights are translucent Excalidraw rectangles, one per line, grouped so they select and delete together, with `customData.paperReader.kind = 'highlight'`. Answers and notes become cards beside the page with an arrow from the words. Each is saved as an annotation with the same three selectors as the page-by-page reader (quote, position, page boxes), so both views can find it.
- **Selected words are sent as text**, not as a picture; a region selected in Shapes mode is sent as a picture.
- **New cards are not selected**, because a selection opens Excalidraw's properties panel over the page you are reading, and the board only scrolls to a new card when it landed off-screen.

## Not yet

- A text selection that spans two pages (select within one page).
- Asking about a region that spans two pages uses the page it covers most.

## Cards (replacing the fixed notes panel)

- **Why:** a highlight on the board was only a drawing, with nowhere to say why it mattered and no simple way to remove it. A fixed side panel (tried first) took a third of the screen; the design (Board mockup) puts a card beside the page instead.
- **What a card is:** an Excalidraw rectangle (`customData.paperReader.kind` = `clip` or `answer`, with the `annotationId`), white and borderless, plus an HTML layer drawn over it (`Cards.tsx`): a coloured dot and "Clip · p. N", the quote in Source Serif 4, the question and answer for an answer card, and a note line in Caveat that is a real text box. The rectangle makes the card a board object: it moves, selects, deletes and undoes like any shape, and the arrow from the page is bound to it. The layer lets clicks through to the rectangle except on the note box and the delete button, follows the board's scroll and zoom with one transform, and keeps each rectangle's height equal to its card's content.
- **Text lives in the annotation, not on the board.** A card shows the annotation's quote, question, answer and note, so the Notes list, the page-by-page reader and the card never disagree. Only an answer with no annotation behind it (a question about drawings alone) keeps its text in `customData.text`. Trade-off: Excalidraw's own PNG/SVG export shows the cards as blank white boxes.
- **Deleting** (button, or Excalidraw's Delete key on a selected card) removes the annotation and every element with its id. The annotation is kept in memory, so an undo that brings the card back brings the annotation back too. After a delete, or a click on a page, the keyboard goes back to the board, so Ctrl+Z works.
- **Which side:** words wholly in the left half of a page (the left column of a two-column paper) get their card left of the page; everything else, full-width lines included, on the right. A card goes in the free spot nearest its words, above or below the cards already in that lane, so arrows do not cross.
- **The arrow** leaves the page's edge on the card's side, level with the words (so it never crosses the text), and swoops into the card's near side.
- **Older boards** are brought up to date when they open: a sticky note card becomes a clip card (its Excalidraw text removed; the note was already in the annotation), an answer card loses its drawn text, and a highlight without a card gets one.
- **Fonts:** Caveat and Source Serif 4 ship with the reader (`@fontsource`) and are registered on `document.fonts`; an `@font-face` inside the shadow root would be ignored.
- **The Notes list** (`NotesRail.tsx`) stays, closed by default, as an index of every annotation; it reads and writes the same annotations (`useAnnotations`: saves 400 ms after a change with `If-Match`, merges on a 409 keeping deletions made here).
- **The board does not scroll by itself** when a card is added: the page being read stays put. A click on a highlight whose card is off-screen does bring both into view.
- **Shadow DOM detail:** the text overlay handles `pointerup` after a tick (so the selection has settled), and reads the event target synchronously, since the browser clears `event.target` once an event has left a shadow root. Excalidraw's `onChange` passes deleted elements too; code that looks for what is on the board filters them out.

## The PDF's links

- **Why:** the pages on the board are pictures, so the links LaTeX's hyperref puts on citations, cross-references and URLs were lost.
- **How:** `PaperPdf.links(n)` reads each page's link annotations with PDF.js and resolves internal ones (named or explicit destinations) to a page and a position; `Links.tsx` hit-tests them in scene coordinates. Nothing is drawn over the text, so dragging across a citation still selects it; a plain click (Board's `onPagePoint`) is offered to the links first, then to the highlights.
- **The preview** (`PaperPdf.targetText`) reads the lines at the target in its column (the column ends where a wide gap on the first line starts the other one) and stops at the next entry: a line back at the entry's own indent (hanging-indent styles), a `[n]` label, or a wider gap; at most eight lines. The same box is flashed after a jump.
- **Back** keeps a stack of where each jump started (up to 20).
- **Not covered:** PDFs without link annotations (scans, some publishers' files). Matching "[12]" or "(Smith, 2020)" to a bibliography by text alone was left out: much more work, and unreliable.

