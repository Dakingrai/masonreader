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
 *       artifacts/         images and other media added to this paper's board (<fileId>.png, ...)
 *
 * Later modes add notebook.md beside these. Everything is plain JSON/Markdown
 * so the folder can be a private git repo. Writes go to a temp file and are renamed into place, so a
 * crash never leaves a half-written file.
 */
import { DETAILS_VERSION, enrichDetails, mergeDetails, readDetails } from './details.js';
import type { ArxivListing } from './venue.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import {
  BOARD_PAGE_FILE_PREFIX,
  ConflictError,
  emptyDoc,
  emptyNote,
  isValidSlug,
  noteToMarkdown,
  slugify,
  summarizeNote,
  validateBoard,
  validateDoc,
  validateNote,
  type AnnotationDoc,
  type BoardDoc,
  type NoteBlock,
  type NoteDoc,
  type NotePaperLink,
  type NoteSummary,
  type PaperMeta,
} from '@paper-reader/core';

export interface ArtifactInfo {
  id: string;
  filename: string;
  mimeType: string;
  bytes: number;
  created: number;
}

export interface ArtifactData extends ArtifactInfo {
  data: Uint8Array<ArrayBuffer>;
}

const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;

const ARTIFACT_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/avif': '.avif',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
};

const ARTIFACT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bin': 'application/octet-stream',
};

export function isValidArtifactId(id: string): boolean {
  return ARTIFACT_ID_PATTERN.test(id) && !id.startsWith(BOARD_PAGE_FILE_PREFIX);
}

function normMime(mime: string | undefined): string {
  const clean = (mime ?? '').split(';')[0]!.trim().toLowerCase();
  return clean || 'application/octet-stream';
}

function extForMime(mime: string): string {
  return ARTIFACT_EXT[normMime(mime)] ?? '.bin';
}

function mimeForExt(ext: string): string {
  return ARTIFACT_MIME[ext.toLowerCase()] ?? 'application/octet-stream';
}

