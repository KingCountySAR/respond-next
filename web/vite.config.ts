import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// The browser only ever talks to :4000; API and WebSocket calls are proxied to the dev server.
const api = `http://localhost:${process.env.SERVER_PORT ?? 5174}`;

/**
 * Writes brotli and gzip copies of the built scripts and styles beside them, for the server to send
 * (`serveStatic({ precompressed: true })`): the main bundle is about a quarter the size over the wire.
 */
function precompress(): Plugin {
  let outDir = '';
  return {
    name: 'precompress',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      const assets = join(outDir, 'assets');
      for (const file of readdirSync(assets).filter((f) => /\.(js|css)$/.test(f))) {
        const path = join(assets, file);
        const body = readFileSync(path);
        writeFileSync(`${path}.br`, brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }));
        writeFileSync(`${path}.gz`, gzipSync(body, { level: 9 }));
      }
    },
  };
}

/** `src/sw.js`'s line that the build fills in. */
export const SW_BUILD_LINE = "const BUILD = { version: 'dev', assets: [] };";

/** The service worker as built: `source` with this build's files, and a version that changes with them. */
export function builtServiceWorker(source: string, indexHtml: string, assets: string[]): string {
  if (!source.includes(SW_BUILD_LINE)) throw new Error(`sw.js has no line ${SW_BUILD_LINE}`);
  const files = assets.filter((f) => !/\.(br|gz)$/.test(f)).sort();
  // index.html names every built file by its content: its hash is the build's.
  const version = createHash('sha256').update(indexHtml).update(files.join('\n')).digest('hex').slice(0, 16);
  return source.replace(SW_BUILD_LINE, `const BUILD = ${JSON.stringify({ version, assets: files.map((f) => `/assets/${f}`) })};`);
}

/**
 * Writes /sw.js (from `src/sw.js`) with the build's files, for the app to work offline. Only in
 * builds: the dev server has none, so it's always fresh.
 */
function serviceWorker(): Plugin {
  let outDir = '';
  return {
    name: 'service-worker',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      const source = readFileSync(new URL('./src/sw.js', import.meta.url), 'utf8');
      writeFileSync(join(outDir, 'sw.js'), builtServiceWorker(source, readFileSync(join(outDir, 'index.html'), 'utf8'), readdirSync(join(outDir, 'assets'))));
    },
  };
}

export default defineConfig({
  plugins: [react(), precompress(), serviceWorker()],
  server: {
    port: Number(process.env.UI_PORT ?? 4000),
    strictPort: true,
    proxy: {
      '/api': { target: api, ws: true },
      '/health': api,
    },
  },
  build: {
    // Built next to the server bundle, which serves it.
    outDir: '../dist/public',
    emptyOutDir: true,
  },
});
