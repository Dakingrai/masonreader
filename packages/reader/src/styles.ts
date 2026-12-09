/*
 * Styles live inside the element's shadow root, so a host page's CSS cannot break the reader and
 * the reader's CSS cannot leak out. Theming goes through CSS custom properties, which do cross the
 * shadow boundary. Each --pr-* variable falls back to research-lab's token of the same meaning, so
 * inside a lab the reader takes on the lab's design system with no configuration:
 *   --pr-ink    <- --ink           body text
 *   --pr-ink-2  <- --ink-2         secondary text
 *   --pr-bg     <- --bg            panels
 *   --pr-sunk   <- --surface-sunk  the area behind the pages
 *   --pr-line   <- --hairline      borders
 *   --pr-accent <- --interact      things you can press
 *   --pr-mark   <- (none)          highlight colour; research-lab's --highlight means "look here"
 *   --pr-serif / --pr-sans <- --serif / --sans
 */
export const STYLES = /* css */ `
:host {
  --_ink: var(--pr-ink, var(--ink, #16191d));
  --_ink-2: var(--pr-ink-2, var(--ink-2, #5b6370));
  --_bg: var(--pr-bg, var(--bg, #ffffff));
  --_sunk: var(--pr-sunk, var(--surface-sunk, #f3f4f6));
  --_line: var(--pr-line, var(--hairline, rgba(0, 0, 0, 0.12)));
  --_accent: var(--pr-accent, var(--interact, #2f5bea));
  --_accent-wash: var(--pr-accent-wash, var(--interact-wash, #e6ebfb));
  --_mark: var(--pr-mark, #ffe27a);
  --_red: var(--pr-mark-red, #ffc9c9);
  --_green: var(--pr-mark-green, #b2f2bb);
  --_blue: var(--pr-mark-blue, #a5d8ff);
  --_serif: var(--pr-serif, var(--serif, 'Source Serif 4', Charter, Georgia, serif));
  --_sans: var(--pr-sans, var(--sans, Inter, -apple-system, 'Segoe UI', Roboto, sans-serif));
  display: block;
  height: 100%;
  min-height: 480px;
  color: var(--_ink);
  font-family: var(--_sans);
  font-size: 14px;
  contain: content;
}
* { box-sizing: border-box; }
button, input, select, textarea { font: inherit; color: inherit; }
button { cursor: pointer; }
:focus-visible { outline: 2px solid var(--_accent); outline-offset: 2px; }

.shell { display: grid; grid-template-rows: auto minmax(0, 1fr); height: 100%; background: var(--_sunk); }

.toolbar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px;
  padding: 8px 12px; background: var(--_bg); border-bottom: 1px solid var(--_line);
}
.toolbar .title { flex: 1 1 200px; min-width: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.toolbar .group { display: flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid var(--_line); border-radius: 8px; }
.toolbar .group button { min-width: 32px; height: 32px; border: 0; border-radius: 6px; background: transparent; }
.toolbar .group button:hover { background: var(--_sunk); }
.toolbar .muted { color: var(--_ink-2); font-size: 12px; font-variant-numeric: tabular-nums; }
.status[data-kind="error"] { color: #b42318; }

.body { display: grid; grid-template-columns: minmax(0, 1fr) var(--pr-rail-width, 340px); min-height: 0; }
.scroller { position: relative; overflow: auto; min-height: 0; }
.pages { display: flex; flex-direction: column; align-items: center; gap: 16px; padding: 24px 16px 48px; width: max-content; min-width: 100%; }
.page { position: relative; background: #fff; box-shadow: 0 1px 3px rgba(16, 24, 40, 0.1), 0 0 0 1px rgba(16, 24, 40, 0.04); }
.page canvas { display: block; }
.marks { position: absolute; inset: 0; pointer-events: none; }
.mark { position: absolute; background: var(--_mark); mix-blend-mode: multiply; border-radius: 2px; }
.mark[data-color="red"] { background: var(--_red); }
.mark[data-color="green"] { background: var(--_green); }
.mark[data-color="blue"] { background: var(--_blue); }
.mark.approx { background: transparent; border-bottom: 2px dashed #e8590c; mix-blend-mode: normal; }
.mark.active { box-shadow: 0 0 0 2px var(--_accent); }

/* PDF.js text layer: from pdfjs-dist/web/pdf_viewer.css, trimmed to what the reader uses. */
.textLayer {
  color-scheme: only light; position: absolute; text-align: initial; inset: 0; overflow: clip; opacity: 1;
  line-height: 1; letter-spacing: normal; word-spacing: normal; text-size-adjust: none; -webkit-text-size-adjust: none;
  forced-color-adjust: none; transform-origin: 0 0; caret-color: CanvasText; z-index: 0;
  --min-font-size: 1;
  --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
  --min-font-size-inv: calc(1 / var(--min-font-size));
}
.textLayer :is(span, br) { color: transparent; position: absolute; white-space: pre; cursor: text; transform-origin: 0% 0%; user-select: text; -webkit-user-select: text; }
.textLayer > :not(.markedContent), .textLayer .markedContent span:not(.markedContent) {
  z-index: 1; --font-height: 0; font-size: calc(var(--text-scale-factor) * var(--font-height));
  --scale-x: 1; --rotate: 0deg; transform: rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv));
}
.textLayer .markedContent { display: contents; }
.textLayer ::selection { background: rgba(47, 91, 234, 0.28); color: transparent; }
.textLayer br::selection { background: transparent; }
.textLayer .endOfContent { display: block; position: absolute; inset: 100% 0 0; z-index: 0; cursor: default; user-select: none; -webkit-user-select: none; }
.textLayer.selecting .endOfContent { top: 0; }

.popover {
  position: absolute; z-index: 20; width: min(560px, calc(100% - 24px));
  background: var(--_bg); border: 1px solid var(--_line); border-radius: 12px;
  box-shadow: 0 12px 32px rgba(16, 24, 40, 0.18); padding: 10px; display: grid; gap: 8px;
}
.popover .row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.chip { height: 30px; padding: 0 11px; border: 1px solid var(--_line); border-radius: 15px; background: var(--_sunk); font-size: 13px; }
.chip:hover { border-color: var(--_accent); }
.chip.primary { background: var(--_mark); border-color: transparent; }
.ask { display: flex; gap: 6px; }
.ask input { flex: 1; min-width: 0; height: 38px; padding: 0 10px; border: 1px solid var(--_line); border-radius: 8px; background: var(--_bg); }
.ask button { height: 38px; padding: 0 14px; border: 0; border-radius: 8px; background: var(--_accent); color: #fff; font-weight: 600; }
.models { font-size: 12px; color: var(--_ink-2); gap: 4px; }
.models label { display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px; border: 1px solid var(--_line); border-radius: 6px; cursor: pointer; }
.models input { margin: 0; }
.models label:has(input:checked) { border-color: var(--_accent); background: var(--_accent-wash); color: var(--_ink); font-weight: 600; }
.colors { display: inline-flex; gap: 4px; margin-left: auto; }
.colors button { width: 22px; height: 22px; border-radius: 50%; border: 1px solid var(--_line); }

.rail { display: flex; flex-direction: column; min-height: 0; background: var(--_bg); border-left: 1px solid var(--_line); }
.rail header { display: flex; align-items: baseline; justify-content: space-between; padding: 12px 14px 8px; }
.rail h2 { margin: 0; font-size: 14px; }
.rail .list { overflow: auto; padding: 0 12px 16px; display: grid; gap: 10px; align-content: start; }
.empty { color: var(--_ink-2); font-size: 13px; line-height: 1.5; padding: 4px 2px; }
.note { border: 1px solid var(--_line); border-radius: 10px; padding: 10px 12px; display: grid; gap: 8px; background: var(--_bg); }
.note.active { border-color: var(--_accent); box-shadow: 0 0 0 3px var(--_accent-wash); }
.note .meta { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--_ink-2); }
.note .meta .spacer { flex: 1; }
.note .meta button { border: 0; background: transparent; color: var(--_ink-2); font-size: 11px; padding: 2px 4px; border-radius: 4px; }
.note .meta button:hover { color: var(--_ink); background: var(--_sunk); }
.note .quote { all: unset; cursor: pointer; display: flex; gap: 8px; font-family: var(--_serif); font-size: 13px; line-height: 1.45; color: var(--_ink-2); }
.note .quote::before { content: ''; flex: 0 0 8px; height: 8px; margin-top: 5px; border-radius: 2px; background: var(--_mark); }
.note[data-color="red"] .quote::before { background: var(--_red); }
.note[data-color="green"] .quote::before { background: var(--_green); }
.note[data-color="blue"] .quote::before { background: var(--_blue); }
.note .quote span { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.note .question { font-weight: 600; font-size: 13px; line-height: 1.4; }
.note .answer { font-size: 13px; line-height: 1.55; white-space: pre-wrap; overflow-wrap: anywhere; }
.note .answer.pending::after { content: '▍'; animation: blink 1s steps(2) infinite; color: var(--_accent); }
.note .error { font-size: 12px; color: #b42318; }
.note .who { padding: 1px 6px; border-radius: 8px; background: var(--_accent-wash); color: var(--_ink); font-weight: 600; }
.note textarea { width: 100%; min-height: 34px; resize: vertical; border: 1px solid transparent; border-radius: 6px; padding: 6px 8px; background: var(--_sunk); font-size: 13px; line-height: 1.45; }
.note textarea:focus { border-color: var(--_line); background: var(--_bg); }
@keyframes blink { 50% { opacity: 0; } }

.banner { padding: 24px; color: var(--_ink-2); }
.banner.error { color: #b42318; }

@media (max-width: 760px) {
  .body { grid-template-columns: 1fr; grid-template-rows: minmax(0, 1fr) minmax(0, 40%); }
  .rail { border-left: 0; border-top: 1px solid var(--_line); }
}
`;

