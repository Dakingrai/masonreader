/* Creating, changing and checking annotation documents. Pure functions: no I/O. */
import {
  SCHEMA_VERSION,
  type Agent,
  type Annotation,
  type AnnotationDoc,
  type Motivation,
  type Selector,
  type TextualBody,
} from './types.js';

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,80}$/;

export function isValidSlug(slug: string): boolean {
  return SLUG_PATTERN.test(slug);
}

/** "Attention Is All You Need.pdf" -> "attention-is-all-you-need" */
export function slugify(name: string): string {
  const s = name
    .replace(/\.pdf$/i, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return s || 'paper';
}

export function emptyDoc(slug: string, title?: string): AnnotationDoc {
  return { schemaVersion: SCHEMA_VERSION, paper: title ? { slug, title } : { slug }, annotations: [] };
}

function now(): string {
  return new Date().toISOString();
}

function newId(): string {
  return 'urn:uuid:' + crypto.randomUUID();
}

export function makeBody(purpose: TextualBody['purpose'], value: string, creator: Agent): TextualBody {
  return { type: 'TextualBody', purpose, value, format: 'text/markdown', creator, created: now() };
}

export function makeAnnotation(opts: {
  slug: string;
  page: number;
  selector: Selector[];
  motivation?: Motivation;
  body?: TextualBody[];
  color?: Annotation['color'];
}): Annotation {
  const t = now();
  const a: Annotation = {
    id: newId(),
    type: 'Annotation',
    motivation: opts.motivation ?? 'highlighting',
    created: t,
    modified: t,
    target: { source: opts.slug, page: opts.page, selector: opts.selector },
    body: opts.body ?? [],
  };
  if (opts.color) a.color = opts.color;
  return a;
}

/** Returns a new doc with the annotation added, or replaced if one with its id exists. */
export function upsert(doc: AnnotationDoc, a: Annotation): AnnotationDoc {
  const i = doc.annotations.findIndex((x) => x.id === a.id);
  const updated = { ...a, modified: now() };
  const annotations = i === -1 ? [...doc.annotations, updated] : doc.annotations.map((x, j) => (j === i ? updated : x));
  return { ...doc, annotations };
}

/**
 * Combines two versions of a document after a save conflict (e.g. the same paper open in two tabs):
 * every annotation from both, and the newer copy where both have the same id. `deleted` lists ids
 * removed locally since the last save, so they are not brought back from the other version.
 */
export function mergeDocs(local: AnnotationDoc, remote: AnnotationDoc, deleted: Iterable<string> = []): AnnotationDoc {
  const gone = new Set(deleted);
  const byId = new Map<string, Annotation>();
  for (const a of remote.annotations) if (!gone.has(a.id)) byId.set(a.id, a);
  for (const a of local.annotations) {
    const other = byId.get(a.id);
    if (!other || a.modified >= other.modified) byId.set(a.id, a);
  }
  return { ...local, annotations: [...byId.values()].sort((a, b) => a.created.localeCompare(b.created)) };
}

export function remove(doc: AnnotationDoc, id: string): AnnotationDoc {
  return { ...doc, annotations: doc.annotations.filter((a) => a.id !== id) };
}

export function getSelector<T extends Selector['type']>(a: Annotation, type: T): Extract<Selector, { type: T }> | undefined {
  return a.target.selector.find((s): s is Extract<Selector, { type: T }> => s.type === type);
}

/**
 * Checks a parsed annotations file. Returns a list of problems; empty means valid.
 * Deliberately strict about structure and lenient about unknown extra fields, so files written by
 * a newer minor version still load.
 */
export function validateDoc(x: unknown): string[] {
  const errs: string[] = [];
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObj(x)) return ['document is not an object'];
  if (x.schemaVersion !== SCHEMA_VERSION) errs.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (!isObj(x.paper) || typeof x.paper.slug !== 'string' || !isValidSlug(x.paper.slug)) errs.push('paper.slug is missing or invalid');
  if (!Array.isArray(x.annotations)) return [...errs, 'annotations must be an array'];
  x.annotations.forEach((a, i) => {
    const at = `annotations[${i}]`;
    if (!isObj(a)) return void errs.push(`${at} is not an object`);
    if (typeof a.id !== 'string' || !a.id) errs.push(`${at}.id is missing`);
    if (a.type !== 'Annotation') errs.push(`${at}.type must be "Annotation"`);
    if (!['highlighting', 'commenting', 'questioning'].includes(a.motivation as string)) errs.push(`${at}.motivation is invalid`);
    const t = a.target;
    if (!isObj(t) || typeof t.source !== 'string' || !Number.isInteger(t.page) || (t.page as number) < 1 || !Array.isArray(t.selector) || t.selector.length === 0) {
      errs.push(`${at}.target is invalid`);
    } else {
      t.selector.forEach((s, j) => {
        if (!isObj(s)) return void errs.push(`${at}.target.selector[${j}] is not an object`);
        if (s.type === 'TextQuoteSelector') {
          if (typeof s.exact !== 'string' || typeof s.prefix !== 'string' || typeof s.suffix !== 'string') errs.push(`${at}.target.selector[${j}] quote fields must be strings`);
        } else if (s.type === 'TextPositionSelector') {
          if (!Number.isInteger(s.start) || !Number.isInteger(s.end)) errs.push(`${at}.target.selector[${j}] start/end must be integers`);
        } else if (s.type === 'PageRectSelector') {
          const ok = Array.isArray(s.rects) && s.rects.every((r) => Array.isArray(r) && r.length === 4 && r.every((n) => typeof n === 'number' && n >= -0.01 && n <= 1.01));
          if (!ok) errs.push(`${at}.target.selector[${j}] rects must be [x,y,w,h] fractions`);
        } else {
          errs.push(`${at}.target.selector[${j}] has unknown type`);
        }
      });
    }
    if (!Array.isArray(a.body)) errs.push(`${at}.body must be an array`);
  });
  return errs;
}

/** Checks the outline of a board file; Excalidraw itself validates the elements when it loads them. */
export function validateBoard(x: unknown): string[] {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return ['board is not an object'];
  const b = x as Record<string, unknown>;
  const errs: string[] = [];
  if (b.type !== 'excalidraw') errs.push('board.type must be "excalidraw"');
  if (typeof b.version !== 'number') errs.push('board.version must be a number');
  if (!Array.isArray(b.elements)) errs.push('board.elements must be an array');
  else if (b.elements.some((e) => typeof e !== 'object' || e === null || typeof (e as { id?: unknown }).id !== 'string' || typeof (e as { type?: unknown }).type !== 'string')) {
    errs.push('every board element needs a string id and type');
  }
  if (b.files !== undefined && (typeof b.files !== 'object' || b.files === null)) errs.push('board.files must be an object');
  return errs;
}
