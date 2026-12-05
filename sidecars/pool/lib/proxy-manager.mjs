/**
 * Embedded proxy engine lifecycle & per-account routing manager (Mihomo core +
 * pure-Node fallback for plain HTTP/SOCKS5 nodes).
 *
 * State lives in %LOCALAPPDATA%\AntigravityAccountPool\proxies.json (separate
 * from pool.json so background quota writes never overwrite proxy settings).
 * Mihomo listens on loopback ports (24100+) mapped 1:1 to proxy nodes so every
 * account simultaneously routes through its assigned proxy node & exit IP.
 */

import {
  existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, chmodSync, readdirSync, rmSync,
  statSync, truncateSync, openSync, readSync, closeSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { gunzipSync } from 'node:zlib';

import { resolveDataDir } from './dpapi.mjs';
import { requestViaProxy, fetchTextViaProxy } from './proxy-http.mjs';
import { normalizeProxyType } from './proxy-parser.mjs';

const SYNC_LOCKS = new Map();
const MIHOMO_ALIVE_CACHE = new Map(); // dataDir -> { checkedAt, ctrlPort, alive }
const MIHOMO_ALIVE_TTL_MS = 10000;
const DELAY_TEST_URL = 'http://www.gstatic.com/generate_204';
let OUTBOUND_IFACE_CACHE = null; // { checkedAt, value }
const OUTBOUND_IFACE_TTL_MS = 5000;

export function invalidateMihomoAliveCache(dataDir = resolveDataDir()) {
  MIHOMO_ALIVE_CACHE.delete(dataDir);
}

export function proxiesFileFor(dataDir = resolveDataDir()) {
  return join(dataDir, 'proxies.json');
}

export function proxyRuntimeFileFor(dataDir = resolveDataDir()) {
  return join(dataDir, 'proxy-runtime.json');
}

export function managedCorePath(dataDir = resolveDataDir()) {
  return join(dataDir, 'bin', process.platform === 'win32' ? 'mihomo.exe' : 'mihomo');
}

export function emptyProxyStore() {
  return {
    version: 1,
    globalProxyId: null,
    appProxyMode: 'inherit', // 'inherit' (follow globalProxyId) | 'direct' | 'node'
    appProxyId: null,
    corePath: null,
    subscriptions: [],
    proxies: [],
    accountProxies: {},
  };
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch { /* fallback if SharedArrayBuffer restricted */ }
}

function ensureProxyDirs(dataDir) {
  for (const d of [dataDir, join(dataDir, 'bin'), join(dataDir, 'proxy'), join(dataDir, 'logs')]) {
    if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
  }
}

export function loadProxyStore(dataDir = resolveDataDir()) {
  ensureProxyDirs(dataDir);
  const file = proxiesFileFor(dataDir);
  if (!existsSync(file)) return emptyProxyStore();
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const store = { ...emptyProxyStore(), ...raw };
    store.appProxyMode = ['inherit', 'direct', 'node'].includes(store.appProxyMode) ? store.appProxyMode : 'inherit';
    store.appProxyId = store.appProxyMode === 'node' ? (store.appProxyId || null) : null;
    store.subscriptions = Array.isArray(raw?.subscriptions) ? raw.subscriptions : [];
    store.proxies = Array.isArray(raw?.proxies) ? raw.proxies : [];
    store.accountProxies = raw?.accountProxies && typeof raw.accountProxies === 'object' ? { ...raw.accountProxies } : {};
    pruneProxyStore(store);
    return store;
  } catch {
    return emptyProxyStore();
  }
}

/** Atomic write matching savePool(). */
export function saveProxyStore(store, dataDir = resolveDataDir()) {
  ensureProxyDirs(dataDir);
  pruneProxyStore(store);
  const file = proxiesFileFor(dataDir);
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  const tmp = `${file}.${suffix}.tmp`;
  const payload = JSON.stringify(store, null, 2);
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        renameSync(tmp, file);
        try { chmodSync(file, 0o600); } catch { /* ignore */ }
        return store;
      } catch (e) {
        lastErr = e;
        if ((e?.code === 'EPERM' || e?.code === 'EBUSY' || e?.code === 'EACCES') && attempt < 3) {
          sleepSync(15 * (attempt + 1));
          continue;
        }
        throw e;
      }
    }
    throw lastErr;
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

/** Clear dangling global/per-account proxy refs (and deleted account entries if validAccountIds provided). */
export function pruneProxyStore(store, validAccountIds = null) {
  if (!store || typeof store !== 'object') return store;
  const nodeIds = new Set((store.proxies || []).map((p) => p?.id).filter(Boolean));
  if (store.globalProxyId && !nodeIds.has(store.globalProxyId)) {
    store.globalProxyId = null;
  }
  if (!['inherit', 'direct', 'node'].includes(store.appProxyMode)) {
    store.appProxyMode = 'inherit';
  }
  if (store.appProxyMode === 'node') {
    if (!store.appProxyId || !nodeIds.has(store.appProxyId)) {
      store.appProxyMode = 'inherit';
      store.appProxyId = null;
    }
  } else {
    store.appProxyId = null;
  }
  const acctSet = validAccountIds ? new Set(validAccountIds) : null;
  const nextAcct = {};
  for (const [accId, cfg] of Object.entries(store.accountProxies || {})) {
    if (acctSet && !acctSet.has(accId)) continue;
    if (!cfg || typeof cfg !== 'object') continue;
    const mode = cfg.mode === 'direct' || cfg.mode === 'node' ? cfg.mode : 'inherit';
    if (mode === 'inherit') continue;
    if (mode === 'direct') {
      nextAcct[accId] = { mode: 'direct', proxyId: null };
    } else if (cfg.proxyId && nodeIds.has(cfg.proxyId)) {
      nextAcct[accId] = { mode: 'node', proxyId: cfg.proxyId };
    }
  }
  store.accountProxies = nextAcct;
  return store;
}

export function publicProxyNode(node, runtime = null) {
  return {
    id: node.id,
    name: node.name,
    type: node.type,
    server: node.server,
    port: node.port,
    sourceFormat: node.sourceFormat || 'unknown',
    subscriptionId: node.subscriptionId ?? null,
    latencyMs: node.latencyMs ?? null,
    exitIp: node.exitIp ?? null,
    lastTestedAt: node.lastTestedAt ?? null,
    lastError: node.lastError ?? null,
    listenerPort: runtime?.listeners?.[node.id] ?? null,
  };
}

export function publicProxySubscription(sub) {
  return {
    id: sub.id,
    name: sub.name,
    url: sub.url,
    format: sub.format || 'auto',
    nodeCount: sub.nodeCount ?? 0,
    userInfo: sub.userInfo ?? null,
    updatedAt: sub.updatedAt ?? null,
    lastError: sub.lastError ?? null,
  };
}

export function getAccountProxySetting(store, accountId) {
  if (!accountId || !store?.accountProxies?.[accountId]) {
    return { mode: 'inherit', proxyId: null };
  }
  const raw = store.accountProxies[accountId];
  const mode = raw.mode === 'direct' || raw.mode === 'node' ? raw.mode : 'inherit';
  return { mode, proxyId: mode === 'node' ? (raw.proxyId || null) : null };
}

