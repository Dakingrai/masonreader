/*
 * Reads a paper's details from its PDF, for the library list: title, authors, the first
 * institution, a link (arXiv or DOI) and a date.
 *
 * Two sources, in this order: the PDF's own metadata (Title, Author, CreationDate), which LaTeX
 * often fills in; and the first page, read with PDF.js: the largest text near the top is the title,
 * the lines under it are the authors, a short line naming a university or lab is the institution,
 * and an arXiv stamp or DOI gives the link and date. These are guesses, so each field can be
 * corrected in the library (and a corrected field is never guessed again).
 */
import type { PaperMeta } from '@paper-reader/core';
import { lookupArxiv, venueFromAclAnthology, venueFromPage, type ArxivListing } from './venue.js';

/** Bumped when details are read in a new way: papers read the old way are read once more (filling gaps only). */
export const DETAILS_VERSION = 2;

export interface PaperDetails {
  title?: string;
  authors?: string[];
  affiliation?: string;
  sourceUrl?: string;
  /** YYYY-MM or YYYY-MM-DD */
  published?: string;
  venue?: string;
}

interface Line {
  text: string;
  size: number;
  y: number;
}

const INSTITUTION = /\b(Universit|Institut|College|School|Laborator|Labs?\b|Research|Academy|Centre|Center|DeepMind|OpenAI|Anthropic|Google|Meta\b|Microsoft|NVIDIA|Apple|Amazon|IBM|Inc\b|Ltd\b|Corporation)/i;
const STOP = /^(abstract|introduction|1\.?\s+introduction|keywords)\b/i;

/** Text of a PDF date ("D:20261103...") as YYYY-MM. */
function pdfMonth(d: unknown): string | undefined {
  const m = typeof d === 'string' ? /^D?:?(\d{4})(\d{2})?/.exec(d) : null;
  if (!m) return undefined;
  const year = Number(m[1]);
  if (year < 1950 || year > new Date().getFullYear() + 1) return undefined;
  return m[2] && Number(m[2]) >= 1 && Number(m[2]) <= 12 ? `${m[1]}-${m[2]}` : m[1];
}

const clean = (s: string) =>
  s
    .replace(/[†‡§¶*∗⋆]+/g, ' ') // † ‡ § ¶ * ∗ ⋆ (author marks)
    .replace(/\s+/g, ' ')
    .trim();

/** "A. Smith1, B. Jones2 and C. Lee" → names; null when it does not look like a list of names. */
export function splitNames(line: string): string[] | null {
  const parts = clean(line)
    .replace(/(\p{L})\d+(,\d+)*/gu, '$1') // superscript numbers glued to names
    .split(/\s*(?:,|;|\band\b|&)\s*/i)
    .map((p) => p.replace(/^\d+\s*/, '').replace(/\s*\d+$/, '').trim())
    .filter(Boolean);
  if (!parts.length || parts.length > 30) return null;
  const name = /^(\p{Lu}[\p{L}'’.-]*\.?)(\s+(\p{Lu}[\p{L}'’.-]*\.?|de|van|von|der|da|di|la|le|del|bin))*$/u;
  return parts.every((p) => name.test(p) && p.split(/\s+/).length >= 2 && p.split(/\s+/).length <= 5) ? parts : null;
}

