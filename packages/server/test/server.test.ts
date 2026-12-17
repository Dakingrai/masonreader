import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeQuote, emptyDoc, makeAnnotation, upsert, type AskEvent } from '@paper-reader/core';
import { createApp } from '../src/app.js';
import { Library } from '../src/library.js';
import { buildUserContent, MockProvider, providersFromEnv } from '../src/providers.js';
import { buildUserPrompt } from '../src/prompt.js';

const PDF = new TextEncoder().encode('%PDF-1.4\n% a tiny stand-in, enough for the magic-number check\n%%EOF\n');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = async (r: Response | Promise<Response>): Promise<any> => (await r).json();

let root: string;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'paper-reader-test-'));
  const library = new Library(root);
  await library.init();
  app = createApp({
    library,
    providers: { claude: new MockProvider(0), ...{ gemini: providersFromEnv({}).gemini! } },
    allowedOrigins: ['local', 'http://localhost:8790'],
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function upload(name = 'Attention Is All You Need.pdf', bytes: Uint8Array = PDF, headers: Record<string, string> = {}) {
  return app.request('/api/papers', { method: 'POST', body: bytes, headers: { 'X-Filename': encodeURIComponent(name), ...headers } });
}

describe('library over HTTP', () => {
  it('adds a PDF, lists it, and serves it back', async () => {
    const res = await upload();
    expect(res.status).toBe(201);
    const meta = await json(res);
    expect(meta.slug).toBe('attention-is-all-you-need');
    expect(meta.pdfSha256).toMatch(/^[a-f0-9]{64}$/);

    const list = await json(app.request('/api/papers'));
    expect(list.map((m: { slug: string }) => m.slug)).toEqual(['attention-is-all-you-need']);

    const pdf = await app.request('/api/papers/attention-is-all-you-need/pdf');
    expect(pdf.headers.get('content-type')).toBe('application/pdf');
    expect(new Uint8Array(await pdf.arrayBuffer())).toEqual(PDF);
  });

  it('does not duplicate a PDF that is already in the library', async () => {
    expect((await upload('a.pdf')).status).toBe(201);
    const again = await upload('b.pdf');
    expect(again.status).toBe(200);
    expect((await json(again)).slug).toBe('a');
  });

  it('gives a new slug when the name is taken by a different PDF', async () => {
    await upload('paper.pdf');
    const other = new TextEncoder().encode('%PDF-1.7\n% different bytes\n');
    expect((await json(upload('paper.pdf', other))).slug).toBe('paper-2');
  });

  it('refuses files that are not PDFs', async () => {
    const res = await upload('x.pdf', new TextEncoder().encode('hello'));
    expect(res.status).toBe(400);
  });

  it('refuses path tricks in paper ids', async () => {
    expect((await app.request('/api/papers/..%2F..%2Fetc/pdf')).status).toBe(400);
    expect((await app.request('/api/papers/Bad_Slug/annotations')).status).toBe(400);
  });
});

describe('renaming', () => {
  const rename = (slug: string, title: unknown) => app.request(`/api/papers/${slug}`, { method: 'PATCH', body: JSON.stringify({ title }), headers: { 'Content-Type': 'application/json' } });

  it('changes the title in meta.json and in the list, and keeps the slug', async () => {
    await upload('p.pdf');
    const res = await rename('p', '  Circuit   discovery\n(2026) ');
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ slug: 'p', title: 'Circuit discovery (2026)' });
    expect(JSON.parse(await readFile(join(root, 'p', 'meta.json'), 'utf8')).title).toBe('Circuit discovery (2026)');
    expect((await json(app.request('/api/papers')))[0].title).toBe('Circuit discovery (2026)');
  });

  it('gives the new title with the annotations, even before they are saved again', async () => {
    await upload('p.pdf');
    const doc = await json(app.request('/api/papers/p/annotations'));
    await app.request('/api/papers/p/annotations', { method: 'PUT', body: JSON.stringify(doc), headers: { 'If-Match': '"none"', 'Content-Type': 'application/json' } });
    await rename('p', 'New name');
    expect((await json(app.request('/api/papers/p/annotations'))).paper.title).toBe('New name');
  });

  it('refuses an empty or missing title, and an unknown paper', async () => {
    await upload('p.pdf');
    expect((await rename('p', '   ')).status).toBe(400);
    expect((await rename('p', 42)).status).toBe(400);
    expect((await rename('nope', 'x')).status).toBe(404);
  });
});

