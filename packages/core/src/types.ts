/*
 * The annotation data model, schema version 1.
 *
 * It follows the W3C Web Annotation Data Model (https://www.w3.org/TR/annotation-model/) where it can,
 * so the files stay readable by other tools: an annotation has a target (where in the paper) and bodies
 * (what was said about it). Selectors describe the target three ways, most robust first:
 *   - TextQuoteSelector: the exact text plus a little before and after. Survives re-rendering and
 *     a new PDF version, because it is found again by searching the page text.
 *   - TextPositionSelector: character offsets in the page text. Fast, but breaks when text changes.
 *   - PageRectSelector: rectangles on the page in 0..1 page units. Works for figures and drawings,
 *     where there is no text, and is the fallback when the quote cannot be found.
 *
 * The JSON Schema for this file is schema/annotations.v1.schema.json. Change both together, and bump
 * SCHEMA_VERSION with a migration when a change is not backwards compatible.
 */

export const SCHEMA_VERSION = 1 as const;

export interface TextQuoteSelector {
  type: 'TextQuoteSelector';
  exact: string;
  prefix: string;
  suffix: string;
}

export interface TextPositionSelector {
  type: 'TextPositionSelector';
  /** Offsets into the page text, as produced by the reader's page-text function. */
  start: number;
  end: number;
}

/** [x, y, width, height], each a fraction of the page's width or height (0..1), origin top-left. */
export type NormRect = [number, number, number, number];

export interface PageRectSelector {
  type: 'PageRectSelector';
  rects: NormRect[];
}

export type Selector = TextQuoteSelector | TextPositionSelector | PageRectSelector;

export interface Target {
  /** The paper's slug: the same key research-lab uses for a paper. */
  source: string;
  /** 1-based page number. */
  page: number;
  selector: Selector[];
}

export interface Agent {
  type: 'Person' | 'Software';
  /** For software, the model id, e.g. "claude-sonnet-5-5". */
  name: string;
}

export type BodyPurpose = 'commenting' | 'questioning' | 'replying' | 'tagging';

export interface TextualBody {
  type: 'TextualBody';
  purpose: BodyPurpose;
  value: string;
  format: 'text/markdown' | 'text/plain';
  creator: Agent;
  created: string;
}

export type Motivation = 'highlighting' | 'commenting' | 'questioning';

export interface Annotation {
  id: string;
  type: 'Annotation';
  motivation: Motivation;
  created: string;
  modified: string;
  /** Highlight colour as a named role, so a host page's design tokens can decide the actual colour. */
  color?: 'mark' | 'red' | 'green' | 'blue';
  target: Target;
  body: TextualBody[];
}

export interface PaperRef {
  slug: string;
  title?: string;
  /** sha256 of the PDF the annotations were made on, so a changed PDF can be detected. */
  pdfSha256?: string;
}

export interface AnnotationDoc {
  schemaVersion: typeof SCHEMA_VERSION;
  paper: PaperRef;
  annotations: Annotation[];
}

/**
 * The board: an Excalidraw scene, stored as <library>/<slug>/board.excalidraw in Excalidraw's own
 * file format, so it also opens in Excalidraw. Pages of the paper are image elements whose
 * customData.paperReader = { kind: 'page', page: n }; their pictures are not stored (files whose
 * id starts with "page:" are left out) but re-rendered from the PDF when the board opens.
 */
export interface BoardDoc {
  type: 'excalidraw';
  version: number;
  source?: string;
  elements: unknown[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
}

export const BOARD_PAGE_FILE_PREFIX = 'page:';

/** What the library knows about a paper (meta.json in its folder). */
export interface PaperMeta {
  slug: string;
  title: string;
  addedAt: string;
  pdfSha256: string;
  pdfBytes: number;
  /** Where the PDF came from, when known (arXiv URL, DOI, ...). */
  sourceUrl?: string;
  authors?: string[];
  /** The first institution on the paper. */
  affiliation?: string;
  /** When it came out: YYYY, YYYY-MM or YYYY-MM-DD. */
  published?: string;
  /** Where it was published: "ICLR 2025", "Findings of EMNLP 2024", "ICML 2024 Workshop", ... */
  venue?: string;
  /** Set once the details above were read from the PDF (version of that reading). */
  detailsRead?: number;
  /** Fields corrected by hand; they are never guessed again. */
  edited?: PaperField[];
  /** Total active time spent reading this paper, in seconds. */
  readingSeconds?: number;
  /** When the paper was last actively read (ISO 8601 timestamp). */
  lastReadAt?: string;
  /** Reading progress state on the library homepage (defaults to 'unread' when unset). */
  status?: ReadingStatus;
  /** User-defined custom tags for grouping and filtering papers. */
  tags?: string[];
}

export type ReadingStatus = 'unread' | 'reading' | 'read';

export type PaperField = 'title' | 'authors' | 'affiliation' | 'sourceUrl' | 'published' | 'venue' | 'status' | 'tags';