export function resolveEffectiveProxyNode(store, accountId) {
  if (!store) return { mode: 'inherit', proxyId: null, node: null, inherited: false };
  const pref = getAccountProxySetting(store, accountId);
  if (pref.mode === 'direct') {
    return { mode: 'direct', proxyId: null, node: null, inherited: false };
  }
  if (pref.mode === 'node' && pref.proxyId) {
    const node = (store.proxies || []).find((p) => p.id === pref.proxyId) || null;
    if (node) return { mode: 'node', proxyId: node.id, node, inherited: false };
  }
  if (store.globalProxyId) {
    const gNode = (store.proxies || []).find((p) => p.id === store.globalProxyId) || null;
    if (gNode) return { mode: 'inherit', proxyId: gNode.id, node: gNode, inherited: true };
  }
  return { mode: 'inherit', proxyId: null, node: null, inherited: false };
}

export function resolveEffectiveAppProxyNode(store) {
  if (!store) return { mode: 'inherit', proxyId: null, node: null, inherited: false };
  const mode = ['inherit', 'direct', 'node'].includes(store.appProxyMode) ? store.appProxyMode : 'inherit';
  if (mode === 'direct') {
    return { mode: 'direct', proxyId: null, node: null, inherited: false };
  }
  if (mode === 'node' && store.appProxyId) {
    const node = (store.proxies || []).find((p) => p.id === store.appProxyId) || null;
    if (node) return { mode: 'node', proxyId: node.id, node, inherited: false };
  }
  if (store.globalProxyId) {
    const gNode = (store.proxies || []).find((p) => p.id === store.globalProxyId) || null;
    if (gNode) return { mode: 'inherit', proxyId: gNode.id, node: gNode, inherited: true };
  }
  return { mode: 'inherit', proxyId: null, node: null, inherited: false };
}

export function upsertImportedProxies(store, nodes, { subscription = null, replaceSubscriptionNodes = false } = {}) {
  const now = new Date().toISOString();
  let subId = subscription?.id || null;

  if (subscription?.url) {
    const existingSub = store.subscriptions.find(
      (s) => (subId && s.id === subId) || s.url === subscription.url
    );
    if (existingSub) {
      subId = existingSub.id;
      existingSub.name = subscription.name || existingSub.name;
      existingSub.format = subscription.format || existingSub.format;
      existingSub.userInfo = subscription.userInfo ?? existingSub.userInfo;
      existingSub.nodeCount = nodes.length;
      existingSub.updatedAt = now;
      existingSub.lastError = null;
    } else {
      subId = subId || createHash('sha1').update(subscription.url).digest('hex').slice(0, 12);
      store.subscriptions.push({
        id: subId,
        name: subscription.name || '订阅',
        url: subscription.url,
        format: subscription.format || 'auto',
        userInfo: subscription.userInfo ?? null,
        nodeCount: nodes.length,
        updatedAt: now,
        lastError: null,
      });
    }
  }

  let removed = 0;
  const incomingIds = new Set(nodes.map((n) => n.id));
  if (replaceSubscriptionNodes && subId) {
    const before = store.proxies.length;
    store.proxies = store.proxies.filter((p) => p.subscriptionId !== subId || incomingIds.has(p.id));
    removed = before - store.proxies.length;
  }

  let added = 0;
  let updated = 0;
  for (const n of nodes) {
    const idx = store.proxies.findIndex((p) => p.id === n.id);
    if (idx >= 0) {
      const prev = store.proxies[idx];
      store.proxies[idx] = {
        ...prev,
        name: n.name,
        type: n.type,
        server: n.server,
        port: n.port,
        config: n.config,
        sourceFormat: n.sourceFormat,
        subscriptionId: subId ?? prev.subscriptionId ?? null,
        updatedAt: now,
      };
      updated++;
    } else {
      store.proxies.push({
        id: n.id,
        name: n.name,
        type: n.type,
        server: n.server,
        port: n.port,
        config: n.config,
        sourceFormat: n.sourceFormat,
        subscriptionId: subId,
        latencyMs: null,
        exitIp: null,
        lastTestedAt: null,
        lastError: null,
        addedAt: now,
        updatedAt: now,
      });
      added++;
    }
  }

  pruneProxyStore(store);
  return { added, updated, removed, total: nodes.length, subscriptionId: subId };
}

function cloneCleanConfig(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => cloneCleanConfig(item));
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    out[k] = cloneCleanConfig(v);
  }
  return out;
}

