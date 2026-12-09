/* Model providers. Each turns an AskRequest into a stream of AskEvents. */
import Anthropic from '@anthropic-ai/sdk';
import type { AskEvent, AskRequest, ModelProvider } from '@paper-reader/core';
import { ClaudeCodeProvider, findClaudeCode } from './claude-code.js';
import { buildUserPrompt, SYSTEM_PROMPT } from './prompt.js';

/** The user turn: any region images first, then the text prompt. */
export function buildUserContent(req: AskRequest): Anthropic.MessageParam['content'] {
  const images = (req.context.images ?? []).slice(0, 4).map((img) => ({
    type: 'image' as const,
    source: { type: 'base64' as const, media_type: img.mediaType, data: img.data },
  }));
  return [...images, { type: 'text' as const, text: buildUserPrompt(req) }];
}

export class ClaudeProvider implements ModelProvider {
  readonly id = 'claude';
  readonly label = 'Claude API (ANTHROPIC_API_KEY)';
  private client: Anthropic;

  constructor(apiKey: string, private model: string) {
    this.client = new Anthropic({ apiKey });
  }

  async *ask(req: AskRequest, signal?: AbortSignal): AsyncIterable<AskEvent> {
    yield { type: 'start', model: this.model };
    const stream = this.client.messages.stream(
      {
        model: this.model,
        max_tokens: 2000,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: buildUserContent(req) }],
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

/** Streams a fixed answer. For trying the UI without a key, and for tests. */
export class MockProvider implements ModelProvider {
  readonly id = 'mock';
  readonly label = 'mock answers';
  constructor(private delayMs = 15) {}

  async *ask(req: AskRequest, signal?: AbortSignal): AsyncIterable<AskEvent> {
    yield { type: 'start', model: 'mock' };
    const where = req.selection.page ? `on page ${req.selection.page}` : 'in your notes';
    const what = req.selection.exact.trim() ? `"${req.selection.exact.slice(0, 60)}"` : 'the selected region';
    const imgs = req.context.images?.length ? ` with ${req.context.images.length} image(s)` : '';
    const words = `(mock answer) You asked to ${req.action} ${what} ${where}${imgs}. For real answers, sign in to Claude Code or set ANTHROPIC_API_KEY.`.split(' ');
    for (const w of words) {
      if (signal?.aborted) return;
      if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
      yield { type: 'delta', text: w + ' ' };
    }
    yield { type: 'done', model: 'mock' };
  }
}

/** Says why a model is not available, as a stream, so the UI shows it in place of an answer. */
export class UnavailableProvider implements ModelProvider {
  readonly label: string;
  constructor(readonly id: string, private reason: string) {
    this.label = `not available: ${reason}`;
  }
  async *ask(): AsyncIterable<AskEvent> {
    yield { type: 'error', message: this.reason };
  }
}

/**
 * Which Claude answers, from PAPER_READER_PROVIDER:
 * - `auto` (or unset): Claude Code with your subscription if it is installed, else the API key.
 * - `claude-code`: only Claude Code. `api`: only the API key. `mock`: canned answers.
 */
export function providersFromEnv(env: NodeJS.ProcessEnv, find: (env: NodeJS.ProcessEnv) => string | null = findClaudeCode): Record<string, ModelProvider> {
  const mode = (env.PAPER_READER_PROVIDER || 'auto').trim();
  const key = env.ANTHROPIC_API_KEY;
  const api = () => new ClaudeProvider(key!, env.PAPER_READER_CLAUDE_MODEL || 'claude-sonnet-5-5');
  const code = (bin: string) => new ClaudeCodeProvider(bin, env.PAPER_READER_CLAUDE_CODE_MODEL || undefined, env);
  const bin = mode === 'auto' || mode === 'claude-code' ? find(env) : null;
  let claude: ModelProvider;
  if (mode === 'mock') claude = new MockProvider();
  else if (mode === 'api') claude = key ? api() : new UnavailableProvider('claude', 'PAPER_READER_PROVIDER=api but no ANTHROPIC_API_KEY is set. Add it to .env and restart.');
  else if (mode === 'claude-code')
    claude = bin ? code(bin) : new UnavailableProvider('claude', 'Claude Code was not found. Install it (https://code.claude.com), or set PAPER_READER_CLAUDE_BIN in .env, and restart.');
  else if (bin) claude = code(bin);
  else if (key) claude = api();
  else
    claude = new UnavailableProvider(
      'claude',
      'No way to reach Claude: install Claude Code and sign in with your Claude account (https://code.claude.com), or set ANTHROPIC_API_KEY in .env, then restart. PAPER_READER_PROVIDER=mock tries the UI.',
    );
  return {
    claude,
    gemini: new UnavailableProvider('gemini', 'Gemini is not connected yet.'),
    agent: new UnavailableProvider('agent', 'The coding agent is not connected yet.'),
  };
}
