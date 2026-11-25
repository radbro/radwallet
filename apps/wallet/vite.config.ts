import { defineConfig, type Alias, type Plugin } from 'vite';
import preact from '@preact/preset-vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeBuildStamp, stampServiceWorker } from './sw-stamp.js';

// one version, from the root package.json — the manifest is checked against it
// at assemble time, so the UI can never drift from what ships
const VERSION = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
).version;

const here = (p: string) => new URL(p, import.meta.url).pathname;

/**
 * Stamp the EMITTED service worker. vite copies public/ into outDir before it
 * writes the bundle, so by `writeBundle` dist/sw.js exists and this is the
 * only place that can see both it and the list of emitted files. The stamp is
 * the version plus a hash of the sorted emitted file names: no clock, no
 * paths, no mtimes, so the release zips stay reproducible. A new build with
 * different files gets a new cache name, which makes the browser install the
 * new worker and drop the old cache. Every mode that copies public/ gets it
 * (the demo and android copies are never registered, but stamping them keeps
 * the placeholder out of every shipped file).
 */
function stampServiceWorkerPlugin(): Plugin {
  return {
    name: 'radwallet-stamp-sw',
    apply: 'build',
    enforce: 'post',
    writeBundle: {
      order: 'post',
      handler(options, bundle) {
        if (!options.dir) return;
        const file = join(options.dir, 'sw.js');
        if (!existsSync(file)) return; // a mode with no public/ copy has no worker
        const stamp = computeBuildStamp(VERSION, Object.keys(bundle));
        writeFileSync(file, stampServiceWorker(readFileSync(file, 'utf8'), stamp));
      },
    },
  };
}


const alias: Alias[] = [
  { find: /^@radwallet\/core$/, replacement: here('../../packages/core/src/index.ts') },
];

// Five build targets from one codebase:
//   vite build                    → dist/         (extension popup + PWA)
//   vite build --mode singlefile  → dist-demo/    (one self-contained HTML,
//                                    demo-mode chain data, for phone testing
//                                    anywhere — no server, no network)
//   vite build --mode pages       → ../../docs/   (the live PWA, committed for
//                                    GitHub Pages so phones can install it;
//                                    demo build lands in docs/demo/)
//   vite build --mode android     → dist-mobile/  (the Capacitor WebView build:
//                                    same app as dist/, but no service worker —
//                                    the WebView already serves these files off
//                                    local disk, and a SW on top is a second
//                                    cache to invalidate for no benefit.)
//   vite build --mode background  → dist-bg/       (extension background worker,
//                                    bundled so it can hold the session keyring.
//                                    Emitted as a CLASSIC script so ONE file
//                                    loads both as a Chrome MV3 service worker
//                                    and as a Firefox MV3 event page.)
export default defineConfig(({ mode }) => {
  const single = mode === 'singlefile' || mode === 'pages-demo';
  const mobile = mode === 'android';
  const outDirs: Record<string, string> = {
    singlefile: 'dist-demo',
    android: 'dist-mobile',
    pages: '../../docs',
    'pages-demo': '../../docs/demo',
    background: 'dist-bg',
  };
  if (mode === 'background') {
    return {
      define: { __APP_VERSION__: JSON.stringify(VERSION) },
      build: {
        outDir: outDirs.background,
        emptyOutDir: true,
        target: 'es2022',
        lib: {
          entry: here('./src/background-entry.ts'),
          // classic script, not a module: one bundle then loads BOTH as a
          // Chrome MV3 service worker and as a Firefox MV3 event page.
          formats: ['iife'],
          name: 'radwalletBackground',
          fileName: () => 'background.js',
        },
        rollupOptions: { output: { inlineDynamicImports: true } },
      },
      resolve: { alias },
    };
  }
  return {
    base: './',
    plugins: [preact(), ...(single ? [viteSingleFile()] : []), stampServiceWorkerPlugin()],
    define: {
      __APP_VERSION__: JSON.stringify(VERSION),
      ...(single ? { 'import.meta.env.VITE_DEMO': JSON.stringify('1') } : {}),
      ...(mobile ? { 'import.meta.env.VITE_MOBILE': JSON.stringify('1') } : {}),
    },
    build: {
      outDir: outDirs[mode] ?? 'dist',
      emptyOutDir: true,
      target: 'es2022',
    },
    resolve: { alias },
  };
});