function stableJson(val) {
  if (val === null || val === undefined || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map((x) => stableJson(x)).join(',')}]`;
  const keys = Object.keys(val).filter((k) => val[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(val[k])}`).join(',')}}`;
}

function setOptStr(obj, key, val) {
  const s = String(val ?? '').trim();
  if (s) obj[key] = s;
  else delete obj[key];
}

/**
 * Edit an existing proxy node in place while preserving its node ID so all
 * global, client, and per-account bindings stay intact.
 */
export function updateProxyNode(store, proxyId, patch = {}) {
  if (!store || !Array.isArray(store.proxies)) {
    return { ok: false, error: '代理存储未初始化' };
  }
  const idx = store.proxies.findIndex((p) => p && p.id === proxyId);
  if (idx < 0) {
    return { ok: false, error: '代理节点不存在' };
  }

  const prev = store.proxies[idx];
  const hasRaw = patch.rawConfig !== undefined;
  let cfg;
  if (hasRaw) {
    if (!patch.rawConfig || typeof patch.rawConfig !== 'object' || Array.isArray(patch.rawConfig)) {
      return { ok: false, error: '原始配置必须是 JSON 对象' };
    }
    cfg = cloneCleanConfig(patch.rawConfig);
  } else {
    cfg = cloneCleanConfig(prev.config && typeof prev.config === 'object' ? prev.config : {});
  }

  const rawType = patch.type !== undefined ? patch.type : (cfg.type ?? prev.type);
  const type = normalizeProxyType(rawType);
  if (!type || type === 'direct' || type === 'reject' || type === 'dns') {
    return { ok: false, error: '不支持的代理协议类型' };
  }

  const rawServer = patch.server !== undefined ? patch.server : (cfg.server ?? prev.server ?? '');
  const server = String(rawServer).trim().replace(/^\[(.+)\]$/, '$1');
  if (!server || /\s/.test(server)) {
    return { ok: false, error: '服务器地址不能为空或包含空格' };
  }

  const rawPort = patch.port !== undefined ? patch.port : (cfg.port ?? prev.port);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: '端口必须是 1-65535 之间的整数' };
  }

  const rawName = patch.name !== undefined ? patch.name : (cfg.name ?? prev.name ?? '');
  const name = String(rawName).trim() || `${server}:${port}`;

  if (!hasRaw && patch.fields && typeof patch.fields === 'object' && !Array.isArray(patch.fields)) {
    const f = patch.fields;
    if ('uuid' in f) setOptStr(cfg, 'uuid', f.uuid);
    if ('password' in f) setOptStr(cfg, 'password', f.password);
    if ('username' in f) setOptStr(cfg, 'username', f.username);
    if ('cipher' in f) setOptStr(cfg, 'cipher', f.cipher);
    if ('flow' in f) setOptStr(cfg, 'flow', f.flow);
    if ('obfs' in f) setOptStr(cfg, 'obfs', f.obfs);
    if ('obfsPassword' in f) setOptStr(cfg, 'obfs-password', f.obfsPassword);
    if ('congestionController' in f) setOptStr(cfg, 'congestion-controller', f.congestionController);
    if ('udpRelayMode' in f) setOptStr(cfg, 'udp-relay-mode', f.udpRelayMode);

    if ('alterId' in f) {
      if (f.alterId === '' || f.alterId === null || f.alterId === undefined) {
        delete cfg.alterId;
      } else {
        const aid = Number(f.alterId);
        if (!Number.isInteger(aid) || aid < 0 || aid > 65535) {
          return { ok: false, error: 'alterId 必须是 0-65535 之间的整数' };
        }
        cfg.alterId = aid;
      }
    }

    if ('tls' in f) {
      if (type === 'vless' || type === 'vmess') cfg.tls = Boolean(f.tls);
      else if (f.tls) cfg.tls = true;
      else delete cfg.tls;
    }
    if ('udp' in f) cfg.udp = Boolean(f.udp);
    if ('skipCertVerify' in f) {
      if (f.skipCertVerify) cfg['skip-cert-verify'] = true;
      else delete cfg['skip-cert-verify'];
    }
    if ('clientFingerprint' in f) setOptStr(cfg, 'client-fingerprint', f.clientFingerprint);

    if ('sni' in f) {
      const sniVal = String(f.sni ?? '').trim();
      if (type === 'vless' || type === 'vmess') {
        delete cfg.sni;
        if (sniVal) cfg.servername = sniVal;
        else delete cfg.servername;
      } else {
        delete cfg.servername;
        if (sniVal) cfg.sni = sniVal;
        else delete cfg.sni;
      }
    }

    if ('alpn' in f) {
      const alpnArr = Array.isArray(f.alpn)
        ? f.alpn.map((x) => String(x || '').trim()).filter(Boolean)
        : String(f.alpn ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      if (alpnArr.length) cfg.alpn = alpnArr;
      else delete cfg.alpn;
    }

    if ('realityPublicKey' in f || 'realityShortId' in f || 'realityMlkem768' in f) {
      const prevRo = cfg['reality-opts'] && typeof cfg['reality-opts'] === 'object' ? { ...cfg['reality-opts'] } : {};
      const pbk = 'realityPublicKey' in f ? String(f.realityPublicKey ?? '').trim() : String(prevRo['public-key'] ?? '').trim();
      const sid = 'realityShortId' in f ? String(f.realityShortId ?? '').trim() : String(prevRo['short-id'] ?? '').trim();
      if (pbk) {
        const nextRo = { ...prevRo, 'public-key': pbk };
        if (sid) nextRo['short-id'] = sid;
        else delete nextRo['short-id'];
        if ('realityMlkem768' in f) nextRo['support-x25519mlkem768'] = Boolean(f.realityMlkem768);
        cfg['reality-opts'] = nextRo;
      } else {
        delete cfg['reality-opts'];
      }
    }

    if ('network' in f) {
      const netRaw = String(f.network ?? 'tcp').trim().toLowerCase() || 'tcp';
      const netType = netRaw === 'httpupgrade' ? 'ws' : (netRaw === 'splithttp' ? 'xhttp' : netRaw);
      cfg.network = netType;
      if (netType !== 'ws') delete cfg['ws-opts'];
      if (netType !== 'grpc') delete cfg['grpc-opts'];
      if (netType !== 'h2') delete cfg['h2-opts'];
      if (netType !== 'http') delete cfg['http-opts'];
      if (netType !== 'xhttp') delete cfg['xhttp-opts'];

      const hasPath = 'transportPath' in f;
      const hasHost = 'transportHost' in f;
      const hasSvc = 'grpcServiceName' in f;
      const hasXhttpMode = 'xhttpMode' in f;
      const tPath = hasPath ? String(f.transportPath ?? '').trim() : undefined;
      const tHost = hasHost ? String(f.transportHost ?? '').trim() : undefined;
      const gSvc = hasSvc ? String(f.grpcServiceName ?? '').trim() : undefined;
      const xMode = hasXhttpMode ? String(f.xhttpMode ?? '').trim() : undefined;

      if (netType === 'ws') {
        const ws = cfg['ws-opts'] && typeof cfg['ws-opts'] === 'object' ? { ...cfg['ws-opts'] } : {};
        if (hasPath) ws.path = tPath || '/';
        else if (!ws.path) ws.path = '/';
        if (hasHost) {
          const headers = ws.headers && typeof ws.headers === 'object' ? { ...ws.headers } : {};
          if (tHost) {
            headers.Host = tHost;
            ws.headers = headers;
          } else {
            delete headers.Host;
            if (Object.keys(headers).length) ws.headers = headers;
            else delete ws.headers;
          }
        }
        cfg['ws-opts'] = ws;
      } else if (netType === 'grpc') {
        const gr = cfg['grpc-opts'] && typeof cfg['grpc-opts'] === 'object' ? { ...cfg['grpc-opts'] } : {};
        const svcVal = hasSvc ? gSvc : String(gr['grpc-service-name'] ?? '').trim();
        if (svcVal) {
          gr['grpc-service-name'] = svcVal;
          cfg['grpc-opts'] = gr;
        } else {
          delete gr['grpc-service-name'];
          if (Object.keys(gr).length) cfg['grpc-opts'] = gr;
          else delete cfg['grpc-opts'];
        }
      } else if (netType === 'h2') {
        const h2 = cfg['h2-opts'] && typeof cfg['h2-opts'] === 'object' ? { ...cfg['h2-opts'] } : {};
        if (hasPath) {
          if (tPath) h2.path = tPath;
          else delete h2.path;
        }
        if (hasHost) {
          const hosts = tHost.split(',').map((s) => s.trim()).filter(Boolean);
          if (hosts.length) h2.host = hosts;
          else delete h2.host;
        }
        if (Object.keys(h2).length) cfg['h2-opts'] = h2;
        else delete cfg['h2-opts'];
      } else if (netType === 'http') {
        const ho = cfg['http-opts'] && typeof cfg['http-opts'] === 'object' ? { ...cfg['http-opts'] } : {};
        if (hasPath) {
          const paths = tPath.split(',').map((s) => s.trim()).filter(Boolean);
          if (paths.length) ho.path = paths;
          else delete ho.path;
        }
        if (hasHost) {
          const headers = ho.headers && typeof ho.headers === 'object' ? { ...ho.headers } : {};
          const hosts = tHost.split(',').map((s) => s.trim()).filter(Boolean);
          if (hosts.length) {
            headers.Host = hosts;
            ho.headers = headers;
          } else {
            delete headers.Host;
            if (Object.keys(headers).length) ho.headers = headers;
            else delete ho.headers;
          }
        }
        if (Object.keys(ho).length) cfg['http-opts'] = ho;
        else delete cfg['http-opts'];
      } else if (netType === 'xhttp') {
        const xo = cfg['xhttp-opts'] && typeof cfg['xhttp-opts'] === 'object' ? { ...cfg['xhttp-opts'] } : {};
        if (hasPath) xo.path = tPath || '/';
        else if (!xo.path) xo.path = '/';
        if (hasHost) {
          if (tHost) xo.host = tHost;
          else delete xo.host;
        }
        if (hasXhttpMode) {
          if (xMode) xo.mode = xMode;
          else delete xo.mode;
        }
        cfg['xhttp-opts'] = xo;
      }
    }
  }

  cfg.name = name;
  cfg.type = type;
  cfg.server = server;
  cfg.port = port;
  for (const sk of ['uuid', 'password', 'username', 'cipher', 'sni', 'servername', 'flow', 'client-fingerprint', 'network', 'obfs', 'obfs-password']) {
    if (cfg[sk] !== undefined && cfg[sk] !== null) cfg[sk] = String(cfg[sk]);
  }

  const prevConnSig = stableJson({ ...cloneCleanConfig(prev.config || {}), name: '' });
  const nextConnSig = stableJson({ ...cloneCleanConfig(cfg), name: '' });
  const connChanged = prev.type !== type || prev.server !== server || prev.port !== port || prevConnSig !== nextConnSig;

  const now = new Date().toISOString();
  const nextNode = {
    ...prev,
    name,
    type,
    server,
    port,
    config: cfg,
    updatedAt: now,
    ...(connChanged ? {
      latencyMs: null,
      exitIp: null,
      lastTestedAt: null,
      lastError: null,
    } : {}),
  };

  store.proxies[idx] = nextNode;
  pruneProxyStore(store);
  return { ok: true, node: nextNode, connChanged };
}

// --------------------------------------------------------- core discovery & download

export function findCoreBinary(store = null, dataDir = resolveDataDir()) {
  if (store?.corePath && existsSync(store.corePath)) {
    return { found: true, path: store.corePath, managed: store.corePath === managedCorePath(dataDir) };
  }
  const managed = managedCorePath(dataDir);
  if (existsSync(managed)) {
    return { found: true, path: managed, managed: true };
  }
  const names = process.platform === 'win32'
    ? ['mihomo.exe', 'verge-mihomo.exe', 'clash-meta.exe']
    : ['mihomo', 'verge-mihomo', 'clash-meta'];
  const locator = process.platform === 'win32' ? 'where' : 'which';
  for (const name of names) {
    try {
      const out = execFileSync(locator, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      const first = out.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      if (first && existsSync(first)) {
        return { found: true, path: first, managed: false };
      }
    } catch { /* not on PATH */ }
  }
  return { found: false, path: null, managed: false };
}

function readCoreVersion(binPath) {
  try {
    const out = execFileSync(binPath, ['-v'], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    const m = out.match(/v\d+\.\d+\.\d+[^\s]*/i);
    return m ? m[0] : out.split(/\r?\n/)[0].trim().slice(0, 60);
  } catch {
    return null;
  }
}

function findExeRecursive(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isFile() && /\.exe$/i.test(ent.name)) return full;
    if (ent.isDirectory()) {
      const inner = findExeRecursive(full);
      if (inner) return inner;
    }
  }
  return null;
}

export async function installMihomoCore({ dataDir = resolveDataDir(), onLog = () => {} } = {}) {
  ensureProxyDirs(dataDir);
  const binDir = join(dataDir, 'bin');
  const dest = managedCorePath(dataDir);

  let tag = 'v1.19.34';
  let assets = [];
  try {
    const relRes = await fetch('https://api.github.com/repos/MetaCubeX/mihomo/releases/latest', {
      headers: { 'User-Agent': 'antigravity-account-pool' },
      signal: AbortSignal.timeout(10000),
    });
    if (relRes.ok) {
      const relJson = await relRes.json();
      if (relJson?.tag_name) tag = relJson.tag_name;
      if (Array.isArray(relJson?.assets)) assets = relJson.assets;
    }
  } catch (e) {
    onLog(`mihomo release check fallback (${tag}): ${e?.message || e}`);
  }

  let assetNames = [];
  if (process.platform === 'win32') {
    assetNames = process.arch === 'arm64'
      ? [`mihomo-windows-arm64-${tag}.zip`]
      : [`mihomo-windows-amd64-compatible-${tag}.zip`, `mihomo-windows-amd64-${tag}.zip`];
  } else if (process.platform === 'darwin') {
    assetNames = process.arch === 'arm64'
      ? [`mihomo-darwin-arm64-${tag}.gz`]
      : [`mihomo-darwin-amd64-compatible-${tag}.gz`, `mihomo-darwin-amd64-${tag}.gz`];
  } else {
    assetNames = process.arch === 'arm64'
      ? [`mihomo-linux-arm64-${tag}.gz`]
      : [`mihomo-linux-amd64-compatible-${tag}.gz`, `mihomo-linux-amd64-${tag}.gz`];
  }

  const candidateUrls = [];
  for (const name of assetNames) {
    const found = assets.find((a) => a.name === name);
    if (found?.browser_download_url) candidateUrls.push({ name, url: found.browser_download_url });
  }
  if (!candidateUrls.length) {
    for (const name of assetNames) {
      candidateUrls.push({
        name,
        url: `https://github.com/MetaCubeX/mihomo/releases/download/${tag}/${name}`,
      });
    }
  }

  let downloaded = null;
  let lastErr = null;
  for (const cand of candidateUrls) {
    onLog(`downloading ${cand.name}...`);
    try {
      const r = await fetch(cand.url, {
        headers: { 'User-Agent': 'antigravity-account-pool' },
        signal: AbortSignal.timeout(90000),
      });
      if (!r.ok) {
        lastErr = `HTTP ${r.status} on ${cand.name}`;
        continue;
      }
      const ab = await r.arrayBuffer();
      downloaded = { name: cand.name, buf: Buffer.from(ab) };
      break;
    } catch (e) {
      lastErr = String(e?.message || e);
    }
  }

  if (!downloaded) {
    return { ok: false, error: `下载 mihomo 内核失败：${lastErr || 'unknown error'}` };
  }

  const tmpZip = join(binDir, `download-${Date.now()}-${downloaded.name}`);
  const extractDir = join(binDir, `extract-${Date.now()}`);
  try {
    if (downloaded.name.endsWith('.zip')) {
      writeFileSync(tmpZip, downloaded.buf);
      mkdirSync(extractDir, { recursive: true });
      const psScript = `Expand-Archive -LiteralPath '${tmpZip.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`;
      const psBin = (() => {
        try {
          execFileSync('where', ['pwsh'], { stdio: 'ignore', windowsHide: true });
          return 'pwsh';
        } catch {
          return 'powershell.exe';
        }
      })();
      execFileSync(psBin, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
        timeout: 30000,
        windowsHide: true,
      });
      const exe = findExeRecursive(extractDir);
      if (!exe) throw new Error('archive did not contain mihomo .exe');
      if (existsSync(dest)) {
        try { unlinkSync(dest); } catch { /* will throw on rename if locked */ }
      }
      renameSync(exe, dest);
    } else if (downloaded.name.endsWith('.gz')) {
      const bin = gunzipSync(downloaded.buf);
      const tmpBin = `${dest}.${Date.now()}.tmp`;
      writeFileSync(tmpBin, bin, { mode: 0o755 });
      renameSync(tmpBin, dest);
      try { chmodSync(dest, 0o755); } catch { /* ignore */ }
    } else {
      throw new Error(`Unsupported core archive: ${downloaded.name}`);
    }
  } catch (e) {
    return { ok: false, error: `解压 mihomo 内核失败：${e?.message || e}` };
  } finally {
    try { if (existsSync(tmpZip)) unlinkSync(tmpZip); } catch { /* ignore */ }
    try { if (existsSync(extractDir)) rmSync(extractDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  const version = readCoreVersion(dest);
  if (!version) {
    return { ok: false, error: '内核校验失败（无法执行 -v）' };
  }
  onLog(`installed mihomo ${version} at ${dest}`);
  return { ok: true, path: dest, version };
}

// ------------------------------------------------------- runtime & controller

export function readProxyRuntime(dataDir = resolveDataDir()) {
  try {
    const file = proxyRuntimeFileFor(dataDir);
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function writeProxyRuntime(runtime, dataDir = resolveDataDir()) {
  ensureProxyDirs(dataDir);
  const file = proxyRuntimeFileFor(dataDir);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(runtime, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
  return runtime;
}

export async function pingMihomo(ctrlPort, secret) {
  if (!ctrlPort) return { alive: false, version: null };
  try {
    const headers = {};
    if (secret) headers.Authorization = `Bearer ${secret}`;
    const r = await fetch(`http://127.0.0.1:${ctrlPort}/version`, {
      headers,
      signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) return { alive: false, version: null };
    const j = await r.json().catch(() => ({}));
    return { alive: true, version: j.version || null };
  } catch {
    return { alive: false, version: null };
  }
}

function tryListenPort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

export async function pickFreePort(startPort = 24100, excludeSet = new Set()) {
  for (let p = startPort; p < startPort + 500; p++) {
    if (excludeSet.has(p)) continue;
    if (await tryListenPort(p)) {
      excludeSet.add(p);
      return p;
    }
  }
  throw new Error(`No free loopback port starting at ${startPort}`);
}

export function collectRequiredListenerIds(store, extraIds = []) {
  const validIds = new Set((store?.proxies || []).map((p) => p.id));
  const wanted = new Set();
  if (store?.globalProxyId && validIds.has(store.globalProxyId)) {
    wanted.add(store.globalProxyId);
  }
  if (store?.appProxyMode === 'node' && store.appProxyId && validIds.has(store.appProxyId)) {
    wanted.add(store.appProxyId);
  }
  for (const cfg of Object.values(store?.accountProxies || {})) {
    if (cfg?.mode === 'node' && cfg.proxyId && validIds.has(cfg.proxyId)) {
      wanted.add(cfg.proxyId);
    }
  }
  for (const id of extraIds || []) {
    if (id && validIds.has(id)) wanted.add(id);
  }
  if ((store?.proxies || []).length <= 16) {
    for (const p of store.proxies) wanted.add(p.id);
  }
  return [...wanted].sort();
}

const VIRTUAL_IFACE_RE = /(?:^|[\s_(-])(flclash|clash|mihomo|verge|sing-?box|wintun|utun|tun\d*|tap|nekoray|v2ray|xray|hiddify|meta|shadowsocks|surge|loon|radmin|wireguard|wg\d*|tailscale|zerotier|openvpn|vpn|nordlynx|warp|cloudflare|vethernet|wsl|hyper-v|vmware|vmnet|virtualbox|vbox|docker|loopback|teredo|hamachi)(?:$|[\s_)-])/i;
const SKIP_IP_PREFIX_RE = /^(?:198\.1[89]\.|169\.254\.|127\.)/;

function isLoopbackProxyHost(server) {
  const s = String(server || '').trim().toLowerCase().replace(/^\[(.+)\]$/, '$1');
  return s === 'localhost' || s === '::1' || s.startsWith('127.');
}

/**
 * Detect the active physical Windows network interface (e.g. "WLAN" / "Ethernet")
 * so Mihomo outbound dials bypass external TUN/VPN virtual adapters and Fake-IP routes.
 */
export function detectPhysicalOutboundInterface({ forceRefresh = false } = {}) {
  if (process.platform !== 'win32') return null;
  if (!forceRefresh && OUTBOUND_IFACE_CACHE && Date.now() - OUTBOUND_IFACE_CACHE.checkedAt < OUTBOUND_IFACE_TTL_MS) {
    return OUTBOUND_IFACE_CACHE.value;
  }

  let value = null;
  try {
    const ipToIface = new Map();
    const ifaces = networkInterfaces();
    for (const [name, list] of Object.entries(ifaces)) {
      if (!Array.isArray(list)) continue;
      for (const info of list) {
        if (!info || info.internal) continue;
        const isV4 = info.family === 'IPv4' || info.family === 4;
        if (!isV4 || !info.address) continue;
        if (!ipToIface.has(info.address)) {
          ipToIface.set(info.address, { name, mac: info.mac || '' });
        }
      }
    }

    const out = execFileSync('route', ['print', '-4', '0.0.0.0'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });

    const candidates = [];
    for (const line of String(out || '').split(/\r?\n/)) {
      if (/Persistent\s+Routes|永久路由/i.test(line)) break;
      const m = line.match(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\S+)\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+)\s*$/);
      if (!m) continue;
      const gateway = m[1];
      const ifaceIp = m[2];
      const metric = Number(m[3]);
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(gateway)) continue;
      if (SKIP_IP_PREFIX_RE.test(ifaceIp) || SKIP_IP_PREFIX_RE.test(gateway)) continue;
      const iface = ipToIface.get(ifaceIp);
      if (!iface || VIRTUAL_IFACE_RE.test(iface.name)) continue;
      candidates.push({
        interfaceName: iface.name,
        ip: ifaceIp,
        gateway,
        metric,
        hasMac: Boolean(iface.mac && iface.mac !== '00:00:00:00:00:00'),
      });
    }

    candidates.sort((a, b) => {
      if (a.hasMac !== b.hasMac) return a.hasMac ? -1 : 1;
      return a.metric - b.metric;
    });
    value = candidates[0] || null;
  } catch {
    value = null;
  }

  OUTBOUND_IFACE_CACHE = { checkedAt: Date.now(), value };
  return value;
}

export function buildMihomoConfigYaml(store, { ctrlPort, secret, listeners, outboundInterface = undefined }) {
  const resolvedIface = outboundInterface === undefined
    ? (detectPhysicalOutboundInterface()?.interfaceName || null)
    : (outboundInterface || null);
  const hasLoopbackProxy = (store.proxies || []).some((p) => isLoopbackProxyHost(p.server));

  const lines = [
    'mixed-port: 0',
    'allow-lan: false',
    'mode: rule',
    'unified-delay: true',
    'log-level: warning',
    'ipv6: false',
    'geodata-mode: false',
    ...(resolvedIface && !hasLoopbackProxy ? [`interface-name: ${JSON.stringify(resolvedIface)}`] : []),
    `external-controller: 127.0.0.1:${ctrlPort}`,
    `secret: ${JSON.stringify(String(secret || ''))}`,
    'dns:',
    '  enable: true',
    '  ipv6: false',
    '  enhanced-mode: normal',
    '  default-nameserver:',
    '    - 223.5.5.5',
    '    - 119.29.29.29',
    '  nameserver:',
    '    - https://223.5.5.5/dns-query',
    '    - https://1.12.12.12/dns-query',
    '    - https://1.1.1.1/dns-query',
    '',
    'proxies:',
  ];

  const byId = new Map();
  for (const p of store.proxies || []) {
    byId.set(p.id, p);
    const out = { ...(p.config || {}), name: `p_${p.id}` };
    if (out['reality-opts'] && typeof out['reality-opts'] === 'object' && out['reality-opts']['public-key']) {
      const ro = { ...out['reality-opts'] };
      if (ro['support-x25519mlkem768'] === undefined) {
        ro['support-x25519mlkem768'] = true;
      }
      out['reality-opts'] = ro;
      if (!out['client-fingerprint']) {
        out['client-fingerprint'] = 'chrome';
      }
    }
    if (resolvedIface && hasLoopbackProxy && !isLoopbackProxyHost(p.server) && !out['interface-name']) {
      out['interface-name'] = resolvedIface;
    }
    lines.push(`  - ${JSON.stringify(out)}`);
  }

  const listenerEntries = Object.entries(listeners || {}).filter(([id]) => byId.has(id)).sort(([a], [b]) => a.localeCompare(b));
  if (listenerEntries.length) {
    lines.push('', 'listeners:');
    for (const [id, port] of listenerEntries) {
      lines.push(`  - ${JSON.stringify({ name: `in_${id}`, type: 'mixed', port: Number(port), listen: '127.0.0.1', proxy: `p_${id}` })}`);
    }
  }

  lines.push('', 'rules:', '  - MATCH,DIRECT', '');
  return lines.join('\n');
}

function hashString(s) {
  return createHash('sha1').update(String(s)).digest('hex').slice(0, 16);
}

async function allocateListeners(requiredIds, existingListeners = {}, excludePorts = new Set()) {
  const next = {};
  const usedPorts = new Set(excludePorts);
  for (const id of requiredIds) {
    const prev = Number(existingListeners?.[id] || 0);
    if (prev > 0 && !usedPorts.has(prev)) {
      next[id] = prev;
      usedPorts.add(prev);
    }
  }
  for (const id of requiredIds) {
    if (next[id]) continue;
    next[id] = await pickFreePort(24100, usedPorts);
  }
  return next;
}

function killPidBestEffort(pid) {
  if (!pid || !Number.isInteger(Number(pid))) return;
  try {
    process.kill(Number(pid));
  } catch { /* already gone */ }
}

async function withSyncLock(dataDir, fn) {
  const prev = SYNC_LOCKS.get(dataDir) || Promise.resolve();
  let release;
  const current = new Promise((r) => { release = r; });
  SYNC_LOCKS.set(dataDir, current);
  try {
    await prev.catch(() => {});
    return await fn();
  } finally {
    release();
    if (SYNC_LOCKS.get(dataDir) === current) SYNC_LOCKS.delete(dataDir);
  }
}

export async function stopProxyCore({ dataDir = resolveDataDir(), log = () => {} } = {}) {
  invalidateMihomoAliveCache(dataDir);
  const rt = readProxyRuntime(dataDir);
  if (rt?.pid) {
    killPidBestEffort(rt.pid);
    log(`stopped mihomo core (pid ${rt.pid})`);
  }
  try {
    const rf = proxyRuntimeFileFor(dataDir);
    if (existsSync(rf)) unlinkSync(rf);
  } catch { /* ignore */ }
  return { ok: true };
}

function probeTcpConnect(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port: Number(port) });
    const timer = setTimeout(() => { sock.destroy(); resolve(false); }, timeoutMs);
    sock.once('connect', () => { clearTimeout(timer); sock.destroy(); resolve(true); });
    sock.once('error', () => { clearTimeout(timer); resolve(false); });
  });
}

