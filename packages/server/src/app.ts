/*
 * HTTP API. Binds to 127.0.0.1 only (see cli.ts): this server holds your API keys and your library,
 * so it is never meant to be reachable from other machines.
 *
 *   GET    /api/health
 *   GET    /api/papers                       list the library
 *   POST   /api/papers                       add a PDF (raw bytes; X-Filename, optional X-Title, X-Source-Url)
 *   GET    /api/papers/:slug                 one paper's meta
 *   GET    /api/papers/:slug/pdf             the PDF
 *   GET    /api/papers/:slug/annotations     the annotations document (ETag header)
 *   POST   /api/papers/from-url              add a paper from a link: { "url": "…" } (arXiv, OpenReview, a PDF, …)
 *   PATCH  /api/papers/:slug                 change its details: { title, authors, affiliation, sourceUrl, published }
 *   POST   /api/papers/:slug/reading-time    add active reading seconds: { seconds }
 *   PUT    /api/papers/:slug/annotations     save it (If-Match: the ETag you loaded, or "none")
 *   GET    /api/papers/:slug/board           the board (Excalidraw scene), or null (ETag header)
 *   PUT    /api/papers/:slug/board           save it (If-Match, as for annotations)
 *   GET    /api/papers/:slug/artifacts       list media artifacts saved for this paper
 *   GET    /api/papers/:slug/artifacts/:id   one media artifact's raw bytes
 *   PUT    /api/papers/:slug/artifacts/:id   save one media artifact into <slug>/artifacts/
 *   GET    /api/notes                        list cross-paper synthesis notes
 *   POST   /api/notes                        create a note
 *   GET    /api/notes/:slug                  load one note (ETag header)
 *   PUT    /api/notes/:slug                  save one note (If-Match header)
 *   DELETE /api/notes/:slug                  delete one note
 *   GET    /api/notes/:slug/board            load the note's Excalidraw board (ETag header)
 *   PUT    /api/notes/:slug/board            save the note's Excalidraw board (If-Match header)
 *   GET    /api/notes/:slug/artifacts/:id    load one note artifact's raw bytes
 *   PUT    /api/notes/:slug/artifacts/:id    save one note artifact into _notes/<slug>/artifacts/
 *   POST   /api/ask                          stream an answer (server-sent events of AskEvent)
 *
 * Browsers on other sites can reach localhost, so every request that carries an Origin header must
 * come from an allowed origin; otherwise it is refused before any work is done.
 */
import { fetchPdf } from './fetch-pdf.js';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { ConflictError, type AskRequest, type ModelProvider } from '@paper-reader/core';
import { decodeDataUrl, InvalidError, NotFoundError, type CreateNoteOptions, type LibraryStore } from './store.js';

export interface AppOptions {
  library: LibraryStore;
  providers: Record<string, ModelProvider>;
  allowedOrigins: string[];
  /** Allow requests whose Origin matches the request's own host (used in hosted Workers). */
  allowSameOrigin?: boolean;
  /** Skip Node DNS lookups in fetchPdf (used in Cloudflare Workers). */
  skipDnsLookup?: boolean;
  /** Folder with the built standalone app, served at / when present. */
  staticDir?: string;
  maxUploadBytes?: number;
  /** Let "add by link" reach this computer and the local network (for tests only). */
  allowPrivateLinks?: boolean;
}

const MAX_BOARD_BYTES = 50 * 1024 * 1024;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.map': 'application/json',
};

function originAllowed(origin: string, allowed: string[], reqUrl?: string, allowSameOrigin = false): boolean {
  if (allowed.includes(origin)) return true;
  if (allowSameOrigin && reqUrl) {
    try {
      if (new URL(reqUrl).origin === origin) return true;
    } catch {
      /* ignore */
    }
  }
  // the standalone app in dev (Vite) and when served by this server
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) && allowed.includes('local');
}

