# 0002 · Annotations follow the W3C Web Annotation model, anchored three ways

Status: accepted · 2026-12-07

## Context

Highlights are the durable asset: they will outlive any UI and should survive re-rendering, zooming, a new arXiv version of the PDF, and a different PDF renderer.

## Decision

- One `annotations.json` per paper, `schemaVersion: 1`, shaped after the W3C Web Annotation Data Model: an annotation has a `target` (paper, page, selectors) and `body` items (question, answer, comment), each with a `creator` (a person, or a model by id).
- Every text highlight stores three selectors, most robust first:
  - `TextQuoteSelector`: the exact text plus up to 32 characters before and after;
  - `TextPositionSelector`: character offsets in the page text;
  - `PageRectSelector`: boxes in 0..1 page units.
- To draw a highlight, the reader searches for the quote in the page's text (exact, then with whitespace collapsed, then by its first and last words), using the position only to choose between repeats. It returns nothing rather than guessing; then the stored boxes are drawn dashed, marked "approximate".
- Colours are stored as roles (`mark`, `red`, `green`, `blue`), not hex, so a host's design tokens decide the actual colour.
- Saves send the whole document with `If-Match`; a stale write gets 409, and the reader merges both versions (newer copy of each annotation wins; local deletions are not brought back) and saves again.
- The schema lives in two places that change together: `packages/core/src/types.ts` and `schema/annotations.v1.schema.json`. A breaking change bumps `schemaVersion` and ships a migration.

## Consequences

- Highlights are found again after zoom and reload (checked by e2e/reader_e2e.py) and survive small text edits (packages/core/test/anchoring.test.ts).
- A highlight that spans two pages is not supported yet: the reader asks for a selection within one page.
- Drawings are not in this file: they go in `.excalidraw` files, linked to pages by page-relative coordinates (to be specified with the Board mode).