describe('reading time', () => {
  const report = (slug: string, body: unknown, contentType = 'application/json') =>
    app.request(`/api/papers/${slug}/reading-time`, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': contentType } });

  it('accumulates readingSeconds and sets lastReadAt in meta.json and the list', async () => {
    await upload('p.pdf');
    const first = await report('p', { seconds: 30 });
    expect(first.status).toBe(200);
    const meta1 = await json(first);
    expect(meta1.readingSeconds).toBe(30);
    expect(meta1.lastReadAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const second = await report('p', { seconds: 45 }, 'text/plain');
    expect(second.status).toBe(200);
    expect((await json(second)).readingSeconds).toBe(75);

    const onDisk = JSON.parse(await readFile(join(root, 'p', 'meta.json'), 'utf8'));
    expect(onDisk.readingSeconds).toBe(75);
    expect(onDisk.lastReadAt).toBeTruthy();

    const list = await json(app.request('/api/papers'));
    expect(list[0].readingSeconds).toBe(75);
  });

  it('serialises concurrent reading-time updates and metadata edits without losing seconds', async () => {
    await upload('p.pdf');
    await Promise.all([
      report('p', { seconds: 10 }),
      report('p', { seconds: 20 }),
      app.request('/api/papers/p', { method: 'PATCH', body: JSON.stringify({ title: 'Renamed' }), headers: { 'Content-Type': 'application/json' } }),
      report('p', { seconds: 30 }),
    ]);
    const meta = await json(app.request('/api/papers/p'));
    expect(meta.title).toBe('Renamed');
    expect(meta.readingSeconds).toBe(60);
  });

  it('rejects invalid durations and unknown papers', async () => {
    await upload('p.pdf');
    expect((await report('p', { seconds: 0 })).status).toBe(400);
    expect((await report('p', { seconds: -5 })).status).toBe(400);
    expect((await report('p', { seconds: 100_000 })).status).toBe(400);
    expect((await report('p', { seconds: '10' })).status).toBe(400);
    expect((await report('nope', { seconds: 10 })).status).toBe(404);
  });
});

describe('annotations', () => {
  it('starts empty, saves with If-Match, and detects conflicts', async () => {
    await upload('p.pdf');
    const first = await app.request('/api/papers/p/annotations');
    expect(first.headers.get('etag')).toBe('"none"');
    const doc = await json(first);
    expect(doc).toMatchObject({ schemaVersion: 1, paper: { slug: 'p' }, annotations: [] });

    const text = 'We patch the residual stream at each layer.';
    const a = makeAnnotation({ slug: 'p', page: 1, selector: [describeQuote(text, 3, 28)] });
    const next = upsert(doc, a);

    expect((await app.request('/api/papers/p/annotations', { method: 'PUT', body: JSON.stringify(next) })).status).toBe(428);

    const saved = await app.request('/api/papers/p/annotations', { method: 'PUT', body: JSON.stringify(next), headers: { 'If-Match': '"none"', 'Content-Type': 'application/json' } });
    expect(saved.status).toBe(200);
    const etag = saved.headers.get('etag')!;

    const onDisk = JSON.parse(await readFile(join(root, 'p', 'annotations.json'), 'utf8'));
    expect(onDisk.annotations[0].target.selector[0].exact).toBe('patch the residual stream');

    // a second writer that still holds the old etag is refused
    const stale = await app.request('/api/papers/p/annotations', { method: 'PUT', body: JSON.stringify(next), headers: { 'If-Match': '"none"', 'Content-Type': 'application/json' } });
    expect(stale.status).toBe(409);

    const fresh = await app.request('/api/papers/p/annotations', { method: 'PUT', body: JSON.stringify(next), headers: { 'If-Match': etag, 'Content-Type': 'application/json' } });
    expect(fresh.status).toBe(200);
  });

  it('rejects invalid documents with reasons', async () => {
    await upload('p.pdf');
    const bad = { ...emptyDoc('p'), annotations: [{ id: 'x' }] };
    const res = await app.request('/api/papers/p/annotations', { method: 'PUT', body: JSON.stringify(bad), headers: { 'If-Match': '"none"' } });
    expect(res.status).toBe(400);
    expect((await json(res)).details.length).toBeGreaterThan(0);
  });

  it('rejects a document for a different paper', async () => {
    await upload('p.pdf');
    const res = await app.request('/api/papers/p/annotations', { method: 'PUT', body: JSON.stringify(emptyDoc('other')), headers: { 'If-Match': '"none"' } });
    expect(res.status).toBe(400);
  });
});

describe('origins', () => {
  it('allows localhost apps and listed origins, refuses others', async () => {
    expect((await app.request('/api/papers', { headers: { Origin: 'http://localhost:5173' } })).status).toBe(200);
    const lab = await app.request('/api/papers', { headers: { Origin: 'http://localhost:8790' } });
    expect(lab.headers.get('access-control-allow-origin')).toBe('http://localhost:8790');
    expect((await app.request('/api/papers', { headers: { Origin: 'https://evil.example' } })).status).toBe(403);
  });
});

describe('ask', () => {
  async function ask(body: object): Promise<AskEvent[]> {
    const res = await app.request('/api/ask', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const text = await res.text();
    return text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)) as AskEvent);
  }

  it('streams start, deltas and done', async () => {
    const events = await ask({ slug: 'p', model: 'claude', action: 'explain', question: '', selection: { exact: 'residual stream', page: 4 }, context: {} });
    expect(events[0]).toEqual({ type: 'start', model: 'mock' });
    expect(events.at(-1)).toEqual({ type: 'done', model: 'mock' });
    const answer = events.filter((e) => e.type === 'delta').map((e) => (e as { text: string }).text).join('');
    expect(answer).toContain('page 4');
  });

  it('explains why a model is unavailable instead of failing', async () => {
    const events = await ask({ slug: 'p', model: 'gemini', action: 'ask', question: 'q', selection: { exact: 'x', page: 1 }, context: {} });
    expect(events).toEqual([{ type: 'error', message: 'Gemini is not connected yet.' }]);
  });

  it('requires a selection', async () => {
    const res = await app.request('/api/ask', { method: 'POST', body: JSON.stringify({ model: 'claude' }) });
    expect(res.status).toBe(400);
  });
});

