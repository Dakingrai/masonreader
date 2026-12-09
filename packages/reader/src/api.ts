/* Talking to the outside: the local server, or static files on a published site. */
import { ConflictError, emptyDoc, type AnnotationDoc, type AnnotationStore, type AskEvent, type AskRequest, type BoardDoc } from '@paper-reader/core';

function join(base: string, path: string): string {
  return base.replace(/\/+$/, '') + path;
}

/** Saves to the local paper-reader server. */
export class ServerStore implements AnnotationStore {
  readonly readonly = false;
  constructor(private base: string) {}

  async load(slug: string) {
    const res = await fetch(join(this.base, `/api/papers/${encodeURIComponent(slug)}/annotations`));
    if (!res.ok) throw new Error(`could not load annotations (${res.status})`);
    const tag = res.headers.get('etag')?.replace(/"/g, '') ?? 'none';
    return { doc: (await res.json()) as AnnotationDoc, etag: tag === 'none' ? null : tag };
  }

  async save(slug: string, doc: AnnotationDoc, etag: string | null) {
    const res = await fetch(join(this.base, `/api/papers/${encodeURIComponent(slug)}/annotations`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'If-Match': `"${etag ?? 'none'}"` },
      body: JSON.stringify(doc),
    });
    if (res.status === 409) throw new ConflictError();
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(`could not save (${res.status}): ${body.error ?? ''} ${(body.details ?? []).join('; ')}`);
    }
    return { etag: (res.headers.get('etag') ?? '').replace(/"/g, '') };
  }
}

/** Read-only: annotations exported as a static JSON file (a published research-lab site). */
export class StaticStore implements AnnotationStore {
  readonly readonly = true;
  constructor(private url: string | null) {}

  async load(slug: string) {
    if (!this.url) return { doc: emptyDoc(slug), etag: null };
    const res = await fetch(this.url);
    if (!res.ok) return { doc: emptyDoc(slug), etag: null };
    return { doc: (await res.json()) as AnnotationDoc, etag: null };
  }

  async save(): Promise<{ etag: string }> {
    throw new Error('this reader is read-only');
  }
}

/** Streams an answer from the server. Calls onEvent for each event; resolves when the stream ends. */
/** Renames a paper on the server (its title in meta.json); returns the title as saved. */
export async function renamePaper(base: string, slug: string, title: string): Promise<string> {
  const res = await fetch(join(base, `/api/papers/${encodeURIComponent(slug)}`), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  const body = (await res.json().catch(() => ({}))) as { title?: string; error?: string };
  if (!res.ok || !body.title) throw new Error(body.error ?? `rename failed (${res.status})`);
  return body.title;
}

/** Records active reading time (in seconds) for a paper on the server. */
export async function reportReadingTime(base: string, slug: string, seconds: number, keepalive = false): Promise<void> {
  const res = await fetch(join(base, `/api/papers/${encodeURIComponent(slug)}/reading-time`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ seconds }),
    keepalive,
  });
  if (!res.ok) throw new Error(`could not record reading time (${res.status})`);
}

export async function askStream(base: string, req: AskRequest, onEvent: (e: AskEvent) => void, signal?: AbortSignal): Promise<void> {
  let res: Response;
  try {
    res = await fetch(join(base, '/api/ask'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(req),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if ((err as Error).name === 'AbortError') return;
    onEvent({ type: 'error', message: 'Could not reach the paper-reader server. Is it running?' });
    return;
  }
  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => ({}));
    onEvent({ type: 'error', message: body.error ?? `the server answered ${res.status}` });
    return;
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let i: number;
      while ((i = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of chunk.split('\n')) {
          if (line.startsWith('data:')) {
            try {
              onEvent(JSON.parse(line.slice(5).trim()) as AskEvent);
            } catch {
              /* ignore a malformed event */
            }
          }
        }
      }
    }
  } catch (err) {
    if ((err as Error).name !== 'AbortError') onEvent({ type: 'error', message: 'The answer was cut off.' });
  }
}

/** Loads and saves the board (an Excalidraw scene) through the server, with the same conflict check. */
export interface BoardStore {
  readonly readonly: boolean;
  load(slug: string): Promise<{ board: BoardDoc | null; etag: string | null; storedArtifacts?: string[] }>;
  save(slug: string, board: BoardDoc, etag: string | null): Promise<{ etag: string; storedArtifacts?: string[] }>;
  saveArtifact?(slug: string, id: string, file: { mimeType: string; dataURL: string }): Promise<void>;
}

function parseArtifactHeader(res: Response): string[] {
  return (res.headers.get('x-board-artifacts') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export class ServerBoardStore implements BoardStore {
  readonly readonly = false;
  constructor(private base: string) {}

  async load(slug: string) {
    const res = await fetch(join(this.base, `/api/papers/${encodeURIComponent(slug)}/board`));
    if (!res.ok) throw new Error(`could not load the board (${res.status})`);
    const tag = res.headers.get('etag')?.replace(/"/g, '') ?? 'none';
    return {
      board: (await res.json()) as BoardDoc | null,
      etag: tag === 'none' ? null : tag,
      storedArtifacts: parseArtifactHeader(res),
    };
  }

  async save(slug: string, board: BoardDoc, etag: string | null) {
    const res = await fetch(join(this.base, `/api/papers/${encodeURIComponent(slug)}/board`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'If-Match': `"${etag ?? 'none'}"` },
      body: JSON.stringify(board),
    });
    if (res.status === 409) throw new ConflictError();
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(`could not save the board (${res.status}): ${body.error ?? ''} ${(body.details ?? []).join('; ')}`);
    }
    return {
      etag: (res.headers.get('etag') ?? '').replace(/"/g, ''),
      storedArtifacts: parseArtifactHeader(res),
    };
  }

  async saveArtifact(slug: string, id: string, file: { mimeType: string; dataURL: string }) {
    const res = await fetch(join(this.base, `/api/papers/${encodeURIComponent(slug)}/artifacts/${encodeURIComponent(id)}`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(file),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(`could not save artifact (${res.status}): ${body.error ?? ''}`);
    }
  }
}

/** Read-only: a board exported as a static .excalidraw file. */
export class StaticBoardStore implements BoardStore {
  readonly readonly = true;
  constructor(private url: string | null) {}
  async load() {
    if (!this.url) return { board: null, etag: null };
    const res = await fetch(this.url);
    return { board: res.ok ? ((await res.json()) as BoardDoc) : null, etag: null };
  }
  async save(): Promise<{ etag: string }> {
    throw new Error('this board is read-only');
  }
}
