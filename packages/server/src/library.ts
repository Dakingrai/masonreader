/*
 * The library: a plain folder you own, one sub-folder per paper.
 *
 *   <library>/
 *     <slug>/
 *       paper.pdf          the PDF
 *       meta.json          title, when added, sha256 of the PDF, where it came from
 *       annotations.json   highlights, questions, answers (schema/annotations.v1.schema.json)
 *
 *       board.excalidraw   the board: an Excalidraw scene (page pictures are not stored)
 *
 * Later modes add notebook.md beside these. Everything is plain JSON/Markdown
 * so the folder can be a private git repo. Writes go to a temp file and are renamed into place, so a
 * crash never leaves a half-written file.
 */
import { DETAILS_VERSION, enrichDetails, mergeDetails, readDetails } from './details.js';
import type { ArxivListing } from './venue.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  ConflictError,
  emptyDoc,
  isValidSlug,
  slugify,
  validateBoard,
  validateDoc,
  type AnnotationDoc,
  type BoardDoc,
  type PaperMeta,
} from '@paper-reader/core';

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = 'NotFoundError';
  }
}

export class InvalidError extends Error {
  constructor(message: string, readonly details: string[] = []) {
    super(message);
    this.name = 'InvalidError';
  }
}

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function writeAtomic(path: string, data: string | Uint8Array): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

export class Library {
  readonly root: string;
  /** Looks a paper up on arXiv (the real one by default; tests pass a stand-in, or null for none). */
  private arxiv: ((id: string) => Promise<ArxivListing | null>) | undefined;
  /** Serialises meta.json read-modify-write operations per paper so concurrent updates do not clobber each other. */
  private metaLocks = new Map<string, Promise<unknown>>();

  constructor(root: string, opts: { arxiv?: ((id: string) => Promise<ArxivListing | null>) | null } = {}) {
    this.root = resolve(root);
    this.arxiv = opts.arxiv === null ? async () => null : opts.arxiv;
  }

