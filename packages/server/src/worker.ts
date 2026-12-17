/*
 * Cloudflare Workers entrypoint for MasonReader (paper-reader).
 *
 * Serves /api/* via Hono backed by Cloudflare R2 (env.LIBRARY),
 * and delegates all other requests to Workers Static Assets (env.ASSETS).
 */
import Anthropic from '@anthropic-ai/sdk';
import type { AskEvent, AskRequest, ModelProvider } from '@paper-reader/core';
import { createApp } from './app.js';
import { buildUserPrompt, SYSTEM_PROMPT } from './prompt.js';
import { R2Library, type R2BucketLike } from './r2-library.js';

export interface WorkerEnv {
  LIBRARY: R2BucketLike;
  ASSETS: { fetch(request: Request): Promise<Response> };
  ANTHROPIC_API_KEY?: string;
  PAPER_READER_CLAUDE_MODEL?: string;
  PAPER_READER_PROVIDER?: string;
  PAPER_READER_ALLOWED_ORIGINS?: string;
}

class WorkerClaudeProvider implements ModelProvider {
  readonly id = 'claude';
  readonly label = 'Claude API (ANTHROPIC_API_KEY)';
  private client: Anthropic;

  constructor(apiKey: string, private model: string) {
    this.client = new Anthropic({ apiKey });
  }

  async *ask(req: AskRequest, signal?: AbortSignal): AsyncIterable<AskEvent> {
    yield { type: 'start', model: this.model };
    const images = (req.context.images ?? []).slice(0, 4).map((img) => ({
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: img.mediaType, data: img.data },
    }));
    const stream = this.client.messages.stream(
      {
        model: this.model,
        max_tokens: 2000,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: [...images, { type: 'text' as const, text: buildUserPrompt(req) }] }],
      },
      signal ? { signal } : undefined,
    );
    for await (const ev of stream) {
      if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
        yield { type: 'delta', text: ev.delta.text };
      }
    }
    yield { type: 'done', model: this.model };
  }
}

class WorkerUnavailableProvider implements ModelProvider {
  readonly label: string;
  constructor(readonly id: string, private reason: string) {
    this.label = `not available: ${reason}`;
  }
  async *ask(): AsyncIterable<AskEvent> {
    yield { type: 'error', message: this.reason };
  }
}

class WorkerMockProvider implements ModelProvider {
  readonly id = 'mock';
  readonly label = 'mock answers';
  async *ask(req: AskRequest): AsyncIterable<AskEvent> {
    yield { type: 'start', model: 'mock' };
    const text = `(mock answer) You asked to ${req.action} "${req.selection.exact.slice(0, 60)}". Set the ANTHROPIC_API_KEY Worker secret for live Claude answers.`;
    yield { type: 'delta', text };
    yield { type: 'done', model: 'mock' };
  }
}

function buildProviders(env: WorkerEnv): Record<string, ModelProvider> {
  const mode = (env.PAPER_READER_PROVIDER ?? 'api').trim();
  const key = env.ANTHROPIC_API_KEY?.trim();
  let claude: ModelProvider;
  if (mode === 'mock') {
    claude = new WorkerMockProvider();
  } else if (key) {
    claude = new WorkerClaudeProvider(key, env.PAPER_READER_CLAUDE_MODEL || 'claude-sonnet-4-5');
  } else {
    claude = new WorkerUnavailableProvider(
      'claude',
      'ANTHROPIC_API_KEY secret is not configured on this Worker yet. Add it in Cloudflare Dashboard → Workers & Pages → masonreader → Settings → Variables and Secrets.',
    );
  }
  return {
    claude,
    gemini: new WorkerUnavailableProvider('gemini', 'Gemini is not connected yet.'),
    agent: new WorkerUnavailableProvider('agent', 'The coding agent is not connected yet.'),
  };
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    const extraOrigins = (env.PAPER_READER_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const app = createApp({
      library: new R2Library(env.LIBRARY),
      providers: buildProviders(env),
      allowedOrigins: ['local', ...extraOrigins],
      allowSameOrigin: true,
      skipDnsLookup: true,
      // Workers request body limit is 100 MB on Free/Standard plans.
      maxUploadBytes: 95 * 1024 * 1024,
    });

    return app.fetch(request);
  },
};
