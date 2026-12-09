# paper-reader

*(working name)*

A reader for research papers. A PDF opens on an endless board, like Excalidraw, with its pages laid out on it. Draw, write and stick notes around the pages; select anything and ask Claude about it, and the answer lands on the board next to it. Everything is kept in a plain folder you own.

The reader is one custom element, `<paper-reader>`. The standalone app here is built on that element, and other web apps (such as [research-lab](https://github.com/Dakingrai/research-lab)) embed the same element with a script tag.

## Quick start

Needs Node 22.13 or later.

```bash
npm install
cp .env.example .env
npm run dev                 # server on :4310, app on :5173
```

Open http://localhost:5173 and add a paper: **Upload PDF**, or paste a link (an arXiv, OpenReview or ACL Anthology page, a paper page that names its PDF, or a link to the PDF itself), or drop either onto the box. The server downloads linked PDFs itself, only from the public web, and keeps the paper's page as its link. (On a Mac you can also double-click `start.command`, which does all of the above.)

### How Claude answers

- **With your Claude subscription** (Pro, Max, …): install [Claude Code](https://code.claude.com), run `claude` once in a terminal and sign in. The reader finds it and runs it for each question (`claude -p`, with no tools, in an empty folder). Your login stays with Claude Code; the reader never sees it. Questions count against your plan's usage limits, and each one takes a second or two longer to start than through the API.
- **With an API key**: put it in `ANTHROPIC_API_KEY` in `.env`; billed per use.

If both are there, Claude Code is used; `PAPER_READER_PROVIDER=api` (or `claude-code`, or `mock` for canned answers) in `.env` picks one. `PAPER_READER_CLAUDE_CODE_MODEL=opus` (or `sonnet`, …) picks the model Claude Code uses; empty means its own default. The server prints which one it is using when it starts, and the model shows at the bottom of each answer card.

Gemini is not connected yet. It will use a Google AI Studio API key: Google's terms do not allow other apps to use a Google AI Pro/Ultra login.

Your library goes to `~/paper-reader-library` unless `PAPER_READER_LIBRARY` says otherwise. Each paper gets a folder:

```
<library>/<slug>/paper.pdf
<library>/<slug>/meta.json          title, date added, sha256 of the PDF, reading time
<library>/<slug>/annotations.json   highlights, notes, questions and answers
<library>/<slug>/board.excalidraw   the board, in Excalidraw's own format
<library>/<slug>/artifacts/         images and other media added to the board
```

These are plain JSON files, so the library can be a private git repo.

To run it as one process: `npm start` builds everything and serves the app from the server at http://127.0.0.1:4310.

## Using it

- **The board** opens with the paper's pages in a column. Pan with space + drag, the hand tool or the scroll wheel; zoom with Ctrl/⌘ + scroll. 100% zoom is the paper's real size.
- **Text mode** (the default, top right): drag across words on a page to select them, as in a PDF reader. A menu opens at the selection:
  - **Highlight**, or a coloured dot for another colour: drawn as translucent boxes on the page, with a **card** beside the page (left of the page for the left column) and an arrow to it. The card shows the start of the quote and has a line for your note, in handwriting, with the cursor already in it: type why you highlighted it.
  - **A note**: type it in the menu, then pick a colour, or press **Add note** (⌘/Ctrl + Enter) for yellow. The card shows your note.
  - Questions to Claude are asked about a region: switch to **Shapes**, draw a box around what you mean, and press **Ask about selection**.
- **Citations and links** (in Text mode): hover a citation to see its reference in a popup; click it to glide to the reference, which flashes, and **Back** returns to where you were. Cross-references (sections, figures) work the same way, and web links open in a new tab. This uses the links LaTeX puts in the PDF (nearly every arXiv, ACL, NeurIPS, ICLR and ICML paper has them); a PDF without links, such as a scan, has none to follow.
- **Cards**: hover one (or select it) and a delete button appears; it removes the card, its highlight, its arrow and its saved note. **Ctrl+Z** brings it all back, and Excalidraw's Delete key on a selected card does the same as the button. Drag a card anywhere; its arrow follows. Click a highlight on the page to put the cursor in its card's note.
- **The library** lists each paper by title, with its authors, first institution, venue, a link to where it came from and its date. These are read from the PDF when it is added (its own metadata, else the first page: the title, the names under it, the venue line conference templates print, an arXiv stamp or DOI) and from its link (an ACL Anthology id names its venue; for an arXiv paper the server looks up its arXiv listing once, for the title, authors and the venue in its comment, such as "Accepted to NeurIPS 2025"), and once for papers added before. They are guesses: **Edit** (shown when you hover a paper) corrects them, and a corrected field is never guessed again.
- **The paper's name** in the bar is editable: click it, type, press Enter (Escape keeps the old one). It changes the title in `meta.json` and everywhere it is shown; the paper's folder name stays the same.
- **Notes** (in the bar) opens a list of every highlight, note and question, for finding one again; it is closed by default.
- **Shapes mode**: Excalidraw's own selection, for moving and editing your drawings and cards. Choosing any drawing tool (pen, shapes, arrows, text, sticky notes, frames) switches to it. Here **Ask about selection** asks about whatever is selected: draw a box over a figure or an equation and Claude gets a picture of it along with the page's text.
- Every highlight, note and answer is also saved in `annotations.json` with the exact quote, so it can be found again in the text later.
- **Add page** in the toolbar brings back a page you deleted from the board. The board saves itself a moment after each change.

Gemini (by API key) and the coding agent are listed but not connected yet. The page-by-page reader with text highlights is still in the code: open a paper with `&mode=ask` in the URL.

## Embedding

Build the element with `npm run build -w @paper-reader/reader`, then copy `packages/reader/dist/` into the host as, say, `vendor/paper-reader/`:

```html
<script type="module" src="vendor/paper-reader/paper-reader.js"></script>
<paper-reader paper="attention-is-all-you-need" server="http://127.0.0.1:4310"></paper-reader>
```

| Attribute | Meaning |
|---|---|
| `paper` | the paper's slug (required) |
| `mode` | `board` (default) or `ask` (page-by-page reader with text highlights) |
| `board-src` | an exported `.excalidraw` board; makes the board read-only |
| `server` | the paper-reader server; empty means same origin |
| `src` | a PDF URL, instead of the server's copy |
| `annotations-src` | a JSON file of exported annotations; makes the reader read-only |
| `readonly` | no saving or asking |
| `worker-src` | where `pdf.worker.min.mjs` is, if not beside `paper-reader.js` |

The element emits `paper-reader:ready` (with the paper's `title`), `paper-reader:saved`, `paper-reader:annotation`, `paper-reader:renamed` (`{ slug, title }`) and `paper-reader:error`. Its colours and fonts come from CSS variables: each `--pr-*` variable falls back to the research-lab token of the same meaning (`--ink`, `--bg`, `--interact`, `--serif`, …), so inside a lab it looks like the lab. To call the server from another local site, add that site's origin to `PAPER_READER_ALLOWED_ORIGINS`.

## Layout

| Path | What it is |
|---|---|
| `packages/core` | the annotation model, text anchoring, and the storage and model contracts; no DOM, no I/O |
| `packages/reader` | the `<paper-reader>` element: the board (Excalidraw + PDF.js pages), and the page-by-page reader |
| `packages/server` | `paper-reader serve`: library folder, PDF upload, annotation saves, streamed answers |
| `apps/standalone` | the app: a library page and a reading page that is just the element |
| `apps/spikes/excalidraw-shadow` | the experiment behind ADR 0003 |
| `schema/` | JSON Schema for `annotations.json` |
| `docs/adr/` | the decisions and why |
| `e2e/` | browser tests and the fixture PDF |

## Tests

```bash
npm test                          # unit tests: anchoring, documents, server
npm run typecheck
npm run build && python3 e2e/board_e2e.py       # the board in headless Chrome
python3 e2e/reader_e2e.py                       # the page-by-page reader
python3 e2e/excalidraw_spike.py                 # Excalidraw in Shadow DOM (after building the spike)
```

The browser tests need `pip install playwright reportlab` and Chrome.

## Status

Done: the board (default), asking Claude about a selection, the library and server, and the page-by-page reader (`mode=ask`).

Next:
1. Gemini and the coding agent.
2. Notebook and Review views.
3. research-lab integration: `read.html`, vendored element, exported boards and annotations.
4. Paper parsing for section-aware context and citation peek.
