# 0001 · A standalone tool that embeds as one element

Status: accepted · 2026-12-07

## Context

The reader has to work on its own, and also inside research-lab (github.com/Dakingrai/research-lab), which is static: plain HTML, CSS and vanilla JS, no build step, no server, deployable to GitHub Pages. The reader needs what research-lab deliberately leaves out: a build (PDF.js, Excalidraw), a server (API keys, the coding agent, fetching PDFs) and private writable storage.

## Decision

1. **The public contract is a custom element, `<paper-reader>`** (packages/reader). Attributes in, DOM events out, CSS custom properties for theming. Everything inside it can change without touching a host page.
2. **The standalone app is built on that element** (apps/standalone). Using the app every day tests the embed; there is no second UI to keep in step.
3. **A local Node server** (packages/server, `paper-reader serve`) holds API keys, reads and writes the library, serves PDFs and streams model answers. It binds to 127.0.0.1 only and refuses requests from origins not on its list (browsers on other sites can reach localhost).
4. **The library is a plain folder** you own: `<library>/<slug>/{paper.pdf, meta.json, annotations.json}`, later `board.excalidraw` and `notebook.md`. JSON and Markdown only, so it can be a private git repo. The slug is the same key research-lab uses for a paper.
5. **The UI depends only on interfaces in packages/core** (`AnnotationStore`, `ModelProvider`), never on the server directly. A read-only static store serves published labs.
6. **Theming falls back to research-lab's tokens.** Each `--pr-*` variable defaults to the lab variable of the same meaning (`--ink`, `--bg`, `--interact`, `--serif`...), so inside a lab the reader takes the lab's look with no configuration.

## Consequences

- research-lab integration is: copy `packages/reader/dist/` into the lab as `vendor/paper-reader/`, add a `read.html` with the element, add a "Read" link on each notes page. The lab keeps its no-build rule.
- A published lab can show exported annotations read-only (`annotations-src`), but never talks to the server; asking models only works locally.
- Two processes in development (server + app), started together by `npm run dev`.

## Alternatives considered

- **An iframe as the contract.** Strongest isolation, but theming through CSS variables and DOM events do not cross it, and every host would need postMessage glue. Kept as the fallback behind the same element if Shadow DOM fails for drawing (see 0003).
- **Building the reader inside research-lab.** Would force a build step and a server onto a project designed to have neither.
- **Python server** (to match loi). Chosen against: one language (TypeScript) end to end, and the Claude Agent SDK and Excalidraw tooling are first-class in Node.
