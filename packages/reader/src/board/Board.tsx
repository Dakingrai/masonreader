/*
 * The board: an endless Excalidraw canvas with the paper's pages on it.
 *
 * - Pages are locked image elements (customData.paperReader.kind = 'page'). Their pictures are
 *   rendered from the PDF when the board opens and never saved.
 * - Everything else is ordinary Excalidraw: draw, write, sticky notes, arrows, frames.
 * - Text mode (the default): drag over a page's words to select them, as in a PDF reader. A menu
 *   offers Highlight (drawn as translucent boxes on the board), questions to a model and a note.
 *   Each gets a card beside the page, joined to the words by an arrow (Cards.tsx): the quote, the
 *   answer, a note you can type into, and a delete button. Each is also saved as an annotation with
 *   the quote, so it can be found again in the text.
 * - Shapes mode: Excalidraw's own selection. "Ask about selection" sends what is selected: the text
 *   of selected notes, and a picture of the part of the page the selection covers.
 * - Saves board.excalidraw (Excalidraw's own format) a moment after each change.
 */
import { CaptureUpdateAction, convertToExcalidrawElements, Excalidraw, getCommonBounds, newElementWith, serializeAsJSON } from '@excalidraw/excalidraw';
import type { ExcalidrawElementSkeleton } from '@excalidraw/excalidraw/data/transform';
import type { ExcalidrawElement, FileId } from '@excalidraw/excalidraw/element/types';
import type { AppState, BinaryFileData, BinaryFiles, DataURL, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import {
  ConflictError,
  makeAnnotation,
  makeBody,
  type Annotation,
  type AnnotationDoc,
  type AnnotationStore,
  type AskAction,
  type BoardDoc,
  type ModelId,
  type NormRect,
  type Selector,
} from '@paper-reader/core';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { askStream, renamePaper, type BoardStore } from '../api.js';
import { liveSceneSignature, mergeBoardFiles, userFiles } from './board-files.js';
import { PAGE_GAP, pageFileId, type PageSize, type PaperPdf } from './pages.js';
import { cardData, Cards } from './Cards.js';
import { Links, type LinksHandle } from './Links.js';
import { NotesRail } from './NotesRail.js';
import { TextLayers, type TextSelection } from './TextLayers.js';
import { useAnnotations } from './useAnnotations.js';

type El = ExcalidrawElement;

type Box = { x1: number; y1: number; x2: number; y2: number };

const ACTIONS: { id: AskAction; label: string }[] = [
  { id: 'explain', label: 'Explain' },
  { id: 'intuition', label: 'Intuition' },
  { id: 'derive', label: 'Derive step by step' },
  { id: 'supported', label: 'Is this supported?' },
  { id: 'define', label: 'Define' },
];
const ACTION_LABEL: Record<AskAction, string> = { ask: 'Ask', explain: 'Explain', intuition: 'Intuition', derive: 'Derive step by step', supported: 'Is this supported?', define: 'Define' };

interface PaperData {
  /** 'note' is the older sticky note card (text drawn by Excalidraw); boards with one are converted to 'clip'. */
  kind: 'page' | 'clip' | 'answer' | 'note' | 'highlight' | 'link';
  page?: number;
  annotationId?: string;
}

function paperData(e: El): PaperData | undefined {
  return (e.customData as { paperReader?: PaperData } | undefined)?.paperReader;
}
const isPage = (e: El) => paperData(e)?.kind === 'page' && !e.isDeleted;

/** One locked image element per page, in a column. */
export function pageElements(slug: string, sizes: PageSize[], x = 0, y0 = 0): El[] {
  let y = y0;
  const skeletons = sizes.map((s) => {
    const sk = { type: 'image', x, y, width: s.width, height: s.height, fileId: pageFileId(slug, s.page) as FileId, status: 'saved' } as ExcalidrawElementSkeleton;
    y += s.height + PAGE_GAP;
    return sk;
  });
  return convertToExcalidrawElements(skeletons).map((e, i) => ({
    ...e,
    locked: true,
    customData: { paperReader: { kind: 'page', page: sizes[i]!.page } },
  })) as El[];
}

function bounds(els: readonly El[]): Box | null {
  if (!els.length) return null;
  const [x1, y1, x2, y2] = getCommonBounds(els as El[]);
  return { x1, y1, x2, y2 };
}

function overlap(a: Box, b: Box): Box | null {
  const x1 = Math.max(a.x1, b.x1);
  const y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2);
  const y2 = Math.min(a.y2, b.y2);
  return x2 > x1 && y2 > y1 ? { x1, y1, x2, y2 } : null;
}

interface SelectionInfo {
  ids: string[];
  text: string;
  box: Box;
  page: { n: number; el: El; rect: NormRect } | null;
  /** Set when the selection is words selected in a page's text (Text mode). */
  quote?: { selectors: Selector[]; normRects: NormRect[] };
  /** Where to show the menu, relative to the board area; none means the top-right corner. */
  anchor?: { x: number; y: number };
}

/** A text selection as SelectionInfo: the page region is the union of its line boxes. */
function fromTextSelection(t: TextSelection): SelectionInfo {
  const el = t.el;
  const xs1 = t.normRects.map((r) => r[0]);
  const ys1 = t.normRects.map((r) => r[1]);
  const xs2 = t.normRects.map((r) => r[0] + r[2]);
  const ys2 = t.normRects.map((r) => r[1] + r[3]);
  const [nx1, ny1, nx2, ny2] = [Math.min(...xs1), Math.min(...ys1), Math.max(...xs2), Math.max(...ys2)];
  return {
    ids: [],
    text: t.quote.exact,
    box: { x1: el.x + nx1 * el.width, y1: el.y + ny1 * el.height, x2: el.x + nx2 * el.width, y2: el.y + ny2 * el.height },
    page: { n: t.page, el, rect: [nx1, ny1, nx2 - nx1, ny2 - ny1] },
    quote: {
      selectors: [t.quote, { type: 'TextPositionSelector', start: t.start, end: t.end }, { type: 'PageRectSelector', rects: t.normRects }],
      normRects: t.normRects,
    },
    anchor: t.anchor,
  };
}

