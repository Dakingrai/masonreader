import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, normalize } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

// Excalidraw's fonts, served by the app itself at /excalidraw/fonts/ so the board works offline.
// (The CJK font "Xiaolai" is left to Excalidraw's CDN fallback: it is most of the size.)
const fontsDir = join(dirname(createRequire(import.meta.url).resolve('@excalidraw/excalidraw')), 'fonts');

function excalidrawFonts(): Plugin {
  return {
    name: 'excalidraw-fonts',
    configureServer(server) {
      server.middlewares.use('/excalidraw/fonts', (req, res, next) => {
        const file = normalize(join(fontsDir, decodeURIComponent((req.url ?? '').split('?')[0]!)));
        if (!file.startsWith(fontsDir) || !existsSync(file) || statSync(file).isDirectory()) return next();
        res.setHeader('Content-Type', file.endsWith('.ttf') ? 'font/ttf' : 'font/woff2');
        createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      const walk = (dir: string, rel: string) => {
        for (const name of readdirSync(dir)) {
          const r = rel ? `${rel}/${name}` : name;
          if (r === 'Xiaolai') continue;
          const p = join(dir, name);
          if (statSync(p).isDirectory()) walk(p, r);
          else this.emitFile({ type: 'asset', fileName: `excalidraw/fonts/${r}`, source: readFileSync(p) });
        }
      };
      walk(fontsDir, '');
    },
  };
}

export default defineConfig({
  define: { 'process.env.IS_PREACT': JSON.stringify('false') },
  plugins: [excalidrawFonts()],
  server: {
    port: 5173,
    proxy: { '/api': 'http://127.0.0.1:4310' },
  },
  build: { target: 'es2022' },
});
