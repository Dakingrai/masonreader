/*
 * Horizontal margin trimming for PDF pages on the board.
 *
 * Academic PDFs (LaTeX preprints, conference templates, etc.) carry wide left/right white margins
 * (~1-1.5 in on each side) and often vertical margin stamps (e.g. arXiv IDs, "Under review" banners,
 * journal notices). We ignore vertical text and detached margin stamps when measuring horizontal
 * content bounds and trim excess white padding down to KEEP_MARGIN scene units, while keeping
 * existing boards aligned in scene coordinates so drawings and highlights never shift.
 */

/** White margin (in scene units, ~1/4 inch at 100% zoom) kept on the left and right of page content. */
export const KEEP_MARGIN = 24;
/** Minimum padding kept beside horizontal content if trimming slightly past a vertical margin stamp. */
const MIN_STAMP_CLEARANCE = 12;
/** RGB channel threshold below which a pixel counts as non-white content (catches light figure frames). */
export const INK_THRESHOLD = 250;
/** Minimum total horizontal trim (left + right) worth applying, in scene units. */
const MIN_TOTAL_TRIM = 24;
/** Safety floor: never trim a page narrower than this fraction of its uncropped width. */
const MIN_KEPT_FRACTION = 0.4;

export interface VerticalSpan {
  /** Leftmost x of a vertical text item, in uncropped scene units. */
  left: number;
  /** Rightmost x of a vertical text item, in uncropped scene units. */
  right: number;
}

export interface HorizontalBounds {
  /** Leftmost ink x in uncropped scene units (after masking out vertical text items). */
  left: number;
  /** Rightmost ink x in uncropped scene units (after masking out vertical text items). */
  right: number;
  /**
   * If a narrow strip near the far-left edge (e.g. a vectorized or annotation arXiv stamp) is
   * separated from the body by a clean white band, `leftStampEnd` is where that strip ends and
   * `leftAfterStamp` is where the main body starts; otherwise both are null.
   */
  leftStampEnd: number | null;
  leftAfterStamp: number | null;
  /** Symmetric fallback for a detached narrow strip near the far-right edge; otherwise null. */
  rightStampStart: number | null;
  rightBeforeStamp: number | null;
  /** Leftmost/rightmost horizontal text on this page (when available), used to distinguish margin stamps from horizontal line numbers. */
  minHorizTextX?: number | null;
  maxHorizTextX?: number | null;
  /** Horizontal extents of vertical text items masked out during detection (in uncropped scene units). */
  verticalSpans?: VerticalSpan[];
}

export interface PageCrop {
  left: number;
  right: number;
  fullWidth: number;
}

/**
 * Scans an RGBA image buffer (rendered at `scale` pixels per scene unit) and finds the horizontal
 * content extent in scene units.
 */
export function scanHorizontalBounds(rgba: Uint8ClampedArray, w: number, h: number, scale: number): HorizontalBounds | null {
  if (w <= 0 || h <= 0 || scale <= 0) return null;
  const hasInk = new Uint8Array(w);
  let minCol = -1;
  let maxCol = -1;
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      const i = (y * w + x) * 4;
      if (rgba[i]! < INK_THRESHOLD || rgba[i + 1]! < INK_THRESHOLD || rgba[i + 2]! < INK_THRESHOLD) {
        hasInk[x] = 1;
        if (minCol === -1) minCol = x;
        maxCol = x;
        break;
      }
    }
  }
  if (minCol === -1) return null;

  const minGap = Math.max(4, Math.floor(w * 0.04));

  let leftStampEnd: number | null = null;
  let leftAfterStamp: number | null = null;
  if (minCol < Math.floor(w * 0.12)) {
    const stampMaxEnd = Math.ceil(w * 0.16);
    let bestGap = 0;
    let x = minCol;
    while (x <= stampMaxEnd && x < w) {
      while (x <= stampMaxEnd && x < w && hasInk[x]) x++;
      if (x > stampMaxEnd || x >= w) break;
      const gapStart = x;
      while (x < w && !hasInk[x]) x++;
      const gapEnd = x;
      if (gapEnd < w && gapEnd - gapStart >= minGap && gapEnd - gapStart > bestGap) {
        bestGap = gapEnd - gapStart;
        leftStampEnd = Math.ceil(gapStart / scale);
        leftAfterStamp = Math.floor(gapEnd / scale);
      }
    }
  }

  let rightStampStart: number | null = null;
  let rightBeforeStamp: number | null = null;
  if (maxCol > Math.ceil(w * 0.88)) {
    const stampMinStart = Math.floor(w * 0.84);
    let bestGap = 0;
    let x = maxCol;
    while (x >= stampMinStart && x >= 0) {
      while (x >= stampMinStart && x >= 0 && hasInk[x]) x--;
      if (x < stampMinStart || x < 0) break;
      const gapEnd = x + 1;
      while (x >= 0 && !hasInk[x]) x--;
      const gapStart = x + 1;
      if (gapStart > 0 && gapEnd - gapStart >= minGap && gapEnd - gapStart > bestGap) {
        bestGap = gapEnd - gapStart;
        rightStampStart = Math.floor(gapEnd / scale);
        rightBeforeStamp = Math.ceil(gapStart / scale);
      }
    }
  }

  return {
    left: Math.floor(minCol / scale),
    right: Math.ceil((maxCol + 1) / scale),
    leftStampEnd,
    leftAfterStamp,
    rightStampStart,
    rightBeforeStamp,
  };
}

