import { describe, expect, it } from 'vitest';
import { emptyNote, formatPaperCitation, inlineMarkdownToHtml, nextPaperBadge, noteToDistillHtml, noteToMarkdown, validateNote } from '../src/notes.js';

describe('cross-paper notes core', () => {
  it('creates a valid empty note and assigns sequential paper badges', () => {
    const first = nextPaperBadge([]);
    expect(first.label).toBe('A');
    const second = nextPaperBadge([{ slug: 'paper-a', label: first.label, color: first.color, title: 'Paper A' }]);
    expect(second.label).toBe('B');
    expect(second.color).not.toBe(first.color);

    const note = emptyNote('name-copy-heads', { title: 'Where does the model decide which name to copy?' });
    expect(validateNote(note)).toEqual([]);
  });

  it('rejects malformed notes', () => {
    expect(validateNote(null).length).toBeGreaterThan(0);
    expect(validateNote({ schemaVersion: 99, slug: 'Bad Slug!', kicker: 1, title: 2, lede: 3, papers: 'no', blocks: [] }).length).toBeGreaterThan(3);
  });

  it('exports clean Markdown and Distill-style HTML', () => {
    const note = emptyNote('attention-heads', {
      kicker: 'Question',
      title: 'Where does the model decide which name to copy?',
      lede: 'Two papers point to layers 8-10 while a third patches whole layers.',
      papers: [
        { slug: 'paper-a', label: 'A', color: '#2F5BEA', title: 'Paper A', venue: "NeurIPS '25" },
        { slug: 'paper-c', label: 'C', color: '#0F6B5C', title: 'Paper C', venue: "arXiv '26" },
      ],
      blocks: [
        { id: 'b1', type: 'section', heading: 'Heads in layers 8-10', paperTags: ['paper-a'] },
        { id: 'b1b', type: 'section', level: 2, heading: 'Layer 9 patching detail' },
        { id: 'b2', type: 'clip', quote: 'Patching three heads restores logit difference.', paperSlug: 'paper-a', paperLabel: 'A', page: 5, section: '§4.1', color: 'yellow' },
        { id: 'b3', type: 'section', heading: 'Or spread across layers?', badge: 'tension' },
        { id: 'b4', type: 'table', columns: ['Paper', 'Model', 'Finding'], rows: [['A', 'GPT-2 Small', '3 heads in L9'], ['C', 'GPT-2 Small', 'Spread over L4-L8']] },
        { id: 'b5', type: 'equation', latex: '\\Delta L = L(\\text{clean}) - L(\\text{patched})', caption: 'Logit difference', collapsed: true },
        { id: 'b6', type: 'list', items: ['Are A and C numbering layers identically?'] },
        { id: 'b7', type: 'text', text: 'Archived rough thought', archived: true },
      ],
    });

    expect(validateNote(note)).toEqual([]);

    const md = noteToMarkdown(note);
    expect(md).toContain('# Where does the model decide which name to copy?');
    expect(md).toContain('## 2. Or spread across layers? [tension]');
    expect(md).toContain('> “Patching three heads restores logit difference.”');
    expect(md).toContain('| A | GPT-2 Small | 3 heads in L9 |');
    expect(md).toContain('$$');
    expect(md).not.toContain('Archived rough thought');

    const html = noteToDistillHtml(note);
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('Or spread across layers?');
    expect(html).toContain('class="pill"');
    expect(html).toContain('class="cmp"');
    expect(html).toContain('Logit difference');
    expect(html).not.toContain('Archived rough thought');
  });

  it('formats compact author citations with fallbacks', () => {
    expect(
      formatPaperCitation({
        title: 'Persona Vectors: Monitoring and Controlling Character Traits in Language Models',
        authors: ['Runjin Chen', 'Andy Arditi', 'Henry Sleight'],
        published: '2025-07-29',
      }),
    ).toBe('Chen et al., 2025');

    expect(
      formatPaperCitation({
        title: 'Linear Representations',
        authors: ['John Hewitt', 'Sarah Chen'],
        venue: 'ICLR 2026',
      }),
    ).toBe('Hewitt & Chen, 2026');

    expect(
      formatPaperCitation({
        title: 'Single Author Study',
        authors: ['Ada Lovelace'],
      }),
    ).toBe('Lovelace');

    expect(
      formatPaperCitation({
        title: 'Particle Surnames',
        authors: ['Laurens van der Maaten', 'Geoffrey Hinton', 'Yann LeCun'],
        published: '2008',
      }),
    ).toBe('van der Maaten et al., 2008');

    expect(
      formatPaperCitation({
        title: 'Comma Style',
        authors: ['Vaswani, Ashish', 'Shazeer, Noam', 'Parmar, Niki'],
        published: '2017-06',
      }),
    ).toBe('Vaswani et al., 2017');

    expect(
      formatPaperCitation({
        title: 'A Very Long Paper Title Without Any Known Authors',
      }),
    ).toBe('A Very Long Paper Title With…');
  });

  it('renders inline bold and italic Markdown safely to HTML', () => {
    expect(inlineMarkdownToHtml('This is **bold** and *italic* and ***both***.')).toBe(
      'This is <strong>bold</strong> and <em>italic</em> and <strong><em>both</em></strong>.',
    );
    expect(inlineMarkdownToHtml('a * b * c and <script>alert(1)</script>')).toBe(
      'a * b * c and &lt;script&gt;alert(1)&lt;/script&gt;',
    );
  });
});
