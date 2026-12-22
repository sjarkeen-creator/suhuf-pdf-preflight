/**
 * Build the standalone single-file HTML distribution:
 *   dist/SUHUF-PDF-Preflight.html
 *
 * Everything (HTML, CSS, our application code, pdfjs-dist, pdf-lib and the
 * pdf.js worker) is embedded into ONE .html file that runs by double-click
 * from file:// with no server, no Node.js and no network access.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT, 'dist');
const OUT_FILE = path.join(DIST_DIR, 'SUHUF-PDF-Preflight.html');

const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));

function escapeInlineScript(code) {
  // Prevent an embedded "</script" sequence from terminating the inline block.
  return code.replace(/<\/(script)/gi, '<\\/$1');
}

function jsonForInlineScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

async function main() {
  const t0 = Date.now();

  // 1. Bundle the browser application (ESM -> single classic IIFE script).
  const bundleResult = await build({
    entryPoints: [path.join(ROOT, 'src', 'app.mjs')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['chrome100', 'edge100', 'firefox102', 'safari15.4'],
    minify: true,
    legalComments: 'none',
    charset: 'utf8',
    define: {
      'process.env.NODE_ENV': '"production"',
    },
    logLevel: 'warning',
  });
  if (!bundleResult.outputFiles || bundleResult.outputFiles.length !== 1) {
    throw new Error('Unexpected esbuild output');
  }
  const appBundle = escapeInlineScript(bundleResult.outputFiles[0].text);

  // 2. pdf.js worker source (kept as a separate embedded module -> Blob URL worker).
  const workerPath = path.join(ROOT, 'node_modules', 'pdfjs-dist', 'build', 'pdf.worker.min.mjs');
  const workerModuleSource = await fs.readFile(workerPath, 'utf8');
  // Chrome refuses module workers loaded from blob: URLs on file:// pages
  // ("Refused to cross-origin redirects of the top-level worker script").
  // The pdf.js worker has no imports, so it can be embedded as a classic worker
  // script: inline the two import.meta.url references and drop the trailing export.
  if (/^export\s/m.test(workerModuleSource.replace(/export\s*\{\s*WorkerMessageHandler\s*\}\s*;?\s*$/, ''))) {
    throw new Error('Unexpected export in pdf.worker.min.mjs besides WorkerMessageHandler');
  }
  const workerSource = workerModuleSource
    .replaceAll('import.meta.url', 'self.location.href')
    .replace(/export\s*\{\s*WorkerMessageHandler\s*\}\s*;?\s*$/, '');

  // 3. CSS + HTML template.
  const css = await fs.readFile(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  let html = await fs.readFile(path.join(ROOT, 'public', 'index.html'), 'utf8');

  if (!html.includes('<link rel="stylesheet" href="/styles.css" />')) {
    throw new Error('Stylesheet link not found in public/index.html');
  }
  // Function replacers avoid `$&` / `$'` sequences inside minified code being
  // interpreted as String.prototype.replace substitution patterns.
  html = html.replace(
    '<link rel="stylesheet" href="/styles.css" />',
    () => `<style>\n${escapeInlineScript(css)}\n  </style>`
  );

  const importMapBlock = /[ \t]*<!-- DEV-IMPORTMAP-START -->[\s\S]*?<!-- DEV-IMPORTMAP-END -->\n?/;
  const entryBlock = /[ \t]*<!-- DEV-ENTRY-START -->[\s\S]*?<!-- DEV-ENTRY-END -->/;
  if (!importMapBlock.test(html) || !entryBlock.test(html)) {
    throw new Error('Dev markers not found in public/index.html');
  }
  html = html.replace(importMapBlock, '');

  const builtAt = new Date().toISOString();
  const bootstrap = `  <script>
    /* SUHUF-PDF-PREFLIGHT-001 standalone bootstrap.
       The pdf.js worker is embedded in this file and exposed to pdf.js through a
       Blob URL so it works from file:// without any server or network access. */
    (function () {
      var workerSource = ${jsonForInlineScript(workerSource)};
      var blob = new Blob([workerSource], { type: 'text/javascript' });
      window.__SUHUF_PDF_WORKER_SRC_URL__ = URL.createObjectURL(blob);
      window.__SUHUF_STANDALONE__ = true;
    })();
  </script>
  <script>
    /* Application bundle: SUHUF-PDF-PREFLIGHT-001 + pdfjs-dist ${pkg.dependencies['pdfjs-dist']} (Apache-2.0) + pdf-lib ${pkg.dependencies['pdf-lib']} (MIT).
       All processing happens inside this browser tab; no PDF data leaves the device. */
${appBundle}
  </script>`;
  html = html.replace(entryBlock, () => bootstrap);

  const header = `<!--
  SUHUF-PDF-PREFLIGHT-001 v${pkg.version} — Standalone offline single-file build (${builtAt})
  Local-only PDF print preflight. No server, no Node.js, no uploads, no external requests.
  Bundled open-source libraries:
    - pdfjs-dist ${pkg.dependencies['pdfjs-dist']} — Apache License 2.0
    - pdf-lib ${pkg.dependencies['pdf-lib']} — MIT License
  Source project remains available separately; this file is generated by scripts/build-standalone.mjs.
-->
`;
  html = header + html;

  await fs.mkdir(DIST_DIR, { recursive: true });
  await fs.writeFile(OUT_FILE, html, 'utf8');

  const bytes = Buffer.byteLength(html, 'utf8');
  const sha256 = crypto.createHash('sha256').update(html, 'utf8').digest('hex');
  console.log(`Built ${OUT_FILE}`);
  console.log(`Size: ${(bytes / 1024 / 1024).toFixed(2)} MB (${bytes} bytes)`);
  console.log(`SHA-256: ${sha256}`);
  console.log(`Bundle: ${(appBundle.length / 1024).toFixed(0)} KB app, ${(workerSource.length / 1024).toFixed(0)} KB worker, ${(css.length / 1024).toFixed(1)} KB css`);
  console.log(`Done in ${Date.now() - t0} ms`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
