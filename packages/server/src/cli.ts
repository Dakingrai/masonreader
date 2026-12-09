/*
 * paper-reader serve [--library <dir>] [--port <n>]
 *
 * Reads .env from the current folder if there is one. Listens on 127.0.0.1 only.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { Library } from './library.js';
import { providersFromEnv } from './providers.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main() {
  const cmd = process.argv[2];
  if (cmd !== 'serve') {
    console.log('usage: paper-reader serve [--library <dir>] [--port <n>]');
    process.exit(cmd ? 1 : 0);
  }

  for (const f of ['.env', '../../.env']) {
    if (existsSync(f)) {
      process.loadEnvFile(f);
      break;
    }
  }

  const env = process.env;
  // `||` rather than `??`: an empty line in .env (KEY=) means "not set"
  const libRoot = arg('library') || env.PAPER_READER_LIBRARY || join(homedir(), 'paper-reader-library');
  const port = Number(arg('port') || env.PORT || 4310);
  const library = new Library(libRoot.replace(/^~(?=$|\/)/, homedir()));
  await library.init();

  const here = dirname(fileURLToPath(import.meta.url));
  const staticCandidates = [resolve(here, '../../../apps/standalone/dist'), resolve(here, '../../apps/standalone/dist')];
  const staticDir = staticCandidates.find((d) => existsSync(join(d, 'index.html')));

  const extra = (env.PAPER_READER_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const providers = providersFromEnv(env);
  // PAPER_READER_ALLOW_PRIVATE_LINKS=1 lets "add by link" reach this computer (the end-to-end tests use it)
  const allowPrivateLinks = process.env.PAPER_READER_ALLOW_PRIVATE_LINKS === '1';
  const app = createApp({ library, providers, allowedOrigins: ['local', ...extra], ...(staticDir ? { staticDir } : {}), ...(allowPrivateLinks ? { allowPrivateLinks } : {}) });

  serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, (info) => {
    console.log(`paper-reader server on http://127.0.0.1:${info.port}`);
    console.log(`  library: ${library.root}`);
    console.log(`  claude:  ${(providers.claude as { label?: string }).label ?? providers.claude!.id}`);
    if (staticDir) console.log(`  app:     http://127.0.0.1:${info.port}/`);
    else console.log('  app:     not built; run `npm run dev` for the app, or `npm run build` first');
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