/** Reads the details from the first page's lines and the PDF's metadata. Exported for tests. */
export function detailsFrom(lines: Line[], info: Record<string, unknown>, pageText: string): PaperDetails {
  const out: PaperDetails = {};

  // a link: an arXiv stamp or id, else a DOI
  const arxiv = /arXiv:\s*(\d{4})\.(\d{4,5})(v\d+)?/i.exec(pageText) ?? /arxiv\.org\/abs\/(\d{4})\.(\d{4,5})/i.exec(pageText);
  if (arxiv) {
    out.sourceUrl = `https://arxiv.org/abs/${arxiv[1]}.${arxiv[2]}`;
    const ym = arxiv[1]!;
    const yy = Number(ym.slice(0, 2));
    const mm = ym.slice(2);
    if (Number(mm) >= 1 && Number(mm) <= 12) out.published = `${2000 + yy}-${mm}`;
  } else {
    const doi = /\b(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/[^\s"<>]+)/i.exec(pageText);
    if (doi) out.sourceUrl = `https://doi.org/${doi[1]!.replace(/[.,;)\]]+$/, '')}`;
  }

  // the title: the PDF's own, if it is a real one; else the largest text in the top half of page 1
  const metaTitle = typeof info.Title === 'string' ? clean(info.Title) : '';
  const usable = metaTitle.length >= 8 && /\s/.test(metaTitle) && !/(untitled|microsoft word|\.pdf$|\.dvi$|\.tex$|^arxiv)/i.test(metaTitle);
  const top = lines.filter((l) => l.text.length > 1 && !/arXiv:\s*\d{4}\./i.test(l.text));
  const head = top.slice(0, Math.max(1, top.findIndex((l) => STOP.test(l.text)) === -1 ? 40 : top.findIndex((l) => STOP.test(l.text))));
  let afterTitle = 0;
  if (head.length) {
    const biggest = Math.max(...head.slice(0, 20).map((l) => l.size));
    const first = head.findIndex((l) => l.size >= biggest - 0.5);
    let last = first;
    while (last + 1 < head.length && head[last + 1]!.size >= biggest - 0.5 && last - first < 3) last++;
    afterTitle = last + 1;
    const guessed = clean(head.slice(first, last + 1).map((l) => l.text).join(' '));
    if (usable) out.title = metaTitle;
    else if (guessed.length >= 8 && biggest > Math.min(...head.map((l) => l.size)) + 1) out.title = guessed;
  } else if (usable) out.title = metaTitle;

  // authors: the PDF's own list, else name-like lines under the title
  const metaAuthors = typeof info.Author === 'string' ? splitNames(info.Author.replace(/\s+and\s+/gi, ', ')) : null;
  if (metaAuthors?.length) out.authors = metaAuthors;
  else {
    const names: string[] = [];
    for (const l of head.slice(afterTitle, afterTitle + 6)) {
      if (l.text.includes('@') || INSTITUTION.test(l.text)) continue;
      const n = splitNames(l.text);
      if (n) names.push(...n);
      else if (names.length) break;
    }
    if (names.length) out.authors = names.slice(0, 30);
  }

  const venue = venueFromPage(pageText);
  if (venue) out.venue = venue;

  // the PDF's creation date stands in for the date, but only for something that reads as a paper
  if (!out.published && (out.title || out.authors)) {
    const made = pdfMonth(info.CreationDate);
    if (made) out.published = made;
  }

  // the first institution named under the title
  for (const l of head.slice(afterTitle)) {
    if (!INSTITUTION.test(l.text) || l.text.includes('@')) continue;
    const parts = clean(l.text.replace(/^\d+\s*/, ''))
      .split(/\s*[,;]\s*|\s+\d+\s*/)
      .filter((p) => INSTITUTION.test(p));
    const inst = parts[0]?.replace(/^\d+/, '').trim();
    if (inst && inst.length <= 60) {
      out.affiliation = inst;
      break;
    }
  }
  return out;
}

/** Groups PDF.js text items into lines, top of the page first. */
function linesOf(items: { str: string; transform: number[] }[]): Line[] {
  const rows: { y: number; size: number; parts: { x: number; s: string }[] }[] = [];
  for (const it of items) {
    if (!it.str.trim()) continue;
    const [a, b, , , x, y] = it.transform as [number, number, number, number, number, number];
    const size = Math.round(Math.hypot(a, b) * 10) / 10;
    if (Math.abs(b) > Math.abs(a)) continue; // rotated text (the arXiv stamp in the margin): read from the full text instead
    let row = rows.find((r) => Math.abs(r.y - y) < Math.max(2, size * 0.4));
    if (!row) rows.push((row = { y, size, parts: [] }));
    row.size = Math.max(row.size, size);
    row.parts.push({ x, s: it.str });
  }
  return rows
    .sort((p, q) => q.y - p.y)
    .map((r) => ({ y: r.y, size: r.size, text: r.parts.sort((p, q) => p.x - q.x).map((p) => p.s).join(' ').replace(/\s+/g, ' ').trim() }));
}

/** Reads the details of a PDF. Never throws: a PDF it cannot read just has no details. */
export async function readDetails(bytes: Uint8Array): Promise<PaperDetails> {
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 });
    const doc = await task.promise;
    try {
      const { info } = await doc.getMetadata().catch(() => ({ info: {} }));
      const page = await doc.getPage(1);
      const content = await page.getTextContent();
      const items = content.items.filter((i): i is (typeof content.items)[number] & { str: string; transform: number[] } => 'str' in i);
      return detailsFrom(linesOf(items), (info ?? {}) as Record<string, unknown>, items.map((i) => i.str).join(' '));
    } finally {
      await task.destroy();
    }
  } catch {
    return {};
  }
}

/**
 * Adds what the paper's link tells: an ACL Anthology id names the venue; an arXiv listing has the
 * real title and author list, and often the venue in its comment ("Accepted to NeurIPS 2025").
 */
export async function enrichDetails(found: PaperDetails, link: string | undefined, arxiv: (id: string) => Promise<ArxivListing | null> = lookupArxiv): Promise<PaperDetails> {
  const out = { ...found };
  const url = link ?? found.sourceUrl;
  const acl = venueFromAclAnthology(url);
  if (acl) out.venue = acl;
  const id = url ? /arxiv\.org\/(?:abs|pdf)\/([^?#\s]+?)(?:v\d+)?(?:\.pdf)?$/i.exec(url)?.[1] : undefined;
  if (id) {
    const listing = await arxiv(id);
    if (listing?.title) out.title = listing.title;
    if (listing?.authors?.length) out.authors = listing.authors;
    if (listing?.venue && (!out.venue || out.venue.includes('under review'))) out.venue = listing.venue;
  }
  return out;
}

/** Fills in what is missing (or still just the file name) from what was read; never overwrites an edit. */
export function mergeDetails(meta: PaperMeta, found: PaperDetails): PaperMeta {
  const next: PaperMeta = { ...meta, detailsRead: DETAILS_VERSION };
  const edited = new Set(meta.edited ?? []);
  const fileLike = !/\s/.test(meta.title) || /^\d{4}\.\d{4,5}(v\d+)?$/.test(meta.title);
  if (found.title && !edited.has('title') && fileLike) next.title = found.title;
  if (found.authors?.length && !edited.has('authors') && !meta.authors?.length) next.authors = found.authors;
  if (found.affiliation && !edited.has('affiliation') && !meta.affiliation) next.affiliation = found.affiliation;
  if (found.sourceUrl && !edited.has('sourceUrl') && !meta.sourceUrl) next.sourceUrl = found.sourceUrl;
  if (found.published && !edited.has('published') && !meta.published) next.published = found.published;
  if (found.venue && !edited.has('venue') && !meta.venue) next.venue = found.venue;
  return next;
}
