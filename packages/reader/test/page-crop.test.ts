import { describe, expect, it } from 'vitest';
import { computeHorizontalTrim, computeSyncedPageBox, KEEP_MARGIN, scanHorizontalBounds, selectSamplePages, type HorizontalBounds } from '../src/board/page-crop.js';

/** Creates an all-white RGBA buffer and paints a list of rectangles with the given RGB color. */
function makeBuffer(w: number, h: number, rects: { x1: number; x2: number; y1: number; y2: number; rgb?: [number, number, number] }[]): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  buf.fill(255);
  for (const r of rects) {
    const [cr, cg, cb] = r.rgb ?? [20, 20, 20];
    for (let y = Math.max(0, r.y1); y < Math.min(h, r.y2); y++) {
      for (let x = Math.max(0, r.x1); x < Math.min(w, r.x2); x++) {
        const i = (y * w + x) * 4;
        buf[i] = cr;
        buf[i + 1] = cg;
        buf[i + 2] = cb;
      }
    }
  }
  return buf;
}

const hb = (partial: Partial<HorizontalBounds> & { left: number; right: number }): HorizontalBounds => ({
  leftStampEnd: null,
  leftAfterStamp: null,
  rightStampStart: null,
  rightBeforeStamp: null,
  ...partial,
});

describe('page-crop horizontal margin detection', () => {
  it('detects left/right bounds including light figure backgrounds', () => {
    // 816 x 1056 page at scale 0.25 => 204 x 264
    const buf = makeBuffer(204, 264, [
      { x1: 36, x2: 168, y1: 40, y2: 120, rgb: [248, 247, 244] }, // light figure frame
      { x1: 40, x2: 164, y1: 140, y2: 220 }, // body text
    ]);
    const b = scanHorizontalBounds(buf, 204, 264, 0.25);
    expect(b).toEqual(hb({ left: 144, right: 672 }));
  });

  it('returns null for a completely blank page', () => {
    const buf = makeBuffer(204, 264, []);
    expect(scanHorizontalBounds(buf, 204, 264, 0.25)).toBeNull();
  });

  it('detects detached far-left and far-right vertical margin stamps separated by white bands', () => {
    // Left stamp at cols 4..8 (~16..32px), right stamp at cols 196..200 (~784..800px), body 36..168
    const buf = makeBuffer(204, 264, [
      { x1: 4, x2: 8, y1: 30, y2: 200, rgb: [140, 140, 140] },
      { x1: 36, x2: 168, y1: 20, y2: 240 },
      { x1: 196, x2: 200, y1: 30, y2: 200, rgb: [140, 140, 140] },
    ]);
    const b = scanHorizontalBounds(buf, 204, 264, 0.25);
    expect(b).toEqual({
      left: 16,
      right: 800,
      leftStampEnd: 32,
      leftAfterStamp: 144,
      rightStampStart: 784,
      rightBeforeStamp: 672,
    });
  });

  it('handles a two-line vertical stamp with a tiny internal gap', () => {
    // Two vertical columns of ink (4..6 and 8..11) separated by 2px, then big white band 11..36
    const buf = makeBuffer(204, 264, [
      { x1: 4, x2: 6, y1: 30, y2: 200, rgb: [140, 140, 140] },
      { x1: 8, x2: 11, y1: 30, y2: 200, rgb: [140, 140, 140] },
      { x1: 36, x2: 168, y1: 20, y2: 240 },
    ]);
    const b = scanHorizontalBounds(buf, 204, 264, 0.25);
    expect(b?.leftStampEnd).toBe(44);
    expect(b?.leftAfterStamp).toBe(144);
  });

  it('does not flag a continuous wide figure near the left edge as a stamp', () => {
    const buf = makeBuffer(204, 264, [{ x1: 10, x2: 194, y1: 40, y2: 160 }]);
    const b = scanHorizontalBounds(buf, 204, 264, 0.25);
    expect(b?.leftAfterStamp).toBeNull();
    expect(b?.rightBeforeStamp).toBeNull();
  });
});