export function createApp(opts: AppOptions): Hono {
  const { library, providers } = opts;
  const allowed = opts.allowedOrigins;
  const allowSameOrigin = Boolean(opts.allowSameOrigin);
  const maxUpload = opts.maxUploadBytes ?? 200 * 1024 * 1024;
  const app = new Hono();

  app.use('/api/*', async (c, next) => {
    const origin = c.req.header('origin');
    if (origin && !originAllowed(origin, allowed, c.req.url, allowSameOrigin)) {
      return c.json({ error: `origin ${origin} is not allowed; add it to PAPER_READER_ALLOWED_ORIGINS` }, 403);
    }
    await next();
  });
  app.use(
    '/api/*',
    cors({
      origin: (origin, c) => (originAllowed(origin, allowed, c.req.url, allowSameOrigin) ? origin : null),
      allowHeaders: ['Content-Type', 'If-Match', 'X-Filename', 'X-Title', 'X-Source-Url'],
      exposeHeaders: ['ETag', 'X-Board-Artifacts'],
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      maxAge: 600,
    }),
  );

  app.onError((err, c) => {
    if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
    if (err instanceof InvalidError) return c.json({ error: err.message, details: err.details }, 400);
    if (err instanceof ConflictError) return c.json({ error: err.message }, 409);
    console.error(err);
    return c.json({ error: 'internal error' }, 500);
  });

  app.get('/api/health', (c) =>
    c.json({ ok: true, library: library.root, models: Object.fromEntries(Object.entries(providers).map(([k, p]) => [k, p.id])) }),
  );

  app.get('/api/papers', async (c) => c.json(await library.list()));

  app.post('/api/papers', async (c) => {
    const len = Number(c.req.header('content-length') ?? 0);
    if (len > maxUpload) throw new InvalidError(`PDF is larger than ${Math.round(maxUpload / 1e6)} MB`);
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (bytes.length > maxUpload) throw new InvalidError(`PDF is larger than ${Math.round(maxUpload / 1e6)} MB`);
    const filename = decodeURIComponent(c.req.header('x-filename') ?? 'paper.pdf');
    const title = c.req.header('x-title');
    const sourceUrl = c.req.header('x-source-url');
    const { meta, created } = await library.addPdf(bytes, filename, {
      ...(title ? { title: decodeURIComponent(title) } : {}),
      ...(sourceUrl ? { sourceUrl } : {}),
    });
    return c.json(meta, created ? 201 : 200);
  });

  app.post('/api/papers/from-url', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { url?: unknown } | null;
    if (!body || typeof body.url !== 'string') throw new InvalidError('send { "url": "…" }');
    const { bytes, filename, sourceUrl } = await fetchPdf(body.url, {
      maxBytes: maxUpload,
      ...(opts.allowPrivateLinks ? { allowPrivate: true } : {}),
      ...(opts.skipDnsLookup ? { skipDnsLookup: true } : {}),
    });
    const { meta, created } = await library.addPdf(bytes, filename, { sourceUrl });
    return c.json(meta, created ? 201 : 200);
  });

  app.get('/api/papers/:slug', async (c) => {
    const meta = await library.meta(c.req.param('slug'));
    if (!meta) throw new NotFoundError('paper');
    return c.json(meta);
  });

  app.patch('/api/papers/:slug', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InvalidError('send the details to change as JSON');
    return c.json(await library.update(c.req.param('slug'), body));
  });

  app.post('/api/papers/:slug/reading-time', async (c) => {
    let body: { seconds?: unknown } | null = null;
    try {
      const raw = await c.req.text();
      body = raw ? (JSON.parse(raw) as { seconds?: unknown }) : null;
    } catch {
      body = null;
    }
    if (!body || typeof body !== 'object' || typeof body.seconds !== 'number') {
      throw new InvalidError('send { "seconds": number }');
    }
    return c.json(await library.addReadingTime(c.req.param('slug'), body.seconds));
  });

  app.get('/api/papers/:slug/pdf', async (c) => {
    const slug = c.req.param('slug');
    const bytes = await library.loadPdf(slug);
    if (!bytes) throw new NotFoundError('paper');
    return c.body(bytes, 200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-cache' });
  });

  app.get('/api/papers/:slug/annotations', async (c) => {
    const { doc, etag } = await library.loadAnnotations(c.req.param('slug'));
    c.header('ETag', etag ? `"${etag}"` : '"none"');
    return c.json(doc);
  });

  app.put('/api/papers/:slug/annotations', async (c) => {
    const ifMatch = c.req.header('if-match');
    if (!ifMatch) return c.json({ error: 'If-Match header is required' }, 428);
    const tag = ifMatch.replace(/^W\//, '').replace(/"/g, '');
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new InvalidError('body is not JSON');
    }
    const { etag } = await library.saveAnnotations(c.req.param('slug'), body, tag === 'none' ? null : tag);
    c.header('ETag', `"${etag}"`);
    return c.json({ ok: true });
  });

  app.get('/api/papers/:slug/board', async (c) => {
    const { board, etag, storedArtifacts } = await library.loadBoard(c.req.param('slug'));
    c.header('ETag', etag ? `"${etag}"` : '"none"');
    if (storedArtifacts.length) c.header('X-Board-Artifacts', storedArtifacts.join(','));
    return c.json(board);
  });

  app.put('/api/papers/:slug/board', async (c) => {
    const ifMatch = c.req.header('if-match');
    if (!ifMatch) return c.json({ error: 'If-Match header is required' }, 428);
    if (Number(c.req.header('content-length') ?? 0) > MAX_BOARD_BYTES) throw new InvalidError('board is larger than 50 MB');
    const tag = ifMatch.replace(/^W\//, '').replace(/"/g, '');
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new InvalidError('body is not JSON');
    }
    const { etag, storedArtifacts } = await library.saveBoard(c.req.param('slug'), body, tag === 'none' ? null : tag);
    c.header('ETag', `"${etag}"`);
    if (storedArtifacts.length) c.header('X-Board-Artifacts', storedArtifacts.join(','));
    return c.json({ ok: true, storedArtifacts });
  });

  app.get('/api/papers/:slug/artifacts', async (c) => c.json(await library.listArtifacts(c.req.param('slug'))));

  app.get('/api/papers/:slug/artifacts/:id', async (c) => {
    const art = await library.loadArtifact(c.req.param('slug'), c.req.param('id'));
    if (!art) throw new NotFoundError('artifact');
    return c.body(art.data, 200, {
      'Content-Type': art.mimeType,
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
  });

  app.put('/api/papers/:slug/artifacts/:id', async (c) => {
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const ct = (c.req.header('content-type') ?? '').toLowerCase();
    if (ct.startsWith('application/json')) {
      const body = (await c.req.json().catch(() => null)) as { dataURL?: unknown; mimeType?: unknown } | null;
      if (!body || typeof body.dataURL !== 'string') throw new InvalidError('send { "dataURL": "data:…" }');
      const decoded = decodeDataUrl(body.dataURL);
      if (!decoded) throw new InvalidError('dataURL is not a valid data: URL');
      const mime = typeof body.mimeType === 'string' && body.mimeType ? body.mimeType : decoded.mimeType;
      return c.json(await library.saveArtifact(slug, id, decoded.bytes, mime));
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    return c.json(await library.saveArtifact(slug, id, bytes, ct || 'application/octet-stream'));
  });

  app.get('/api/notes', async (c) => c.json(await library.listNotes()));

  app.post('/api/notes', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InvalidError('body must be a JSON object');
    const { note, etag } = await library.createNote(body as CreateNoteOptions);
    c.header('ETag', `"${etag}"`);
    return c.json(note, 201);
  });

  app.get('/api/notes/:slug', async (c) => {
    const { note, etag } = await library.loadNote(c.req.param('slug'));
    c.header('ETag', `"${etag}"`);
    return c.json(note);
  });

  app.put('/api/notes/:slug', async (c) => {
    const ifMatch = c.req.header('if-match');
    const tag = ifMatch ? ifMatch.replace(/^W\//, '').replace(/"/g, '') : null;
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new InvalidError('body is not JSON');
    }
    const { note, etag } = await library.saveNote(c.req.param('slug'), body, tag === 'none' ? null : tag);
    c.header('ETag', `"${etag}"`);
    return c.json(note);
  });

  app.delete('/api/notes/:slug', async (c) => {
    await library.deleteNote(c.req.param('slug'));
    return c.json({ ok: true });
  });

  app.get('/api/notes/:slug/board', async (c) => {
    const { board, etag, storedArtifacts } = await library.loadNoteBoard(c.req.param('slug'));
    c.header('ETag', etag ? `"${etag}"` : '"none"');
    if (storedArtifacts.length) c.header('X-Board-Artifacts', storedArtifacts.join(','));
    return c.json(board);
  });

  app.put('/api/notes/:slug/board', async (c) => {
    const ifMatch = c.req.header('if-match');
    if (!ifMatch) return c.json({ error: 'If-Match header is required' }, 428);
    if (Number(c.req.header('content-length') ?? 0) > MAX_BOARD_BYTES) throw new InvalidError('board is larger than 50 MB');
    const tag = ifMatch.replace(/^W\//, '').replace(/"/g, '');
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new InvalidError('body is not JSON');
    }
    const { etag, storedArtifacts } = await library.saveNoteBoard(c.req.param('slug'), body, tag === 'none' ? null : tag);
    c.header('ETag', `"${etag}"`);
    if (storedArtifacts.length) c.header('X-Board-Artifacts', storedArtifacts.join(','));
    return c.json({ ok: true, storedArtifacts });
  });

  app.get('/api/notes/:slug/artifacts/:id', async (c) => {
    const art = await library.loadNoteArtifact(c.req.param('slug'), c.req.param('id'));
    if (!art) throw new NotFoundError('artifact');
    return c.body(art.data, 200, {
      'Content-Type': art.mimeType,
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
  });

  app.put('/api/notes/:slug/artifacts/:id', async (c) => {
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const ct = (c.req.header('content-type') ?? '').toLowerCase();
    if (ct.startsWith('application/json')) {
      const body = (await c.req.json().catch(() => null)) as { dataURL?: unknown; mimeType?: unknown } | null;
      if (!body || typeof body.dataURL !== 'string') throw new InvalidError('send { "dataURL": "data:…" }');
      const decoded = decodeDataUrl(body.dataURL);
      if (!decoded) throw new InvalidError('dataURL is not a valid data: URL');
      const mime = typeof body.mimeType === 'string' && body.mimeType ? body.mimeType : decoded.mimeType;
      return c.json(await library.saveNoteArtifact(slug, id, decoded.bytes, mime));
    }
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    return c.json(await library.saveNoteArtifact(slug, id, bytes, ct || 'application/octet-stream'));
  });

  app.post('/api/ask', async (c) => {
    let req: AskRequest;
    try {
      req = (await c.req.json()) as AskRequest;
    } catch {
      throw new InvalidError('body is not JSON');
    }
    const sel = req?.selection;
    const hasSomething = !!sel && (sel.exact?.trim() || req.context?.images?.length || req.question?.trim());
    if (!sel || typeof sel.exact !== 'string' || !(sel.page === null || typeof sel.page === 'number') || !hasSomething) {
      throw new InvalidError('selection is required: text, a region image, or a question');
    }
    const images = req.context?.images ?? [];
    if (images.length > 4 || images.some((i) => !['image/jpeg', 'image/png'].includes(i.mediaType) || typeof i.data !== 'string' || i.data.length > 6_000_000)) {
      throw new InvalidError('at most 4 JPEG or PNG images of up to about 4 MB each');
    }
    const provider = providers[req.model ?? 'claude'];
    if (!provider) throw new InvalidError(`unknown model "${req.model}"`);
    const request: AskRequest = {
      slug: req.slug,
      model: req.model ?? 'claude',
      action: req.action ?? 'ask',
      question: req.question ?? '',
      selection: req.selection,
      context: req.context ?? {},
    };
    return streamSSE(c, async (stream) => {
      const ac = new AbortController();
      stream.onAbort(() => ac.abort());
      try {
        for await (const ev of provider.ask(request, ac.signal)) {
          await stream.writeSSE({ data: JSON.stringify(ev) });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await stream.writeSSE({ data: JSON.stringify({ type: 'error', message }) });
      }
    });
  });

  if (opts.staticDir) {
    const staticDir = opts.staticDir;
    app.get('*', async (c) => {
      const [{ readFile }, { extname, join, normalize: normPath, resolve }] = await Promise.all([
        import('node:fs/promises'),
        import('node:path'),
      ]);
      const root = resolve(staticDir);
      const url = new URL(c.req.url);
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith('/')) rel += 'index.html';
      const file = normPath(join(root, rel));
      if (!file.startsWith(root)) return c.notFound();
      try {
        const data = await readFile(file);
        return c.body(data, 200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' });
      } catch {
        // single-page app: unknown paths get index.html
        const index = await readFile(join(root, 'index.html')).catch(() => null);
        return index ? c.body(index, 200, { 'Content-Type': MIME['.html']! }) : c.notFound();
      }
    });
  }

  return app;
}
