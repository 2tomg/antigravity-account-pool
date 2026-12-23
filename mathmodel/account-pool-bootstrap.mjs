/**
 * Non-blocking main-process bootstrap injected into MathModel Desktop.
 *
 * Ensures both:
 *   1. Antigravity Account Pool relay + Anthropic gateway (127.0.0.1:18090)
 *   2. Standalone Account Pool Liquid Glass UI server (127.0.0.1:18091)
 * are running whenever MathModel Desktop starts, even if Antigravity isn't open.
 */

import { existsSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { app, protocol, session } from 'electron';
import { createAgyAcpResolver, findAgyCli } from './agy-acp-adapter.mjs';

const LOCAL_APP_DATA = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
const DATA_DIR = join(LOCAL_APP_DATA, 'AntigravityAccountPool');
const LOG_DIR = join(DATA_DIR, 'logs');
const LOG_FILE = join(LOG_DIR, 'mathmodel-bootstrap.log');

function log(msg) {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(LOG_FILE, `${new Date().toISOString()} [mathmodel-bootstrap] ${msg}\n`, 'utf8');
  } catch { /* ignore */ }
}

function readMarker() {
  try {
    const p = join(DATA_DIR, 'mathmodel-plugin.json');
    if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8'));
  } catch { /* ignore */ }
  return null;
}

const DEFAULT_GEMINI_CONTEXT_TOKENS = 512000;

function resolveGeminiContextTokens(model) {
  const raw = String(model || '').trim();
  if (!raw || /\[1m\]$/i.test(raw)) return undefined;
  const stripped = raw.replace(/\[\d+m\]$/i, '').trim();
  const leaf = stripped.split('/').pop() || stripped;
  const bare = leaf.includes(':') ? leaf.split(':').pop() : leaf;
  if (!/^gemini(?:-|$)/i.test(bare)) return undefined;
  if (/(?:^|[-_])(?:embedding|tts)(?:[-_]|$)/i.test(bare)) return undefined;
  const marker = readMarker();
  const cfg = Number(marker?.geminiContextTokens);
  if (Number.isFinite(cfg) && cfg >= 100000 && cfg <= 1048576) {
    return Math.round(cfg);
  }
  return DEFAULT_GEMINI_CONTEXT_TOKENS;
}

globalThis.__agPoolResolveGeminiContext = resolveGeminiContextTokens;

globalThis.__agPoolSetBuiltinMcp = (endpoint) => {
  globalThis.__agPoolBuiltinMcpEndpoint = endpoint || null;
  if (endpoint?.baseUrl) {
    const servers = Array.isArray(endpoint.servers) ? endpoint.servers.join(',') : '';
    log(`captured builtin MCP endpoint (${endpoint.baseUrl}; servers=${servers || 'none'})`);
  } else {
    log('cleared builtin MCP endpoint');
  }
};

const initialMarker = readMarker();
globalThis.__agPoolResolveAdapter = createAgyAcpResolver({
  relayPort: Number(initialMarker?.relayPort || 18090),
  appProxyPort: Number(initialMarker?.appProxyPort || 24088),
  log,
});
log(`registered ACP adapter resolver (agy=${findAgyCli() || 'not-found'})`);

function installCspPatch(uiPort = 18091) {
  try {
    const portNum = Number(uiPort || 18091);
    const allow = `http://127.0.0.1:${portNum} http://localhost:${portNum}`;
    const rewriteCsp = (csp) => {
      if (typeof csp !== 'string' || !csp.trim()) return csp;
      if (csp.includes(`127.0.0.1:${portNum}`) && csp.includes(`localhost:${portNum}`)) return csp;
      if (/frame-src\s+/i.test(csp)) {
        return csp.replace(/frame-src\s+/i, (m) => `${m}${allow} `);
      }
      if (/frame-src\s*;/i.test(csp)) {
        return csp.replace(/frame-src\s*;/i, `frame-src 'self' ${allow};`);
      }
      return `${csp.replace(/;\s*$/, '')}; frame-src 'self' ${allow}`;
    };

    try {
      const origHandle = protocol?.handle;
      if (typeof origHandle === 'function') {
        let loggedRewrite = false;
        const wrappedHandle = function wrappedProtocolHandle(scheme, handler) {
          if (typeof handler !== 'function') {
            return origHandle.call(protocol, scheme, handler);
          }
          const wrappedHandler = async (request, ...rest) => {
            const res = await handler(request, ...rest);
            try {
              if (res && typeof res.headers?.get === 'function') {
                const csp = res.headers.get('content-security-policy');
                if (csp) {
                  const nextCsp = rewriteCsp(csp);
                  if (nextCsp && nextCsp !== csp) {
                    const headers = new Headers(res.headers);
                    headers.set('content-security-policy', nextCsp);
                    if (!loggedRewrite) {
                      loggedRewrite = true;
                      log(`applied CSP frame-src rewrite on scheme=${scheme} (:${portNum})`);
                    }
                    return new Response(res.body, {
                      status: res.status,
                      statusText: res.statusText,
                      headers,
                    });
                  }
                }
              }
            } catch (e) {
              log(`protocol.handle CSP rewrite error: ${e?.message || e}`);
            }
            return res;
          };
          return origHandle.call(protocol, scheme, wrappedHandler);
        };
        Object.defineProperty(protocol, 'handle', {
          value: wrappedHandle,
          configurable: true,
          writable: true,
        });
        log(`patched protocol.handle CSP for frame-src :${portNum}`);
        return;
      }
    } catch (e) {
      log(`protocol.handle wrap failed, falling back to webRequest: ${e?.message || e}`);
    }

    app.whenReady().then(() => {
      try {
        session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
          try {
            const headers = details?.responseHeaders;
            if (!headers) return callback({});
            let changed = false;
            const nextHeaders = { ...headers };
            for (const key of Object.keys(nextHeaders)) {
              if (key.toLowerCase() === 'content-security-policy') {
                const val = nextHeaders[key];
                if (Array.isArray(val)) {
                  const updated = val.map((item) => rewriteCsp(item));
                  if (updated.some((v, idx) => v !== val[idx])) {
                    nextHeaders[key] = updated;
                    changed = true;
                  }
                } else if (typeof val === 'string') {
                  const updated = rewriteCsp(val);
                  if (updated !== val) {
                    nextHeaders[key] = updated;
                    changed = true;
                  }
                }
              }
            }
            if (changed) {
              callback({ responseHeaders: nextHeaders });
            } else {
              callback({});
            }
          } catch {
            callback({});
          }
        });
        log(`registered webRequest CSP fallback for frame-src :${portNum}`);
      } catch (err) {
        log(`webRequest CSP fallback failed: ${err?.message || err}`);
      }
    }).catch((err) => {
      log(`app.whenReady CSP fallback error: ${err?.message || err}`);
    });
  } catch (err) {
    log(`installCspPatch error: ${err?.message || err}`);
  }
}

