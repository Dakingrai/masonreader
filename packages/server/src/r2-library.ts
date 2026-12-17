/*
 * Cloudflare R2-backed implementation of LibraryStore.
 *
 * Object layout in the R2 bucket:
 *   papers/<slug>/meta.json
 *   papers/<slug>/paper.pdf
 *   papers/<slug>/annotations.json
 *   papers/<slug>/board.excalidraw
 *   papers/<slug>/artifacts/<id>
 *   notes/<slug>/note.json
 *   notes/<slug>/board.excalidraw
 *   notes/<slug>/artifacts/<id>
 */
import {
  BOARD_PAGE_FILE_PREFIX,
  ConflictError,
  emptyDoc,
  emptyNote,
  isValidSlug,
  slugify,
  summarizeNote,
  validateBoard,
  validateDoc,
  validateNote,
  type AnnotationDoc,
  type BoardDoc,
  type NoteDoc,
  type NoteSummary,
  type PaperMeta,
} from '@paper-reader/core';
import {
  applyMetaPatch,
  decodeDataUrl,
  extForMime,
  InvalidError,
  isValidArtifactId,
  MAX_ARTIFACT_BYTES,
  normMime,
  NotFoundError,
  type ArtifactData,
  type ArtifactInfo,
  type CreateNoteOptions,
  type LibraryStore,
} from './store.js';
import { lookupArxiv, venueFromAclAnthology } from './venue.js';

function extractArxivId(text?: string): string | null {
  if (!text) return null;
  const m = /(?:arxiv\.org\/(?:abs|pdf)\/|^)(\d{4}\.\d{4,5}(?:v\d+)?)/i.exec(text.trim());
  return m?.[1] ?? null;
}

export interface R2ObjectLike {
  key: string;
  size: number;
  uploaded: Date;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
}

export interface R2ObjectBodyLike extends R2ObjectLike {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2ListResultLike {
  objects: R2ObjectLike[];
  truncated: boolean;
  cursor?: string;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream | Blob | null,
    options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
  ): Promise<R2ObjectLike | null>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<R2ListResultLike>;
}

const enc = new TextEncoder();

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? enc.encode(data) : data;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function assertSlug(slug: string, kind = 'paper'): string {
  if (!isValidSlug(slug)) throw new InvalidError(`invalid ${kind} id "${slug}"`);
  return slug;
}

export class R2Library implements LibraryStore {
  readonly root = 'r2://masonreader-library';

  constructor(private readonly bucket: R2BucketLike) {}

  private async listAllKeys(prefix: string): Promise<R2ObjectLike[]> {
    const out: R2ObjectLike[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
      out.push(...page.objects);
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
    return out;
  }

  private async getText(key: string): Promise<string | null> {
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    return obj.text();
  }

  private async putJson(key: string, data: unknown): Promise<string> {
    const raw = JSON.stringify(data, null, 2) + '\n';
    await this.bucket.put(key, raw, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
    return sha256Hex(raw);
  }

  async list(): Promise<PaperMeta[]> {
    const objs = await this.listAllKeys('papers/');
    const metaKeys = objs.filter((o) => o.key.endsWith('/meta.json')).map((o) => o.key);
    const items = await Promise.all(
      metaKeys.map(async (key) => {
        try {
          const raw = await this.getText(key);
          return raw ? (JSON.parse(raw) as PaperMeta) : null;
        } catch {
          return null;
        }
      }),
    );
    return items
      .filter((m): m is PaperMeta => m !== null)
      .sort((a, b) => (b.addedAt ?? '').localeCompare(a.addedAt ?? ''));
  }

  async meta(slug: string): Promise<PaperMeta | null> {
    if (!isValidSlug(slug)) return null;
    const raw = await this.getText(`papers/${slug}/meta.json`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as PaperMeta;
    } catch {
      return null;
    }
  }

  async loadPdf(slug: string): Promise<Uint8Array<ArrayBuffer> | null> {
    if (!isValidSlug(slug)) return null;
    const obj = await this.bucket.get(`papers/${slug}/paper.pdf`);
    if (!obj) return null;
    const ab = await obj.arrayBuffer();
    return new Uint8Array(ab);
  }

  async addPdf(
    bytes: Uint8Array,
    filename: string,
    opts: { title?: string; sourceUrl?: string; slug?: string } = {},
  ): Promise<{ meta: PaperMeta; created: boolean }> {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 1024));
    if (!head.includes('%PDF-')) throw new InvalidError('file is not a PDF (missing %PDF- header)');
    const hash = await sha256Hex(bytes);

    for (const existing of await this.list()) {
      if (existing.pdfSha256 === hash) return { meta: existing, created: false };
    }

    const base = opts.slug ?? slugify(opts.title || filename.replace(/\.pdf$/i, ''));
    let slug = base;
    for (let n = 2; await this.bucket.head(`papers/${slug}/meta.json`); n++) {
      slug = `${base}-${n}`;
    }

    let title = opts.title || filename.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim() || slug;
    let authors: string[] | undefined;
    let published: string | undefined;
    let venue: string | undefined = venueFromAclAnthology(opts.sourceUrl);

    const arxivId = extractArxivId(opts.sourceUrl) ?? extractArxivId(filename.replace(/\.pdf$/i, ''));
    if (arxivId) {
      const ym = /^(\d{2})(0[1-9]|1[0-2])\./.exec(arxivId);
      if (ym) published = `20${ym[1]}-${ym[2]}`;
      const listing = await lookupArxiv(arxivId).catch(() => null);
      if (listing) {
        if (!opts.title && listing.title) title = listing.title;
        if (listing.authors?.length) authors = listing.authors;
        if (listing.venue) venue = listing.venue;
      }
    }

    const meta: PaperMeta = {
      slug,
      title,
      addedAt: new Date().toISOString(),
      pdfSha256: hash,
      pdfBytes: bytes.byteLength,
      ...(opts.sourceUrl ? { sourceUrl: opts.sourceUrl } : {}),
      ...(authors?.length ? { authors } : {}),
      ...(published ? { published } : {}),
      ...(venue ? { venue } : {}),
    };

    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await Promise.all([
      this.bucket.put(`papers/${slug}/paper.pdf`, copy.buffer, { httpMetadata: { contentType: 'application/pdf' } }),
      this.putJson(`papers/${slug}/meta.json`, meta),
    ]);
    return { meta, created: true };
  }