const HIGHLIGHT_FILL: Record<NonNullable<Annotation['color']>, string> = { mark: '#ffd43b', red: '#ff8787', green: '#69db7c', blue: '#74c0fc' };

/** Draws a highlight as translucent boxes on the page, grouped so they select and delete together. */
function highlightElements(el: El, normRects: NormRect[], color: NonNullable<Annotation['color']>, page: number, annotationId: string): El[] {
  const group = `hl-${annotationId.slice(-12)}`;
  const skeletons = normRects.map(([x, y, w, h]) => ({
    type: 'rectangle',
    x: el.x + x * el.width,
    y: el.y + y * el.height,
    width: w * el.width,
    height: h * el.height,
    backgroundColor: HIGHLIGHT_FILL[color],
    fillStyle: 'solid',
    strokeColor: 'transparent',
    strokeWidth: 1,
    roughness: 0,
    opacity: 35,
    roundness: null,
  })) as unknown as ExcalidrawElementSkeleton[];
  return convertToExcalidrawElements(skeletons).map((e) => ({ ...e, groupIds: [group], customData: { paperReader: { kind: 'highlight', page, annotationId } } })) as El[];
}

const CARD_WIDTH = { clip: 300, answer: 380 };

/** A first guess at a card's height, for placing it; the card layer then sets the real one. */
function estimateHeight(kind: 'clip' | 'answer', quote: string, answer: string): number {
  // the quote is shown as its first few words: one line
  const lines = (t: string, perLine: number, max: number) => Math.min(max, Math.ceil(t.length / perLine));
  return 24 + 16 + 8 + (quote ? 20 : 0) + 8 + (kind === 'answer' ? 24 + lines(answer, 52, 30) * 20 : 0) + 30;
}

/** The card's rectangle on the board: white and borderless (the card layer draws the rest). */
function cardRect(kind: 'clip' | 'answer', x: number, y: number, height: number, data: { page?: number; annotationId?: string; text?: string }): El {
  const [rect] = convertToExcalidrawElements([
    { type: 'rectangle', x, y, width: CARD_WIDTH[kind], height, backgroundColor: '#ffffff', fillStyle: 'solid', strokeColor: 'transparent', strokeWidth: 1, roughness: 0, roundness: { type: 3 } } as ExcalidrawElementSkeleton,
  ]);
  return { ...rect!, customData: { paperReader: { kind, ...data } } } as El;
}

/** A curved, hand-drawn arrow from the words to the card, bound to the card so it follows it. */
function linkArrow(from: { x: number; y: number }, card: El, annotationId?: string): El {
  // into the card's near side: its left edge when it is right of the words, else its right edge
  const to = { x: card.x > from.x ? card.x - 8 : card.x + card.width + 8, y: card.y + 22 };
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const [arrow] = convertToExcalidrawElements([
    {
      type: 'arrow',
      x: from.x,
      y: from.y,
      // a swoop: leaves the page heading toward the card's height, arrives from the left
      points: [
        [0, 0],
        [dx * 0.45, Math.abs(dy) < 40 ? dy / 2 - 18 : dy * 0.85],
        [dx, dy],
      ],
      strokeColor: '#1e1e1e',
      strokeWidth: 1,
      roughness: 1,
      roundness: { type: 2 },
      endArrowhead: 'arrow',
    } as unknown as ExcalidrawElementSkeleton,
  ]);
  return {
    ...arrow!,
    endBinding: { elementId: card.id, focus: 0, gap: 8 },
    customData: { paperReader: { kind: 'link', ...(annotationId ? { annotationId } : {}) } },
  } as unknown as El;
}

/**
 * Adds a card beside the page, next to the words in `box`, below anything already there, with an
 * arrow from the page's edge to it. Words in the left column of a page (wholly in its left half) get
 * their card on the left; the rest, full-width lines included, on the right. The board does not
 * scroll to it: the page being read stays where it is.
 */
function placeCard(
  api: ExcalidrawImperativeAPI,
  opts: { box: Box; pageEl: El | null; kind: 'clip' | 'answer'; page: number | null; annotationId?: string; text?: string; quote?: string; answer?: string },
): string {
  const { box, pageEl, kind, page, annotationId, text } = opts;
  const live = api.getSceneElements();
  const width = CARD_WIDTH[kind];
  const left = !!pageEl && box.x2 <= pageEl.x + pageEl.width * 0.55;
  const edge = left ? Math.min(box.x1, pageEl!.x) : Math.max(box.x2, pageEl ? pageEl.x + pageEl.width : -Infinity);
  const x = left ? edge - 150 - width : edge + 150;
  const height = estimateHeight(kind, opts.quote ?? '', opts.answer ?? text ?? '');
  // the free spot closest to the words, above or below what is already in this lane
  const want = box.y1 - 16;
  const blocks = live.filter((e) => !isPage(e) && paperData(e)?.kind !== 'link' && e.type !== 'arrow' && e.x < x + width && e.x + e.width > x);
  const free = (y: number) => blocks.every((b) => y >= b.y + b.height + 20 || y + height <= b.y - 20);
  const spots = [want, ...blocks.flatMap((b) => [b.y + b.height + 28, b.y - 28 - height])].filter(free);
  const y = spots.length ? spots.reduce((best, c) => (Math.abs(c - want) < Math.abs(best - want) ? c : best)) : Math.max(want, ...blocks.map((b) => b.y + b.height + 28));
  const card = cardRect(kind, x, y, height, { ...(page ? { page } : {}), ...(annotationId ? { annotationId } : text ? { text } : {}) });
  // the arrow leaves from the page's edge, level with the words, so it does not cross the text
  const arrow = linkArrow({ x: left ? edge - 10 : edge + 10, y: box.y1 + Math.min(10, (box.y2 - box.y1) / 2) }, card, annotationId);
  const bound = { ...card, boundElements: [{ type: 'arrow', id: arrow.id }] } as El;
  // not selected: a selection opens Excalidraw's properties panel, which would cover the page
  api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), bound, arrow], captureUpdate: CaptureUpdateAction.IMMEDIATELY });
  return bound.id;
}