  private async withMetaLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.metaLocks.get(slug) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    this.metaLocks.set(slug, run);
    try {
      return await run;
    } finally {
      if (this.metaLocks.get(slug) === run) this.metaLocks.delete(slug);
    }
  }

  /** What the PDF and its link tell about a paper. */
  private async detailsOf(bytes: Uint8Array, link: string | undefined) {
    return enrichDetails(await readDetails(bytes), link, this.arxiv);
  }

  async init(): Promise<void> {
    await mkdir(this.root, { recursive: true });
  }

  private dir(slug: string): string {
    if (!isValidSlug(slug)) throw new InvalidError(`invalid paper id "${slug}"`);
    return join(this.root, slug);
  }

  pdfPath(slug: string): string {
    return join(this.dir(slug), 'paper.pdf');
  }

  async list(): Promise<PaperMeta[]> {
    const names = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    const metas: PaperMeta[] = [];
    const found = await Promise.all(
      names
        .filter((d) => d.isDirectory() && isValidSlug(d.name))
        .map(async (d) => {
          const m = await this.meta(d.name).catch(() => null);
          // a paper added before its details were read (this way): read them once, filling gaps only
          return m && (m.detailsRead ?? 0) < DETAILS_VERSION ? await this.readDetailsOf(m).catch(() => m) : m;
        }),
    );
    for (const m of found) if (m) metas.push(m);
    return metas.sort((a, b) => b.addedAt.localeCompare(a.addedAt));
  }

  async meta(slug: string): Promise<PaperMeta | null> {
    const p = join(this.dir(slug), 'meta.json');
    if (!(await exists(p))) return null;
    return JSON.parse(await readFile(p, 'utf8')) as PaperMeta;
  }

  /** Adds a PDF. If the same PDF is already in the library, returns that paper instead of a copy. */
  async addPdf(bytes: Uint8Array, filename: string, opts: { title?: string; sourceUrl?: string; slug?: string } = {}): Promise<{ meta: PaperMeta; created: boolean }> {
    if (bytes.length < 5 || Buffer.from(bytes.subarray(0, 5)).toString('latin1') !== '%PDF-') {
      throw new InvalidError('that file is not a PDF');
    }
    const hash = sha256(bytes);
    const existing = (await this.list()).find((m) => m.pdfSha256 === hash);
    if (existing) return { meta: existing, created: false };

    let slug = opts.slug ? opts.slug : slugify(filename);
    if (!isValidSlug(slug)) throw new InvalidError(`invalid paper id "${slug}"`);
    if (!opts.slug) {
      const base = slug;
      for (let n = 2; await exists(join(this.root, slug)); n++) slug = `${base}-${n}`;
    } else if (await exists(join(this.root, slug))) {
      throw new InvalidError(`a paper with id "${slug}" already exists`);
    }

    const dir = this.dir(slug);
    await mkdir(dir, { recursive: true });
    await writeAtomic(join(dir, 'paper.pdf'), bytes);
    const meta: PaperMeta = {
      slug,
      title: opts.title?.trim() || filename.replace(/\.pdf$/i, ''),
      addedAt: new Date().toISOString(),
      pdfSha256: hash,
      pdfBytes: bytes.length,
    };
    if (opts.sourceUrl) meta.sourceUrl = opts.sourceUrl;
    if (opts.title?.trim()) meta.edited = ['title'];
    const full = mergeDetails(meta, await this.detailsOf(bytes, meta.sourceUrl));
    await writeAtomic(join(dir, 'meta.json'), JSON.stringify(full, null, 2) + '\n');
    return { meta: full, created: true };
  }

  private async readDetailsOf(meta: PaperMeta): Promise<PaperMeta> {
    const found = await this.detailsOf(await readFile(this.pdfPath(meta.slug)), meta.sourceUrl);
    return this.withMetaLock(meta.slug, async () => {
      const latest = (await this.meta(meta.slug)) ?? meta;
      const next = mergeDetails(latest, found);
      await writeAtomic(join(this.dir(meta.slug), 'meta.json'), JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  }

  /**
   * Adds active reading time (in seconds) to a paper's meta.json and updates lastReadAt.
   * Uses additive deltas so multiple tabs or flushes never overwrite each other.
   */
  async addReadingTime(slug: string, seconds: number, at = new Date()): Promise<PaperMeta> {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0 || seconds > 86_400) {
      throw new InvalidError('seconds must be a positive number up to 86400');
    }
    const delta = Math.round(seconds);
    if (delta < 1) throw new InvalidError('seconds must be at least 1');
    return this.withMetaLock(slug, async () => {
      const meta = await this.meta(slug);
      if (!meta) throw new NotFoundError(`paper "${slug}"`);
      const next: PaperMeta = {
        ...meta,
        readingSeconds: (meta.readingSeconds ?? 0) + delta,
        lastReadAt: at.toISOString(),
      };
      await writeAtomic(join(this.dir(slug), 'meta.json'), JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  }

  /**
   * Changes a paper's details by hand: title, authors, affiliation, sourceUrl (a link) and published
   * (YYYY, YYYY-MM or YYYY-MM-DD). An empty value clears a field (the title cannot be cleared). Changed
   * fields are marked as edited, so they are never guessed again. The slug stays, so links keep working.
   */
  async update(slug: string, patch: Record<string, unknown>): Promise<PaperMeta> {
    return this.withMetaLock(slug, async () => {
      const meta = await this.meta(slug);
      if (!meta) throw new NotFoundError(`paper "${slug}"`);
      const next: PaperMeta = { ...meta };
      const edited = new Set(meta.edited ?? []);
      const text = (v: unknown, field: string, max: number) => {
        if (typeof v !== 'string') throw new InvalidError(`${field} must be text`);
        const t = v.replace(/\s+/g, ' ').trim();
        if (t.length > max) throw new InvalidError(`${field} is longer than ${max} characters`);
        return t;
      };
      if ('title' in patch) {
        const t = text(patch.title, 'the title', 300);
        if (!t) throw new InvalidError('the title is empty');
        next.title = t;
        edited.add('title');
      }
      if ('authors' in patch) {
        const list = Array.isArray(patch.authors) ? patch.authors : typeof patch.authors === 'string' ? patch.authors.split(/\s*[,;]\s*/) : null;
        if (!list) throw new InvalidError('authors must be a list of names');
        const names = list.map((n, i) => text(n, `author ${i + 1}`, 120)).filter(Boolean).slice(0, 100);
        if (names.length) next.authors = names;
        else delete next.authors;
        edited.add('authors');
      }
      if ('affiliation' in patch) {
        const t = text(patch.affiliation, 'the affiliation', 200);
        if (t) next.affiliation = t;
        else delete next.affiliation;
        edited.add('affiliation');
      }
      if ('sourceUrl' in patch) {
        let t = text(patch.sourceUrl, 'the link', 2000);
        if (t && !/^https?:\/\//i.test(t)) t = `https://${t}`;
        if (t) {
          try {
            new URL(t);
          } catch {
            throw new InvalidError('the link is not a web address');
          }
          next.sourceUrl = t;
        } else delete next.sourceUrl;
        edited.add('sourceUrl');
      }
      if ('venue' in patch) {
        const t = text(patch.venue, 'the venue', 120);
        if (t) next.venue = t;
        else delete next.venue;
        edited.add('venue');
      }
      if ('published' in patch) {
        const t = text(patch.published, 'the date', 10);
        if (t && !/^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/.test(t)) throw new InvalidError('the date must look like 2026, 2026-11 or 2026-11-03');
        if (t) next.published = t;
        else delete next.published;
        edited.add('published');
      }
      next.edited = [...edited];
      await writeAtomic(join(this.dir(slug), 'meta.json'), JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  }

  async loadAnnotations(slug: string): Promise<{ doc: AnnotationDoc; etag: string | null }> {
    const meta = await this.meta(slug);
    if (!meta) throw new NotFoundError(`paper "${slug}"`);
    const p = join(this.dir(slug), 'annotations.json');
    if (!(await exists(p))) {
      const doc = emptyDoc(slug, meta.title);
      doc.paper.pdfSha256 = meta.pdfSha256;
      return { doc, etag: null };
    }
    const raw = await readFile(p, 'utf8');
    const doc = JSON.parse(raw) as AnnotationDoc;
    // meta.json has the title; the copy in annotations.json catches up on its next save
    doc.paper.title = meta.title;
    return { doc, etag: sha256(raw) };
  }

  /**
   * Saves a whole annotations document. `ifMatch` is the etag the client loaded (null if there was
   * no file yet); if the file changed since, nothing is written and ConflictError is thrown.
   */
  async saveAnnotations(slug: string, doc: unknown, ifMatch: string | null): Promise<{ etag: string }> {
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    const errs = validateDoc(doc);
    if (errs.length) throw new InvalidError('annotations are not valid', errs);
    if ((doc as AnnotationDoc).paper.slug !== slug) throw new InvalidError('paper.slug does not match the paper being saved');

    const p = join(this.dir(slug), 'annotations.json');
    const current = (await exists(p)) ? sha256(await readFile(p, 'utf8')) : null;
    if (current !== ifMatch) throw new ConflictError();

    const raw = JSON.stringify(doc, null, 2) + '\n';
    await writeAtomic(p, raw);
    return { etag: sha256(raw) };
  }

  async loadBoard(slug: string): Promise<{ board: BoardDoc | null; etag: string | null }> {
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    const p = join(this.dir(slug), 'board.excalidraw');
    if (!(await exists(p))) return { board: null, etag: null };
    const raw = await readFile(p, 'utf8');
    return { board: JSON.parse(raw) as BoardDoc, etag: sha256(raw) };
  }

  /** Saves the board, with the same conflict check as saveAnnotations. */
  async saveBoard(slug: string, board: unknown, ifMatch: string | null): Promise<{ etag: string }> {
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    const errs = validateBoard(board);
    if (errs.length) throw new InvalidError('board is not valid', errs);
    const p = join(this.dir(slug), 'board.excalidraw');
    const current = (await exists(p)) ? sha256(await readFile(p, 'utf8')) : null;
    if (current !== ifMatch) throw new ConflictError();
    const raw = JSON.stringify(board) + '\n';
    await writeAtomic(p, raw);
    return { etag: sha256(raw) };
  }
}