/** Computes a uniform safe horizontal trim for a group of pages sharing `fullWidth`. */
export function computeHorizontalTrim(
  samples: readonly { page: number; bounds: HorizontalBounds | null }[],
  fullWidth: number,
  keepMargin = KEEP_MARGIN,
): { trimLeft: number; trimRight: number } {
  const valid = samples.filter((s): s is { page: number; bounds: HorizontalBounds } => s.bounds !== null);
  if (!valid.length || fullWidth <= 0) return { trimLeft: 0, trimRight: 0 };

  const otherLefts = valid.filter((s) => s.page !== 1).map((s) => s.bounds.left);
  const otherRights = valid.filter((s) => s.page !== 1).map((s) => s.bounds.right);
  const otherMinLeft = otherLefts.length ? Math.min(...otherLefts) : null;
  const otherMaxRight = otherRights.length ? Math.max(...otherRights) : null;

  let minLeft = Infinity;
  let maxRight = 0;
  const ignoredLeftStampEnds: number[] = [];
  const ignoredRightStampStarts: number[] = [];

  for (const s of valid) {
    const b = s.bounds;
    const noHorizTextInLeftStrip =
      b.leftAfterStamp !== null && b.minHorizTextX !== undefined && b.minHorizTextX !== null && b.minHorizTextX >= b.leftAfterStamp - 8;
    const page1OnlyLeftStrip =
      s.page === 1 && b.leftAfterStamp !== null && b.leftStampEnd !== null && otherMinLeft !== null && otherMinLeft >= b.leftStampEnd + 16;
    const useAfterStamp = noHorizTextInLeftStrip || page1OnlyLeftStrip;

    const noHorizTextInRightStrip =
      b.rightBeforeStamp !== null && b.maxHorizTextX !== undefined && b.maxHorizTextX !== null && b.maxHorizTextX <= b.rightBeforeStamp + 8;
    const page1OnlyRightStrip =
      s.page === 1 && b.rightBeforeStamp !== null && b.rightStampStart !== null && otherMaxRight !== null && otherMaxRight <= b.rightStampStart - 16;
    const useBeforeStamp = noHorizTextInRightStrip || page1OnlyRightStrip;

    if (useAfterStamp && b.leftStampEnd !== null) ignoredLeftStampEnds.push(b.leftStampEnd);
    if (useBeforeStamp && b.rightStampStart !== null) ignoredRightStampStarts.push(b.rightStampStart);

    const left = useAfterStamp ? b.leftAfterStamp! : b.left;
    const right = useBeforeStamp ? b.rightBeforeStamp! : b.right;
    if (left < minLeft) minLeft = left;
    if (right > maxRight) maxRight = right;
  }

  let trimLeft = Math.max(0, Math.floor(minLeft - keepMargin));
  let trimRight = Math.max(0, Math.floor(fullWidth - maxRight - keepMargin));

  // If a vertical margin stamp (text or vectorized) sits partly inside the kept margin (e.g. a
  // tight-margin paper with a vertical arXiv ID), push the trim just past it instead of slicing it.
  const maxSafeLeft = Math.max(0, Math.floor(minLeft - MIN_STAMP_CLEARANCE));
  const maxSafeRight = Math.max(0, Math.floor(fullWidth - maxRight - MIN_STAMP_CLEARANCE));
  for (const stampEnd of ignoredLeftStampEnds) {
    if (stampEnd <= minLeft - MIN_STAMP_CLEARANCE) {
      trimLeft = Math.max(trimLeft, Math.min(maxSafeLeft, Math.ceil(stampEnd) + 2));
    }
  }
  for (const stampStart of ignoredRightStampStarts) {
    if (stampStart >= maxRight + MIN_STAMP_CLEARANCE) {
      trimRight = Math.max(trimRight, Math.min(maxSafeRight, Math.ceil(fullWidth - stampStart) + 2));
    }
  }
  for (const s of valid) {
    for (const v of s.bounds.verticalSpans ?? []) {
      if (v.left < minLeft - keepMargin && v.right <= minLeft - MIN_STAMP_CLEARANCE) {
        trimLeft = Math.max(trimLeft, Math.min(maxSafeLeft, Math.ceil(v.right) + 2));
      }
      if (v.right > maxRight + keepMargin && v.left >= maxRight + MIN_STAMP_CLEARANCE) {
        trimRight = Math.max(trimRight, Math.min(maxSafeRight, Math.ceil(fullWidth - v.left) + 2));
      }
    }
  }

  if (trimLeft + trimRight < MIN_TOTAL_TRIM) return { trimLeft: 0, trimRight: 0 };
  if (fullWidth - trimLeft - trimRight < fullWidth * MIN_KEPT_FRACTION) return { trimLeft: 0, trimRight: 0 };
  return { trimLeft, trimRight };
}