/* Board mode */
export const BOARD_STYLES = /* css */ `
.board { display: grid; grid-template-rows: auto minmax(0, 1fr); height: 100%; background: var(--_sunk); }
.board-bar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px;
  padding: 8px 12px; background: var(--_bg); border-bottom: 1px solid var(--_line);
}
.board-bar .title { flex: 1 1 200px; min-width: 0; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.board-bar .title-input {
  margin: 0 0 0 -7px; padding: 4px 6px; border: 1px solid transparent; border-radius: 6px; background: transparent;
  font: inherit; font-weight: 600; color: inherit; outline: none; cursor: text;
}
.board-bar .title-input:hover { border-color: var(--_line); }
.board-bar .title-input:focus { border-color: var(--_accent); background: var(--_bg); box-shadow: 0 0 0 3px var(--_accent-wash); text-overflow: clip; }
.board-bar .title-input:disabled { opacity: 0.6; }
.board-bar .muted { color: var(--_ink-2); font-size: 12px; }
.board-bar .status[data-kind="error"] { color: #b42318; }
.board-bar select { height: 28px; border: 1px solid var(--_line); border-radius: 6px; background: var(--_bg); }
.ask-btn { height: 34px; padding: 0 14px; border: 0; border-radius: 8px; background: var(--_accent); color: #fff; font-weight: 600; font-size: 13px; }
.ask-btn:disabled { background: var(--_line); color: var(--_ink-2); cursor: default; }
.board-main { display: grid; grid-template-columns: minmax(0, 1fr); min-height: 0; }
.board-main.with-notes { grid-template-columns: minmax(0, 1fr) var(--pr-rail-width, 320px); }
.board-canvas { position: relative; min-height: 0; }
.notes-btn { height: 32px; padding: 0 12px; border: 1px solid var(--_line); border-radius: 8px; background: var(--_bg); font-size: 13px; color: var(--_ink-2); }
.notes-btn.on { background: var(--_accent-wash); border-color: var(--_accent); color: var(--_ink); font-weight: 600; }

.notes-rail { display: flex; flex-direction: column; min-height: 0; background: var(--_bg); border-left: 1px solid var(--_line); }
.notes-rail header { display: flex; align-items: center; gap: 8px; padding: 10px 12px 8px 14px; }
.notes-rail h2 { margin: 0; font-size: 14px; }
.notes-rail .muted { color: var(--_ink-2); font-size: 12px; flex: 1; }
.notes-rail .close { width: 30px; height: 30px; border: 0; border-radius: 6px; background: transparent; font-size: 18px; color: var(--_ink-2); }
.notes-rail .close:hover { background: var(--_sunk); }
.notes-rail .list { overflow: auto; padding: 0 12px 16px; display: grid; gap: 10px; align-content: start; }
.notes-rail .note .quote { all: unset; cursor: pointer; display: flex; gap: 8px; font-family: var(--_serif); font-size: 13px; line-height: 1.45; color: var(--_ink-2); }
.notes-rail .note .quote i { flex: 0 0 8px; height: 8px; margin-top: 5px; border-radius: 2px; }
.notes-rail .note .quote:focus-visible { outline: 2px solid var(--_accent); outline-offset: 2px; }
.notes-rail .note textarea { background: #fffbe6; }
@media (max-width: 760px) {
  .board-main.with-notes { grid-template-columns: 1fr; grid-template-rows: minmax(0, 1fr) minmax(0, 40%); }
  .notes-rail { border-left: 0; border-top: 1px solid var(--_line); }
}
.board-canvas > .excalidraw-wrapper, .board-canvas .excalidraw { height: 100%; }

.ask-panel {
  position: absolute; top: 12px; right: 12px; z-index: 50; width: min(440px, calc(100% - 24px)); max-height: calc(100% - 24px); overflow: auto;
  background: var(--_bg); color: var(--_ink); border: 1px solid var(--_line); border-radius: 12px;
  box-shadow: 0 12px 32px rgba(16, 24, 40, 0.18); padding: 12px; display: grid; gap: 10px; font-family: var(--_sans); font-size: 14px;
}
.ask-head { display: flex; align-items: center; gap: 8px; }
.ask-head strong { flex: 1; font-size: 13px; }
.ask-head .close { width: 32px; height: 32px; border: 0; border-radius: 6px; background: transparent; font-size: 20px; line-height: 1; color: var(--_ink-2); }
.ask-head .close:hover { background: var(--_sunk); }
.ask-panel .chips { display: flex; flex-wrap: wrap; gap: 6px; }
.ask-panel .answer { white-space: pre-wrap; font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }
.ask-panel .answer.pending::after { content: '▍'; animation: blink 1s steps(2) infinite; color: var(--_accent); }
.ask-panel .error { color: #b42318; font-size: 13px; }
.ask-panel .muted { color: var(--_ink-2); font-size: 12px; }
.ask-panel .models { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; font-size: 12px; color: var(--_ink-2); }
.ask-panel .models label { display: inline-flex; align-items: center; gap: 4px; padding: 3px 8px; border: 1px solid var(--_line); border-radius: 6px; cursor: pointer; }
.ask-panel .models label:has(input:checked) { border-color: var(--_accent); background: var(--_accent-wash); color: var(--_ink); font-weight: 600; }
.ask-panel .models input { margin: 0; }
.ask-panel .chip.primary { background: var(--_mark); border-color: transparent; font-weight: 600; }
.ask-panel .swatch { width: 24px; height: 24px; border-radius: 50%; border: 1px solid var(--_line); align-self: center; }
.ask-panel .swatch.red { background: #ff8787; }
.ask-panel .swatch.green { background: #69db7c; }
.ask-panel .swatch.blue { background: #74c0fc; }
.ask-panel.text-menu { width: min(340px, calc(100% - 24px)); }
.ask-panel .note-row { display: flex; gap: 6px; align-items: flex-end; }
.ask-panel .note-row textarea { flex: 1; min-width: 0; resize: vertical; border: 1px solid var(--_line); border-radius: 8px; padding: 6px 8px; background: #fffbe6; font-size: 13px; line-height: 1.45; }
.ask-panel .note-row button { height: 34px; padding: 0 12px; border: 1px solid #f08c00; border-radius: 8px; background: #fff3bf; font-size: 13px; font-weight: 600; }
.ask-panel .note-row button:disabled { opacity: 0.5; cursor: default; }

.seg { display: flex; gap: 2px; padding: 2px; border: 1px solid var(--_line); border-radius: 8px; }
.seg button { height: 30px; padding: 0 12px; border: 0; border-radius: 6px; background: transparent; font-size: 13px; color: var(--_ink-2); }
.seg button.on { background: var(--_accent-wash); color: var(--_ink); font-weight: 600; }

/* text over the board's pages: invisible, selectable, follows the board's pan and zoom */
/* the PDF's links: a pointer over them, a preview of where they go, a flash where they land, and Back */
.board-canvas.on-link .text-overlay, .board-canvas.on-link .text-overlay * { cursor: pointer !important; }
.link-layer { position: absolute; inset: 0; z-index: 4; pointer-events: none; overflow: hidden; }
.link-scene { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.link-flash {
  position: absolute; border-radius: 6px; background: rgba(255, 212, 59, 0.38); box-shadow: 0 0 0 2px rgba(240, 140, 0, 0.55);
  animation: link-flash 1.8s ease-out forwards;
}
@keyframes link-flash { 0%, 55% { opacity: 1; } 100% { opacity: 0; } }
.link-tip {
  position: absolute; display: grid; gap: 6px; max-width: min(420px, calc(100% - 40px)); padding: 10px 12px;
  background: #fff; border: 1px solid #e3e5e8; border-radius: 8px; box-shadow: 0 6px 20px rgba(16, 24, 40, 0.14);
  font-family: var(--_sans, Inter, system-ui, sans-serif); color: #16191d;
}
.link-ref { font-family: 'Source Serif 4', var(--_serif); font-size: 13px; line-height: 1.5; }
.link-url { font-size: 12px; overflow-wrap: anywhere; color: #1971c2; }
.link-hint { font-size: 11px; color: #5b6370; }
.link-back {
  position: absolute; left: 50%; bottom: 72px; translate: -50% 0; height: 34px; padding: 0 14px; pointer-events: auto;
  border: 1px solid #e3e5e8; border-radius: 17px; background: #fff; box-shadow: 0 4px 14px rgba(16, 24, 40, 0.14);
  font: inherit; font-size: 13px; font-weight: 600; color: #16191d; cursor: pointer;
}
.link-back:hover { background: #f4f6f8; }

/* cards beside the pages: drawn over their Excalidraw rectangles, letting clicks through except on their controls */
.card-layer { position: absolute; inset: 0; z-index: 3; pointer-events: none; overflow: hidden; }
.card-scene { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.card {
  position: absolute; box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; padding: 12px 14px;
  background: #fff; border: 1px solid #e3e5e8; border-radius: 10px; box-shadow: 0 2px 8px rgba(16, 24, 40, 0.08);
  font-family: var(--_sans, Inter, system-ui, sans-serif); color: #16191d; pointer-events: none;
}
.card-head { display: flex; align-items: center; gap: 8px; min-height: 18px; font-size: 11px; font-weight: 600; color: #5b6370; }
.card-head i { flex: 0 0 10px; height: 10px; border-radius: 3px; }
.card-head span { flex: 1; }
.card-delete {
  display: grid; place-items: center; width: 26px; height: 26px; margin: -5px -7px -5px 0; padding: 0;
  border: 0; border-radius: 6px; background: transparent; color: #5b6370; cursor: pointer; opacity: 0; transition: opacity 0.12s;
}
.card.show-delete .card-delete { opacity: 1; pointer-events: auto; }
.card-delete:focus-visible { opacity: 1; pointer-events: auto; outline: 2px solid var(--_accent); }
.card-delete:hover { background: #fdecec; color: #b42318; }
.card-quote {
  font-family: 'Source Serif 4', var(--_serif); font-size: 13px; line-height: 1.5; color: #2a3038; pointer-events: auto;
}
.card-answer { font-size: 13px; line-height: 1.5; }
.card-answer strong { font-weight: 600; }
.card-answer p { margin: 2px 0 0; white-space: pre-wrap; }
.card-model { display: block; margin-top: 4px; font-size: 11px; color: #5b6370; }
.card-note { display: flex; align-items: flex-start; gap: 6px; margin: 0; font-family: Caveat, 'Comic Sans MS', cursive; font-size: 19px; line-height: 1.3; color: #1971c2; white-space: pre-wrap; }
.card-note textarea {
  flex: 1; min-width: 0; min-height: 25px; margin: 0; padding: 0 2px; border: 0; border-radius: 4px; outline: none;
  background: transparent; resize: none; overflow: hidden; font: inherit; color: inherit; pointer-events: auto;
}
.card-note textarea::placeholder { color: #9bb9d9; }
.card-note textarea:focus { background: rgba(25, 113, 194, 0.06); }
.text-overlay { position: absolute; inset: 0; z-index: 3; pointer-events: none; overflow: hidden; }
.text-overlay .page-text { position: absolute; left: 0; top: 0; transform-origin: 0 0; pointer-events: none; }
.text-overlay.active .page-text { pointer-events: auto; }
.text-overlay:not(.active) .textLayer :is(span, br) { pointer-events: none; }
`;
