// The page's build. The compiled Passport contract comes from the build `.passport-managed` links to
// (`npm run passport:link -- <passport build>`), the compiled CftToken from the build `.cft-managed` links to
// (`npm run cft:link -- <CftToken build>`); each integrity manifest's SHA-256 is pinned into the page, so the zk-config
// provider refuses circuit files of any other build. The bundle goes to `dist/`, or to `PAGE_DIST` when set (the
// page's host reads it from `PAGE_HOST_DIST`).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import wasm from 'vite-plugin-wasm';

const here = dirname(fileURLToPath(import.meta.url));
const managed = resolve(here, '.passport-managed');
const manifest = readFileSync(resolve(managed, 'account', 'compiler', 'contract-manifest.json'));
const cftManaged = resolve(here, '.cft-managed');
const cftManifest = readFileSync(resolve(cftManaged, 'compiler', 'contract-manifest.json'));
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export default defineConfig({
  root: here,
  // The build targets browsers with top-level await (esnext), which vite-plugin-wasm's output uses.
  plugins: [wasm()],
  define: {
    __PASSPORT_MANIFEST_SHA256__: JSON.stringify(sha256(manifest)),
    __CFT_MANIFEST_SHA256__: JSON.stringify(sha256(cftManifest)),
  },
  resolve: {
    alias: {
      'passport-managed': managed,
      'cft-managed': cftManaged,
      // midnight-js's indexer provider imports `{ WebSocket }` from isomorphic-ws, whose browser build has only a
      // default export.
      'isomorphic-ws': resolve(here, 'src', 'ws-shim.ts'),
      buffer: resolve(here, 'node_modules', 'buffer', 'index.js'),
      'node:buffer': resolve(here, 'node_modules', 'buffer', 'index.js'),
    },
    // The compiled contract lives outside this package; one copy of each package for it and the page.
    dedupe: [
      '@midnight-ntwrk/compact-js',
      '@midnight-ntwrk/compact-runtime',
      '@midnightntwrk/ledger-v9',
      '@midnightntwrk/onchain-runtime-v4',
      '@midnight-ntwrk/midnight-js-contracts',
      '@midnight-ntwrk/midnight-js-types',
      '@midnight-ntwrk/midnight-js-utils',
      '@midnight-ntwrk/midnight-js-indexer-public-data-provider',
      '@midnight-ntwrk/midnight-js-http-client-proof-provider',
      '@midnight-ntwrk/midnight-js-fetch-zk-config-provider',
      '@noble/curves',
      '@noble/hashes',
      '@noble/ciphers',
      'rxjs',
    ],
  },
  optimizeDeps: {
    exclude: ['@midnightntwrk/ledger-v9', '@midnightntwrk/onchain-runtime-v4', '@midnight-ntwrk/compact-runtime'],
  },
  build: {
    target: 'esnext',
    outDir: process.env.PAGE_DIST?.trim() || 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 20_000,
  },
});
