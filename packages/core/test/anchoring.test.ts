import { describe, expect, it } from 'vitest';
import { describeQuote, normalize, resolveQuote } from '../src/anchoring.js';

const page =
  'We patch the residual stream at each layer rather than individual head outputs, because ' +
  'head-level patching underestimates effects that are spread across several heads. Section 4 ' +
  'returns to head-level analysis. We patch the residual stream again in Section 5.';

function spanOf(text: string, needle: string, from = 0) {
  const start = text.indexOf(needle, from);
  if (start < 0) throw new Error('needle not found');
  return { start, end: start + needle.length };
}

describe('describeQuote', () => {
  it('keeps exact text with bounded context', () => {
    const { start, end } = spanOf(page, 'head-level patching underestimates');
    const q = describeQuote(page, start, end);
    expect(q.exact).toBe('head-level patching underestimates');
    expect(q.prefix.length).toBeLessThanOrEqual(32);
    expect(page.slice(start - q.prefix.length, start)).toBe(q.prefix);
    expect(page.slice(end, end + q.suffix.length)).toBe(q.suffix);
  });

  it('rejects empty and out-of-range spans', () => {
    expect(() => describeQuote(page, 5, 5)).toThrow(RangeError);
    expect(() => describeQuote(page, -1, 3)).toThrow(RangeError);
    expect(() => describeQuote(page, 0, page.length + 1)).toThrow(RangeError);
  });
});

describe('resolveQuote', () => {
  it('finds an exact quote', () => {
    const { start, end } = spanOf(page, 'spread across several heads');
    const r = resolveQuote(page, describeQuote(page, start, end));
    expect(r).toEqual({ start, end, method: 'exact' });
  });

  it('picks the right repeat using prefix and suffix', () => {
    const second = spanOf(page, 'We patch the residual stream', 10);
    const sel = describeQuote(page, second.start, second.end);
    const r = resolveQuote(page, sel);
    expect(r?.start).toBe(second.start);
    const first = spanOf(page, 'We patch the residual stream');
    expect(resolveQuote(page, describeQuote(page, first.start, first.end))?.start).toBe(first.start);
  });

  it('uses the hint when context does not decide', () => {
    const text = 'abc xyz abc xyz abc';
    const sel = { type: 'TextQuoteSelector' as const, exact: 'abc', prefix: '', suffix: '' };
    expect(resolveQuote(text, sel, 8)?.start).toBe(8);
    expect(resolveQuote(text, sel, 16)?.start).toBe(16);
  });

  it('survives different whitespace and line breaks', () => {
    const { start, end } = spanOf(page, 'underestimates effects that are spread');
    const sel = describeQuote(page, start, end);
    const reflowed = page.replace('effects that', 'effects\n  that').replace('are spread', 'are   spread');
    const r = resolveQuote(reflowed, sel);
    expect(r?.method).toBe('normalized');
    expect(normalize(reflowed.slice(r!.start, r!.end)).norm).toBe('underestimates effects that are spread');
  });

  it('survives a small edit in the middle of a long quote', () => {
    const quote = 'head-level patching underestimates effects that are spread across several heads';
    const { start, end } = spanOf(page, quote);
    const sel = describeQuote(page, start, end);
    const edited = page.replace('effects that are spread', 'effects which are spread');
    const r = resolveQuote(edited, sel);
    expect(r?.method).toBe('ends');
    expect(edited.slice(r!.start, r!.end)).toBe('head-level patching underestimates effects which are spread across several heads');
  });

  it('returns null rather than guessing', () => {
    const sel = { type: 'TextQuoteSelector' as const, exact: 'a sentence that is not on this page at all', prefix: '', suffix: '' };
    expect(resolveQuote(page, sel)).toBeNull();
    expect(resolveQuote(page, { ...sel, exact: '' })).toBeNull();
  });
});