/** Everything on the board that belongs to an annotation: highlights, cards (with their text) and arrows. */
function annotationElements(all: readonly El[], id: string, kinds?: PaperData['kind'][]): El[] {
  const own = all.filter((e) => !e.isDeleted && paperData(e)?.annotationId === id && (!kinds || kinds.includes(paperData(e)!.kind)));
  const ids = new Set(own.map((e) => e.id));
  const texts = all.filter((e) => !e.isDeleted && e.type === 'text' && e.containerId && ids.has(e.containerId));
  return [...own, ...texts];
}

function setDeleted(api: ExcalidrawImperativeAPI, ids: Set<string>, isDeleted: boolean, capture: (typeof CaptureUpdateAction)[keyof typeof CaptureUpdateAction]) {
  if (!ids.size) return;
  const all = api.getSceneElementsIncludingDeleted();
  if (!all.some((e) => ids.has(e.id) && e.isDeleted !== isDeleted)) return;
  api.updateScene({
    elements: all.map((e) => (ids.has(e.id) && e.isDeleted !== isDeleted ? newElementWith(e, { isDeleted }) : e)),
    captureUpdate: capture,
  });
}

function boxOf(all: readonly El[], ann: Annotation): { box: Box; pageEl: El | null } | null {
  const marks = annotationElements(all, ann.id, ['highlight']);
  const pageEl = all.find((e) => isPage(e) && paperData(e)?.page === ann.target.page) ?? null;
  const rect = getSelectorRect(ann);
  const box =
    bounds(marks) ??
    (pageEl && rect ? { x1: pageEl.x + rect[0] * pageEl.width, y1: pageEl.y + rect[1] * pageEl.height, x2: pageEl.x + (rect[0] + rect[2]) * pageEl.width, y2: pageEl.y + (rect[1] + rect[3]) * pageEl.height } : null);
  return box ? { box, pageEl } : null;
}

const quoteOf = (a: Annotation) => {
  const q = a.target.selector.find((x) => x.type === 'TextQuoteSelector');
  return q && q.type === 'TextQuoteSelector' ? q.exact : '';
};

/**
 * Brings a board made before cards up to date: old note and answer cards lose the text Excalidraw
 * drew in them (the card layer shows it now), and a highlight without a card gets one.
 */
