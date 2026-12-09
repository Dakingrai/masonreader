import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { mergeDetails, readDetails, splitNames } from '../src/details.js';
import { Library } from '../src/library.js';
import { MockProvider } from '../src/providers.js';

const fixture = (name: string) => readFile(join(__dirname, 'fixtures', name));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response | Promise<Response>): Promise<any> => (await r).json();

describe('reading details from a PDF', () => {
  it('reads an arXiv-style first page: title, authors, institution, arXiv link and month', async () => {
    expect(await readDetails(await fixture('arxiv-style.pdf'))).toEqual({
      title: 'Features Are Not Always Directions: Evidence from Circuit Discovery',
      authors: ['John Hewitt', 'Sarah Chen', 'Ada Lovelace'],
      affiliation: 'Columbia University',
      sourceUrl: 'https://arxiv.org/abs/2611.01234',
      published: '2026-11',
      venue: 'ICLR 2026',
    });
  });

  it("uses the PDF's own title and author, and a DOI", async () => {
    const d = await readDetails(await fixture('with-info.pdf'));
    expect(d).toMatchObject({ title: 'Do Not Rely on the Linear Representation Hypothesis', authors: ['John Hewitt'], affiliation: 'Columbia University', sourceUrl: 'https://doi.org/10.1145/3700000.3700123' });
    expect(d.published).toMatch(/^\d{4}-\d{2}$/);
  });

  it('gives nothing for a file it cannot read', async () => {
    expect(await readDetails(new TextEncoder().encode('%PDF-1.4\nnot really\n%%EOF'))).toEqual({});
  });

  it('tells names from other lines', () => {
    expect(splitNames('A. Vaswani1, Noam Shazeer2 and Niki Parmar')).toEqual(['A. Vaswani', 'Noam Shazeer', 'Niki Parmar']);
    expect(splitNames('We study how features are represented')).toBeNull();
    expect(splitNames('Department of Computer Science')).toBeNull();
  });

  it('never overwrites a field edited by hand, or a real title', () => {
    const base = { slug: 'p', title: '2611.01234v2', addedAt: '', pdfSha256: '', pdfBytes: 1 };
    const found = { title: 'Real Title', authors: ['A B'], affiliation: 'MIT Lab' };
    expect(mergeDetails(base, found)).toMatchObject({ title: 'Real Title', authors: ['A B'], detailsRead: 2 });
    expect(mergeDetails({ ...base, title: 'My own name' }, found).title).toBe('My own name');
    expect(mergeDetails({ ...base, edited: ['title', 'authors'] }, found)).toMatchObject({ title: '2611.01234v2', affiliation: 'MIT Lab' });
    expect(mergeDetails({ ...base, edited: ['title', 'authors'] }, found).authors).toBeUndefined();
  });
});

describe('details in the library', () => {
  let root: string;
  let app: ReturnType<typeof createApp>;
  let library: Library;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'paper-reader-details-'));
    library = new Library(root, { arxiv: null });
    await library.init();
    app = createApp({ library, providers: { claude: new MockProvider(0) }, allowedOrigins: ['local'] });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const upload = async (name: string, bytes: Uint8Array) => json(app.request('/api/papers', { method: 'POST', body: bytes, headers: { 'X-Filename': encodeURIComponent(name) } }));
  const patch = (slug: string, body: unknown) => app.request(`/api/papers/${slug}`, { method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });

  it('reads them when a PDF is added, replacing a file-name title', async () => {
    const meta = await upload('2611.01234v2.pdf', await fixture('arxiv-style.pdf'));
    expect(meta).toMatchObject({ title: 'Features Are Not Always Directions: Evidence from Circuit Discovery', authors: ['John Hewitt', 'Sarah Chen', 'Ada Lovelace'], sourceUrl: 'https://arxiv.org/abs/2611.01234', published: '2026-11', venue: 'ICLR 2026', detailsRead: 2 });
  });

  it('reads them once for a paper added before they were read', async () => {
    const meta = await upload('with-info.pdf', await fixture('with-info.pdf'));
    const { detailsRead, authors, affiliation, sourceUrl, published, ...old } = meta;
    expect(detailsRead).toBe(2);
    await writeFile(join(root, meta.slug, 'meta.json'), JSON.stringify({ ...old, title: 'with-info' }));
    const [listed] = await json(app.request('/api/papers'));
    expect(listed).toMatchObject({ title: 'Do Not Rely on the Linear Representation Hypothesis', authors: ['John Hewitt'], affiliation: 'Columbia University', detailsRead: 2 });
    expect(JSON.parse(await readFile(join(root, meta.slug, 'meta.json'), 'utf8')).detailsRead).toBe(2);
  });

  it('takes corrections, marks them as edited, and clears empty ones', async () => {
    const meta = await upload('with-info.pdf', await fixture('with-info.pdf'));
    const res = await patch(meta.slug, { authors: 'John Hewitt, Chris Manning', affiliation: '', sourceUrl: 'cs.columbia.edu/~jh', published: '2026-11', venue: 'NeurIPS 2026' });
    expect(res.status).toBe(200);
    const next = await json(res);
    expect(next).toMatchObject({ authors: ['John Hewitt', 'Chris Manning'], sourceUrl: 'https://cs.columbia.edu/~jh', published: '2026-11', venue: 'NeurIPS 2026' });
    expect(next.affiliation).toBeUndefined();
    expect(new Set(next.edited)).toEqual(new Set(['authors', 'affiliation', 'sourceUrl', 'published', 'venue']));
  });

  it('refuses a bad date or link', async () => {
    const meta = await upload('with-info.pdf', await fixture('with-info.pdf'));
    expect((await patch(meta.slug, { published: 'Nov 2026' })).status).toBe(400);
    expect((await patch(meta.slug, { sourceUrl: 'http://' })).status).toBe(400);
    expect((await patch(meta.slug, ['x'])).status).toBe(400);
  });
});
