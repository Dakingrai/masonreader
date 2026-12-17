/*
 * Companion Excalidraw board for a cross-paper synthesis note.
 *
 * - Warm dot-grid surface matching the Notes tab design.
 * - Accepts quotes and figures dragged from the note page (application/x-paper-reader-note-item).
 * - Auto-saves to /api/notes/:slug/board with ETag conflict protection and artifact extraction.
 */
import { CaptureUpdateAction, convertToExcalidrawElements, Excalidraw, serializeAsJSON } from '@excalidraw/excalidraw';
import type { ExcalidrawElementSkeleton } from '@excalidraw/excalidraw/data/transform';
import type { ExcalidrawElement, FileId } from '@excalidraw/excalidraw/element/types';
import type { AppState, BinaryFileData, BinaryFiles, DataURL, ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import type { BoardDoc, NotePaperLink } from '@paper-reader/core';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { liveSceneSignature, userFiles } from './board-files.js';

export const NOTE_DRAG_MIME = 'application/x-paper-reader-note-item';

export interface DraggedClipPayload {
  kind: 'clip';
  quote: string;
  paperLabel?: string;
  paperColor?: string;
  page?: number;
  section?: string;
}

export interface DraggedFigurePayload {
  kind: 'figure';
  imageUrl: string;
  artifactId?: string;
  caption?: string;
  paperLabel?: string;
  page?: number;
}

export interface DraggedPaperPayload {
  kind: 'paper';
  slug: string;
  label: string;
  color: string;
  title: string;
  venue?: string;
  published?: string;
}

export type NoteDragPayload = DraggedClipPayload | DraggedFigurePayload | DraggedPaperPayload;

export interface NoteBoardHandle {
  addClip: (clip: DraggedClipPayload, clientPt?: { x: number; y: number }) => void;
  addFigure: (fig: DraggedFigurePayload, clientPt?: { x: number; y: number }) => Promise<void>;
  addPaperTag: (paper: DraggedPaperPayload, clientPt?: { x: number; y: number }) => void;
  addSticky: (text?: string) => void;
  setPapers: (papers: NotePaperLink[]) => void;
}

interface NoteBoardProps {
  slug: string;
  title: string;
  initialPapers?: NotePaperLink[];
  initialBoard: BoardDoc | null;
  initialEtag: string | null;
  initialStoredArtifacts: string[];
  onSaveStatus?: (status: 'saved' | 'saving' | 'error', message?: string) => void;
  onHandle?: (handle: NoteBoardHandle | null) => void;
}

interface HoveredPaperTag {
  label: string;
  title: string;
  venue?: string;
  color: string;
  x: number;
  y: number;
}

type El = ExcalidrawElement;

function wrapText(text: string, maxChars = 34): string {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    if (!line) line = w;
    else if (line.length + 1 + w.length <= maxChars) line += ' ' + w;
    else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines.join('\n');
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read image'));
    reader.readAsDataURL(blob);
  });
}

async function measureImage(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth || 260, height: img.naturalHeight || 180 });
    img.onerror = () => resolve({ width: 260, height: 180 });
    img.src = dataUrl;
  });
}