/** Decodes a data: URL (base64 or URL-encoded, e.g. SVG) into raw bytes and its MIME type. */
export function decodeDataUrl(dataURL: string): { mimeType: string; bytes: Uint8Array } | null {
  const b64 = /^data:([^;,]+)(?:;[^;,]*)*;base64,([\s\S]+)$/i.exec(dataURL);
  if (b64) {
    return { mimeType: normMime(b64[1]), bytes: Buffer.from(b64[2]!.replace(/\s+/g, ''), 'base64') };
  }
  const plain = /^data:([^;,]+)(?:;[^,]*)?,([\s\S]+)$/i.exec(dataURL);
  if (plain) {
    try {
      return { mimeType: normMime(plain[1]), bytes: Buffer.from(decodeURIComponent(plain[2]!), 'utf8') };
    } catch {
      return { mimeType: normMime(plain[1]), bytes: Buffer.from(plain[2]!, 'utf8') };
    }
  }
  return null;
}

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

  artifactsDir(slug: string): string {
    return join(this.dir(slug), 'artifacts');
  }

  /** Stores one media artifact under <library>/<slug>/artifacts/<id><ext>. */
  async saveArtifact(slug: string, id: string, bytes: Uint8Array, mimeType: string): Promise<ArtifactInfo> {
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    if (!isValidArtifactId(id)) throw new InvalidError(`invalid artifact id "${id}"`);
    if (bytes.length === 0) throw new InvalidError('artifact is empty');
    if (bytes.length > MAX_ARTIFACT_BYTES) throw new InvalidError(`artifact is larger than ${Math.round(MAX_ARTIFACT_BYTES / 1e6)} MB`);

    const mime = normMime(mimeType);
    const ext = extForMime(mime);
    const filename = `${id}${ext}`;
    const dir = this.artifactsDir(slug);
    await mkdir(dir, { recursive: true });
    const p = join(dir, filename);
    if (!(await exists(p))) {
      await writeAtomic(p, bytes);
    }
    const st = await stat(p);
    return { id, filename, mimeType: mime, bytes: st.size, created: Math.round(st.mtimeMs) };
  }

  /** Reads one artifact from <library>/<slug>/artifacts/, matching <id>.* by extension. */
  async loadArtifact(slug: string, id: string): Promise<ArtifactData | null> {
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    if (!isValidArtifactId(id)) throw new InvalidError(`invalid artifact id "${id}"`);
    const dir = this.artifactsDir(slug);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const match = entries.find((e) => e.isFile() && e.name.startsWith(`${id}.`) && e.name.slice(id.length) === extname(e.name));
    if (!match) return null;
    const p = join(dir, match.name);
    const [data, st] = await Promise.all([readFile(p), stat(p)]);
    return {
      id,
      filename: match.name,
      mimeType: mimeForExt(extname(match.name)),
      bytes: data.length,
      created: Math.round(st.mtimeMs),
      data: new Uint8Array(data),
    };
  }

  /** Lists all media artifacts stored in <library>/<slug>/artifacts/. */
  async listArtifacts(slug: string): Promise<ArtifactInfo[]> {
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    const dir = this.artifactsDir(slug);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const out: ArtifactInfo[] = [];
    for (const e of entries) {
      if (!e.isFile()) continue;
      const ext = extname(e.name);
      const id = ext ? e.name.slice(0, -ext.length) : e.name;
      if (!isValidArtifactId(id) || !ext) continue;
      const st = await stat(join(dir, e.name)).catch(() => null);
      if (!st) continue;
      out.push({ id, filename: e.name, mimeType: mimeForExt(ext), bytes: st.size, created: Math.round(st.mtimeMs) });
    }
    return out.sort((a, b) => a.created - b.created);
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
      if ('status' in patch) {
        if (patch.status === null || patch.status === '') {
          delete next.status;
        } else if (patch.status === 'unread' || patch.status === 'reading' || patch.status === 'read') {
          next.status = patch.status;
        } else {
          throw new InvalidError('status must be unread, reading, or read');
        }
        edited.add('status');
      }
      if ('tags' in patch) {
        const rawList = Array.isArray(patch.tags)
          ? patch.tags
          : typeof patch.tags === 'string'
            ? patch.tags.split(/\s*[,;]\s*/)
            : null;
        if (!rawList) throw new InvalidError('tags must be a list of strings');
        const seen = new Set<string>();
        const cleaned: string[] = [];
        for (const [i, item] of rawList.entries()) {
          const t = text(item, `tag ${i + 1}`, 40).replace(/^#+/, '').trim();
          if (!t) continue;
          const key = t.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          cleaned.push(t);
          if (cleaned.length >= 25) break;
        }
        if (cleaned.length) next.tags = cleaned;
        else delete next.tags;
        edited.add('tags');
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

  async loadBoard(slug: string): Promise<{ board: BoardDoc | null; etag: string | null; storedArtifacts: string[] }> {
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    const p = join(this.dir(slug), 'board.excalidraw');
    if (!(await exists(p))) return { board: null, etag: null, storedArtifacts: [] };
    const raw = await readFile(p, 'utf8');
    const etag = sha256(raw);
    const board = JSON.parse(raw) as BoardDoc;

    // Hydrate any non-page image elements from <slug>/artifacts/, while preserving legacy inline files.
    const files: Record<string, unknown> = { ...((board.files as Record<string, unknown> | undefined) ?? {}) };
    const storedArtifacts: string[] = [];
    const referenced = new Set<string>();
    for (const el of board.elements ?? []) {
      const rec = el as { type?: unknown; isDeleted?: unknown; fileId?: unknown };
      if (rec?.type === 'image' && !rec.isDeleted && typeof rec.fileId === 'string' && isValidArtifactId(rec.fileId)) {
        referenced.add(rec.fileId);
      }
    }
    for (const id of referenced) {
      const art = await this.loadArtifact(slug, id).catch(() => null);
      if (art) {
        storedArtifacts.push(id);
        const existing = files[id] as { dataURL?: unknown } | undefined;
        if (!existing || typeof existing.dataURL !== 'string') {
          files[id] = {
            id,
            mimeType: art.mimeType,
            dataURL: `data:${art.mimeType};base64,${Buffer.from(art.data).toString('base64')}`,
            created: art.created,
            lastRetrieved: art.created,
          };
        }
      }
    }
    board.files = files;
    return { board, etag, storedArtifacts };
  }

  /**
   * Saves the board, with the same conflict check as saveAnnotations.
   * Any non-page media files included in `board.files` are extracted into <library>/<slug>/artifacts/
   * and stripped from board.excalidraw so the scene JSON stays small and media is never overwritten.
   */
  async saveBoard(slug: string, board: unknown, ifMatch: string | null): Promise<{ etag: string; storedArtifacts: string[] }> {
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    const errs = validateBoard(board);
    if (errs.length) throw new InvalidError('board is not valid', errs);
    const p = join(this.dir(slug), 'board.excalidraw');
    const current = (await exists(p)) ? sha256(await readFile(p, 'utf8')) : null;
    if (current !== ifMatch) throw new ConflictError();

    const doc = board as BoardDoc;
    const storedArtifacts: string[] = [];
    const remainingFiles: Record<string, unknown> = {};
    if (doc.files && typeof doc.files === 'object') {
      for (const [id, entry] of Object.entries(doc.files)) {
        if (id.startsWith(BOARD_PAGE_FILE_PREFIX)) continue;
        const rec = entry as { id?: unknown; mimeType?: unknown; dataURL?: unknown } | null;
        if (isValidArtifactId(id) && rec && typeof rec.dataURL === 'string') {
          const decoded = decodeDataUrl(rec.dataURL);
          if (decoded && decoded.bytes.length > 0) {
            const mime = typeof rec.mimeType === 'string' && rec.mimeType ? rec.mimeType : decoded.mimeType;
            await this.saveArtifact(slug, id, decoded.bytes, mime);
            storedArtifacts.push(id);
            continue;
          }
        }
        remainingFiles[id] = entry;
      }
    }
    const slim: BoardDoc = { ...doc, files: remainingFiles };
    const raw = JSON.stringify(slim) + '\n';
    await writeAtomic(p, raw);
    return { etag: sha256(raw), storedArtifacts };
  }

  /* ---- Cross-paper synthesis notes (<library>/_notes/<slug>/) ---- */

  private notesRoot(): string {
    return join(this.root, '_notes');
  }

  private noteDir(slug: string): string {
    if (!isValidSlug(slug)) throw new InvalidError(`invalid note id "${slug}"`);
    return join(this.notesRoot(), slug);
  }

  private noteArtifactsDir(slug: string): string {
    return join(this.noteDir(slug), 'artifacts');
  }

  private async noteExists(slug: string): Promise<boolean> {
    return exists(join(this.noteDir(slug), 'note.json'));
  }

  async listNotes(): Promise<NoteSummary[]> {
    const entries = await readdir(this.notesRoot(), { withFileTypes: true }).catch(() => []);
    const found = await Promise.all(
      entries
        .filter((d) => d.isDirectory() && isValidSlug(d.name))
        .map(async (d) => {
          const p = join(this.notesRoot(), d.name, 'note.json');
          if (!(await exists(p))) return null;
          try {
            return summarizeNote(JSON.parse(await readFile(p, 'utf8')) as NoteDoc);
          } catch {
            return null;
          }
        }),
    );
    return found.filter((n): n is NoteSummary => n !== null).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async createNote(
    opts: { slug?: string; kicker?: string; title?: string; lede?: string; papers?: NotePaperLink[]; blocks?: NoteBlock[] } = {},
  ): Promise<{ note: NoteDoc; etag: string }> {
    const title = opts.title?.trim() || 'Untitled note';
    let slug = opts.slug ? opts.slug : slugify(title);
    if (!isValidSlug(slug)) throw new InvalidError(`invalid note id "${slug}"`);
    await mkdir(this.notesRoot(), { recursive: true });
    if (!opts.slug) {
      const base = slug;
      for (let n = 2; await exists(join(this.notesRoot(), slug)); n++) slug = `${base}-${n}`;
    } else if (await exists(join(this.notesRoot(), slug))) {
      throw new InvalidError(`a note with id "${slug}" already exists`);
    }
    const note = emptyNote(slug, {
      ...(opts.kicker !== undefined ? { kicker: opts.kicker } : {}),
      title,
      ...(opts.lede !== undefined ? { lede: opts.lede } : {}),
      ...(opts.papers !== undefined ? { papers: opts.papers } : {}),
      ...(opts.blocks !== undefined ? { blocks: opts.blocks } : {}),
    });
    const errs = validateNote(note);
    if (errs.length) throw new InvalidError('note is not valid', errs);
    const dir = this.noteDir(slug);
    await mkdir(dir, { recursive: true });
    const raw = JSON.stringify(note, null, 2) + '\n';
    await writeAtomic(join(dir, 'note.json'), raw);
    await writeAtomic(join(dir, 'note.md'), noteToMarkdown(note));
    return { note, etag: sha256(raw) };
  }

  async loadNote(slug: string): Promise<{ note: NoteDoc; etag: string }> {
    const p = join(this.noteDir(slug), 'note.json');
    if (!(await exists(p))) throw new NotFoundError(`note "${slug}"`);
    const raw = await readFile(p, 'utf8');
    return { note: JSON.parse(raw) as NoteDoc, etag: sha256(raw) };
  }

  async saveNote(slug: string, doc: unknown, ifMatch: string | null): Promise<{ note: NoteDoc; etag: string }> {
    const dir = this.noteDir(slug);
    const p = join(dir, 'note.json');
    if (!(await exists(p))) throw new NotFoundError(`note "${slug}"`);
    const errs = validateNote(doc);
    if (errs.length) throw new InvalidError('note is not valid', errs);
    if ((doc as NoteDoc).slug !== slug) throw new InvalidError('note.slug does not match the note being saved');

    const current = sha256(await readFile(p, 'utf8'));
    if (ifMatch !== null && current !== ifMatch) throw new ConflictError();

    const updated: NoteDoc = { ...(doc as NoteDoc), updatedAt: new Date().toISOString() };
    const raw = JSON.stringify(updated, null, 2) + '\n';
    await writeAtomic(p, raw);
    await writeAtomic(join(dir, 'note.md'), noteToMarkdown(updated));
    return { note: updated, etag: sha256(raw) };
  }

  async deleteNote(slug: string): Promise<void> {
    const dir = this.noteDir(slug);
    if (!(await exists(join(dir, 'note.json')))) throw new NotFoundError(`note "${slug}"`);
    await rm(dir, { recursive: true, force: true });
  }

  async saveNoteArtifact(slug: string, id: string, bytes: Uint8Array, mimeType: string): Promise<ArtifactInfo> {
    if (!(await this.noteExists(slug))) throw new NotFoundError(`note "${slug}"`);
    if (!isValidArtifactId(id)) throw new InvalidError(`invalid artifact id "${id}"`);
    if (bytes.length === 0) throw new InvalidError('artifact is empty');
    if (bytes.length > MAX_ARTIFACT_BYTES) throw new InvalidError(`artifact is larger than ${Math.round(MAX_ARTIFACT_BYTES / 1e6)} MB`);

    const mime = normMime(mimeType);
    const ext = extForMime(mime);
    const filename = `${id}${ext}`;
    const dir = this.noteArtifactsDir(slug);
    await mkdir(dir, { recursive: true });
    const p = join(dir, filename);
    if (!(await exists(p))) {
      await writeAtomic(p, bytes);
    }
    const st = await stat(p);
    return { id, filename, mimeType: mime, bytes: st.size, created: Math.round(st.mtimeMs) };
  }

  async loadNoteArtifact(slug: string, id: string): Promise<ArtifactData | null> {
    if (!(await this.noteExists(slug))) throw new NotFoundError(`note "${slug}"`);
    if (!isValidArtifactId(id)) throw new InvalidError(`invalid artifact id "${id}"`);
    const dir = this.noteArtifactsDir(slug);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const match = entries.find((e) => e.isFile() && e.name.startsWith(`${id}.`) && e.name.slice(id.length) === extname(e.name));
    if (!match) return null;
    const p = join(dir, match.name);
    const [data, st] = await Promise.all([readFile(p), stat(p)]);
    return {
      id,
      filename: match.name,
      mimeType: mimeForExt(extname(match.name)),
      bytes: data.length,
      created: Math.round(st.mtimeMs),
      data: new Uint8Array(data),
    };
  }

  async loadNoteBoard(slug: string): Promise<{ board: BoardDoc | null; etag: string | null; storedArtifacts: string[] }> {
    if (!(await this.noteExists(slug))) throw new NotFoundError(`note "${slug}"`);
    const p = join(this.noteDir(slug), 'board.excalidraw');
    if (!(await exists(p))) return { board: null, etag: null, storedArtifacts: [] };
    const raw = await readFile(p, 'utf8');
    const etag = sha256(raw);
    const board = JSON.parse(raw) as BoardDoc;

    const files: Record<string, unknown> = { ...((board.files as Record<string, unknown> | undefined) ?? {}) };
    const storedArtifacts: string[] = [];
    const referenced = new Set<string>();
    for (const el of board.elements ?? []) {
      const rec = el as { type?: unknown; isDeleted?: unknown; fileId?: unknown };
      if (rec?.type === 'image' && !rec.isDeleted && typeof rec.fileId === 'string' && isValidArtifactId(rec.fileId)) {
        referenced.add(rec.fileId);
      }
    }
    for (const id of referenced) {
      const art = await this.loadNoteArtifact(slug, id).catch(() => null);
      if (art) {
        storedArtifacts.push(id);
        const existing = files[id] as { dataURL?: unknown } | undefined;
        if (!existing || typeof existing.dataURL !== 'string') {
          files[id] = {
            id,
            mimeType: art.mimeType,
            dataURL: `data:${art.mimeType};base64,${Buffer.from(art.data).toString('base64')}`,
            created: art.created,
            lastRetrieved: art.created,
          };
        }
      }
    }
    board.files = files;
    return { board, etag, storedArtifacts };
  }

  async saveNoteBoard(slug: string, board: unknown, ifMatch: string | null): Promise<{ etag: string; storedArtifacts: string[] }> {
    if (!(await this.noteExists(slug))) throw new NotFoundError(`note "${slug}"`);
    const errs = validateBoard(board);
    if (errs.length) throw new InvalidError('board is not valid', errs);
    const p = join(this.noteDir(slug), 'board.excalidraw');
    const current = (await exists(p)) ? sha256(await readFile(p, 'utf8')) : null;
    if (current !== ifMatch) throw new ConflictError();

    const doc = board as BoardDoc;
    const storedArtifacts: string[] = [];
    const remainingFiles: Record<string, unknown> = {};
    if (doc.files && typeof doc.files === 'object') {
      for (const [id, entry] of Object.entries(doc.files)) {
        if (id.startsWith(BOARD_PAGE_FILE_PREFIX)) continue;
        const rec = entry as { id?: unknown; mimeType?: unknown; dataURL?: unknown } | null;
        if (isValidArtifactId(id) && rec && typeof rec.dataURL === 'string') {
          const decoded = decodeDataUrl(rec.dataURL);
          if (decoded && decoded.bytes.length > 0) {
            const mime = typeof rec.mimeType === 'string' && rec.mimeType ? rec.mimeType : decoded.mimeType;
            await this.saveNoteArtifact(slug, id, decoded.bytes, mime);
            storedArtifacts.push(id);
            continue;
          }
        }
        remainingFiles[id] = entry;
      }
    }
    const slim: BoardDoc = { ...doc, files: remainingFiles };
    const raw = JSON.stringify(slim) + '\n';
    await writeAtomic(p, raw);
    return { etag: sha256(raw), storedArtifacts };
  }
}
