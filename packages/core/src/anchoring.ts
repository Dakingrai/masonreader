/*
 * Finding a highlight again.
 *
 * describeQuote() turns a selection in a page's text into a TextQuoteSelector; resolveQuote() finds it
 * again in (possibly different) page text. Resolution tries, in order:
 *   1. the exact quote, choosing between repeats by how well the prefix and suffix match and by
 *      closeness to a hint position;
 *   2. the same with whitespace collapsed, since PDF text extraction is inconsistent about spaces
 *      and line breaks;
 *   3. the quote's first and last few words with roughly the right distance between them, which
 *      survives small edits in the middle (a fixed typo in a new arXiv version).
 * It returns null rather than guess when none of these work; the caller then falls back to the
 * stored page rectangles.
 */
import type { TextQuoteSelector } from './types.js';

export const QUOTE_CONTEXT = 32;

export interface Span {
  start: number;
  end: number;
}

export interface Resolved extends Span {
  /** How the quote was found: 'exact' | 'normalized' | 'ends' */
  method: 'exact' | 'normalized' | 'ends';
}

export function describeQuote(text: string, start: number, end: number, context = QUOTE_CONTEXT): TextQuoteSelector {
  if (start < 0 || end > text.length || start >= end) {
    throw new RangeError(`describeQuote: bad span ${start}..${end} for text of length ${text.length}`);
  }
  return {
    type: 'TextQuoteSelector',
    exact: text.slice(start, end),
    prefix: text.slice(Math.max(0, start - context), start),
    suffix: text.slice(end, end + context),
  };
}

/** Collapses whitespace runs to one space and drops zero-width characters, keeping a map back to the original. */
export function normalize(text: string): { norm: string; map: number[] } {
  let norm = '';
  const map: number[] = [];
  let lastWasSpace = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '​' || ch === '­' || ch === '﻿') continue;
    if (/\s/.test(ch)) {
      if (lastWasSpace) continue;
      norm += ' ';
      map.push(i);
      lastWasSpace = true;
    } else {
      norm += ch;
      map.push(i);
      lastWasSpace = false;
    }
  }
  map.push(text.length);
  return { norm, map };
}

function allIndexes(hay: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  let i = hay.indexOf(needle);
  while (i !== -1) {
    out.push(i);
    i = hay.indexOf(needle, i + 1);
  }
  return out;
}

/** Length of the common ending of a and b. */
function commonSuffix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

/** Length of the common beginning of a and b. */
function commonPrefix(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

function pickBest(hay: string, starts: number[], len: number, sel: { prefix: string; suffix: string }, hint?: number): number {
  let best = starts[0]!;
  let bestScore = -Infinity;
  for (const s of starts) {
    const before = hay.slice(Math.max(0, s - sel.prefix.length), s);
    const after = hay.slice(s + len, s + len + sel.suffix.length);
    let score = commonSuffix(before, sel.prefix) + commonPrefix(after, sel.suffix);
    // closeness to the hint breaks ties, worth at most a few characters of context
    if (hint !== undefined) score += 4 / (1 + Math.abs(s - hint) / 100);
    if (score > bestScore) {
      bestScore = score;
      best = s;
    }
  }
  return best;
}

export function resolveQuote(text: string, sel: TextQuoteSelector, hint?: number): Resolved | null {
  if (!sel.exact) return null;

  // 1. exact
  const exact = allIndexes(text, sel.exact);
  if (exact.length) {
    const s = pickBest(text, exact, sel.exact.length, sel, hint);
    return { start: s, end: s + sel.exact.length, method: 'exact' };
  }

  // 2. whitespace-normalized
  const { norm, map } = normalize(text);
  const nExact = normalize(sel.exact).norm.trim();
  const nSel = { prefix: normalize(sel.prefix).norm, suffix: normalize(sel.suffix).norm };
  const nHint = hint === undefined ? undefined : map.findIndex((orig) => orig >= hint);
  if (nExact) {
    const hits = allIndexes(norm, nExact);
    if (hits.length) {
      const s = pickBest(norm, hits, nExact.length, nSel, nHint === -1 ? undefined : nHint);
      return { start: map[s]!, end: map[s + nExact.length - 1]! + 1, method: 'normalized' };
    }
  }

  // 3. first and last words, about the right distance apart
  const words = nExact.split(' ');
  if (words.length >= 6) {
    const head = words.slice(0, 3).join(' ');
    const tail = words.slice(-3).join(' ');
    const want = nExact.length;
    let best: { s: number; e: number; err: number } | null = null;
    for (const hs of allIndexes(norm, head)) {
      for (const ts of allIndexes(norm, tail)) {
        const e = ts + tail.length;
        if (e <= hs) continue;
        const err = Math.abs(e - hs - want);
        if (err <= Math.max(8, want * 0.2) && (!best || err < best.err)) best = { s: hs, e, err };
      }
    }
    if (best) return { start: map[best.s]!, end: map[best.e - 1]! + 1, method: 'ends' };
  }

  return null;
}