describe('prompt', () => {
  it('includes the page, the passage, the action and the question', () => {
    const p = buildUserPrompt({
      slug: 'p',
      model: 'claude',
      action: 'supported',
      question: 'Is Fig. 5 enough?',
      selection: { exact: 'underestimates effects', page: 4 },
      context: { title: 'A paper', pageText: 'page four text' },
    });
    expect(p).toContain('Paper: A paper');
    expect(p).toContain('<page number="4">');
    expect(p).toContain('<selected_passage page="4">\nunderestimates effects');
    expect(p).toContain('supported by the evidence');
    expect(p).toContain('Question: Is Fig. 5 enough?');
  });
});

describe('board', () => {
  const board = (elements: object[]) => ({ type: 'excalidraw', version: 2, source: 'paper-reader', elements, appState: {}, files: {} });

  it('starts empty, saves with If-Match, and detects conflicts', async () => {
    await upload('p.pdf');
    const first = await app.request('/api/papers/p/board');
    expect(first.headers.get('etag')).toBe('"none"');
    expect(await json(first)).toBeNull();

    const b = board([{ id: 'r1', type: 'rectangle', x: 0, y: 0, width: 10, height: 10 }]);
    const saved = await app.request('/api/papers/p/board', { method: 'PUT', body: JSON.stringify(b), headers: { 'If-Match': '"none"' } });
    expect(saved.status).toBe(200);
    const etag = saved.headers.get('etag')!;
    expect(JSON.parse(await readFile(join(root, 'p', 'board.excalidraw'), 'utf8')).elements[0].id).toBe('r1');

    const again = await app.request('/api/papers/p/board');
    expect(again.headers.get('etag')).toBe(etag);
    expect((await json(again)).elements).toHaveLength(1);

    expect((await app.request('/api/papers/p/board', { method: 'PUT', body: JSON.stringify(b), headers: { 'If-Match': '"none"' } })).status).toBe(409);
    expect((await app.request('/api/papers/p/board', { method: 'PUT', body: JSON.stringify(b) })).status).toBe(428);
  });

  it('rejects things that are not Excalidraw scenes', async () => {
    await upload('p.pdf');
    const res = await app.request('/api/papers/p/board', { method: 'PUT', body: JSON.stringify({ elements: [{}] }), headers: { 'If-Match': '"none"' } });
    expect(res.status).toBe(400);
    expect((await json(res)).details.join(' ')).toMatch(/excalidraw/);
  });

  it('extracts multiple board images into <slug>/artifacts/, keeps board.excalidraw slim, and hydrates all of them back', async () => {
    await upload('p.pdf');
    const png1 = Buffer.from('fake-png-one').toString('base64');
    const jpg2 = Buffer.from('fake-jpg-two').toString('base64');
    const b1 = {
      type: 'excalidraw',
      version: 2,
      source: 'paper-reader',
      elements: [
        { id: 'img1', type: 'image', fileId: 'fileone1234', status: 'pending', isDeleted: false },
        { id: 'img2', type: 'image', fileId: 'filetwo5678', status: 'pending', isDeleted: false },
      ],
      appState: {},
      files: {
        fileone1234: { id: 'fileone1234', mimeType: 'image/png', dataURL: `data:image/png;base64,${png1}`, created: 1 },
        filetwo5678: { id: 'filetwo5678', mimeType: 'image/jpeg', dataURL: `data:image/jpeg;base64,${jpg2}`, created: 2 },
      },
    };
    const saved1 = await app.request('/api/papers/p/board', { method: 'PUT', body: JSON.stringify(b1), headers: { 'If-Match': '"none"', 'Content-Type': 'application/json' } });
    expect(saved1.status).toBe(200);
    const etag1 = saved1.headers.get('etag')!;
    expect(saved1.headers.get('x-board-artifacts')?.split(',').sort()).toEqual(['fileone1234', 'filetwo5678']);

    // Both files live as real files in <slug>/artifacts/, and board.excalidraw stays slim
    expect((await readFile(join(root, 'p', 'artifacts', 'fileone1234.png'))).toString()).toBe('fake-png-one');
    expect((await readFile(join(root, 'p', 'artifacts', 'filetwo5678.jpg'))).toString()).toBe('fake-jpg-two');
    const onDisk = JSON.parse(await readFile(join(root, 'p', 'board.excalidraw'), 'utf8'));
    expect(onDisk.files).toEqual({});

    // A later save with files: {} (e.g. after editing or conflict) NEVER loses either image
    const b2 = { ...b1, files: {} };
    const saved2 = await app.request('/api/papers/p/board', { method: 'PUT', body: JSON.stringify(b2), headers: { 'If-Match': etag1, 'Content-Type': 'application/json' } });
    expect(saved2.status).toBe(200);

    // GET /board hydrates BOTH images back from artifacts/
    const loaded = await app.request('/api/papers/p/board');
    expect(loaded.status).toBe(200);
    expect(loaded.headers.get('x-board-artifacts')?.split(',').sort()).toEqual(['fileone1234', 'filetwo5678']);
    const loadedBody = await json(loaded);
    expect(loadedBody.files.fileone1234.dataURL).toBe(`data:image/png;base64,${png1}`);
    expect(loadedBody.files.filetwo5678.dataURL).toBe(`data:image/jpeg;base64,${jpg2}`);
  });

  it('supports direct artifact upload, listing, retrieval, and rejects invalid ids', async () => {
    await upload('p.pdf');
    const bytes = Buffer.from('direct-png-bytes');
    const up = await app.request('/api/papers/p/artifacts/abc_123', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mimeType: 'image/png', dataURL: `data:image/png;base64,${bytes.toString('base64')}` }),
    });
    expect(up.status).toBe(200);
    expect(await json(up)).toMatchObject({ id: 'abc_123', filename: 'abc_123.png', mimeType: 'image/png', bytes: bytes.length });

    const list = await json(app.request('/api/papers/p/artifacts'));
    expect(list.map((a: { filename: string }) => a.filename)).toEqual(['abc_123.png']);

    const raw = await app.request('/api/papers/p/artifacts/abc_123');
    expect(raw.status).toBe(200);
    expect(raw.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(bytes);

    expect((await app.request('/api/papers/p/artifacts/..%2Fbad', { method: 'PUT', body: bytes, headers: { 'Content-Type': 'image/png' } })).status).toBe(400);
    expect((await app.request('/api/papers/p/artifacts/page:p:1', { method: 'PUT', body: bytes, headers: { 'Content-Type': 'image/png' } })).status).toBe(400);
  });
});

