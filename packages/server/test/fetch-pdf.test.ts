import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { citationPdfUrl, fetchPdf, isPrivateAddress, resolveLink } from '../src/fetch-pdf.js';
import { Library } from '../src/library.js';
import { MockProvider } from '../src/providers.js';

describe('turning a pasted link into a PDF address', () => {
  it('knows arXiv, OpenReview and ACL Anthology pages', () => {
    expect(resolveLink('https://arxiv.org/abs/2410.12345v2')).toEqual({ pdf: 'https://arxiv.org/pdf/2410.12345v2', source: 'https://arxiv.org/abs/2410.12345v2', filename: '2410.12345v2.pdf' });
    expect(resolveLink('arxiv.org/pdf/2410.12345.pdf').source).toBe('https://arxiv.org/abs/2410.12345');
    expect(resolveLink('2410.12345').pdf).toBe('https://arxiv.org/pdf/2410.12345');
    expect(resolveLink('https://arxiv.org/abs/hep-th/9901001').filename).toBe('hep-th-9901001.pdf');
    expect(resolveLink('https://openreview.net/forum?id=AbC123')).toMatchObject({ pdf: 'https://openreview.net/pdf?id=AbC123', source: 'https://openreview.net/forum?id=AbC123' });
    expect(resolveLink('https://aclanthology.org/2024.acl-long.12/')).toMatchObject({ pdf: 'https://aclanthology.org/2024.acl-long.12.pdf', source: 'https://aclanthology.org/2024.acl-long.12/' });
  });
  it('takes any other web address as it is, and refuses what is not one', () => {
    expect(resolveLink(' example.org/papers/x.pdf ')).toEqual({ pdf: 'https://example.org/papers/x.pdf', source: 'https://example.org/papers/x.pdf' });
    expect(() => resolveLink('')).toThrow(/paste a link/);
    expect(() => resolveLink('file:///etc/passwd')).toThrow(/only http and https/);
    expect(() => resolveLink('ftp://x.org/a.pdf')).toThrow(/only http and https/);
  });
  it("finds the PDF link in a paper page's citation_pdf_url", () => {
    const html = `<html><head><meta content="/paper.pdf?a=1&amp;b=2" name="citation_pdf_url"><meta name="citation_title" content="T"></head></html>`;
    expect(citationPdfUrl(html, 'https://proceedings.example.org/paper/42')).toBe('https://proceedings.example.org/paper.pdf?a=1&b=2');
    expect(citationPdfUrl('<html></html>', 'https://x.org/')).toBeNull();
  });
  it('tells private addresses from public ones', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.5', '172.20.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:127.0.0.1', '0.0.0.0']) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '151.101.1.69', '2606:4700::1111']) expect(isPrivateAddress(ip), ip).toBe(false);
  });
});

describe('downloading from a link', () => {
  let server: Server;
  let base: string;
  let pdf: Buffer;
  let root: string;

  beforeAll(async () => {
    pdf = await readFile(join(__dirname, 'fixtures', 'with-info.pdf'));
    server = createServer((req, res) => {
      const u = req.url ?? '/';
      if (u === '/files/hewitt.pdf') {
        res.writeHead(200, { 'content-type': 'application/pdf' }).end(pdf);
      } else if (u === '/go') {
        res.writeHead(302, { location: '/files/hewitt.pdf' }).end();
      } else if (u === '/paper/7') {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<html><head><meta name="citation_pdf_url" content="/files/hewitt.pdf"></head><body>paper</body></html>');
      } else if (u === '/blog') {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<html><body>no pdf here</body></html>');
      } else if (u === '/big.pdf') {
        res.writeHead(200, { 'content-type': 'application/pdf' }).end(Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3000)]));
      } else if (u === '/private') {
        res.writeHead(403).end();
      } else res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    root = await mkdtemp(join(tmpdir(), 'pr-links-'));
  });
  afterAll(async () => {
    server.close();
    await rm(root, { recursive: true, force: true });
  });

  const local = { maxBytes: 10_000_000, allowPrivate: true };

  it('downloads a PDF, following redirects', async () => {
    const got = await fetchPdf(`${base}/go`, local);
    expect(Buffer.from(got.bytes).equals(pdf)).toBe(true);
    expect(got.filename).toBe('hewitt.pdf');
    expect(got.sourceUrl).toBe(`${base}/go`);
  });

  it("follows a paper page to its PDF, keeping the page as the paper's link", async () => {
    const got = await fetchPdf(`${base}/paper/7`, local);
    expect(Buffer.from(got.bytes).equals(pdf)).toBe(true);
    expect(got.sourceUrl).toBe(`${base}/paper/7`);
  });

  it('says so when a page has no PDF, a site refuses, or the file is too large', async () => {
    await expect(fetchPdf(`${base}/blog`, local)).rejects.toThrow(/not a PDF/);
    await expect(fetchPdf(`${base}/private`, local)).rejects.toThrow(/403.*upload it instead/);
    await expect(fetchPdf(`${base}/big.pdf`, { ...local, maxBytes: 1000 })).rejects.toThrow(/larger than/);
  });

  it('refuses this computer and private networks, by name or after a redirect', async () => {
    await expect(fetchPdf(`${base}/files/hewitt.pdf`, { maxBytes: 1e7 })).rejects.toThrow(/private network/);
    await expect(fetchPdf('https://intranet.example/a.pdf', { maxBytes: 1e7, resolve: async () => ['10.0.0.8'] })).rejects.toThrow(/private network/);
    const redirectToLocal: typeof fetch = async () => new Response(null, { status: 302, headers: { location: `${base}/files/hewitt.pdf` } });
    await expect(fetchPdf('https://public.example/a.pdf', { maxBytes: 1e7, resolve: async () => ['93.184.216.34'], fetchImpl: redirectToLocal })).rejects.toThrow(/private network/);
  });

  it('adds the paper to the library, with its details and its page as the link', async () => {
    const library = new Library(root);
    await library.init();
    const app = createApp({ library, providers: { claude: new MockProvider(0) }, allowedOrigins: ['local'], allowPrivateLinks: true });
    const add = (url: string) => app.request('/api/papers/from-url', { method: 'POST', body: JSON.stringify({ url }), headers: { 'Content-Type': 'application/json' } });
    const res = await add(`${base}/paper/7`);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ title: 'Do Not Rely on the Linear Representation Hypothesis', sourceUrl: `${base}/paper/7`, authors: ['John Hewitt'] });
    expect((await add(`${base}/files/hewitt.pdf`)).status).toBe(200); // the same PDF again: already there
    const bad = await add(`${base}/blog`);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/not a PDF/);
  });
});
