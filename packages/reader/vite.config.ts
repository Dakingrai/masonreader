/*
 * Builds the element as one ES module with the PDF.js worker as a file beside it:
 *   dist/paper-reader.js
 *   dist/pdf.worker.min.mjs
 *   dist/board-*.js        the board (React + Excalidraw), loaded only when the board opens
 *   dist/fonts/            Excalidraw's fonts
 * A host page (e.g. research-lab) copies the dist folder and adds
 *   <script type="module" src="vendor/paper-reader/paper-reader.js"></script>
 * No build step is needed on the host's side.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

const require = createRequire(import.meta.url);
const pdfjsDir = dirname(require.resolve('pdfjs-dist/package.json'));
const excalidrawFonts = join(dirname(require.resolve('@excalidraw/excalidraw')), 'fonts'); // the package's main file is dist/prod/index.js

/** Excalidraw's hand-drawn fonts, served beside the bundle (CJK "Xiaolai" is left to Excalidraw's CDN fallback: it is most of the size). */
function copyExcalidrawFonts(): Plugin {
  return {
    name: 'copy-excalidraw-fonts',
    generateBundle() {
      const walk = (dir: string, rel: string) => {
        for (const name of readdirSync(dir)) {
          const p = join(dir, name);
          const r = rel ? `${rel}/${name}` : name;
          if (r === 'Xiaolai') continue;
          if (statSync(p).isDirectory()) walk(p, r);
          else this.emitFile({ type: 'asset', fileName: `fonts/${r}`, source: readFileSync(p) });
        }
      };
      walk(excalidrawFonts, '');
    },
  };
}

/** Library mode inlines every asset, so the 1.3 MB worker is emitted as a plain file instead. */
function copyPdfWorker(): Plugin {
  return {
    name: 'copy-pdf-worker',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'pdf.worker.min.mjs', source: readFileSync(join(pdfjsDir, 'legacy/build/pdf.worker.min.mjs')) });
    },
  };
}

export default defineConfig({
  define: { __PAPER_READER_LIB__: 'true', 'process.env.IS_PREACT': JSON.stringify('false') },
  plugins: [copyPdfWorker(), copyExcalidrawFonts()],
  build: {
    lib: {
      entry: 'src/index.ts',
      formats: ['es'],
      fileName: () => 'paper-reader.js',
    },
    target: 'es2022',
    sourcemap: true,
  },
});