describe('ask about a board selection', () => {
  async function events(body: object) {
    const res = await app.request('/api/ask', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    if (res.status !== 200) return { status: res.status, text: '' };
    const text = (await res.text())
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)) as AskEvent)
      .filter((e) => e.type === 'delta')
      .map((e) => (e as { text: string }).text)
      .join('');
    return { status: 200, text };
  }

  it('accepts a region image with no selected text', async () => {
    const r = await events({ slug: 'p', model: 'claude', action: 'explain', question: '', selection: { exact: '', page: 4 }, context: { images: [{ mediaType: 'image/jpeg', data: 'AAAA' }], format: 'plain' } });
    expect(r.status).toBe(200);
    expect(r.text).toContain('the selected region on page 4 with 1 image(s)');
  });

  it('accepts notes that are on no page', async () => {
    const r = await events({ slug: 'p', model: 'claude', action: 'ask', question: 'what next?', selection: { exact: 'peak at L6?', page: null }, context: {} });
    expect(r.text).toContain('in your notes');
  });

  it('refuses an empty question and oversized or odd images', async () => {
    expect((await events({ slug: 'p', model: 'claude', action: 'ask', question: '', selection: { exact: '', page: 1 }, context: {} })).status).toBe(400);
    expect((await events({ slug: 'p', model: 'claude', action: 'ask', question: 'q', selection: { exact: '', page: 1 }, context: { images: [{ mediaType: 'image/gif', data: 'x' }] } })).status).toBe(400);
  });
});

