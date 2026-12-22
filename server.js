import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const HOST = '127.0.0.1';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const ALLOWED_ROOTS = [
  { prefix: '/src/', dir: path.join(__dirname, 'src') },
  { prefix: '/vendor/pdfjs/', dir: path.join(__dirname, 'node_modules', 'pdfjs-dist', 'build') },
  { prefix: '/vendor/pdf-lib/', dir: path.join(__dirname, 'node_modules', 'pdf-lib', 'dist') },
  { prefix: '/', dir: path.join(__dirname, 'public') },
];

function resolveSafePath(urlPath) {
  const cleanUrl = urlPath.split('?')[0].split('#')[0];
  const target = cleanUrl === '/' ? '/index.html' : cleanUrl;

  for (const root of ALLOWED_ROOTS) {
    if (target.startsWith(root.prefix)) {
      const rel = target.slice(root.prefix.length);
      const resolved = path.resolve(root.dir, rel);
      if (resolved.startsWith(root.dir)) {
        return resolved;
      }
    }
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed (Local Static Server Only)');
    return;
  }

  if ((req.url || '').split('?')[0] === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  const filePath = resolveSafePath(req.url || '/');
  if (!filePath) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const data = await fs.readFile(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
});

server.listen(PORT, HOST, () => {
  console.log(`SUHUF-PDF-PREFLIGHT-001 running locally at http://${HOST}:${PORT}`);
});
