/*
 * The two web fonts the cards use, shipped with the reader rather than fetched from a font CDN:
 * Caveat for handwritten notes, Source Serif 4 for quotes (Latin subsets, from @fontsource; both
 * under the SIL Open Font License, see fonts/LICENSE-fonts.txt). Fonts belong to the document, not to a
 * shadow root, so they are registered on document.fonts (an @font-face rule inside the shadow root
 * would be ignored).
 */
import caveat from './fonts/caveat-latin-500-normal.woff2?url';
import serif from './fonts/source-serif-4-latin-400-normal.woff2?url';

let done = false;

export function loadCardFonts(): void {
  if (done || typeof FontFace === 'undefined') return;
  done = true;
  const faces = [new FontFace('Caveat', `url(${caveat})`, { weight: '500' }), new FontFace('Source Serif 4', `url(${serif})`, { weight: '400' })];
  for (const f of faces) {
    document.fonts.add(f);
    void f.load().catch(() => undefined);
  }
}