describe('prompt for the board', () => {
  it('describes regions and asks for plain text', () => {
    const p = buildUserPrompt({ slug: 'p', model: 'claude', action: 'explain', question: '', selection: { exact: '', page: 4 }, context: { images: [{ mediaType: 'image/jpeg', data: 'x' }], format: 'plain', pageText: 'four' } });
    expect(p).toContain('The attached image shows the region of page 4');
    expect(p).not.toContain('<selected_passage');
    expect(p).toContain('no Markdown');
  });

  it('puts images before the text', () => {
    const content = buildUserContent({ slug: 'p', model: 'claude', action: 'ask', question: 'q', selection: { exact: 'x', page: 1 }, context: { images: [{ mediaType: 'image/png', data: 'iVBOR' }] } }) as { type: string }[];
    expect(content.map((b) => b.type)).toEqual(['image', 'text']);
  });
});

describe('reading status and custom tags', () => {
  it('saves, deduplicates, and validates reading status and tags on PATCH', async () => {
    await upload('tagged.pdf');
    const res = await app.request('/api/papers/tagged', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'reading', tags: ['#steering', 'Safety', 'steering', '  peft  '] }),
    });
    expect(res.status).toBe(200);
    const updated = await json(res);
    expect(updated.status).toBe('reading');
    expect(updated.tags).toEqual(['steering', 'Safety', 'peft']);

    const bad = await app.request('/api/papers/tagged', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'archived' }),
    });
    expect(bad.status).toBe(400);

    const cleared = await app.request('/api/papers/tagged', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'read', tags: [] }),
    });
    expect(cleared.status).toBe(200);
    const body = await json(cleared);
    expect(body.status).toBe('read');
    expect(body.tags).toBeUndefined();
  });
});
