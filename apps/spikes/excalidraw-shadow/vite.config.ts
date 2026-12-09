import { defineConfig } from 'vite';

export default defineConfig({
  define: { 'process.env.IS_PREACT': JSON.stringify('false') },
  server: { port: 5174 },
  build: { target: 'es2022' },
});
