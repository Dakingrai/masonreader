# 0004 · PDF.js: the legacy build, worker shipped as a file

Status: accepted · 2026-12-07

## Decision

- Import PDF.js from `pdfjs-dist/legacy/build/pdf.mjs`. The modern build (6.5) calls `Map.prototype.getOrInsertComputed`, which only the newest browsers have; the legacy build polyfills it. An embeddable reader should not depend on the host's browser being the latest.
- The element's library build emits `pdf.worker.min.mjs` beside `paper-reader.js` and loads it with `new URL('./pdf.worker.min.mjs', import.meta.url)`. Vite's library mode would otherwise inline the 1.3 MB worker as base64 into the bundle. The `worker-src` attribute overrides the location.
- The text layer is PDF.js's own `TextLayer`, with its CSS copied into the element's styles (packages/reader/src/styles.ts). Pages set `--scale-factor`, `--total-scale-factor` and `--scale-round-x/y`, which that CSS needs.

## Consequences

- Bundle: about 680 KB (180 KB gzipped) plus the worker. Fine for a reading tool; revisit if it grows.
- Not yet configured: `cMapUrl` (needed for some CJK PDFs) and `standardFontDataUrl` (PDFs that do not embed their fonts). Add both when a real paper needs them.