/**
 * Start or hot-reload the embedded Mihomo core so every required proxy node
 * has an active local 127.0.0.1 mixed listener port.
 */
export async function syncProxyCore(store, {
  dataDir = resolveDataDir(),
  extraListenerIds = [],
  forceRestart = false,
  log = () => {},
} = {}) {
  return withSyncLock(dataDir, async () => {
    ensureProxyDirs(dataDir);
    if (!store?.proxies?.length) {
      await stopProxyCore({ dataDir, log });
      return { ok: true, coreInstalled: findCoreBinary(store, dataDir).found, running: false, listeners: {} };
    }

    const core = findCoreBinary(store, dataDir);
    if (!core.found) {
      return { ok: false, coreInstalled: false, running: false, listeners: {}, error: '未安装内置代理内核 mihomo' };
    }

    const requiredIds = collectRequiredListenerIds(store, extraListenerIds);
    const ifaceInfo = detectPhysicalOutboundInterface({ forceRefresh: true });
    const outboundInterface = ifaceInfo?.interfaceName || null;
    const rt = readProxyRuntime(dataDir);
    const ifaceChanged = (rt?.outboundInterface ?? null) !== outboundInterface;
    const alive = rt?.ctrlPort ? await pingMihomo(rt.ctrlPort, rt.secret) : { alive: false, version: null };

    if (alive.alive && !forceRestart && !ifaceChanged) {
      const listeners = await allocateListeners(requiredIds, rt.listeners || {}, new Set([rt.ctrlPort]));
      const yaml = buildMihomoConfigYaml(store, {
        ctrlPort: rt.ctrlPort,
        secret: rt.secret,
        listeners,
        outboundInterface,
      });
      const configHash = hashString(yaml);

      if (rt.configHash === configHash) {
        return {
          ok: true,
          coreInstalled: true,
          running: true,
          reloaded: false,
          pid: rt.pid,
          ctrlPort: rt.ctrlPort,
          version: rt.coreVersion || alive.version,
          listeners,
        };
      }

      const cfgFile = join(dataDir, 'proxy', 'config.yaml');
      writeFileSync(cfgFile, yaml, 'utf8');
      try {
        const reloadRes = await fetch(`http://127.0.0.1:${rt.ctrlPort}/configs?force=true`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${rt.secret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ payload: yaml }),
          signal: AbortSignal.timeout(4000),
        });
        if (reloadRes.ok) {
          // Verify newly added listener ports actually bound after hot reload
          let listenersReady = true;
          for (const port of Object.values(listeners)) {
            if (!(await probeTcpConnect(port, 400))) {
              listenersReady = false;
              break;
            }
          }
          if (listenersReady) {
            writeProxyRuntime({
              ...rt,
              corePath: core.path,
              coreVersion: rt.coreVersion || alive.version || readCoreVersion(core.path),
              listeners,
              configHash,
              outboundInterface,
              updatedAt: new Date().toISOString(),
            }, dataDir);
            MIHOMO_ALIVE_CACHE.set(dataDir, { checkedAt: Date.now(), ctrlPort: rt.ctrlPort, alive: true });
            log(`hot-reloaded mihomo config (${Object.keys(listeners).length} listeners)`);
            return {
              ok: true,
              coreInstalled: true,
              running: true,
              reloaded: true,
              pid: rt.pid,
              ctrlPort: rt.ctrlPort,
              version: rt.coreVersion || alive.version,
              listeners,
            };
          }
          log('mihomo hot-reload left unbound listener; performing full restart');
        }
      } catch (e) {
        log(`mihomo hot-reload failed (${e?.message || e}); restarting`);
      }
    } else if (alive.alive && !forceRestart && ifaceChanged) {
      log(`outbound interface changed (${rt?.outboundInterface || 'none'} -> ${outboundInterface || 'auto'}); restarting mihomo`);
    }

    // Fresh spawn / restart
    if (rt?.pid) {
      killPidBestEffort(rt.pid);
      await new Promise((r) => setTimeout(r, 200));
    }

    const usedPorts = new Set();
    const ctrlPort = await pickFreePort(24090, usedPorts);
    const secret = randomBytes(12).toString('hex');
    const listeners = await allocateListeners(requiredIds, {}, usedPorts);
    const yaml = buildMihomoConfigYaml(store, { ctrlPort, secret, listeners, outboundInterface });
    const configHash = hashString(yaml);
    const proxyWorkDir = join(dataDir, 'proxy');
    const cfgFile = join(proxyWorkDir, 'config.yaml');
    writeFileSync(cfgFile, yaml, 'utf8');

    const logFile = join(dataDir, 'logs', 'mihomo.log');
    try {
      const lst = statSync(logFile, { throwIfNoEntry: false });
      if (lst && lst.size > 5 * 1024 * 1024) {
        try {
          renameSync(logFile, `${logFile}.1`);
        } catch {
          try { truncateSync(logFile, 0); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }

    const cleanEnv = { ...process.env };
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      delete cleanEnv[k];
    }

    const { openSync, closeSync } = await import('node:fs');
    const logFd = openSync(logFile, 'a');
    let child;
    try {
      child = spawn(core.path, ['-d', proxyWorkDir, '-f', cfgFile], {
        detached: true,
        windowsHide: true,
        env: cleanEnv,
        stdio: ['ignore', logFd, logFd],
      });
      child.unref();
    } finally {
      closeSync(logFd);
    }

    let pingRes = { alive: false, version: null };
    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 150));
      pingRes = await pingMihomo(ctrlPort, secret);
      if (pingRes.alive) break;
    }

    if (!pingRes.alive) {
      killPidBestEffort(child?.pid);
      return {
        ok: false,
        coreInstalled: true,
        running: false,
        listeners: {},
        error: `mihomo 启动失败，请查看 ${logFile}`,
      };
    }

    const coreVersion = pingRes.version || readCoreVersion(core.path);
    writeProxyRuntime({
      pid: child.pid,
      ctrlPort,
      secret,
      corePath: core.path,
      coreVersion,
      listeners,
      configHash,
      outboundInterface,
      startedAt: new Date().toISOString(),
    }, dataDir);
    MIHOMO_ALIVE_CACHE.set(dataDir, { checkedAt: Date.now(), ctrlPort, alive: true });

    log(`started mihomo ${coreVersion || ''} (pid ${child.pid}, ctrl :${ctrlPort}, ${Object.keys(listeners).length} listeners, iface=${outboundInterface || 'auto'})`);
    return {
      ok: true,
      coreInstalled: true,
      running: true,
      restarted: true,
      pid: child.pid,
      ctrlPort,
      version: coreVersion,
      listeners,
    };
  });
}

