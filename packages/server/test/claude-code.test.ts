import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AskEvent, AskRequest } from '@paper-reader/core';
import { ClaudeCodeProvider, claudeCodeArgs, findClaudeCode } from '../src/claude-code.js';
import { providersFromEnv } from '../src/providers.js';

/**
 * A stand-in for the `claude` program: records what it was given, then prints the stream-json
 * lines Claude Code prints (shapes copied from a real run) for the case named in FAKE_MODE.
 */
const FAKE = `#!/usr/bin/env node
const fs = require('fs');
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.writeFileSync(process.env.FAKE_OUT, JSON.stringify({ args: process.argv.slice(2), input, cwd: process.cwd(), hasKey: 'ANTHROPIC_API_KEY' in process.env }));
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  const mode = process.env.FAKE_MODE;
  if (mode === 'crash') { process.stderr.write('boom: something broke\\n'); process.exit(2); }
  out({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', tools: [], apiKeySource: 'none' });
  if (mode === 'auth') {
    out({ type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] } });
    out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
    return;
  }
  if (mode !== 'old') {
    for (const t of ['The method ', 'patches ', 'layers.']) out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } } });
  }
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'The method patches layers.' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'The method patches layers.' });
});
`;

const REQ: AskRequest = {
  slug: 'p',
  model: 'claude',
  action: 'explain',
  question: '',
  selection: { exact: 'we patch the residual stream', page: 3 },
  context: { title: 'A paper', pageText: 'page text', before: '', after: '', format: 'plain', images: [{ mediaType: 'image/jpeg', data: 'AAAA' }] },
};

let dir: string;
let bin: string;
const outFile = () => join(dir, 'out.json');

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pr-claude-code-'));
  bin = join(dir, 'claude');
  await writeFile(bin, FAKE);
  await chmod(bin, 0o755);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

async function run(mode: string, extra: NodeJS.ProcessEnv = {}, path = bin) {
  const env = { ...process.env, FAKE_MODE: mode, FAKE_OUT: outFile(), ANTHROPIC_API_KEY: 'sk-should-not-be-passed', ...extra };
  const events: AskEvent[] = [];
  for await (const ev of new ClaudeCodeProvider(path, undefined, env).ask(REQ)) events.push(ev);
  return events;
}

describe('Claude Code provider', () => {
  it('streams the answer and names the model Claude Code used', async () => {
    const events = await run('ok');
    expect(events[0]).toEqual({ type: 'start', model: 'claude-opus-5-5' });
    expect(events.filter((e) => e.type === 'delta').map((e) => (e as { text: string }).text).join('')).toBe('The method patches layers.');
    expect(events.at(-1)).toEqual({ type: 'done', model: 'claude-opus-5-5' });
  });

  it('runs a plain, tool-less question with the reader instructions, and sends the picture first', async () => {
    await run('ok');
    const seen = JSON.parse(await readFile(outFile(), 'utf8'));
    expect(seen.args).toEqual(claudeCodeArgs());
    expect(seen.args[seen.args.indexOf('--tools') + 1]).toBe('');
    expect(seen.args).toContain('--no-session-persistence');
    expect(seen.args).not.toContain('--bare'); // bare mode would not use the subscription
    const msg = JSON.parse(seen.input.trim());
    expect(msg.type).toBe('user');
    expect(msg.message.content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } });
    expect(msg.message.content[1].text).toContain('we patch the residual stream');
    expect(seen.cwd).toContain('paper-reader-claude-code');
  });

  it('does not pass an API key on, so Claude Code uses your subscription sign-in', async () => {
    await run('ok');
    expect(JSON.parse(await readFile(outFile(), 'utf8')).hasKey).toBe(false);
  });

  it('says how to sign in when Claude Code is not signed in', async () => {
    const events = await run('auth');
    expect(events).toEqual([{ type: 'error', message: expect.stringContaining('run `claude`, sign in') }]);
  });

  it('takes the whole answer from an older Claude Code without partial messages', async () => {
    const events = await run('old');
    expect(events.filter((e) => e.type === 'delta')).toEqual([{ type: 'delta', text: 'The method patches layers.' }]);
  });

  it('reports a crash with what Claude Code printed', async () => {
    const events = await run('crash');
    expect(events).toEqual([{ type: 'error', message: expect.stringMatching(/exit 2.*boom: something broke/) }]);
  });

  it('reports a missing program', async () => {
    const events = await run('ok', {}, join(dir, 'nope'));
    expect(events).toEqual([{ type: 'error', message: expect.stringContaining('not found') }]);
  });
});

describe('choosing how Claude answers', () => {
  const found = (): string | null => '/x/claude';
  const none = (): string | null => null;
  const label = (env: NodeJS.ProcessEnv, find = found) => (providersFromEnv(env, find).claude as unknown as { label: string }).label;

  it('prefers Claude Code (your subscription) when it is installed', () => {
    expect(label({ ANTHROPIC_API_KEY: 'k' })).toMatch(/Claude Code/);
  });
  it('falls back to the API key', () => {
    expect(label({ ANTHROPIC_API_KEY: 'k' }, none)).toMatch(/API/);
  });
  it('can be told which', () => {
    expect(label({ PAPER_READER_PROVIDER: 'api', ANTHROPIC_API_KEY: 'k' })).toMatch(/API/);
    expect(label({ PAPER_READER_PROVIDER: 'claude-code' }, none)).toMatch(/not found/);
    expect(label({ PAPER_READER_PROVIDER: 'mock' })).toBe('mock answers');
  });
  it('explains both ways when neither is there', () => {
    expect(label({}, none)).toMatch(/install Claude Code.*ANTHROPIC_API_KEY/);
  });
  it('finds claude on PATH, or where the installer puts it', async () => {
    expect(findClaudeCode({ PATH: dir, HOME: '/nowhere' })).toBe(bin);
    expect(findClaudeCode({ PATH: '', HOME: '/nowhere', PAPER_READER_CLAUDE_BIN: '/custom/claude' })).toBe('/custom/claude');
  });
});
