import { describe, expect, it } from 'vitest';
import { emptyDoc, makeAnnotation, makeBody, mergeDocs, remove, slugify, upsert, validateDoc } from '../src/doc.js';
import { describeQuote } from '../src/anchoring.js';

describe('slugify', () => {
  it('makes research-lab style slugs from file names', () => {
    expect(slugify('Attention Is All You Need.pdf')).toBe('attention-is-all-you-need');
    expect(slugify('2407.10188v2.pdf')).toBe('2407-10188v2');
    expect(slugify('Über café — notes.PDF')).toBe('uber-cafe-notes');
    expect(slugify('???.pdf')).toBe('paper');
  });
});

describe('documents', () => {
  const text = 'We patch the residual stream at each layer.';
  const quote = describeQuote(text, 3, 28);

  it('round-trips a highlight with a question and answer', () => {
    let doc = emptyDoc('example-paper', 'Example');
    const a = makeAnnotation({
      slug: 'example-paper',
      page: 4,
      motivation: 'questioning',
      selector: [quote, { type: 'TextPositionSelector', start: 3, end: 28 }, { type: 'PageRectSelector', rects: [[0.1, 0.2, 0.5, 0.02]] }],
      body: [makeBody('questioning', 'Why not heads?', { type: 'Person', name: 'me' }), makeBody('replying', 'Because…', { type: 'Software', name: 'claude-sonnet-5-5' })],
    });
    doc = upsert(doc, a);
    expect(validateDoc(JSON.parse(JSON.stringify(doc)))).toEqual([]);
    expect(doc.annotations).toHaveLength(1);

    doc = upsert(doc, { ...a, color: 'green' });
    expect(doc.annotations).toHaveLength(1);
    expect(doc.annotations[0]!.color).toBe('green');

    doc = remove(doc, a.id);
    expect(doc.annotations).toHaveLength(0);
  });

  it('merges two versions after a conflict without resurrecting deletions', () => {
    const base = emptyDoc('p');
    const mk = (page: number) => makeAnnotation({ slug: 'p', page, selector: [quote] });
    const shared = mk(1);
    const onlyRemote = mk(2);
    const onlyLocal = mk(3);
    const deletedLocally = mk(4);
    const remote = { ...base, annotations: [{ ...shared, color: 'red' as const, modified: '2026-01-01T00:00:00.000Z' }, onlyRemote, deletedLocally] };
    const local = { ...base, annotations: [{ ...shared, color: 'green' as const, modified: '2026-02-01T00:00:00.000Z' }, onlyLocal] };
    const merged = mergeDocs(local, remote, [deletedLocally.id]);
    expect(merged.annotations.map((a) => a.id).sort()).toEqual([shared.id, onlyRemote.id, onlyLocal.id].sort());
    expect(merged.annotations.find((a) => a.id === shared.id)!.color).toBe('green');
  });

  it('reports structural problems', () => {
    expect(validateDoc(null)).toEqual(['document is not an object']);
    const bad = {
      schemaVersion: 2,
      paper: { slug: 'Bad Slug' },
      annotations: [{ id: 'x', type: 'Annotation', motivation: 'highlighting', target: { source: 's', page: 0, selector: [] }, body: [] }],
    };
    const errs = validateDoc(bad);
    expect(errs).toContain('schemaVersion must be 1');
    expect(errs).toContain('paper.slug is missing or invalid');
    expect(errs).toContain('annotations[0].target is invalid');
  });

  it('rejects rects outside the page', () => {
    const doc = emptyDoc('p');
    const a = makeAnnotation({ slug: 'p', page: 1, selector: [{ type: 'PageRectSelector', rects: [[0, 0, 3, 1]] }] });
    expect(validateDoc(upsert(doc, a)).join()).toMatch(/fractions/);
  });
});