/** Picks up to `maxSamples` representative page numbers (always including the first 4 and last 2). */
export function selectSamplePages(pages: readonly number[], maxSamples = 16): number[] {
  if (pages.length <= maxSamples) return [...pages];
  const indices = new Set<number>();
  const n = pages.length;
  for (let i = 0; i < Math.min(4, n); i++) indices.add(i);
  for (let i = Math.max(0, n - 2); i < n; i++) indices.add(i);
  const remaining = maxSamples - indices.size;
  if (remaining > 0 && n > 6) {
    const start = 4;
    const end = n - 2;
    for (let k = 0; k < remaining; k++) {
      const idx = start + Math.floor(((k + 0.5) * (end - start)) / remaining);
      indices.add(idx);
    }
  }
  return [...indices].sort((a, b) => a - b).map((i) => pages[i]!);
}

/**
 * Re-aligns an existing board page element's `x` and `width` when its horizontal margin crop
 * changes (e.g. upgrading a saved uncropped board), keeping page content at the exact same scene
 * coordinates so highlights, arrows, and drawings stay over the same words.
 * Returns null if the element already matches `size`.
 */
export function computeSyncedPageBox(
  el: { x: number; width: number },
  prevCrop: PageCrop | undefined,
  size: { width: number; trimLeft: number; trimRight: number; fullWidth: number },
): { x: number; width: number; crop?: PageCrop } | null {
  const prevLeft = prevCrop?.left ?? 0;
  const prevRight = prevCrop?.right ?? 0;
  const prevFullWidth = prevCrop?.fullWidth ?? size.fullWidth;
  if (prevLeft === size.trimLeft && prevRight === size.trimRight && prevFullWidth === size.fullWidth) return null;

  const prevWidth = prevFullWidth - prevLeft - prevRight;
  const scaleX = prevWidth > 0 ? el.width / prevWidth : 1;
  const fullX = el.x - prevLeft * scaleX;
  const x = Math.round((fullX + size.trimLeft * scaleX) * 100) / 100;
  const width = Math.round(size.width * scaleX * 100) / 100;
  const crop = size.trimLeft || size.trimRight ? { left: size.trimLeft, right: size.trimRight, fullWidth: size.fullWidth } : undefined;
  return crop ? { x, width, crop } : { x, width };
}
