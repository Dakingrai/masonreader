/*
 * Answers through Claude Code, signed in with your own Claude subscription.
 *
 * The server runs the official, unmodified `claude` program on this computer in its non-interactive
 * mode (`claude -p`), one run per question, and reads its streamed answer. It never sees or stores
 * your Claude login: Claude Code signs in through Anthropic's own flow and keeps the credentials
 * itself. Usage counts against your plan's limits, as any `claude -p` run does.
 *
 * Each run is stripped down to a plain question and answer: no tools, no MCP servers, no skills, the
 * reader's own instructions in place of Claude Code's, no saved session, in an empty folder.
 * (`--bare` would be faster but does not use a subscription login.)
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { AskEvent, AskRequest, ModelProvider } from '@paper-reader/core';
import { buildUserPrompt, SYSTEM_PROMPT } from './prompt.js';

/** Where Claude Code is usually installed, besides PATH (a double-clicked script may not load the shell's PATH). */
function candidates(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || homedir();
  const onPath = (env.PATH ?? '').split(delimiter).filter(Boolean).map((d) => join(d, 'claude'));
  return [...onPath, join(home, '.local/bin/claude'), join(home, '.claude/local/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
}

/** The `claude` program to run: PAPER_READER_CLAUDE_BIN if set, else the first one found. */
export function findClaudeCode(env: NodeJS.ProcessEnv): string | null {
  if (env.PAPER_READER_CLAUDE_BIN) return env.PAPER_READER_CLAUDE_BIN;
  for (const c of candidates(env)) {
    try {
      accessSync(c, constants.X_OK);
      return c;
    } catch {
      /* not here */
    }
  }
  return null;
}

export function claudeCodeArgs(model?: string): string[] {
  return [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--system-prompt', SYSTEM_PROMPT,
    '--tools', '',
    '--max-turns', '1',
    '--no-session-persistence',
    '--strict-mcp-config',
    '--disable-slash-commands',
    ...(model ? ['--model', model] : []),
  ];
}

/** The question as Claude Code's stream-json input: one user message, region pictures first. */
export function claudeCodeInput(req: AskRequest): string {
  const images = (req.context.images ?? []).slice(0, 4).map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } }));
  const message = { type: 'user', message: { role: 'user', content: [...images, { type: 'text', text: buildUserPrompt(req) }] } };
  return JSON.stringify(message) + '\n';
}

const SIGN_IN = 'Claude Code is not signed in. Open Terminal, run `claude`, sign in with your Claude account, then ask again.';

function explain(kind: string | undefined, text: string): string {
  if (kind === 'authentication_failed' || /not logged in|\/login/i.test(text)) return SIGN_IN;
  if (kind === 'rate_limit' || /usage limit|rate limit/i.test(text)) return `Your Claude plan's usage limit is reached for now: ${text}`;
  return text || 'Claude Code did not answer.';
}

interface Line {
  type?: string;
  subtype?: string;
  model?: string;
  error?: string;
  is_error?: boolean;
  result?: string;
  event?: { type?: string; delta?: { type?: string; text?: string } };
  message?: { content?: { type: string; text?: string }[] };
}

export class ClaudeCodeProvider implements ModelProvider {
  readonly id = 'claude';
  readonly label = 'Claude Code (your Claude subscription)';
  private dir: string;

  constructor(
    private bin: string,
    private model: string | undefined,
    private env: NodeJS.ProcessEnv,
    private run: (bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess = (b, a, o) => spawn(b, a, { ...o, stdio: ['pipe', 'pipe', 'pipe'] }),
  ) {
    // an empty folder, so no project's CLAUDE.md, settings or MCP servers are picked up
    this.dir = join(tmpdir(), 'paper-reader-claude-code');
    mkdirSync(this.dir, { recursive: true });
  }

  async *ask(req: AskRequest, signal?: AbortSignal): AsyncIterable<AskEvent> {
    // without an API key in its environment, Claude Code uses its own sign-in: your subscription
    const env = { ...this.env };
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    let child: ChildProcess;
    try {
      child = this.run(this.bin, claudeCodeArgs(this.model), { cwd: this.dir, env });
    } catch (err) {
      yield { type: 'error', message: `Could not start Claude Code (${this.bin}): ${err instanceof Error ? err.message : err}` };
      return;
    }
    const failed = new Promise<string>((resolve) => child.once('error', (e) => resolve(e.message)));
    const exited = new Promise<number | null>((resolve) => child.once('close', (code) => resolve(code)));
    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()).length > 4000 && (stderr = stderr.slice(-4000)));
    const stop = () => child.kill('SIGINT');
    signal?.addEventListener('abort', stop, { once: true });
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(claudeCodeInput(req));

    let model = this.model ?? 'claude-code';
    let started = false;
    let streamed = false;
    let error: string | null = null;
    try {
      const lines = createInterface({ input: child.stdout! });
      const start = (): AskEvent => ((started = true), { type: 'start', model });
      for await (const raw of lines) {
        if (signal?.aborted) return;
        let ev: Line;
        try {
          ev = JSON.parse(raw) as Line;
        } catch {
          continue;
        }
        if (ev.type === 'system' && ev.subtype === 'init' && ev.model) model = ev.model;
        else if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event.delta?.type === 'text_delta' && ev.event.delta.text) {
          if (!started) yield start();
          streamed = true;
          yield { type: 'delta', text: ev.event.delta.text };
        } else if (ev.type === 'assistant') {
          const text = (ev.message?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
          if (ev.error) error ??= explain(ev.error, text);
          else if (!streamed && text) {
            // an older Claude Code without partial messages: the whole answer at once
            if (!started) yield start();
            streamed = true;
            yield { type: 'delta', text };
          }
        } else if (ev.type === 'result' && ev.is_error) error ??= explain(undefined, ev.result ?? '');
      }
      const code = await Promise.race([exited, failed.then(() => -1)]);
      if (signal?.aborted) return;
      if (!error && code !== 0 && !streamed) {
        const why = await Promise.race([failed, Promise.resolve(stderr.trim())]);
        error = /ENOENT/.test(why) ? `Claude Code was not found at ${this.bin}. Install it, or set PAPER_READER_CLAUDE_BIN in .env.` : `Claude Code stopped (exit ${code}): ${why.split('\n').slice(-3).join(' ') || 'no output'}`;
      }
    } finally {
      signal?.removeEventListener('abort', stop);
      if (child.exitCode === null && !child.killed) child.kill('SIGINT');
    }
    if (error) yield { type: 'error', message: error };
    else yield { type: 'done', model };
  }
}