export function NoteBoard({ slug, title, initialPapers, initialBoard, initialEtag, initialStoredArtifacts, onSaveStatus, onHandle }: NoteBoardProps) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [isEmpty, setIsEmpty] = useState(() => !initialBoard?.elements?.some((e) => !(e as { isDeleted?: boolean })?.isDeleted));
  const [hoveredTag, setHoveredTag] = useState<HoveredPaperTag | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const papersRef = useRef<NotePaperLink[]>(initialPapers ?? []);
  const etagRef = useRef<string | null>(initialEtag);
  const storedArtifactsRef = useRef<Set<string>>(new Set(initialStoredArtifacts));
  const lastSigRef = useRef<string>('');
  const saveTimerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const pendingSaveRef = useRef(false);

  const initial = useMemo(() => {
    const baseState = {
      ...(initialBoard?.appState ?? {}),
      viewBackgroundColor: 'transparent',
    };
    return {
      elements: (initialBoard?.elements as El[] | undefined) ?? [],
      appState: baseState as Partial<AppState>,
      files: (initialBoard?.files as BinaryFiles | undefined) ?? {},
      scrollToContent: !!(initialBoard?.elements && initialBoard.elements.length > 0),
    };
  }, [initialBoard]);

  const toScenePoint = useCallback(
    (clientPt?: { x: number; y: number }): { x: number; y: number } => {
      if (!api) return { x: 80, y: 100 };
      const st = api.getAppState();
      const rect = wrapRef.current?.getBoundingClientRect();
      const zoom = st.zoom?.value || 1;
      if (clientPt && rect) {
        return {
          x: (clientPt.x - rect.left) / zoom - st.scrollX,
          y: (clientPt.y - rect.top) / zoom - st.scrollY,
        };
      }
      const w = rect?.width ?? 440;
      const h = rect?.height ?? 560;
      const jitter = ((api.getSceneElements().length * 29) % 90) - 45;
      return {
        x: w / 2 / zoom - st.scrollX - 130 + jitter,
        y: h / 2 / zoom - st.scrollY - 60 + jitter,
      };
    },
    [api],
  );

  const addClip = useCallback(
    (clip: DraggedClipPayload, clientPt?: { x: number; y: number }) => {
      if (!api) return;
      const pt = toScenePoint(clientPt);
      const header = [clip.paperLabel ? `[${clip.paperLabel}]` : '', clip.page ? `p. ${clip.page}` : '', clip.section ?? '']
        .filter(Boolean)
        .join(' · ');
      const body = wrapText(`“${clip.quote.trim()}”`, 34);
      const fullText = header ? `${header}\n\n${body}` : body;
      const lineCount = fullText.split('\n').length;
      const width = 270;
      const height = Math.max(92, lineCount * 20 + 28);
      const skeleton: ExcalidrawElementSkeleton = {
        type: 'rectangle',
        x: pt.x,
        y: pt.y,
        width,
        height,
        backgroundColor: '#FFFFFF',
        fillStyle: 'solid',
        strokeColor: clip.paperColor ?? '#2F5BEA',
        strokeWidth: 1.5,
        roughness: 0,
        roundness: { type: 3 },
        label: {
          text: fullText,
          fontSize: 14,
          fontFamily: 2,
          textAlign: 'left',
          verticalAlign: 'top',
          strokeColor: '#1E2329',
        },
      };
      const els = convertToExcalidrawElements([skeleton]);
      api.updateScene({
        elements: [...api.getSceneElementsIncludingDeleted(), ...els],
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
      setIsEmpty(false);
    },
    [api, toScenePoint],
  );

  const addFigure = useCallback(
    async (fig: DraggedFigurePayload, clientPt?: { x: number; y: number }) => {
      if (!api || !fig.imageUrl) return;
      const pt = toScenePoint(clientPt);
      try {
        const res = await fetch(fig.imageUrl);
        if (!res.ok) return;
        const blob = await res.blob();
        const dataURL = (await blobToDataUrl(blob)) as DataURL;
        const dims = await measureImage(dataURL);
        const maxW = 280;
        const scale = dims.width > maxW ? maxW / dims.width : 1;
        const width = Math.round(dims.width * scale);
        const height = Math.round(dims.height * scale);
        const fileId = (fig.artifactId || `fig_${crypto.randomUUID().slice(0, 10)}`) as FileId;
        const fileData: BinaryFileData = {
          id: fileId,
          mimeType: (blob.type || 'image/png') as BinaryFileData['mimeType'],
          dataURL,
          created: Date.now(),
        };
        api.addFiles([fileData]);
        const skeletons: ExcalidrawElementSkeleton[] = [
          {
            type: 'image',
            x: pt.x,
            y: pt.y,
            width,
            height,
            fileId,
            status: 'saved',
          } as ExcalidrawElementSkeleton,
        ];
        const cap = [fig.paperLabel ? `[${fig.paperLabel}]` : '', fig.caption?.trim() ?? '', fig.page ? `p. ${fig.page}` : '']
          .filter(Boolean)
          .join(' · ');
        if (cap) {
          skeletons.push({
            type: 'text',
            x: pt.x,
            y: pt.y + height + 8,
            text: cap,
            fontSize: 13,
            fontFamily: 2,
            strokeColor: '#5B6370',
          });
        }
        const els = convertToExcalidrawElements(skeletons);
        api.updateScene({
          elements: [...api.getSceneElementsIncludingDeleted(), ...els],
          captureUpdate: CaptureUpdateAction.IMMEDIATELY,
        });
        setIsEmpty(false);
      } catch {
        // Ignore transient image load issues on drop
      }
    },
    [api, toScenePoint],
  );

  const addPaperTag = useCallback(
    (paper: DraggedPaperPayload, clientPt?: { x: number; y: number }) => {
      if (!api) return;
      const pt = toScenePoint(clientPt);
      const live = api.getSceneElements().filter((e) => !e.isDeleted);

      // If dropped directly over an existing board element, stamp a compact coloured [A] tag badge onto it
      const hit = [...live]
        .reverse()
        .find((e) => {
          const cd = (e.customData as { paperReader?: { kind?: string } } | undefined)?.paperReader;
          if (cd?.kind === 'paper-tag') return false;
          const x1 = Math.min(e.x, e.x + e.width);
          const x2 = Math.max(e.x, e.x + e.width);
          const y1 = Math.min(e.y, e.y + e.height);
          const y2 = Math.max(e.y, e.y + e.height);
          return pt.x >= x1 && pt.x <= x2 && pt.y >= y1 && pt.y <= y2;
        });

      let x = pt.x - 15;
      let y = pt.y - 12;
      if (hit) {
        // Count existing paper tags already snapped near this element's top edge so multiple tags sit side-by-side
        const x0 = Math.min(hit.x, hit.x + hit.width);
        const y0 = Math.min(hit.y, hit.y + hit.height);
        const existingNear = live.filter((e) => {
          const cd = (e.customData as { paperReader?: { kind?: string; targetId?: string } } | undefined)?.paperReader;
          return cd?.kind === 'paper-tag' && cd.targetId === hit.id;
        }).length;
        x = x0 + 6 + existingNear * 36;
        y = y0 - 14;
      }

      const skeleton: ExcalidrawElementSkeleton = {
        type: 'rectangle',
        x,
        y,
        width: 30,
        height: 24,
        backgroundColor: paper.color,
        fillStyle: 'solid',
        strokeColor: '#FFFFFF',
        strokeWidth: 1.5,
        roughness: 0,
        roundness: { type: 3 },
        label: {
          text: paper.label,
          fontSize: 13,
          fontFamily: 2,
          textAlign: 'center',
          verticalAlign: 'middle',
          strokeColor: '#FFFFFF',
        },
      };

      const els = convertToExcalidrawElements([skeleton]).map((e) => ({
        ...e,
        customData: {
          paperReader: {
            kind: 'paper-tag',
            paperSlug: paper.slug,
            paperLabel: paper.label,
            paperTitle: paper.title,
            paperColor: paper.color,
            ...(paper.venue ? { paperVenue: paper.venue } : paper.published ? { paperVenue: paper.published.slice(0, 4) } : {}),
            ...(hit ? { targetId: hit.id } : {}),
          },
        },
      })) as El[];

      api.updateScene({
        elements: [...api.getSceneElementsIncludingDeleted(), ...els],
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
      setIsEmpty(false);
    },
    [api, toScenePoint],
  );

  const addSticky = useCallback(
    (text = 'Sketch or jot an idea…') => {
      if (!api) return;
      const pt = toScenePoint();
      const skeleton: ExcalidrawElementSkeleton = {
        type: 'rectangle',
        x: pt.x,
        y: pt.y,
        width: 210,
        height: 110,
        backgroundColor: '#FFF3BF',
        fillStyle: 'solid',
        strokeColor: '#E6C65C',
        strokeWidth: 1,
        roughness: 0,
        label: {
          text: wrapText(text, 24),
          fontSize: 18,
          fontFamily: 1,
          textAlign: 'left',
          verticalAlign: 'top',
          strokeColor: '#1E1E1E',
        },
      };
      const els = convertToExcalidrawElements([skeleton]);
      api.updateScene({
        elements: [...api.getSceneElementsIncludingDeleted(), ...els],
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
      setIsEmpty(false);
    },
    [api, toScenePoint],
  );

  const setPapers = useCallback((papers: NotePaperLink[]) => {
    papersRef.current = papers;
  }, []);

  useEffect(() => {
    if (!onHandle) return;
    if (!api) {
      onHandle(null);
      return;
    }
    onHandle({ addClip, addFigure, addPaperTag, addSticky, setPapers });
    return () => onHandle(null);
  }, [api, onHandle, addClip, addFigure, addPaperTag, addSticky, setPapers]);

  const flushSave = useCallback(async () => {
    if (!api) return;
    if (savingRef.current) {
      pendingSaveRef.current = true;
      return;
    }
    savingRef.current = true;
    onSaveStatus?.('saving');
    try {
      const elements = api.getSceneElements();
      const appState = api.getAppState();
      const rawFiles = userFiles(api.getFiles());
      const files: BinaryFiles = {};
      for (const [id, file] of Object.entries(rawFiles)) {
        if (!storedArtifactsRef.current.has(id)) files[id] = file;
      }
      const json = serializeAsJSON(elements, appState, files, 'local');
      const res = await fetch(`/api/notes/${encodeURIComponent(slug)}/board`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'If-Match': etagRef.current ? `"${etagRef.current}"` : '"none"',
        },
        body: json,
      });
      if (res.status === 409) {
        // Reload ETag and retry once so local drawings win gracefully
        const latest = await fetch(`/api/notes/${encodeURIComponent(slug)}/board`);
        const nextTag = latest.headers.get('etag')?.replace(/^W\//, '').replace(/"/g, '') ?? null;
        etagRef.current = nextTag === 'none' ? null : nextTag;
        const retry = await fetch(`/api/notes/${encodeURIComponent(slug)}/board`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'If-Match': etagRef.current ? `"${etagRef.current}"` : '"none"',
          },
          body: json,
        });
        if (!retry.ok) throw new Error('Could not save board');
        const tag2 = retry.headers.get('etag')?.replace(/^W\//, '').replace(/"/g, '') ?? null;
        etagRef.current = tag2 === 'none' ? null : tag2;
      } else if (!res.ok) {
        throw new Error('Could not save board');
      } else {
        const tag = res.headers.get('etag')?.replace(/^W\//, '').replace(/"/g, '') ?? null;
        etagRef.current = tag === 'none' ? null : tag;
        const storedHeader = res.headers.get('x-board-artifacts') ?? '';
        for (const id of storedHeader.split(',').filter(Boolean)) storedArtifactsRef.current.add(id);
      }
      onSaveStatus?.('saved');
    } catch (err) {
      onSaveStatus?.('error', err instanceof Error ? err.message : 'Board save failed');
    } finally {
      savingRef.current = false;
      if (pendingSaveRef.current) {
        pendingSaveRef.current = false;
        void flushSave();
      }
    }
  }, [api, slug, onSaveStatus]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    };
  }, []);

  const onChange = useCallback(
    (elements: readonly El[], _appState: AppState, files: BinaryFiles) => {
      const hasLive = elements.some((e) => !e.isDeleted);
      setIsEmpty(!hasLive);
      const sig = liveSceneSignature(elements, files);
      if (!lastSigRef.current) {
        lastSigRef.current = sig;
        return;
      }
      if (sig === lastSigRef.current) return;
      lastSigRef.current = sig;
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        void flushSave();
      }, 700);
    },
    [flushSave],
  );

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (e.dataTransfer.types.includes(NOTE_DRAG_MIME)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (!dragOver) setDragOver(true);
    }
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    const raw = e.dataTransfer.getData(NOTE_DRAG_MIME);
    setDragOver(false);
    if (!raw) return;
    e.preventDefault();
    try {
      const payload = JSON.parse(raw) as NoteDragPayload;
      const pt = { x: e.clientX, y: e.clientY };
      if (payload.kind === 'clip') addClip(payload, pt);
      else if (payload.kind === 'figure') void addFigure(payload, pt);
      else if (payload.kind === 'paper') addPaperTag(payload, pt);
    } catch {
      // ignore invalid drag payload
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!api || e.buttons !== 0) {
      if (hoveredTag) setHoveredTag(null);
      return;
    }
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect) return;
    const st = api.getAppState();
    const zoom = st.zoom?.value || 1;
    const sx = (e.clientX - rect.left) / zoom - st.scrollX;
    const sy = (e.clientY - rect.top) / zoom - st.scrollY;
    const pad = 4 / zoom;

    const live = api.getSceneElements();
    let found: El | null = null;
    for (let i = live.length - 1; i >= 0; i--) {
      const el = live[i]!;
      if (el.isDeleted) continue;
      const cd = (el.customData as { paperReader?: { kind?: string } } | undefined)?.paperReader;
      if (cd?.kind !== 'paper-tag') continue;
      const x1 = Math.min(el.x, el.x + el.width) - pad;
      const x2 = Math.max(el.x, el.x + el.width) + pad;
      const y1 = Math.min(el.y, el.y + el.height) - pad;
      const y2 = Math.max(el.y, el.y + el.height) + pad;
      if (sx >= x1 && sx <= x2 && sy >= y1 && sy <= y2) {
        found = el;
        break;
      }
    }

    if (!found) {
      if (hoveredTag) setHoveredTag(null);
      return;
    }

    const pr = (
      found.customData as {
        paperReader?: { paperSlug?: string; paperLabel?: string; paperTitle?: string; paperVenue?: string; paperColor?: string };
      }
    ).paperReader!;
    const linked =
      papersRef.current.find((p) => (pr.paperSlug && p.slug === pr.paperSlug) || (pr.paperLabel && p.label === pr.paperLabel)) ?? null;
    const paperTitle = linked?.title || pr.paperTitle;
    if (!paperTitle) {
      if (hoveredTag) setHoveredTag(null);
      return;
    }
    const venue = linked?.venue || (linked?.published ? linked.published.slice(0, 4) : undefined) || pr.paperVenue;
    const label = linked?.label || pr.paperLabel || '?';
    const color = linked?.color || pr.paperColor || found.backgroundColor || '#2F5BEA';

    const cx = (Math.min(found.x, found.x + found.width) + Math.abs(found.width) / 2 + st.scrollX) * zoom;
    const topY = (Math.min(found.y, found.y + found.height) + st.scrollY) * zoom;
    const clampedX = Math.max(120, Math.min(rect.width - 120, cx));

    setHoveredTag((prev) =>
      prev && prev.label === label && prev.title === paperTitle && Math.abs(prev.x - clampedX) < 1 && Math.abs(prev.y - topY) < 1
        ? prev
        : { label, title: paperTitle, ...(venue ? { venue } : {}), color, x: clampedX, y: topY },
    );
  };

  return (
    <div
      ref={wrapRef}
      className={`note-board-shell${dragOver ? ' drag-over' : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onPointerMove={handlePointerMove}
      onPointerDown={() => hoveredTag && setHoveredTag(null)}
      onPointerLeave={() => hoveredTag && setHoveredTag(null)}
    >
      <Excalidraw
        excalidrawAPI={setApi}
        initialData={initial}
        onChange={onChange}
        name={title}
        UIOptions={{
          canvasActions: {
            loadScene: false,
            saveToActiveFile: false,
            changeViewBackgroundColor: false,
            toggleTheme: false,
            export: { saveFileToDisk: true },
          },
        }}
      />
      {hoveredTag && (
        <div
          className="note-board-tag-tooltip"
          role="tooltip"
          style={{ left: `${hoveredTag.x}px`, top: `${Math.max(54, hoveredTag.y - 10)}px` }}
        >
          <span className="note-board-tag-tooltip-badge" style={{ background: hoveredTag.color }}>
            {hoveredTag.label}
          </span>
          <span className="note-board-tag-tooltip-body">
            <span className="note-board-tag-tooltip-title">{hoveredTag.title}</span>
            {hoveredTag.venue && <span className="note-board-tag-tooltip-venue">{hoveredTag.venue}</span>}
          </span>
        </div>
      )}
      {dragOver && <div className="note-board-drop-banner">Drop onto board</div>}
      <div className="note-board-hint" aria-hidden={!isEmpty}>
        Drag a paper, quote, or figure onto the board
      </div>
    </div>
  );
}