function upgradeBoard(api: ExcalidrawImperativeAPI, doc: AnnotationDoc) {
  const all = api.getSceneElementsIncludingDeleted();
  const live = all.filter((e) => !e.isDeleted);
  const textIn = (card: El) => live.find((t) => t.type === 'text' && t.containerId === card.id) as (El & { originalText: string }) | undefined;
  const old = live.filter((e) => paperData(e)?.kind === 'note' || (paperData(e)?.kind === 'answer' && textIn(e)));
  const drop = new Set<string>();
  const change = new Map<string, Record<string, unknown>>();
  for (const card of old) {
    const d = paperData(card)!;
    const text = textIn(card);
    if (text) drop.add(text.id);
    const answered = d.kind === 'note' && d.annotationId && live.some((e) => paperData(e)?.kind === 'answer' && paperData(e)?.annotationId === d.annotationId);
    if (answered) {
      // its note now shows on the answer's card
      drop.add(card.id);
      for (const a of live) if (a.type === 'arrow' && paperData(a)?.annotationId === d.annotationId && (a as El & { strokeColor: string }).strokeColor === '#f08c00') drop.add(a.id);
      continue;
    }
    const kind = d.kind === 'note' ? 'clip' : 'answer';
    change.set(card.id, {
      width: CARD_WIDTH[kind],
      backgroundColor: '#ffffff',
      strokeColor: 'transparent',
      roughness: 0,
      boundElements: (card.boundElements ?? []).filter((b) => b.type !== 'text'),
      customData: { paperReader: { kind, ...(d.page ? { page: d.page } : {}), ...(d.annotationId ? { annotationId: d.annotationId } : { text: text?.originalText ?? '' }) } },
    });
  }
  if (drop.size || change.size) {
    api.updateScene({
      elements: all.map((e) => (drop.has(e.id) ? newElementWith(e, { isDeleted: true }) : change.has(e.id) ? newElementWith(e, change.get(e.id) as never) : e)),
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  }
  // highlights that never had a card
  for (const a of doc.annotations) {
    const now = api.getSceneElements();
    if (!annotationElements(now, a.id, ['highlight']).length || now.some((e) => cardData(e)?.annotationId === a.id)) continue;
    const at = boxOf(now, a);
    if (at) placeCard(api, { ...at, kind: a.motivation === 'questioning' ? 'answer' : 'clip', page: a.target.page, annotationId: a.id, quote: quoteOf(a) });
  }
}

function getSelectorRect(a: Annotation): NormRect | null {
  const s = a.target.selector.find((x) => x.type === 'PageRectSelector');
  if (!s || s.type !== 'PageRectSelector' || !s.rects.length) return null;
  const xs1 = s.rects.map((r) => r[0]);
  const ys1 = s.rects.map((r) => r[1]);
  const xs2 = s.rects.map((r) => r[0] + r[2]);
  const ys2 = s.rects.map((r) => r[1] + r[3]);
  return [Math.min(...xs1), Math.min(...ys1), Math.max(...xs2) - Math.min(...xs1), Math.max(...ys2) - Math.min(...ys1)];
}

/** What is selected, the text in it, and which page (and which part of it) it covers. */
function describeSelection(all: readonly El[], selected: Record<string, true>): SelectionInfo | null {
  const live = all.filter((e) => !e.isDeleted);
  const chosen = live.filter((e) => selected[e.id] && !isPage(e));
  if (!chosen.length) return null;
  const ids = new Set(chosen.map((e) => e.id));
  // text inside selected shapes (bound labels) counts as selected text too
  const texts = live.filter((e) => e.type === 'text' && (ids.has(e.id) || (e.containerId && ids.has(e.containerId)))) as (El & { text: string })[];
  const box = bounds(chosen)!;
  let best: SelectionInfo['page'] = null;
  let bestArea = 0;
  for (const p of live.filter(isPage)) {
    const pb = { x1: p.x, y1: p.y, x2: p.x + p.width, y2: p.y + p.height };
    const o = overlap(box, pb);
    if (!o) continue;
    const area = (o.x2 - o.x1) * (o.y2 - o.y1);
    if (area > bestArea) {
      bestArea = area;
      const r = (n: number) => Math.round(n * 1e4) / 1e4;
      best = { n: paperData(p)!.page!, el: p, rect: [r((o.x1 - p.x) / p.width), r((o.y1 - p.y) / p.height), r((o.x2 - o.x1) / p.width), r((o.y2 - o.y1) / p.height)] };
    }
  }
  return { ids: [...ids], text: texts.map((t) => t.text).join('\n\n'), box, page: best };
}

/** Merges two versions of the scene after a save conflict: the higher version of each element wins. */
function mergeElements(local: readonly El[], remote: readonly El[]): El[] {
  const byId = new Map<string, El>();
  for (const e of remote) byId.set(e.id, e);
  for (const e of local) {
    const r = byId.get(e.id);
    if (!r || e.version >= r.version) byId.set(e.id, e);
  }
  return [...byId.values()];
}

export interface BoardProps {
  slug: string;
  server: string;
  title: string;
  readonly: boolean;
  pdf: PaperPdf;
  boardStore: BoardStore;
  annotations: AnnotationStore;
  initialBoard: BoardDoc | null;
  initialEtag: string | null;
  initialStoredArtifacts?: string[];
  initialAnnotations: AnnotationDoc | null;
  initialAnnotationsEtag: string | null;
  onApi?: (api: ExcalidrawImperativeAPI) => void;
  emit: (name: string, detail: unknown) => void;
}

export function Board(props: BoardProps) {
  const { slug, server, readonly, pdf, boardStore, annotations, emit } = props;
  const [title, setTitle] = useState(props.title);
  const canRename = !readonly && !annotations.readonly;
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [status, setStatus] = useState<{ text: string; kind: 'info' | 'error' }>({ text: '', kind: 'info' });
  const [selCount, setSelCount] = useState(0);
  const [asking, setAsking] = useState<SelectionInfo | null>(null);
  const [missingPages, setMissingPages] = useState<number[]>([]);
  const notes = useAnnotations(annotations, slug, props.initialAnnotations, props.initialAnnotationsEtag, emit);
  const [notesOpen, setNotesOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [focus, setFocus] = useState<{ id: string; n: number } | null>(null);
  const focusNote = (id: string) => {
    setActiveId(id);
    setFocus((f) => ({ id, n: (f?.n ?? 0) + 1 }));
  };
  const docRef = useRef(notes.doc);
  docRef.current = notes.doc;
  /** Deleted here, kept so an undo that brings a card back brings its annotation back too. */
  const removed = useRef(new Map<string, { ann: Annotation; elements: string[] }>());
  const cardIds = useRef<Set<string> | null>(null);
  // Text mode: drags over pages select words. Shapes mode: Excalidraw's own selection.
  const [textMode, setTextMode] = useState(true);
  const textModeRef = useRef(true);
  textModeRef.current = textMode;

  const initial = useMemo(() => {
    const elements = (props.initialBoard?.elements?.length ? props.initialBoard.elements : pageElements(slug, pdf.sizes)) as El[];
    const savedFiles = (props.initialBoard?.files ?? {}) as BinaryFiles;
    const appState = { viewBackgroundColor: '#fafaf9', ...((props.initialBoard?.appState as Partial<AppState>) ?? {}) };
    return { elements, files: savedFiles, appState, scrollToContent: !props.initialBoard };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const etag = useRef(props.initialEtag);
  const knownFiles = useRef<BinaryFiles>(userFiles(initial.files) as BinaryFiles);
  const uploadedArtifacts = useRef(new Set<string>(props.initialStoredArtifacts ?? []));
  const uploadingArtifacts = useRef(new Map<string, Promise<void>>());
  const saved = useRef(liveSceneSignature(initial.elements, knownFiles.current));
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saving = useRef<Promise<void> | null>(null);
  const selRef = useRef(0);

  /** Uploads a single user media file immediately to <library>/<slug>/artifacts/. */
  const uploadArtifact = useCallback(
    (file: BinaryFileData) => {
      if (readonly || !boardStore.saveArtifact || !file.dataURL) return;
      if (uploadedArtifacts.current.has(file.id) || uploadingArtifacts.current.has(file.id)) return;
      const p = boardStore
        .saveArtifact(slug, file.id, { mimeType: file.mimeType, dataURL: file.dataURL })
        .then(() => {
          uploadedArtifacts.current.add(file.id);
        })
        .catch(() => {
          /* fallback: save() will include any un-uploaded file inline so saveBoard extracts it */
        })
        .finally(() => {
          uploadingArtifacts.current.delete(file.id);
        });
      uploadingArtifacts.current.set(file.id, p);
    },
    [boardStore, readonly, slug],
  );

  const save = useCallback(async (): Promise<void> => {
    saveTimer.current = null;
    if (!api || readonly) return;
    if (saving.current) {
      await saving.current;
      return save();
    }
    const run = async (): Promise<void> => {
      const elements = api.getSceneElements();
      const files = mergeBoardFiles(knownFiles.current, api.getFiles()) as BinaryFiles;
      knownFiles.current = files;
      for (const file of Object.values(files)) uploadArtifact(file);
      if (uploadingArtifacts.current.size) {
        await Promise.allSettled([...uploadingArtifacts.current.values()]);
      }
      // Files already stored in <slug>/artifacts/ do not need to be re-sent in board.excalidraw.
      const inlineFiles = Object.fromEntries(Object.entries(files).filter(([id]) => !uploadedArtifacts.current.has(id))) as BinaryFiles;
      const board = JSON.parse(serializeAsJSON(elements, api.getAppState(), inlineFiles, 'local')) as BoardDoc;
      board.source = 'paper-reader';
      try {
        const res = await boardStore.save(slug, board, etag.current);
        etag.current = res.etag;
        for (const id of res.storedArtifacts ?? []) uploadedArtifacts.current.add(id);
        saved.current = liveSceneSignature(elements, files);
        setStatus({ text: 'Saved', kind: 'info' });
        emit('saved', { slug, board: true });
      } catch (err) {
        if (err instanceof ConflictError) {
          // saved elsewhere (another tab?): keep the newest copy of every element and every user file, then save again
          const remote = await boardStore.load(slug);
          etag.current = remote.etag;
          for (const id of remote.storedArtifacts ?? []) uploadedArtifacts.current.add(id);
          const remoteFiles = userFiles((remote.board?.files ?? {}) as BinaryFiles) as BinaryFiles;
          knownFiles.current = mergeBoardFiles(remoteFiles, knownFiles.current, api.getFiles()) as BinaryFiles;
          const have = api.getFiles();
          const missing = Object.values(remoteFiles).filter((f) => !have[f.id]);
          if (missing.length) api.addFiles(missing);
          const merged = mergeElements(api.getSceneElementsIncludingDeleted(), (remote.board?.elements ?? []) as El[]);
          api.updateScene({ elements: merged, captureUpdate: CaptureUpdateAction.NEVER });
          return run();
        }
        const message = err instanceof Error ? err.message : String(err);
        setStatus({ text: 'Not saved', kind: 'error' });
        emit('error', { message });
      }
    };
    saving.current = run();
    try {
      await saving.current;
    } finally {
      saving.current = null;
    }
  }, [api, boardStore, emit, readonly, slug, uploadArtifact]);

  const scheduleSave = useCallback(() => {
    setStatus({ text: 'Saving…', kind: 'info' });
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void save(), 700);
  }, [save]);

  // save before the page goes away
  useEffect(() => {
    const flush = () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        void save();
      }
    };
    const onHide = () => document.visibilityState === 'hidden' && flush();
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      flush();
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onHide);
    };
  }, [save]);

  const refreshMissing = useCallback((els: readonly El[]) => {
    const on = new Set(els.filter(isPage).map((e) => paperData(e)!.page!));
    const missing = pdf.sizes.map((s) => s.page).filter((n) => !on.has(n));
    setMissingPages((prev) => (prev.join() === missing.join() ? prev : missing));
  }, [pdf]);

  /** Renders pictures for page elements that do not have one yet, top to bottom. */
  const loadPageImages = useCallback(async () => {
    if (!api) return;
    const pages = api
      .getSceneElements()
      .filter(isPage)
      .sort((a, b) => a.y - b.y || a.x - b.x);
    const have = api.getFiles();
    const todo = pages.filter((p) => !have[(p as El & { fileId: string }).fileId]);
    let done = 0;
    for (const p of todo) {
      const n = paperData(p)!.page!;
      if (n > pdf.pageCount) continue;
      setStatus({ text: `Rendering pages ${++done}/${todo.length}…`, kind: 'info' });
      const dataURL = (await pdf.pageImage(n)) as DataURL;
      const file: BinaryFileData = { id: (p as El & { fileId: FileId }).fileId, dataURL, mimeType: 'image/jpeg', created: Date.now() };
      api.addFiles([file]);
    }
    if (todo.length) setStatus({ text: readonly ? 'Read-only' : '', kind: 'info' });
  }, [api, pdf, readonly]);

  useEffect(() => {
    if (!api) return;
    props.onApi?.(api);
    const have = api.getFiles();
    const missingSavedFiles = Object.values(knownFiles.current).filter((f) => !have[f.id]);
    if (missingSavedFiles.length) api.addFiles(missingSavedFiles);
    // Migrate any legacy inline files from older board.excalidraw files into <slug>/artifacts/.
    for (const file of Object.values(knownFiles.current)) uploadArtifact(file);
    if (!readonly) upgradeBoard(api, notes.doc);
    refreshMissing(api.getSceneElements());
    void loadPageImages().then(() => emit('ready', { slug, title, pages: pdf.pageCount, mode: 'board' }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  const onChange = useCallback(
    (els: readonly El[], appState: AppState, files: BinaryFiles) => {
      // picking a drawing tool leaves text mode
      if (textModeRef.current && appState.activeTool.type !== 'selection') setTextMode(false);
      const n = Object.keys(appState.selectedElementIds).filter((id) => !els.find((e) => e.id === id && isPage(e))).length;
      if (n !== selRef.current) {
        selRef.current = n;
        setSelCount(n);
      }
      refreshMissing(els);
      if (readonly) return;
      trackCards.current(els);
      const currentFiles = userFiles(files) as BinaryFiles;
      if (Object.keys(currentFiles).length) {
        knownFiles.current = mergeBoardFiles(knownFiles.current, currentFiles) as BinaryFiles;
        for (const file of Object.values(currentFiles)) uploadArtifact(file);
      }
      if (liveSceneSignature(els, knownFiles.current) !== saved.current) scheduleSave();
    },
    [readonly, refreshMissing, scheduleSave, uploadArtifact],
  );

  /**
   * A card deleted on the board (the Delete key, or undo of a card just made) takes its annotation,
   * highlight and arrow with it; a card brought back by undo brings them back.
   */
  const trackCards = useRef((_els: readonly El[]) => {});
  trackCards.current = (els: readonly El[]) => {
    if (!api) return;
    // onChange passes deleted elements too
    const now = new Set(els.flatMap((e) => (!e.isDeleted && cardData(e)?.annotationId ? [cardData(e)!.annotationId!] : [])));
    const before = cardIds.current;
    cardIds.current = now;
    if (!before) return;
    for (const id of before) {
      if (now.has(id)) continue;
      const ann = docRef.current.annotations.find((a) => a.id === id);
      if (!ann) continue;
      const rest = annotationElements(api.getSceneElementsIncludingDeleted(), id);
      removed.current.set(id, { ann, elements: [...rest.map((e) => e.id), ...(api.getSceneElementsIncludingDeleted().filter((e) => cardData(e)?.annotationId === id).map((e) => e.id))] });
      notes.remove(id);
      queueMicrotask(() => setDeleted(api, new Set(rest.map((e) => e.id)), true, CaptureUpdateAction.NEVER));
    }
    for (const id of now) {
      if (before.has(id) || docRef.current.annotations.some((a) => a.id === id)) continue;
      const back = removed.current.get(id);
      if (!back) continue;
      removed.current.delete(id);
      notes.commit(back.ann);
      queueMicrotask(() => setDeleted(api, new Set(back.elements), false, CaptureUpdateAction.NEVER));
    }
  };

  const addPage = (n: number) => {
    if (!api) return;
    const live = api.getSceneElements();
    const b = bounds(live);
    const size = pdf.sizes[n - 1]!;
    const [el] = pageElements(slug, [size], b ? b.x2 + 160 : 0, b ? b.y1 : 0);
    api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), el!], captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    api.scrollToContent(el!, { fitToContent: true, animate: true });
    void loadPageImages();
  };

  /** Shows an annotation on the board: scrolls to its highlight (or its region of the page). */
  const jumpTo = (id: string) => {
    setActiveId(id);
    if (!api) return;
    const all = api.getSceneElements();
    const marks = annotationElements(all, id, ['highlight']);
    const ann = notes.doc.annotations.find((a) => a.id === id);
    const target = marks.length ? marks : annotationElements(all, id).length ? annotationElements(all, id) : ann ? all.filter((e) => isPage(e) && paperData(e)?.page === ann.target.page) : [];
    if (target.length) api.scrollToContent(target, { fitToContent: false, animate: true });
  };

  const setNote = (id: string, text: string) => {
    const ann = notes.doc.annotations.find((a) => a.id === id);
    if (!ann) return;
    const others = ann.body.filter((b) => b.purpose !== 'commenting');
    const updated = { ...ann, body: text.trim() ? [...others, makeBody('commenting', text.trim(), { type: 'Person', name: 'me' })] : others };
    notes.commit(updated);
  };

  /** Removes an annotation and everything of it on the board, as one step that undo brings back. */
  const deleteAnnotation = (id: string) => {
    const ann = notes.doc.annotations.find((a) => a.id === id);
    if (activeId === id) setActiveId(null);
    if (api) {
      const els = annotationElements(api.getSceneElementsIncludingDeleted(), id);
      if (ann) removed.current.set(id, { ann, elements: els.map((e) => e.id) });
      notes.remove(id);
      setDeleted(api, new Set(els.map((e) => e.id)), true, CaptureUpdateAction.IMMEDIATELY);
    } else notes.remove(id);
    setStatus({ text: 'Deleted · Ctrl+Z brings it back', kind: 'info' });
  };

  /** The delete button on a card. A card with no annotation (a question about drawings) goes with its arrow. */
  const deleteCard = ({ elementId, annotationId }: { elementId: string; annotationId?: string }) => {
    if (annotationId && notes.doc.annotations.some((a) => a.id === annotationId)) return deleteAnnotation(annotationId);
    if (!api) return;
    const all = api.getSceneElementsIncludingDeleted();
    const arrows = all.filter((e) => !e.isDeleted && (e as El & { endBinding?: { elementId: string } | null }).endBinding?.elementId === elementId);
    setDeleted(api, new Set([elementId, ...arrows.map((e) => e.id), ...(annotationId ? annotationElements(all, annotationId).map((e) => e.id) : [])]), true, CaptureUpdateAction.IMMEDIATELY);
    setStatus({ text: 'Deleted · Ctrl+Z brings it back', kind: 'info' });
  };


  /** A click (not a drag) on a page in Text mode: if it hit a highlight, open its note. */
  const links = useRef<LinksHandle>(null);
  const onPagePoint = (x: number, y: number) => {
    // a citation or other link in the PDF: follow it
    if (links.current?.follow(x, y)) return;
    if (!api) return;
    const hit = api
      .getSceneElements()
      .filter((e) => paperData(e)?.kind === 'highlight')
      .find((e) => x >= e.x && x <= e.x + e.width && y >= e.y && y <= e.y + e.height);
    const id = hit && paperData(hit)?.annotationId;
    if (!id) return;
    focusNote(id);
    // bring its card into view if it is off-screen
    const card = api.getSceneElements().find((e) => cardData(e)?.annotationId === id);
    if (!card) return;
    const st = api.getAppState();
    const z = st.zoom.value;
    const [vx1, vy1] = [-st.scrollX, -st.scrollY];
    const [vx2, vy2] = [vx1 + st.width / z, vy1 + st.height / z];
    if (card.x < vx1 || card.x + card.width > vx2 || card.y < vy1 || card.y + card.height > vy2) api.scrollToContent([hit, card], { fitToContent: false, animate: true });
  };

  const chooseMode = (text: boolean) => {
    setTextMode(text);
    setAsking(null);
    document.getSelection()?.removeAllRanges();
    if (text && api) api.setActiveTool({ type: 'selection' });
  };

  const openAsk = () => {
    if (!api) return;
    const info = describeSelection(api.getSceneElements(), api.getAppState().selectedElementIds as Record<string, true>);
    if (info) setAsking(info);
  };

  return (
    <div className="board">
      <header className="board-bar">
        {canRename ? (
          <TitleField
            value={title}
            onRename={async (next) => {
              const saved = await renamePaper(server, slug, next);
              setTitle(saved);
              notes.setTitle(saved);
              setStatus({ text: 'Renamed', kind: 'info' });
              emit('renamed', { slug, title: saved });
              return saved;
            }}
            onError={(message) => {
              setStatus({ text: 'Not renamed', kind: 'error' });
              emit('error', { message });
            }}
          />
        ) : (
          <span className="title">{title}</span>
        )}
        <span className="muted">{pdf.pageCount} pages</span>
        {!readonly && missingPages.length > 0 && (
          <label className="muted add-page">
            Add page{' '}
            <select
              value=""
              onChange={(e) => {
                const n = Number(e.target.value);
                if (n) addPage(n);
              }}
            >
              <option value="">…</option>
              {missingPages.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="seg" role="radiogroup" aria-label="What dragging selects">
          <button type="button" role="radio" aria-checked={textMode} className={textMode ? 'on' : ''} onClick={() => chooseMode(true)} title="Select words on the pages to highlight, ask or take a note">
            Text
          </button>
          <button type="button" role="radio" aria-checked={!textMode} className={!textMode ? 'on' : ''} onClick={() => chooseMode(false)} title="Select and move your drawings and cards">
            Shapes
          </button>
        </div>
        <button type="button" className={`notes-btn${notesOpen ? ' on' : ''}`} aria-pressed={notesOpen} onClick={() => setNotesOpen((o) => !o)} title="List every highlight, note and question">
          Notes{notes.doc.annotations.length ? ` · ${notes.doc.annotations.length}` : ''}
        </button>
        <span className="muted status" role="status" data-kind={status.kind}>
          {status.text}
        </span>
        {!readonly && !textMode && (
          <button type="button" className="ask-btn" disabled={!selCount} onClick={openAsk} title={selCount ? 'Ask about what is selected' : 'Select notes, or draw a box over part of a page, then ask'}>
            Ask about selection
          </button>
        )}
      </header>
      <div className={`board-main${notesOpen ? ' with-notes' : ''}`}>
      <div className="board-canvas">
        <Excalidraw
          excalidrawAPI={setApi}
          initialData={initial}
          onChange={onChange}
          viewModeEnabled={readonly}
          name={title}
          UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false, export: { saveFileToDisk: true } } }}
        />
        {api && <Cards api={api} doc={notes.doc} readonly={readonly} focus={focus} onNote={setNote} onDelete={deleteCard} />}
        {api && <Links ref={links} api={api} pdf={pdf} active={textMode} />}
        {api && (
          <TextLayers
            api={api}
            pdf={pdf}
            active={textMode}
            onSelect={(t) => !readonly && setAsking(fromTextSelection(t))}
            onClear={() => setAsking((a) => (a?.quote ? null : a))}
            onPoint={onPagePoint}
          />
        )}
        {asking && api && (
          <AskPanel
            key={asking.quote ? JSON.stringify(asking.quote.selectors[1]) + asking.page?.n : asking.ids.join()}
            info={asking}
            api={api}
            pdf={pdf}
            slug={slug}
            server={server}
            title={title}
            commit={(a) => {
              notes.commit(a);
              setActiveId(a.id);
            }}
            focusNote={focusNote}
            onClose={() => setAsking(null)}
            onAnswered={(what) => {
              setAsking(null);
              setStatus({ text: what, kind: 'info' });
            }}
          />
        )}
      </div>
      {notesOpen && (
        <NotesRail doc={notes.doc} activeId={activeId} readonly={readonly} onJump={jumpTo} onNote={setNote} onDelete={deleteAnnotation} onClose={() => setNotesOpen(false)} />
      )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ the paper's name

/**
 * The paper's title, editable in place: click it (or Tab to it) and type. Enter or leaving the box
 * saves; Escape puts the old name back. Only the title changes, not the paper's folder or its links.
 */
function TitleField({ value, onRename, onError }: { value: string; onRename: (title: string) => Promise<string>; onError: (message: string) => void }) {
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  const cancelled = useRef(false);
  useEffect(() => setDraft(value), [value]);

  const commit = async (el: HTMLInputElement) => {
    const next = draft.replace(/\s+/g, ' ').trim();
    if (cancelled.current || !next || next === value) {
      cancelled.current = false;
      setDraft(value);
      return;
    }
    setBusy(true);
    try {
      setDraft(await onRename(next));
    } catch (err) {
      setDraft(value);
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      el.scrollLeft = 0;
    }
  };

  return (
    <input
      className="title title-input"
      value={draft}
      disabled={busy}
      aria-label="Paper name"
      title="Rename this paper"
      spellCheck={false}
      maxLength={300}
      onChange={(e) => setDraft(e.target.value)}
      onFocus={(e) => e.target.select()}
      onBlur={(e) => void commit(e.target)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        else if (e.key === 'Escape') {
          cancelled.current = true;
          e.currentTarget.blur();
        }
      }}
    />
  );
}

// ------------------------------------------------------------------ the selection menu

interface AskPanelProps {
  info: SelectionInfo;
  api: ExcalidrawImperativeAPI;
  pdf: PaperPdf;
  slug: string;
  server: string;
  title: string;
  /** Records an annotation (saved with the paper's other notes, and listed in the Notes panel). */
  commit: (a: Annotation) => void;
  onClose: () => void;
  /** Called once a highlight, note or answer is on the board; the menu closes then, so it does not cover it. */
  onAnswered: (what: string) => void;
  /** Puts the cursor in the note of a new card. */
  focusNote: (annotationId: string) => void;
}

const ME = { type: 'Person' as const, name: 'me' };

/**
 * The menu for a selection. For words selected in a page: Highlight, a note, or a question. For a
 * region (Shapes mode): a question about that part of the page and any selected notes.
 */
function AskPanel({ info, api, pdf, slug, server, title, commit, onClose, onAnswered, focusNote }: AskPanelProps) {
  const [model, setModel] = useState<ModelId>('claude');
  const [question, setQuestion] = useState('');
  const [note, setNote] = useState('');
  const [answer, setAnswer] = useState('');
  const [phase, setPhase] = useState<'idle' | 'asking'>('idle');
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const isText = !!info.quote;

  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const what = isText
    ? 'the selected text'
    : [info.text.trim() ? 'your selected notes' : null, info.page ? `part of page ${info.page.n}` : null].filter(Boolean).join(' and ') || 'the selection';

  function addToBoard(els: El[], select?: string) {
    api.updateScene({
      elements: [...api.getSceneElementsIncludingDeleted(), ...els],
      ...(select ? { appState: { selectedElementIds: { [select]: true } } } : {}),
      captureUpdate: CaptureUpdateAction.IMMEDIATELY,
    });
  }

  /** For a text selection: the annotation (with the quote) and its highlight boxes on the page. */
  function startTextAnnotation(motivation: Annotation['motivation'], color: NonNullable<Annotation['color']>, body: Annotation['body']): Annotation {
    const ann = makeAnnotation({ slug, page: info.page!.n, motivation, selector: info.quote!.selectors, body, color });
    addToBoard(highlightElements(info.page!.el, info.quote!.normRects, color, info.page!.n, ann.id));
    document.getSelection()?.removeAllRanges();
    return ann;
  }

  /** Highlights the words in a colour; a note typed in the menu goes with it. */
  function highlight(color: NonNullable<Annotation['color']>) {
    const text = note.trim();
    const ann = startTextAnnotation(text ? 'commenting' : 'highlighting', color, text ? [makeBody('commenting', text, ME)] : []);
    saveAnnotation(ann);
    addCard('clip', ann.id);
    if (text) onAnswered('Highlighted, with your note');
    else {
      onAnswered('Highlighted · write why on its card');
      focusNote(ann.id);
    }
  }

  function addNote() {
    if (note.trim()) highlight('mark');
  }

  async function ask(action: AskAction, q: string) {
    setPhase('asking');
    setAnswer('');
    setError(null);
    const ac = new AbortController();
    abort.current = ac;
    const label = q || ACTION_LABEL[action];
    // a text selection is highlighted right away, so you can see what the answer will be about
    const textAnn = isText ? startTextAnnotation('questioning', 'blue', [makeBody('questioning', label, ME)]) : null;
    try {
      const n = info.page?.n ?? null;
      // a region is sent as a picture too; selected words are sent as text, which is enough
      const [image, pageText, before, after] = n
        ? await Promise.all([isText ? null : pdf.crop(n, info.page!.rect), pdf.text(n), pdf.text(n - 1), pdf.text(n + 1)])
        : [null, '', '', ''];
      let text = '';
      let usedModel: string = model;
      let failed: string | null = null;
      await askStream(
        server,
        {
          slug,
          model,
          action,
          question: q,
          selection: { exact: info.text, page: n },
          context: { title, pageText, before, after, format: 'plain', ...(image ? { images: [{ mediaType: 'image/jpeg' as const, data: image }] } : {}) },
        },
        (ev) => {
          if (ev.type === 'start' || ev.type === 'done') usedModel = ev.model;
          else if (ev.type === 'delta') {
            text += ev.text;
            setAnswer(text);
          } else if (ev.type === 'error') failed = ev.message;
        },
        ac.signal,
      );
      if (ac.signal.aborted) return;
      text = text.trim();
      if (!text) {
        if (textAnn) saveAnnotation(textAnn);
        setError(failed ?? 'No answer came back.');
        setPhase('idle');
        return;
      }
      const reply = makeBody('replying', text, { type: 'Software', name: usedModel });
      const ann = textAnn
        ? { ...textAnn, body: [...textAnn.body, reply] }
        : n
          ? makeAnnotation({ slug, page: n, motivation: 'questioning', selector: [{ type: 'PageRectSelector', rects: [info.page!.rect] }], body: [makeBody('questioning', label, ME), reply] })
          : null;
      const saved = ann ? saveAnnotation(ann) : undefined;
      addCard('answer', saved, saved ? undefined : `${label}\n\n${text}\n\n— ${usedModel}`, text);
      onAnswered('Answer added beside the page');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPhase('idle');
    }
  }

  function saveAnnotation(ann: Annotation): string {
    commit(ann);
    return ann.id;
  }

  function addCard(kind: 'clip' | 'answer', annotationId?: string, text?: string, answer?: string) {
    placeCard(api, {
      box: info.box,
      pageEl: info.page?.el ?? null,
      page: info.page?.n ?? null,
      kind,
      quote: info.quote ? info.text : '',
      ...(annotationId ? { annotationId } : {}),
      ...(text ? { text } : {}),
      ...(answer ? { answer } : {}),
    });
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (question.trim()) void ask('ask', question.trim());
  };

  const style = info.anchor
    ? { left: `clamp(12px, ${Math.round(info.anchor.x - 24)}px, calc(100% - 452px))`, top: `clamp(12px, ${Math.round(info.anchor.y + 10)}px, calc(100% - 320px))`, right: 'auto' }
    : undefined;

  // selected words: highlight them, with a note if you like. Questions are asked about a region (Shapes mode).
  if (isText) {
    const at = info.anchor
      ? { left: `clamp(12px, ${Math.round(info.anchor.x - 24)}px, calc(100% - 352px))`, top: `clamp(12px, ${Math.round(info.anchor.y + 10)}px, calc(100% - 200px))`, right: 'auto' }
      : undefined;
    return (
      <div className="ask-panel text-menu" role="dialog" aria-label="Highlight or add a note" style={at}>
        <div className="ask-head">
          <strong>{`“${info.text.length > 60 ? info.text.slice(0, 57) + '…' : info.text}”`}</strong>
          <button type="button" className="close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="chips">
          <button type="button" className="chip primary" onClick={() => highlight('mark')}>
            Highlight
          </button>
          {(['red', 'green', 'blue'] as const).map((c) => (
            <button key={c} type="button" className={`swatch ${c}`} aria-label={`Highlight ${c}`} title={`Highlight ${c}`} onClick={() => highlight(c)} />
          ))}
        </div>
        <div className="note-row">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                addNote();
              }
            }}
            placeholder="Write a note about this…"
            aria-label="Your note"
            rows={2}
          />
          <button type="button" onClick={addNote} disabled={!note.trim()} title="Add note (⌘/Ctrl + Enter)">
            Add note
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="ask-panel" role="dialog" aria-label={`Actions for ${what}`} style={style}>
      <div className="ask-head">
        <strong>{`Ask about ${what}`}</strong>
        <button type="button" className="close" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      {phase === 'idle' && (
        <>
          <div className="chips">
            {ACTIONS.map((a) => (
              <button key={a.id} type="button" className="chip" onClick={() => void ask(a.id, '')}>
                {a.label}
              </button>
            ))}
          </div>
          <form className="ask" onSubmit={submit}>
            <input value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Ask a question…" aria-label="Your question" autoFocus />
            <button type="submit">Ask</button>
          </form>
          <div className="models">
            {(
              [
                ['claude', 'Claude'],
                ['gemini', 'Gemini'],
                ['agent', 'Coding agent'],
              ] as const
            ).map(([id, label]) => (
              <label key={id}>
                <input type="radio" name="model" checked={model === id} onChange={() => setModel(id)} /> {label}
              </label>
            ))}
          </div>
        </>
      )}
      {(phase === 'asking' || answer) && <div className={`answer${phase === 'asking' ? ' pending' : ''}`}>{answer}</div>}
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}
