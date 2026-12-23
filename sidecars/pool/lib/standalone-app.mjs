/**
 * Standalone HTTP host adapter replacing `sidecar_sdk` when running the
 * Account Pool UI + backend outside Antigravity (e.g. embedded in MathModel Agent).
 */

import { createServer } from 'node:http';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class StandaloneResponse {
  constructor(body, init = {}) {
    this.body = body;
    this.status = Number(init.status || 200);
    this.contentType = init.contentType || init.headers?.['Content-Type'] || init.headers?.['content-type'] || 'text/plain; charset=utf-8';
    this.headers = { ...(init.headers || {}) };
  }
}

function corsHeaders(extra = {}) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-sidecar-token, authorization',
    ...extra,
  };
}

function isLoopbackReq(req) {
  const ra = String(req.socket?.remoteAddress || '');
  return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
}

function buildPreloadScript(defaultHost = 'standalone') {
  return `;(() => {
  try {
    const sp = new URLSearchParams(location.search);
    const t = sp.get('theme');
    if (t === 'light' || t === 'dark') {
      document.documentElement.dataset.theme = t;
    }
    const host = sp.get('host') || ${JSON.stringify(defaultHost)};
    const convId = sp.get('conversationId') || null;
    window.sidecar = { standalone: true, host, conversationId: convId };
    window.addEventListener('message', (ev) => {
      try {
        if (ev?.data?.type === 'ag-pool-theme') {
          const next = ev.data.theme === 'light' ? 'light' : 'dark';
          document.documentElement.dataset.theme = next;
        }
      } catch {}
    });
  } catch {}
})();\n`;
}

export class StandaloneSidecarApp {
  constructor({
    port = Number(process.env.ANTIGRAVITY_POOL_UI_PORT || 18091),
    host = '127.0.0.1',
    buildId = null,
    hostApp = 'mathmodel',
  } = {}) {
    this.port = port;
    this.host = host;
    this.buildId = buildId;
    this.hostApp = hostApp;
    this.startedAt = new Date().toISOString();
    this.pageRoutes = new Map();
    this.apiRoutes = new Map();
    this.server = null;
  }

  page(path, handler) {
    this.pageRoutes.set(path, handler);
  }

  api(path, handler, method = 'POST') {
    const m = String(method || 'POST').toUpperCase();
    this.apiRoutes.set(`${m} ${path}`, handler);
    this.apiRoutes.set(`ANY ${path}`, handler);
  }

  async _readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
    const chunks = [];
    let total = 0;
    for await (const c of req) {
      total += c.length;
      if (total > maxBytes) throw new Error('request body too large');
      chunks.push(c);
    }
    if (!chunks.length) return {};
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    return JSON.parse(raw);
  }

  _sendResponse(res, val) {
    if (val instanceof StandaloneResponse || (val && typeof val === 'object' && 'body' in val && 'contentType' in val)) {
      const headers = corsHeaders({
        'cache-control': 'no-store',
        'content-type': val.contentType || 'application/octet-stream',
        ...(val.headers || {}),
      });
      res.writeHead(val.status || 200, headers);
      res.end(val.body ?? '');
      return;
    }
    res.writeHead(200, corsHeaders({
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    }));
    res.end(JSON.stringify(val ?? { ok: true }));
  }

  async run() {
    this.server = createServer(async (req, res) => {
      try {
        if (!isLoopbackReq(req)) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'loopback only' }));
          return;
        }

        const method = String(req.method || 'GET').toUpperCase();
        const urlObj = new URL(req.url || '/', `http://${this.host}:${this.port}`);
        const pathname = urlObj.pathname;

        if (method === 'OPTIONS') {
          res.writeHead(204, corsHeaders({ 'access-control-max-age': '86400' }));
          res.end();
          return;
        }

        if (pathname === '/__standalone/health' && method === 'GET') {
          const actualPort = this.server?.address()?.port ?? this.port;
          res.writeHead(200, corsHeaders({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }));
          res.end(JSON.stringify({
            ok: true,
            standalone: true,
            pid: process.pid,
            port: actualPort,
            buildId: this.buildId,
            hostApp: this.hostApp,
            startedAt: this.startedAt,
          }));
          return;
        }

        if (pathname === '/__standalone/shutdown' && method === 'POST') {
          res.writeHead(200, corsHeaders({ 'content-type': 'application/json; charset=utf-8' }));
          res.end(JSON.stringify({ ok: true, pid: process.pid }));
          const t = setTimeout(() => process.exit(0), 1500);
          t.unref?.();
          setTimeout(() => {
            try { this.server?.close(() => process.exit(0)); } catch { process.exit(0); }
          }, 30);
          return;
        }

        if (pathname === '/preload.js' && method === 'GET') {
          res.writeHead(200, corsHeaders({
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': 'no-store',
          }));
          res.end(buildPreloadScript(this.hostApp));
          return;
        }

        if (method === 'GET' && this.pageRoutes.has(pathname)) {
          const out = await this.pageRoutes.get(pathname)(req);
          this._sendResponse(res, out);
          return;
        }

        const apiHandler = this.apiRoutes.get(`${method} ${pathname}`) || this.apiRoutes.get(`ANY ${pathname}`);
        if (apiHandler) {
          let payload = {};
          if (method === 'GET' || method === 'HEAD') {
            payload = Object.fromEntries(urlObj.searchParams.entries());
          } else {
            payload = await this._readJsonBody(req);
          }
          const out = await apiHandler(payload, req);
          this._sendResponse(res, out);
          return;
        }

        res.writeHead(404, corsHeaders({ 'content-type': 'application/json; charset=utf-8' }));
        res.end(JSON.stringify({ ok: false, error: `not found: ${method} ${pathname}` }));
      } catch (err) {
        res.writeHead(500, corsHeaders({ 'content-type': 'application/json; charset=utf-8' }));
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });

    return this.server;
  }
}

export function writeStandaloneMarker(dataDir, info) {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'standalone-ui.json'), JSON.stringify({
      ...info,
      writtenAt: new Date().toISOString(),
    }, null, 2), 'utf8');
  } catch { /* best effort */ }
}