export async function getProxyCoreStatus(store, dataDir = resolveDataDir()) {
  const core = findCoreBinary(store, dataDir);
  const rt = readProxyRuntime(dataDir);
  const ping = rt?.ctrlPort ? await pingMihomo(rt.ctrlPort, rt.secret) : { alive: false, version: null };
  return {
    installed: core.found,
    managed: core.managed,
    corePath: core.path,
    running: ping.alive,
    pid: ping.alive ? rt.pid : null,
    ctrlPort: ping.alive ? rt.ctrlPort : null,
    version: ping.version || rt?.coreVersion || (core.found ? readCoreVersion(core.path) : null),
    listenerCount: Object.keys(rt?.listeners || {}).length,
    listeners: rt?.listeners || {},
  };
}

function directSimpleProxyUrl(node) {
  if (!node?.config) return null;
  const c = node.config;
  if (node.type !== 'http' && node.type !== 'socks5') return null;
  const proto = node.type === 'http' ? (c.tls ? 'https' : 'http') : 'socks5';
  const auth = c.username
    ? `${encodeURIComponent(c.username)}:${encodeURIComponent(c.password || '')}@`
    : '';
  const host = net.isIPv6(node.server) ? `[${node.server}]` : node.server;
  return `${proto}://${auth}${host}:${node.port}`;
}

