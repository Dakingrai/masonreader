/*
 * Helpers for tracking and preserving user-added media files (images pasted, dropped, or inserted
 * onto the board) across saves, reloads, and conflict merges.
 *
 * Page pictures use ids starting with "page:" (BOARD_PAGE_FILE_PREFIX) and are re-rendered from
 * the PDF on open, so they are excluded from board.excalidraw; every other file must be preserved.
 */
import { BOARD_PAGE_FILE_PREFIX } from '@paper-reader/core';

export interface BoardElementLike {
  id: string;
  type: string;
  version: number;
  versionNonce?: number;
  isDeleted?: boolean;
  fileId?: string | null;
}

export interface BoardFileLike {
  id: string;
  dataURL: string;
  mimeType: string;
  created: number;
  lastRetrieved?: number;
}

/** Keeps only user-added files (excludes rendered PDF page pictures). */
export function userFiles<T extends Record<string, BoardFileLike>>(files: T | null | undefined): Record<string, T[string]> {
  if (!files) return {};
  const out: Record<string, T[string]> = {};
  for (const [id, file] of Object.entries(files)) {
    if (!id.startsWith(BOARD_PAGE_FILE_PREFIX) && file) out[id] = file as T[string];
  }
  return out;
}

/**
 * Merges known, local, and remote user files so neither an initialization race nor a 409 conflict
 * recovery can ever drop a user image. Page pictures are excluded.
 */
export function mergeBoardFiles<T extends Record<string, BoardFileLike>>(
  ...sources: Array<T | null | undefined>
): Record<string, T[string]> {
  const out: Record<string, T[string]> = {};
  for (const src of sources) {
    if (!src) continue;
    for (const [id, file] of Object.entries(src)) {
      if (!id.startsWith(BOARD_PAGE_FILE_PREFIX) && file) out[id] = file as T[string];
    }
  }
  return out;
}

/**
 * Computes a stable signature of the live (non-deleted) board elements and the user image files
 * actually available for them.
 *
 * Using only non-deleted elements ensures that onChange (which receives deleted elements too) agrees
 * with save() (which serialises non-deleted elements), preventing spurious save loops after deletes.
 * Including referenced user file IDs guarantees a save runs as soon as an inserted image's binary
 * data finishes loading into Excalidraw's file map.
 */
export function liveSceneSignature(elements: readonly BoardElementLike[], files: Record<string, unknown>): string {
  let count = 0;
  let versionSum = 0;
  let nonceXor = 0;
  const fileIds = new Set<string>();
  for (const el of elements) {
    if (el.isDeleted) continue;
    count++;
    versionSum += el.version;
    nonceXor = (nonceXor ^ (el.versionNonce ?? 0)) | 0;
    if (el.type === 'image' && el.fileId && !el.fileId.startsWith(BOARD_PAGE_FILE_PREFIX) && files[el.fileId]) {
      fileIds.add(el.fileId);
    }
  }
  return `${count}:${versionSum}:${nonceXor}|${[...fileIds].sort().join(',')}`;
}
