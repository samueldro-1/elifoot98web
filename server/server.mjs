// Serves the built game (www/) and keeps two counters: page opens (persisted) and tabs open now.
//
//   POST /api/visit             one page open; the app sends it once per load
//   POST /api/ping {id, where}  "this tab is still open"; the app sends it every 30 s
//   POST /api/bye  {id}         the tab is closing (sendBeacon), so it stops counting at once
//   GET  /api/stats             the numbers, as JSON
//   GET  /stats                 the numbers, as a page that refreshes itself
//   GET  /api/health            200 while the server is up (the container's health check)
//
// No dependencies: Node's own http, fs and zlib. Environment: PORT (default 3000), WWW_DIR (default
// ./www), DATA_DIR (default /data; the total survives redeploys only if that is a persistent volume),
// STATS_KEY (optional: when set, /stats and /api/stats need ?key=<it>).

import { createServer } from 'node:http';
import { createReadStream, promises as fs } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { extname, join, normalize, resolve, sep } from 'node:path';

const PORT = Number(process.env.PORT) || 3000;
const ROOT = resolve(process.env.WWW_DIR || 'www');
const DATA_DIR = process.env.DATA_DIR || '/data';
const COUNTER_FILE = join(DATA_DIR, 'counter.json');
const STATS_KEY = process.env.STATS_KEY || '';

const LIVE_WINDOW_MS = 90_000; // a tab that has not pinged for this long has gone (background tabs ping late)
const MAX_TABS = 10_000; // a ceiling on tracked tabs, so nobody can fill the memory with made-up ids
const WHERE = new Set(['game', 'watch', 'other']);

// ---------------------------------------------------------------------------------------- counters

let counter = { totalVisits: 0, since: new Date().toISOString() };
let dirty = false;
/** tab id -> { at: last ping (ms), where: 'game' | 'watch' | 'other' } */
const tabs = new Map();

try {
  const saved = JSON.parse(await fs.readFile(COUNTER_FILE, 'utf8'));
  if (Number.isSafeInteger(saved.totalVisits) && saved.totalVisits >= 0) counter.totalVisits = saved.totalVisits;
  if (typeof saved.since === 'string') counter.since = saved.since;
} catch {
  // First start, or no volume: count from zero.
}

async function saveCounter() {
  if (!dirty) return;
  dirty = false;
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(COUNTER_FILE + '.tmp', JSON.stringify(counter));
    await fs.rename(COUNTER_FILE + '.tmp', COUNTER_FILE);
  } catch (error) {
    console.warn('counter not saved:', error.message);
  }
}
setInterval(saveCounter, 10_000).unref();

function live(now = Date.now()) {
  const counts = { total: 0, game: 0, watch: 0, other: 0 };
  for (const [id, tab] of tabs) {
    if (now - tab.at > LIVE_WINDOW_MS) { tabs.delete(id); continue; }
    counts.total++;
    counts[tab.where]++;
  }
  return counts;
}

function stats() {
  return { totalVisits: counter.totalVisits, since: counter.since, liveNow: live() };
}

// ------------------------------------------------------------------------------------------ static

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json',
  '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.cur': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.zip': 'application/zip',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt', '.map', '.wasm']);
// Fetched by name, so they must always be revalidated; everything else is revalidated by date too.
const NO_STORE = new Set(['/index.html', '/ngsw.json', '/ngsw-worker.js', '/safety-worker.js', '/worker-basic.min.js']);
const gzipCache = new Map(); // path -> { mtimeMs, body }