  async addReadingTime(slug: string, seconds: number, at = new Date()): Promise<PaperMeta> {
    assertSlug(slug);
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0 || seconds > 86_400) {
      throw new InvalidError('seconds must be a positive number up to 86400');
    }
    const delta = Math.round(seconds);
    if (delta < 1) throw new InvalidError('seconds must be at least 1');
    const meta = await this.meta(slug);
    if (!meta) throw new NotFoundError(`paper "${slug}"`);
    const next: PaperMeta = {
      ...meta,
      readingSeconds: (meta.readingSeconds ?? 0) + delta,
      lastReadAt: at.toISOString(),
    };
    await this.putJson(`papers/${slug}/meta.json`, next);
    return next;
  }

  async update(slug: string, patch: Record<string, unknown>): Promise<PaperMeta> {
    assertSlug(slug);
    const meta = await this.meta(slug);
    if (!meta) throw new NotFoundError(`paper "${slug}"`);
    const next = applyMetaPatch(meta, patch);
    await this.putJson(`papers/${slug}/meta.json`, next);
    return next;
  }

  async loadAnnotations(slug: string): Promise<{ doc: AnnotationDoc; etag: string | null }> {
    assertSlug(slug);
    const meta = await this.meta(slug);
    if (!meta) throw new NotFoundError(`paper "${slug}"`);
    const raw = await this.getText(`papers/${slug}/annotations.json`);
    if (!raw) return { doc: emptyDoc(slug, meta.pdfSha256), etag: null };
    return { doc: JSON.parse(raw) as AnnotationDoc, etag: await sha256Hex(raw) };
  }

  async saveAnnotations(slug: string, doc: unknown, ifMatch: string | null): Promise<{ etag: string }> {
    assertSlug(slug);
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    const errs = validateDoc(doc);
    if (errs.length) throw new InvalidError('annotations document is not valid', errs);
    const key = `papers/${slug}/annotations.json`;
    const prevRaw = await this.getText(key);
    const current = prevRaw ? await sha256Hex(prevRaw) : null;
    if (current !== ifMatch) throw new ConflictError();
    const raw = JSON.stringify(doc, null, 2) + '\n';
    await this.bucket.put(key, raw, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
    return { etag: await sha256Hex(raw) };
  }

  private async saveScopedArtifact(prefix: string, id: string, bytes: Uint8Array, mimeType: string): Promise<ArtifactInfo> {
    if (!isValidArtifactId(id)) throw new InvalidError(`invalid artifact id "${id}"`);
    if (bytes.byteLength === 0) throw new InvalidError('artifact is empty');
    if (bytes.byteLength > MAX_ARTIFACT_BYTES) {
      throw new InvalidError(`artifact is larger than ${Math.round(MAX_ARTIFACT_BYTES / 1e6)} MB`);
    }
    const mime = normMime(mimeType);
    const filename = `${id}${extForMime(mime)}`;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    await this.bucket.put(`${prefix}/${id}`, copy.buffer, {
      httpMetadata: { contentType: mime },
      customMetadata: { filename },
    });
    return { id, filename, mimeType: mime, bytes: bytes.byteLength, created: Date.now() };
  }

  private async loadScopedArtifact(prefix: string, id: string): Promise<ArtifactData | null> {
    if (!isValidArtifactId(id)) return null;
    const obj = await this.bucket.get(`${prefix}/${id}`);
    if (!obj) return null;
    const ab = await obj.arrayBuffer();
    const mimeType = normMime(obj.httpMetadata?.contentType);
    const filename = obj.customMetadata?.filename ?? `${id}${extForMime(mimeType)}`;
    return {
      id,
      filename,
      mimeType,
      bytes: ab.byteLength,
      created: obj.uploaded.getTime(),
      data: new Uint8Array(ab),
    };
  }

  async saveArtifact(slug: string, id: string, bytes: Uint8Array, mimeType: string): Promise<ArtifactInfo> {
    assertSlug(slug);
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    return this.saveScopedArtifact(`papers/${slug}/artifacts`, id, bytes, mimeType);
  }

  async loadArtifact(slug: string, id: string): Promise<ArtifactData | null> {
    assertSlug(slug);
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    return this.loadScopedArtifact(`papers/${slug}/artifacts`, id);
  }

  async listArtifacts(slug: string): Promise<ArtifactInfo[]> {
    assertSlug(slug);
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    const prefix = `papers/${slug}/artifacts/`;
    const objs = await this.listAllKeys(prefix);
    const out: ArtifactInfo[] = [];
    for (const obj of objs) {
      const id = obj.key.slice(prefix.length);
      if (!isValidArtifactId(id)) continue;
      const mimeType = normMime(obj.httpMetadata?.contentType);
      out.push({
        id,
        filename: obj.customMetadata?.filename ?? `${id}${extForMime(mimeType)}`,
        mimeType,
        bytes: obj.size,
        created: obj.uploaded.getTime(),
      });
    }
    return out;
  }

  private async loadScopedBoard(
    boardKey: string,
    artifactPrefix: string,
  ): Promise<{ board: BoardDoc | null; etag: string | null; storedArtifacts: string[] }> {
    const raw = await this.getText(boardKey);
    if (!raw) return { board: null, etag: null, storedArtifacts: [] };
    const etag = await sha256Hex(raw);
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
      const art = await this.loadScopedArtifact(artifactPrefix, id).catch(() => null);
      if (art) {
        storedArtifacts.push(id);
        const existing = files[id] as { dataURL?: unknown } | undefined;
        if (!existing || typeof existing.dataURL !== 'string') {
          files[id] = {
            id,
            mimeType: art.mimeType,
            dataURL: `data:${art.mimeType};base64,${bytesToBase64(art.data)}`,
            created: art.created,
            lastRetrieved: art.created,
          };
        }
      }
    }
    board.files = files;
    return { board, etag, storedArtifacts };
  }

  private async saveScopedBoard(
    boardKey: string,
    artifactPrefix: string,
    board: unknown,
    ifMatch: string | null,
  ): Promise<{ etag: string; storedArtifacts: string[] }> {
    const errs = validateBoard(board);
    if (errs.length) throw new InvalidError('board is not valid', errs);
    const prevRaw = await this.getText(boardKey);
    const current = prevRaw ? await sha256Hex(prevRaw) : null;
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
            await this.saveScopedArtifact(artifactPrefix, id, decoded.bytes, mime);
            storedArtifacts.push(id);
            continue;
          }
        }
        remainingFiles[id] = entry;
      }
    }
    const slim: BoardDoc = { ...doc, files: remainingFiles };
    const raw = JSON.stringify(slim) + '\n';
    await this.bucket.put(boardKey, raw, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
    return { etag: await sha256Hex(raw), storedArtifacts };
  }

  async loadBoard(slug: string): Promise<{ board: BoardDoc | null; etag: string | null; storedArtifacts: string[] }> {
    assertSlug(slug);
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    return this.loadScopedBoard(`papers/${slug}/board.excalidraw`, `papers/${slug}/artifacts`);
  }

  async saveBoard(slug: string, board: unknown, ifMatch: string | null): Promise<{ etag: string; storedArtifacts: string[] }> {
    assertSlug(slug);
    if (!(await this.meta(slug))) throw new NotFoundError(`paper "${slug}"`);
    return this.saveScopedBoard(`papers/${slug}/board.excalidraw`, `papers/${slug}/artifacts`, board, ifMatch);
  }

  /* ---- Cross-paper synthesis notes (notes/<slug>/) ---- */

  async listNotes(): Promise<NoteSummary[]> {
    const objs = await this.listAllKeys('notes/');
    const noteKeys = objs.filter((o) => o.key.endsWith('/note.json')).map((o) => o.key);
    const items = await Promise.all(
      noteKeys.map(async (key) => {
        try {
          const raw = await this.getText(key);
          return raw ? summarizeNote(JSON.parse(raw) as NoteDoc) : null;
        } catch {
          return null;
        }
      }),
    );
    return items
      .filter((n): n is NoteSummary => n !== null)
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  }

  async createNote(opts: CreateNoteOptions = {}): Promise<{ note: NoteDoc; etag: string }> {
    const base = slugify(opts.slug || opts.title || 'untitled-note');
    let slug = base;
    for (let n = 2; await this.bucket.head(`notes/${slug}/note.json`); n++) {
      slug = `${base}-${n}`;
    }
    const note = emptyNote(slug, opts);
    const errs = validateNote(note);
    if (errs.length) throw new InvalidError('note is not valid', errs);
    const raw = JSON.stringify(note, null, 2) + '\n';
    await this.bucket.put(`notes/${slug}/note.json`, raw, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
    return { note, etag: await sha256Hex(raw) };
  }

  async loadNote(slug: string): Promise<{ note: NoteDoc; etag: string }> {
    assertSlug(slug, 'note');
    const raw = await this.getText(`notes/${slug}/note.json`);
    if (!raw) throw new NotFoundError(`note "${slug}"`);
    return { note: JSON.parse(raw) as NoteDoc, etag: await sha256Hex(raw) };
  }

  async saveNote(slug: string, doc: unknown, ifMatch: string | null): Promise<{ note: NoteDoc; etag: string }> {
    assertSlug(slug, 'note');
    const key = `notes/${slug}/note.json`;
    const prevRaw = await this.getText(key);
    if (!prevRaw) throw new NotFoundError(`note "${slug}"`);
    const current = await sha256Hex(prevRaw);
    if (ifMatch !== null && current !== ifMatch) throw new ConflictError();
    const errs = validateNote(doc);
    if (errs.length) throw new InvalidError('note is not valid', errs);
    const note = doc as NoteDoc;
    if (note.slug !== slug) throw new InvalidError('note slug cannot be changed');
    const stamped: NoteDoc = { ...note, updatedAt: new Date().toISOString() };
    const raw = JSON.stringify(stamped, null, 2) + '\n';
    await this.bucket.put(key, raw, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
    return { note: stamped, etag: await sha256Hex(raw) };
  }

  async deleteNote(slug: string): Promise<void> {
    assertSlug(slug, 'note');
    const key = `notes/${slug}/note.json`;
    if (!(await this.bucket.head(key))) throw new NotFoundError(`note "${slug}"`);
    const objs = await this.listAllKeys(`notes/${slug}/`);
    if (objs.length) {
      await this.bucket.delete(objs.map((o) => o.key));
    }
  }

  async saveNoteArtifact(slug: string, id: string, bytes: Uint8Array, mimeType: string): Promise<ArtifactInfo> {
    assertSlug(slug, 'note');
    if (!(await this.bucket.head(`notes/${slug}/note.json`))) throw new NotFoundError(`note "${slug}"`);
    return this.saveScopedArtifact(`notes/${slug}/artifacts`, id, bytes, mimeType);
  }

  async loadNoteArtifact(slug: string, id: string): Promise<ArtifactData | null> {
    assertSlug(slug, 'note');
    if (!(await this.bucket.head(`notes/${slug}/note.json`))) throw new NotFoundError(`note "${slug}"`);
    return this.loadScopedArtifact(`notes/${slug}/artifacts`, id);
  }

  async loadNoteBoard(slug: string): Promise<{ board: BoardDoc | null; etag: string | null; storedArtifacts: string[] }> {
    assertSlug(slug, 'note');
    if (!(await this.bucket.head(`notes/${slug}/note.json`))) throw new NotFoundError(`note "${slug}"`);
    return this.loadScopedBoard(`notes/${slug}/board.excalidraw`, `notes/${slug}/artifacts`);
  }

  async saveNoteBoard(slug: string, board: unknown, ifMatch: string | null): Promise<{ etag: string; storedArtifacts: string[] }> {
    assertSlug(slug, 'note');
    if (!(await this.bucket.head(`notes/${slug}/note.json`))) throw new NotFoundError(`note "${slug}"`);
    return this.saveScopedBoard(`notes/${slug}/board.excalidraw`, `notes/${slug}/artifacts`, board, ifMatch);
  }
}