async function resolveProxyUrlForResolvedNode(store, node, {
  dataDir = resolveDataDir(),
  autoStart = true,
  log = () => {},
} = {}) {
  if (!node) return null;

  const rt = readProxyRuntime(dataDir);
  let port = rt?.listeners?.[node.id] || null;
  if (port && rt?.ctrlPort) {
    const cached = MIHOMO_ALIVE_CACHE.get(dataDir);
    if (cached && cached.alive && cached.ctrlPort === rt.ctrlPort && Date.now() - cached.checkedAt < MIHOMO_ALIVE_TTL_MS) {
      return `http://127.0.0.1:${port}`;
    }
    const alive = await pingMihomo(rt.ctrlPort, rt.secret);
    if (alive.alive) {
      MIHOMO_ALIVE_CACHE.set(dataDir, { checkedAt: Date.now(), ctrlPort: rt.ctrlPort, alive: true });
      return `http://127.0.0.1:${port}`;
    }
    invalidateMihomoAliveCache(dataDir);
    port = null;
  }

  // Fallback for plain http/socks5 nodes if Mihomo is unavailable
  const simple = directSimpleProxyUrl(node);
  const core = findCoreBinary(store, dataDir);
  if (!core.found) {
    if (simple) return simple;
    log(`proxy node "${node.name}" (${node.type}) skipped: mihomo core not installed`);
    return null;
  }

  if (!autoStart) return simple || null;

  const synced = await syncProxyCore(store, {
    dataDir,
    extraListenerIds: [node.id],
    log,
  });
  const syncedPort = synced?.listeners?.[node.id];
  if (synced?.ok && syncedPort) {
    return `http://127.0.0.1:${syncedPort}`;
  }
  if (simple) return simple;
  return null;
}