async function serveFile(req, res, urlPath) {
  let filePath = normalize(join(ROOT, decodeURIComponent(urlPath)));
  if (filePath !== ROOT && !filePath.startsWith(ROOT + sep)) return send(res, 403, 'Forbidden');
  let info = await fs.stat(filePath).catch(() => null);
  if (info?.isDirectory()) {
    filePath = join(filePath, 'index.html');
    info = await fs.stat(filePath).catch(() => null);
  }
  if (!info) {
    // The app routes with the hash, so an unknown path without an extension is the app itself.
    if (extname(urlPath)) return send(res, 404, 'Not found');
    filePath = join(ROOT, 'index.html');
    info = await fs.stat(filePath).catch(() => null);
    if (!info) return send(res, 404, 'Not found');
  }

  const ext = extname(filePath).toLowerCase();
  const relative = '/' + filePath.slice(ROOT.length + 1).split(sep).join('/');
  const lastModified = info.mtime.toUTCString();
  res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
  res.setHeader('Last-Modified', lastModified);
  res.setHeader('Cache-Control', NO_STORE.has(relative) ? 'no-cache' : 'public, max-age=0, must-revalidate');
  res.setHeader('Vary', 'Accept-Encoding');
  const since = Date.parse(req.headers['if-modified-since'] || '');
  if (!Number.isNaN(since) && Math.floor(info.mtimeMs / 1000) <= Math.floor(since / 1000)) {
    res.writeHead(304);
    return res.end();
  }

  if (COMPRESSIBLE.has(ext) && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    let cached = gzipCache.get(filePath);
    if (!cached || cached.mtimeMs !== info.mtimeMs) {
      cached = { mtimeMs: info.mtimeMs, body: gzipSync(await fs.readFile(filePath)) };
      gzipCache.set(filePath, cached);
    }
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Length', cached.body.length);
    res.writeHead(200);
    return res.end(req.method === 'HEAD' ? undefined : cached.body);
  }

  res.setHeader('Content-Length', info.size);
  res.writeHead(200);
  if (req.method === 'HEAD') return res.end();
  createReadStream(filePath).pipe(res);
}

// --------------------------------------------------------------------------------------------- api

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req) {
  return new Promise(done => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1024) req.destroy();
    });
    req.on('end', () => {
      try { done(JSON.parse(body)); } catch { done({}); }
    });
    req.on('error', () => done({}));
  });
}

const validId = id => typeof id === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(id);
const keyOk = url => !STATS_KEY || url.searchParams.get('key') === STATS_KEY;

function statsPage() {
  const s = stats();
  const row = (label, value) => `<tr><th>${label}</th><td>${value}</td></tr>`;
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="15">
<title>Elifoot 98 — estatísticas</title>
<style>body{font:16px system-ui,sans-serif;margin:2rem;background:#0b5d1e;color:#fff}
table{border-collapse:collapse;background:#fff;color:#111;min-width:18rem}
th,td{padding:.5rem 1rem;border-bottom:1px solid #ddd;text-align:left}td{text-align:right;font-weight:700}
p{opacity:.85;font-size:14px}</style></head><body>
<h1>Elifoot 98</h1><table>
${row('Agora: total', s.liveNow.total)}
${row('Agora: na tela do jogo (jogando ou hospedando)', s.liveNow.game)}
${row('Agora: na tela de assistir (espectadores)', s.liveNow.watch)}
${row('Agora: em outras telas', s.liveNow.other)}
${row('Aberturas da página desde ' + new Date(s.since).toLocaleDateString('pt-BR'), s.totalVisits)}
</table><p>"Agora" conta abas abertas nos últimos 90 segundos. Atualiza a cada 15 segundos.</p></body></html>`;
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;

    if (path === '/api/visit' && req.method === 'POST') {
      counter.totalVisits++;
      dirty = true;
      return send(res, 204, '');
    }
    if ((path === '/api/ping' || path === '/api/bye') && req.method === 'POST') {
      const body = await readJson(req);
      if (!validId(body.id)) return send(res, 400, 'Bad id');
      if (path === '/api/bye') tabs.delete(body.id);
      else if (tabs.has(body.id) || tabs.size < MAX_TABS) {
        tabs.set(body.id, { at: Date.now(), where: WHERE.has(body.where) ? body.where : 'other' });
      }
      return send(res, 204, '');
    }
    if (path === '/api/health') return send(res, 200, 'ok');
    if (path === '/api/stats' && req.method === 'GET') {
      if (!keyOk(url)) return send(res, 403, 'Forbidden');
      return send(res, 200, JSON.stringify(stats()), 'application/json');
    }
    if ((path === '/stats' || path === '/stats/') && req.method === 'GET') {
      if (!keyOk(url)) return send(res, 403, 'Forbidden');
      return send(res, 200, statsPage(), 'text/html; charset=utf-8');
    }
    if (path.startsWith('/api/')) return send(res, 404, 'Not found');
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return await serveFile(req, res, path);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) send(res, 500, 'Error');
    else res.destroy();
  }
});

server.listen(PORT, () => console.log(`elifoot98 on :${PORT}, serving ${ROOT}, counter in ${COUNTER_FILE}`));

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    await saveCounter();
    process.exit(0);
  });
}
