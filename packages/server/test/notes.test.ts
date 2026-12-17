import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NoteDoc, NoteSummary } from '@paper-reader/core';
import { createApp } from '../src/app.js';
import { Library } from '../src/library.js';
import { MockProvider } from '../src/providers.js';

describe('cross-paper notes API', () => {
  let root: string;
  let library: Library;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'paper-reader-notes-'));
    library = new Library(root, { arxiv: null });
    await library.init();
    app = createApp({ library, providers: { claude: new MockProvider() }, allowedOrigins: ['local'] });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('creates, lists, updates, exports note.md, and deletes notes without polluting papers list', async () => {
    const createRes = await app.request('/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Where does the model decide which name to copy?',
        lede: 'Comparing head-level and layer-level patching.',
      }),
    });
    expect(createRes.status).toBe(201);
    const etag = createRes.headers.get('etag');
    expect(etag).toBeTruthy();
    const created = (await createRes.json()) as NoteDoc;
    expect(created.slug).toBe('where-does-the-model-decide-which-name-to-copy');

    // _notes directory must never show up in /api/papers
    const papers = await (await app.request('/api/papers')).json();
    expect(papers).toEqual([]);

    const list = (await (await app.request('/api/notes')).json()) as NoteSummary[];
    expect(list).toHaveLength(1);
    expect(list[0]!.slug).toBe(created.slug);

    // Update note and check Markdown mirror on disk
    const updated = {
      ...created,
      blocks: [
        { id: 's1', type: 'section', heading: 'Heads in layers 8–10' },
        { id: 't1', type: 'text', text: 'Three heads carry the name.' },
      ],
    };
    const saveRes = await app.request(`/api/notes/${created.slug}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'If-Match': etag! },
      body: JSON.stringify(updated),
    });
    expect(saveRes.status).toBe(200);
    const md = await readFile(join(root, '_notes', created.slug, 'note.md'), 'utf8');
    expect(md).toContain('## 1. Heads in layers 8–10');
    expect(md).toContain('Three heads carry the name.');

    // Stale ETag returns 409
    const staleRes = await app.request(`/api/notes/${created.slug}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'If-Match': etag! },
      body: JSON.stringify(updated),
    });
    expect(staleRes.status).toBe(409);

    // Save companion board + artifact
    const boardRes = await app.request(`/api/notes/${created.slug}/board`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"none"' },
      body: JSON.stringify({ type: 'excalidraw', version: 2, elements: [], appState: {}, files: {} }),
    });
    expect(boardRes.status).toBe(200);

    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const artRes = await app.request(`/api/notes/${created.slug}/artifacts/fig1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: pngBytes,
    });
    expect(artRes.status).toBe(200);
    const getArt = await app.request(`/api/notes/${created.slug}/artifacts/fig1`);
    expect(getArt.status).toBe(200);
    expect(getArt.headers.get('content-type')).toBe('image/png');

    // Delete note
    const delRes = await app.request(`/api/notes/${created.slug}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const listAfter = await (await app.request('/api/notes')).json();
    expect(listAfter).toEqual([]);
  });
});