installCspPatch(Number(readMarker()?.uiPort || 18091));

function resolvePluginSidecarDir(marker) {
  const cands = [];
  if (marker?.pluginDir) cands.push(join(marker.pluginDir, 'sidecars', 'pool'));
  if (marker?.sourceDir) cands.push(join(marker.sourceDir, 'sidecars', 'pool'));
  cands.push(join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-account-pool', 'sidecars', 'pool'));
  for (const d of cands) {
    if (d && existsSync(join(d, 'relay-daemon.mjs')) && existsSync(join(d, 'main.mjs'))) {
      return d;
    }
  }
  return null;
}

function resolveNodeExecutable(marker) {
  const cands = [];
  if (marker?.nodeExe) cands.push(marker.nodeExe);
  cands.push('C:\\Program Files\\nodejs\\node.exe');
  cands.push(join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'));
  for (const p of cands) {
    if (p && existsSync(p)) return { exe: p, isElectron: false };
  }
  try {
    const out = execFileSync('where.exe', ['node.exe'], { encoding: 'utf8', timeout: 2500, windowsHide: true });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && existsSync(s));
    if (first) return { exe: first, isElectron: false };
  } catch { /* ignore */ }
  return { exe: process.execPath, isElectron: Boolean(process.versions?.electron) };
}

function buildChildEnv({ keepElectronRunAsNode = false } = {}) {
  const env = { ...process.env };
  if (keepElectronRunAsNode) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return env;
}

async function probeOk(url, timeoutMs = 1200) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    return await r.json().catch(() => ({ ok: true }));
  } catch {
    return null;
  }
}

async function ensureDaemons() {
  const marker = readMarker();
  const relayPort = Number(marker?.relayPort || 18090);
  const uiPort = Number(marker?.uiPort || 18091);
  const poolDir = resolvePluginSidecarDir(marker);

  if (!poolDir) {
    log('account-pool sidecar directory not found; skipped startup');
    return;
  }

  const nodeInfo = resolveNodeExecutable(marker);
  const spawnOpts = {
    detached: true,
    cwd: poolDir,
    env: buildChildEnv({ keepElectronRunAsNode: nodeInfo.isElectron }),
    stdio: 'ignore',
    windowsHide: true,
  };

  const relayHealth = await probeOk(`http://127.0.0.1:${relayPort}/__pool/health`);
  if (!relayHealth) {
    try {
      const child = spawn(nodeInfo.exe, [
        join(poolDir, 'relay-daemon.mjs'),
        '--port', String(relayPort),
      ], spawnOpts);
      child.unref();
      log(`spawned relay daemon on :${relayPort} (pid=${child.pid})`);
    } catch (e) {
      log(`failed to spawn relay daemon: ${e?.message || e}`);
    }
  }

  const uiHealth = await probeOk(`http://127.0.0.1:${uiPort}/__standalone/health`);
  if (!uiHealth) {
    try {
      const child = spawn(nodeInfo.exe, [
        join(poolDir, 'main.mjs'),
        '--standalone',
        '--port', String(uiPort),
        '--host-app', 'mathmodel',
      ], spawnOpts);
      child.unref();
      log(`spawned standalone UI server on :${uiPort} (pid=${child.pid})`);
    } catch (e) {
      log(`failed to spawn standalone UI server: ${e?.message || e}`);
    }
  }
}

setTimeout(() => {
  ensureDaemons().catch((e) => log(`bootstrap error: ${e?.message || e}`));
}, 150);