/**
 * Resolve the actual local proxy URL (http://127.0.0.1:<port> or direct http/socks5)
 * for an account (or global when accountId is null). Returns null for direct.
 */
export async function resolveAccountProxyUrl(store, accountId, opts = {}) {
  const resolved = resolveEffectiveProxyNode(store, accountId);
  return resolveProxyUrlForResolvedNode(store, resolved.node, opts);
}

/** Resolve the effective local proxy URL for Antigravity client / app-level traffic. */
export async function resolveAppProxyUrl(store, opts = {}) {
  const resolved = resolveEffectiveAppProxyNode(store);
  return resolveProxyUrlForResolvedNode(store, resolved.node, opts);
}

async function probeMihomoNodeError(proxyId, listenerPort, dataDir = resolveDataDir(), timeoutMs = 2500) {
  if (!listenerPort) return null;
  const logFile = join(dataDir, 'logs', 'mihomo.log');
  let startOffset = 0;
  try {
    const st = statSync(logFile, { throwIfNoEntry: false });
    if (st) startOffset = st.size;
  } catch { /* ignore */ }

  const probeTimeout = Math.min(Math.max(200, Number(timeoutMs) || 2500), 2500);
  await new Promise((resolve) => {
    let settled = false;
    const sock = net.connect({ host: '127.0.0.1', port: listenerPort });
    const done = () => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve();
    };
    sock.setTimeout(probeTimeout);
    sock.once('connect', () => {
      sock.write('GET http://www.gstatic.com/generate_204 HTTP/1.1\r\nHost: www.gstatic.com\r\nConnection: close\r\n\r\n');
    });
    sock.once('data', done);
    sock.once('end', done);
    sock.once('close', done);
    sock.once('error', done);
    sock.once('timeout', done);
  });

  await new Promise((r) => setTimeout(r, 80));

  try {
    const st = statSync(logFile, { throwIfNoEntry: false });
    if (!st || st.size === 0) return null;
    const maxBytes = 16384;
    let readPos;
    let readLen;
    if (st.size < startOffset) {
      readLen = Math.min(maxBytes, st.size);
      readPos = st.size - readLen;
    } else {
      const delta = st.size - startOffset;
      if (delta <= 0) return null;
      readLen = Math.min(maxBytes, delta);
      readPos = st.size - readLen;
    }

    const buf = Buffer.allocUnsafe(readLen);
    let fd = null;
    let bytesRead = 0;
    try {
      fd = openSync(logFile, 'r');
      bytesRead = readSync(fd, buf, 0, readLen, readPos);
    } finally {
      if (fd !== null) closeSync(fd);
    }
    if (bytesRead <= 0) return null;

    const text = buf.toString('utf8', 0, bytesRead);
    const marker = `dial p_${proxyId} `;
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes(marker) || !line.includes('error: ')) continue;
      const m = line.match(/error:\s*((?:\\"|[^"])+?)(?:"\s*$|$)/);
      if (!m) continue;
      const cleaned = m[1]
        .replace(/\\"/g, '"')
        .replace(/^[^\s]+:\d+\s+connect error:\s*/i, '')
        .trim();
      if (cleaned) return cleaned.slice(0, 180);
    }
  } catch { /* ignore */ }
  return null;
}

