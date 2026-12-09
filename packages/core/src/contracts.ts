/*
 * The contracts between the reader UI and everything around it. The UI depends only on these
 * interfaces, never on a concrete server, so the same <paper-reader> element works:
 *   - in the standalone app, talking to the local server;
 *   - inside research-lab on your machine, talking to the same local server;
 *   - on a published (static) research-lab site, read-only, from exported files.
 */
import type { AnnotationDoc, PaperMeta } from './types.js';

/** Where annotation documents are loaded from and saved to. */
export interface AnnotationStore {
  readonly readonly: boolean;
  load(slug: string): Promise<{ doc: AnnotationDoc; etag: string | null }>;
  /** Saves the whole document. Pass the etag from load/save; a mismatch means someone else saved first. */
  save(slug: string, doc: AnnotationDoc, etag: string | null): Promise<{ etag: string }>;
}

export class ConflictError extends Error {
  constructor(message = 'The annotations were changed elsewhere since they were loaded.') {
    super(message);
    this.name = 'ConflictError';
  }
}

export interface PaperSource {
  /** URL the reader can fetch the PDF bytes from. */
  pdfUrl(slug: string): string;
  meta(slug: string): Promise<PaperMeta | null>;
}

export type ModelId = 'claude' | 'gemini' | 'agent';

/** Quick actions offered on a selection; 'ask' is a free-form question. */
export type AskAction = 'ask' | 'explain' | 'intuition' | 'derive' | 'supported' | 'define';

export interface AskRequest {
  slug: string;
  model: ModelId;
  action: AskAction;
  /** The person's question. For quick actions it may be empty. */
  question: string;
  /**
   * What the question is about. `exact` is selected text (from the PDF, or notes on the board);
   * it may be empty when the question is about a region of a page, sent in context.images.
   * `page` is null when the selection is not on any page (notes on their own).
   */
  selection: { exact: string; page: number | null };
  /** What the reader has around the selection: the page's text, neighbouring pages, a picture of the region. */
  context: {
    pageText?: string;
    before?: string;
    after?: string;
    title?: string;
    /** Crops of the page region the person selected, base64 without the data: prefix. */
    images?: { mediaType: 'image/jpeg' | 'image/png'; data: string }[];
    /** 'plain' asks for an answer without Markdown, for places that show raw text (board cards). */
    format?: 'markdown' | 'plain';
  };
}

/** Streamed back from the server, one per server-sent event. */
export type AskEvent =
  | { type: 'start'; model: string }
  | { type: 'delta'; text: string }
  | { type: 'done'; model: string }
  | { type: 'error'; message: string };

export interface ModelProvider {
  readonly id: string;
  ask(req: AskRequest, signal?: AbortSignal): AsyncIterable<AskEvent>;
}
