/* Where the PDF.js worker is. Shared by the Ask view and the board. */
import bundledWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

/** Set by the library build (vite.config.ts), which ships the worker as a file beside paper-reader.js. */
declare const __PAPER_READER_LIB__: boolean;

export const IS_LIB_BUILD = typeof __PAPER_READER_LIB__ !== 'undefined' && __PAPER_READER_LIB__;

export function workerSrc(): string {
  return IS_LIB_BUILD ? new URL('./pdf.worker.min.mjs', import.meta.url).href : bundledWorkerUrl;
}
