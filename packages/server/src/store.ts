/*
 * Shared storage contract, errors, validation helpers, and artifact utilities
 * used by both the local filesystem Library and the Cloudflare R2 R2Library.
 */
import {
  BOARD_PAGE_FILE_PREFIX,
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

export const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const MAX_ARTIFACT_BYTES = 25 * 1024 * 1024;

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

export function normMime(mime: string | undefined): string {
  const clean = (mime ?? '').split(';')[0]!.trim().toLowerCase();
  return clean || 'application/octet-stream';
}

export function extForMime(mime: string): string {
  return ARTIFACT_EXT[normMime(mime)] ?? '.bin';
}

export function mimeForExt(ext: string): string {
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

/** Applies a validated user metadata patch to a PaperMeta record. */
export function applyMetaPatch(meta: PaperMeta, patch: Record<string, unknown>): PaperMeta {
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
    if (t && !/^\d{4}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/.test(t)) {
      throw new InvalidError('the date must look like 2026, 2026-11 or 2026-11-03');
    }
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
  return next;
}

export interface CreateNoteOptions {
  slug?: string;
  kicker?: string;
  title?: string;
  lede?: string;
  papers?: NotePaperLink[];
  blocks?: NoteBlock[];
}

export interface LibraryStore {
  readonly root: string;
  list(): Promise<PaperMeta[]>;
  meta(slug: string): Promise<PaperMeta | null>;
  loadPdf(slug: string): Promise<Uint8Array<ArrayBuffer> | null>;
  addPdf(bytes: Uint8Array, filename: string, opts?: { title?: string; sourceUrl?: string; slug?: string }): Promise<{ meta: PaperMeta; created: boolean }>;
  addReadingTime(slug: string, seconds: number, at?: Date): Promise<PaperMeta>;
  update(slug: string, patch: Record<string, unknown>): Promise<PaperMeta>;
  loadAnnotations(slug: string): Promise<{ doc: AnnotationDoc; etag: string | null }>;
  saveAnnotations(slug: string, doc: unknown, ifMatch: string | null): Promise<{ etag: string }>;
  loadBoard(slug: string): Promise<{ board: BoardDoc | null; etag: string | null; storedArtifacts: string[] }>;
  saveBoard(slug: string, board: unknown, ifMatch: string | null): Promise<{ etag: string; storedArtifacts: string[] }>;
  listArtifacts(slug: string): Promise<ArtifactInfo[]>;
  loadArtifact(slug: string, id: string): Promise<ArtifactData | null>;
  saveArtifact(slug: string, id: string, bytes: Uint8Array, mimeType: string): Promise<ArtifactInfo>;
  listNotes(): Promise<NoteSummary[]>;
  createNote(opts?: CreateNoteOptions): Promise<{ note: NoteDoc; etag: string }>;
  loadNote(slug: string): Promise<{ note: NoteDoc; etag: string }>;
  saveNote(slug: string, doc: unknown, ifMatch: string | null): Promise<{ note: NoteDoc; etag: string }>;
  deleteNote(slug: string): Promise<void>;
  loadNoteBoard(slug: string): Promise<{ board: BoardDoc | null; etag: string | null; storedArtifacts: string[] }>;
  saveNoteBoard(slug: string, board: unknown, ifMatch: string | null): Promise<{ etag: string; storedArtifacts: string[] }>;
  loadNoteArtifact(slug: string, id: string): Promise<ArtifactData | null>;
  saveNoteArtifact(slug: string, id: string, bytes: Uint8Array, mimeType: string): Promise<ArtifactInfo>;
}