describe('computeHorizontalTrim', () => {
  it('trims wide ICLR-style margins down to KEEP_MARGIN on both sides', () => {
    const trim = computeHorizontalTrim(
      [
        { page: 1, bounds: hb({ left: 144, right: 672 }) },
        { page: 2, bounds: hb({ left: 144, right: 672 }) },
      ],
      816,
    );
    expect(trim).toEqual({ trimLeft: 144 - KEEP_MARGIN, trimRight: 144 - KEEP_MARGIN });
  });

  it('crops out a page-1 arXiv stamp even when another page has a wider figure than page 1 text', () => {
    // Page 1 has arXiv stamp at 24..48 and body text at 144; Page 5 has a wide figure starting at 120.
    const trim = computeHorizontalTrim(
      [
        { page: 1, bounds: hb({ left: 24, right: 672, leftStampEnd: 48, leftAfterStamp: 144 }) },
        { page: 2, bounds: hb({ left: 144, right: 672 }) },
        { page: 5, bounds: hb({ left: 120, right: 696 }) },
      ],
      816,
    );
    expect(trim).toEqual({ trimLeft: 120 - KEEP_MARGIN, trimRight: 120 - KEEP_MARGIN });
  });

  it('crops out a vectorized vertical stamp on every page when there is no horizontal text in that strip', () => {
    const trim = computeHorizontalTrim(
      [
        { page: 1, bounds: hb({ left: 24, right: 672, leftStampEnd: 48, leftAfterStamp: 144, minHorizTextX: 144, maxHorizTextX: 672 }) },
        { page: 2, bounds: hb({ left: 24, right: 672, leftStampEnd: 48, leftAfterStamp: 144, minHorizTextX: 144, maxHorizTextX: 672 }) },
      ],
      816,
    );
    expect(trim).toEqual({ trimLeft: 144 - KEEP_MARGIN, trimRight: 144 - KEEP_MARGIN });
  });

  it('pushes trim cleanly past a masked vertical margin stamp instead of slicing it in half', () => {
    // Tight-margin paper: body starts at 56px, vertical arXiv stamp at 18..36px.
    const trim = computeHorizontalTrim(
      [
        {
          page: 1,
          bounds: hb({
            left: 56,
            right: 760,
            verticalSpans: [{ left: 18, right: 36 }],
          }),
        },
        { page: 2, bounds: hb({ left: 56, right: 760 }) },
      ],
      816,
    );
    expect(trim).toEqual({ trimLeft: 38, trimRight: 56 - KEEP_MARGIN });
  });

  it('also crops cleanly past a vertical stamp on the right margin', () => {
    const trim = computeHorizontalTrim(
      [
        {
          page: 1,
          bounds: hb({
            left: 56,
            right: 760,
            verticalSpans: [{ left: 780, right: 798 }],
          }),
        },
      ],
      816,
    );
    expect(trim).toEqual({ trimLeft: 56 - KEEP_MARGIN, trimRight: 816 - 780 + 2 });
  });

  it('keeps a vertical figure y-axis label that sits close beside horizontal content', () => {
    const trim = computeHorizontalTrim(
      [
        {
          page: 2,
          bounds: hb({
            left: 144,
            right: 672,
            verticalSpans: [{ left: 128, right: 138 }],
          }),
        },
      ],
      816,
    );
    expect(trim).toEqual({ trimLeft: 144 - KEEP_MARGIN, trimRight: 144 - KEEP_MARGIN });
  });

  it('preserves horizontal line numbers when they appear on all pages', () => {
    const trim = computeHorizontalTrim(
      [
        { page: 1, bounds: hb({ left: 56, right: 672, leftStampEnd: 72, leftAfterStamp: 144, minHorizTextX: 56 }) },
        { page: 2, bounds: hb({ left: 56, right: 672, leftStampEnd: 72, leftAfterStamp: 144, minHorizTextX: 56 }) },
      ],
      816,
    );
    expect(trim).toEqual({ trimLeft: 56 - KEEP_MARGIN, trimRight: 144 - KEEP_MARGIN });
  });

  it('never clips a wider table or figure on an interior page', () => {
    const trim = computeHorizontalTrim(
      [
        { page: 1, bounds: hb({ left: 144, right: 672 }) },
        { page: 4, bounds: hb({ left: 80, right: 736 }) },
      ],
      816,
    );
    expect(trim).toEqual({ trimLeft: 80 - KEEP_MARGIN, trimRight: 80 - KEEP_MARGIN });
  });

  it('skips negligible trims and over-cropped sparse pages', () => {
    expect(computeHorizontalTrim([{ page: 1, bounds: hb({ left: 30, right: 786 }) }], 816)).toEqual({
      trimLeft: 0,
      trimRight: 0,
    });
    expect(computeHorizontalTrim([{ page: 1, bounds: hb({ left: 360, right: 456 }) }], 816)).toEqual({
      trimLeft: 0,
      trimRight: 0,
    });
  });
});

describe('selectSamplePages', () => {
  it('returns all pages when count is within limit', () => {
    expect(selectSamplePages([1, 2, 3, 4, 5], 16)).toEqual([1, 2, 3, 4, 5]);
  });

  it('samples 16 sorted unique pages including first 4 and last 2 for long PDFs', () => {
    const pages = Array.from({ length: 40 }, (_, i) => i + 1);
    const out = selectSamplePages(pages, 16);
    expect(out.length).toBe(16);
    expect(new Set(out).size).toBe(16);
    expect(out.slice(0, 4)).toEqual([1, 2, 3, 4]);
    expect(out.slice(-2)).toEqual([39, 40]);
    expect([...out].sort((a, b) => a - b)).toEqual(out);
  });
});

describe('computeSyncedPageBox', () => {
  it('shifts x by +trimLeft and narrows width when upgrading an uncropped saved board', () => {
    const res = computeSyncedPageBox({ x: 0, width: 816 }, undefined, { width: 576, trimLeft: 120, trimRight: 120, fullWidth: 816 });
    expect(res).toEqual({ x: 120, width: 576, crop: { left: 120, right: 120, fullWidth: 816 } });
  });

  it('returns null when the page element already matches the crop', () => {
    const res = computeSyncedPageBox(
      { x: 120, width: 576 },
      { left: 120, right: 120, fullWidth: 816 },
      { width: 576, trimLeft: 120, trimRight: 120, fullWidth: 816 },
    );
    expect(res).toBeNull();
  });

  it('reverts cleanly to the original uncropped box if trim becomes zero', () => {
    const res = computeSyncedPageBox(
      { x: 120, width: 576 },
      { left: 120, right: 120, fullWidth: 816 },
      { width: 816, trimLeft: 0, trimRight: 0, fullWidth: 816 },
    );
    expect(res).toEqual({ x: 0, width: 816 });
  });
});