export async function testProxyNode(store, proxyId, {
  dataDir = resolveDataDir(),
  checkIp = false,
  timeoutMs = 6000,
  log = () => {},
} = {}) {
  const node = (store?.proxies || []).find((p) => p.id === proxyId);
  if (!node) return { ok: false, error: 'node not found' };

  const nowIso = new Date().toISOString();
  const core = findCoreBinary(store, dataDir);

  if (core.found) {
    const syncRes = await syncProxyCore(store, {
      dataDir,
      extraListenerIds: checkIp ? [proxyId] : [],
      log,
    });
    if (!syncRes.ok || !syncRes.ctrlPort) {
      node.latencyMs = null;
      node.lastTestedAt = nowIso;
      node.lastError = syncRes.error || '内核未运行';
      return { ok: false, id: proxyId, error: node.lastError };
    }

    const rt = readProxyRuntime(dataDir);
    try {
      const testUrl = encodeURIComponent(DELAY_TEST_URL);
      const r = await fetch(`http://127.0.0.1:${rt.ctrlPort}/proxies/${encodeURIComponent(`p_${proxyId}`)}/delay?timeout=${timeoutMs}&url=${testUrl}`, {
        headers: { Authorization: `Bearer ${rt.secret}` },
        signal: AbortSignal.timeout(timeoutMs + 1500),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || typeof j.delay !== 'number') {
        node.latencyMs = null;
        node.lastTestedAt = nowIso;
        const rawMsg = String(j.message || '').trim();
        if (r.status === 504 || /timeout|timed\s*out|deadline/i.test(rawMsg)) {
          node.lastError = '连接超时';
        } else if (r.status === 503) {
          let detail = null;
          if (rt.listeners?.[proxyId]) {
            detail = await probeMihomoNodeError(proxyId, rt.listeners[proxyId], dataDir, Math.min(timeoutMs, 2500));
          }
          node.lastError = detail || '连接或握手失败';
        } else {
          node.lastError = rawMsg || `测速失败 (HTTP ${r.status})`;
        }
        return { ok: false, id: proxyId, error: node.lastError };
      }

      node.latencyMs = j.delay;
      node.lastTestedAt = nowIso;
      node.lastError = null;

      if (checkIp && rt.listeners?.[proxyId]) {
        const localUrl = `http://127.0.0.1:${rt.listeners[proxyId]}`;
        let ip = null;
        const ipRes = await fetchTextViaProxy('https://api.ipify.org?format=json', {}, { timeoutMs: 6000, proxyUrl: localUrl });
        if (ipRes.ok && ipRes.text) {
          try { ip = JSON.parse(ipRes.text).ip || null; } catch { /* ignore */ }
        }
        if (!ip) {
          const fb = await fetchTextViaProxy('https://ifconfig.me/ip', { headers: { 'User-Agent': 'curl/8.0' } }, { timeoutMs: 6000, proxyUrl: localUrl });
          if (fb.ok && fb.text && /^[\da-fA-F:.]+$/.test(fb.text.trim())) {
            ip = fb.text.trim();
          }
        }
        if (ip) node.exitIp = ip;
      }

      return { ok: true, id: proxyId, latencyMs: node.latencyMs, exitIp: node.exitIp ?? null };
    } catch (e) {
      node.latencyMs = null;
      node.lastTestedAt = nowIso;
      const errMsg = String(e?.message || e);
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || /timeout|aborted/i.test(errMsg)) {
        node.lastError = '连接超时';
      } else {
        node.lastError = errMsg;
      }
      return { ok: false, id: proxyId, error: node.lastError };
    }
  }

  // Fallback direct probe for http/socks5 nodes without mihomo
  const simple = directSimpleProxyUrl(node);
  if (!simple) {
    node.latencyMs = null;
    node.lastTestedAt = nowIso;
    node.lastError = '需安装 mihomo 内核以测试此协议';
    return { ok: false, id: proxyId, error: node.lastError };
  }

  const t0 = performance.now();
  const res = await requestViaProxy({
    url: DELAY_TEST_URL,
    method: 'GET',
    proxyUrl: simple,
    timeoutMs,
  });
  res.stream?.resume();
  const elapsed = Math.round(performance.now() - t0);
  if (res.status > 0 && res.status < 400) {
    node.latencyMs = elapsed;
    node.lastTestedAt = nowIso;
    node.lastError = null;
    if (checkIp) {
      const ipRes = await fetchTextViaProxy('https://api.ipify.org?format=json', {}, { timeoutMs: 6000, proxyUrl: simple });
      if (ipRes.ok && ipRes.text) {
        try { node.exitIp = JSON.parse(ipRes.text).ip || node.exitIp; } catch { /* ignore */ }
      }
    }
    return { ok: true, id: proxyId, latencyMs: elapsed, exitIp: node.exitIp ?? null };
  }

  node.latencyMs = null;
  node.lastTestedAt = nowIso;
  node.lastError = res.error || `HTTP ${res.status}`;
  return { ok: false, id: proxyId, error: node.lastError };
}
