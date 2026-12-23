/**
 * Account pool: persistent store, OAuth refresh, cross-account quota & catalog fetching.
 *
 * Storage: %LOCALAPPDATA%\AntigravityAccountPool\pool.json
 * Token blobs are DPAPI-protected (CurrentUser scope) via lib/dpapi.mjs with
 * an in-memory LRU decrypt cache and single-process batching.
 */

import {
  existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, renameSync, unlinkSync, chmodSync,
  openSync, readSync, closeSync,
} from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';

import {
  resolveDataDir,
  dpapiProtectSync,
  dpapiUnprotectSync,
  dpapiProtectAsync,
  dpapiUnprotectAsync,
  dpapiProtectBatch,
  warmTokenCache,
  extractTokenMeta,
  getDpapiCacheStats,
} from './dpapi.mjs';
import { fetchJsonViaProxy } from './proxy-http.mjs';

export { warmTokenCache, extractTokenMeta, getDpapiCacheStats };

// ------------------------------------------------------------- locations

export const DATA_DIR = resolveDataDir();
export const POOL_FILE = join(DATA_DIR, 'pool.json');
export const BACKUP_DIR = join(DATA_DIR, 'backups');
export const LOG_DIR = join(DATA_DIR, 'logs');
export const OAUTH_CLIENTS_FILE = join(DATA_DIR, 'oauth-clients.json');
export const OFFICIAL_TERMS_URL = 'https://antigravity.google/terms/';
export const OFFICIAL_APPEAL_URL = 'https://forms.gle/hGzM9MEUv2azZsrb9';

export function isValidGeminiApiKey(k) {
  return /^AIza[0-9A-Za-z_-]{20,}$/.test(String(k || '').trim());
}

export function maskGeminiApiKey(k) {
  const s = String(k || '').trim();
  if (!s) return null;
  if (s.length >= 12) return `${s.slice(0, 6)}...${s.slice(-4)}`;
  return '***';
}

export function sanitizePoolSettings(settings = {}) {
  const out = { ...(settings && typeof settings === 'object' ? settings : {}) };
  const rawKey = typeof out.geminiApiKey === 'string' ? out.geminiApiKey.trim() : '';
  delete out.geminiApiKey;
  out.geminiApiKeyConfigured = isValidGeminiApiKey(rawKey);
  out.geminiApiKeyMasked = maskGeminiApiKey(rawKey);
  return out;
}

const SUB2API_DIR = process.env.SUB2API_DIR || null;

function ensureDirs() {
  for (const d of [DATA_DIR, BACKUP_DIR, LOG_DIR]) {
    if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
  }
}

// ------------------------------------------------------------- DPAPI

export function dpapiProtect(plain) {
  return dpapiProtectSync(plain);
}

export function dpapiUnprotect(cipherB64) {
  return dpapiUnprotectSync(cipherB64);
}

// ------------------------------------------------------------- pool store

function emptyPool() {
  return {
    version: 2,
    activeId: null,
    settings: {
      complianceMode: 'legacy',
      autoSwitch: true,
      thresholdPct: 8,
      cooldownSec: 120,
      pollSec: 60,
      monitoredBuckets: ['gemini-5h', 'gemini-weekly'],
      preferTierBonus: { ULTRA: 2000, PRO: 1000 },
      multiConversationMode: 'isolate',
      tokenRange: 'all',
      autoPatchOnUpdate: false,
      geminiApiKey: '',
      externalQuotaPoll: true,
    },
    conversationBindings: {},
    accounts: [],
  };
}

export function pruneConversationBindings(pool) {
  if (!pool || typeof pool !== 'object') return {};
  const validIds = new Set(
    (pool.accounts || [])
      .filter((a) => a && a.id && a.enabled !== false)
      .map((a) => a.id)
  );
  const raw = pool.conversationBindings && typeof pool.conversationBindings === 'object'
    ? pool.conversationBindings
    : {};
  const cleaned = {};
  for (const [convId, accId] of Object.entries(raw)) {
    const key = String(convId || '').trim();
    if (key && typeof accId === 'string' && validIds.has(accId)) {
      cleaned[key] = accId;
    }
  }
  pool.conversationBindings = cleaned;
  return cleaned;
}

export function loadPool() {
  ensureDirs();
  if (!existsSync(POOL_FILE)) return emptyPool();
  try {
    const raw = JSON.parse(readFileSync(POOL_FILE, 'utf8'));
    const rawSettings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
    const pool = { ...emptyPool(), ...raw };
    pool.settings = { ...emptyPool().settings, ...rawSettings };
    pool.settings.complianceMode = rawSettings.complianceMode === 'compliant' ? 'compliant' : 'legacy';
    pool.settings.autoPatchOnUpdate = Boolean(rawSettings.autoPatchOnUpdate);
    pool.settings.externalQuotaPoll = rawSettings.localQuotaOnly === true ? false : true;
    pool.settings.geminiApiKey = typeof pool.settings.geminiApiKey === 'string'
      ? pool.settings.geminiApiKey.trim()
      : '';
    if (pool.settings.multiConversationMode !== 'shared') {
      pool.settings.multiConversationMode = 'isolate';
    }
    if (!['5h', '7d', '30d', 'all'].includes(pool.settings.tokenRange)) {
      pool.settings.tokenRange = 'all';
    }
    pool.accounts = Array.isArray(raw.accounts) ? raw.accounts : [];
    pruneConversationBindings(pool);
    return pool;
  } catch (e) {
    const bad = POOL_FILE + '.corrupt-' + Date.now();
    try { renameSync(POOL_FILE, bad); } catch { /* ignore */ }
    const pool = emptyPool();
    pool.loadError = `pool.json unreadable (${e.message}); moved to ${basename(bad)}`;
    return pool;
  }
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch { /* fallback if SharedArrayBuffer restricted */ }
}

/** Atomic write with unique temp file + Windows EPERM/EBUSY retry. */
export function savePool(pool) {
  ensureDirs();
  pruneConversationBindings(pool);
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  const tmp = `${POOL_FILE}.${suffix}.tmp`;
  const payload = JSON.stringify(pool, null, 2);
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        renameSync(tmp, POOL_FILE);
        try { chmodSync(POOL_FILE, 0o600); } catch { /* ignore */ }
        return pool;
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

// ---------------------------------------------------------- token helpers

export function decodeToken(account) {
  if (!account?.tokenCipher) return null;
  try {
    return JSON.parse(dpapiUnprotectSync(account.tokenCipher));
  } catch {
    return null;
  }
}

export async function decodeTokenAsync(account) {
  if (!account?.tokenCipher) return null;
  try {
    const plain = await dpapiUnprotectAsync(account.tokenCipher);
    return JSON.parse(plain);
  } catch {
    return null;
  }
}

export function encodeToken(token) {
  return dpapiProtectSync(JSON.stringify(token));
}

export async function encodeTokenAsync(token) {
  return dpapiProtectAsync(JSON.stringify(token));
}

/** Public view of an account — never includes token material. */
export function publicAccount(account, activeId) {
  const q = account.quota || {};
  const cat = q.modelCatalog || null;
  return {
    id: account.id,
    email: account.email,
    name: account.name ?? null,
    note: account.note ?? null,
    tier: account.tier ?? null,
    pinned: Boolean(account.pinned),
    source: account.source ?? null,
    disabled: Boolean(account.disabled),
    disabledReason: account.disabledReason ?? null,
    disabledSource: account.disabledSource ?? null,
    disabledAt: account.disabledAt ?? null,
    recoveredAt: account.recoveredAt ?? null,
    autoRecoverable: isAutoRecoverableDisabled(account),
    recovery: account.recovery ? {
      nextProbeAt: account.recovery.nextProbeAt ?? null,
      lastProbeAt: account.recovery.lastProbeAt ?? null,
      lastRecoveredAt: account.recovery.lastRecoveredAt ?? null,
      failStreak: account.recovery.failStreak ?? 0,
      lastProbeError: account.recovery.lastProbeError ?? null,
    } : null,
    addedAt: account.addedAt ?? null,
    lastUsedAt: account.lastUsedAt ?? null,
    isActive: account.id === activeId,
    hasToken: Boolean(account.tokenCipher),
    tokenMeta: account.tokenMeta ?? null,
    quota: {
      fetchedAt: q.fetchedAt ?? null,
      buckets: q.buckets ?? [],
      headroomPct: q.headroomPct ?? null,
      binding: q.binding ?? null,
      fiveHour: q.fiveHourPct ?? null,
      weekly: q.weeklyPct ?? null,
      host: q.host ?? null,
      error: q.error ?? null,
      network: Boolean(q.network),
      forbidden: Boolean(q.forbidden),
      needsReauth: Boolean(q.needsReauth),
      tokenDead: Boolean(q.tokenDead),
      staleSince: q.staleSince ?? null,
      tosStrikes: q.tosStrikes ?? 0,
      modelCatalog: cat ? {
        enabledCount: Array.isArray(cat.enabled) ? cat.enabled.length : 0,
        disabledCount: Array.isArray(cat.disabled) ? cat.disabled.length : 0,
        enabled: cat.enabled ?? [],
        disabled: cat.disabled ?? [],
        disabledDetails: cat.disabledDetails ?? [],
        capabilities: cat.capabilities ?? deriveCapabilities(cat.enabled ?? []),
        updatedAt: q.modelCatalogAt ?? null,
      } : null,
    },
    lastSwitchResult: account.lastSwitchResult ?? null,
  };
}

// -------------------------------------------------------------- identity

export function accountIdFor(email) {
  const norm = String(email || '').toLowerCase().trim();
  if (!norm) return randomUUID();
  return createHash('sha1').update(norm).digest('hex').slice(0, 16);
}

export function decodeJwtPayload(jwt) {
  if (typeof jwt !== 'string') return null;
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function emailFromToken(token) {
  const fromId = decodeJwtPayload(token?.id_token)?.email;
  if (fromId) return fromId;
  return token?.email ?? null;
}

export function normalizeTier(paidTierId, currentTierId) {
  const paid = String(paidTierId || '').toLowerCase();
  const cur = String(currentTierId || '').toLowerCase();
  if (paid.includes('ultra') || cur.includes('ultra')) return 'ULTRA';
  if (paid.includes('pro') || cur.includes('pro')) return 'PRO';
  if (cur.includes('standard')) return 'STANDARD';
  if (cur.includes('free')) return 'FREE';
  return paidTierId || currentTierId || null;
}

// --------------------------------------------------------- Sub2api import

export function importFromSub2api(dir = SUB2API_DIR) {
  const accDir = join(dir, 'accounts');
  const result = { dir, scanned: 0, imported: [], skipped: [], errors: [] };
  if (!existsSync(accDir)) {
    result.errors.push(`account dir missing: ${accDir}`);
    return result;
  }

  const indexFile = join(dir, 'accounts.json');
  if (existsSync(indexFile)) {
    try {
      const idx = JSON.parse(readFileSync(indexFile, 'utf8'));
      result.currentAccountId = idx.current_account_id ?? null;
    } catch (e) {
      result.errors.push(`accounts.json unreadable: ${e.message}`);
    }
  }

  for (const f of readdirSync(accDir).filter((x) => x.endsWith('.json'))) {
    result.scanned++;
    let raw;
    try {
      raw = JSON.parse(readFileSync(join(accDir, f), 'utf8'));
    } catch (e) {
      result.errors.push(`${f}: ${e.message}`);
      continue;
    }
    const t = raw.token ?? raw;
    const email = raw.email ?? t.email ?? emailFromToken(t);
    if (!email) {
      result.skipped.push({ file: f, reason: 'no email' });
      continue;
    }
    if (!t.refresh_token) {
      result.skipped.push({ file: f, email, reason: 'no refresh_token' });
      continue;
    }
    result.imported.push({
      source: 'sub2api',
      sourceId: raw.id ?? null,
      email,
      name: raw.name ?? null,
      tier: raw.subscription_tier ?? raw.tier ?? null,
      token: {
        access_token: t.access_token ?? null,
        refresh_token: t.refresh_token,
        id_token: t.id_token ?? null,
        token_type: t.token_type ?? 'Bearer',
        expires_in: t.expires_in ?? 3599,
        expiry_timestamp: t.expiry_timestamp ?? null,
        project_id: t.project_id ?? 'aicode-consumers',
        oauth_client_key: t.oauth_client_key ?? 'antigravity_enterprise',
        email,
        is_gcp_tos: t.is_gcp_tos ?? false,
      },
    });
  }
  return result;
}

function applyImportRecord(pool, rec, tokenCipher, { mode = 'merge' } = {}) {
  const id = accountIdFor(rec.email);
  const idx = pool.accounts.findIndex((a) => a.id === id);
  const tokenMeta = extractTokenMeta(rec.token);

  if (idx >= 0) {
    if (mode === 'add-only') return 'skipped';
    const prev = pool.accounts[idx];
    const next = {
      ...prev,
      email: rec.email,
      name: rec.name ?? prev.name,
      tier: rec.tier ?? prev.tier,
      source: rec.source ?? prev.source,
      tokenCipher,
      tokenMeta,
    };
    if (mode === 'overwrite') {
      next.disabled = false;
      delete next.disabledReason;
      next.disabledAt = null;
      next.quota = {
        ...(prev.quota || {}),
        error: null,
        needsReauth: false,
        tokenDead: false,
        forbidden: false,
        network: false,
      };
    }
    pool.accounts[idx] = next;
    return 'updated';
  }

  pool.accounts.push({
    id,
    email: rec.email,
    name: rec.name ?? null,
    note: null,
    tier: rec.tier ?? null,
    pinned: false,
    disabled: false,
    addedAt: new Date().toISOString(),
    lastUsedAt: null,
    tokenCipher,
    tokenMeta,
    source: rec.source || 'sub2api',
    quota: {},
  });
  return 'added';
}

/** Merge imported records into a pool synchronously. */
export function upsertImported(pool, imported, { mode = 'merge' } = {}) {
  let added = 0, updated = 0, skipped = 0;
  for (const rec of imported) {
    const id = accountIdFor(rec.email);
    const exists = pool.accounts.some((a) => a.id === id);
    if (exists && mode === 'add-only') {
      skipped++;
      continue;
    }
    const tokenCipher = encodeToken(rec.token);
    const status = applyImportRecord(pool, rec, tokenCipher, { mode });
    if (status === 'added') added++;
    else if (status === 'updated') updated++;
    else skipped++;
  }
  return { added, updated, skipped };
}

/** Merge imported records asynchronously using a single batch DPAPI PowerShell call. */
export async function upsertImportedAsync(pool, imported, { mode = 'merge' } = {}) {
  const candidates = [];
  let skipped = 0;
  for (const rec of imported) {
    const id = accountIdFor(rec.email);
    const exists = pool.accounts.some((a) => a.id === id);
    if (exists && mode === 'add-only') {
      skipped++;
      continue;
    }
    candidates.push(rec);
  }
  if (!candidates.length) return { added: 0, updated: 0, skipped };

  const plains = candidates.map((r) => JSON.stringify(r.token));
  const encrypted = await dpapiProtectBatch(plains);

  let added = 0, updated = 0;
  for (let i = 0; i < candidates.length; i++) {
    const enc = encrypted[i];
    if (!enc?.ok) {
      skipped++;
      continue;
    }
    const status = applyImportRecord(pool, candidates[i], enc.value, { mode });
    if (status === 'added') added++;
    else if (status === 'updated') updated++;
    else skipped++;
  }
  return { added, updated, skipped };
}

// ------------------------------------------------------------- OAuth

const OAUTH_CLIENT_FP = {
  antigravity_enterprise: { idSha12: 'bf00c418024b', secretSha12: '1d2f041093fd' },
  antigravity_gcp: { idSha12: '69dee430c4e9', secretSha12: 'a2ddedc84850' },
  antigravity_unified: { idSha12: '1705e6c67c95', secretSha12: '9a015b93b682' },
};

function sha12(val) {
  return createHash('sha256').update(String(val)).digest('hex').slice(0, 12);
}

function findLinuxLsBins(baseDir, depth = 0, out = []) {
  if (!baseDir || depth > 3 || !existsSync(baseDir)) return out;
  let entries;
  try { entries = readdirSync(baseDir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    const full = join(baseDir, ent.name);
    if (ent.isFile() && ent.name.startsWith('language_server')) out.push(full);
    else if (ent.isDirectory()) findLinuxLsBins(full, depth + 1, out);
  }
  return out;
}

function findAntigravityLsBinaries() {
  const candidates = [];
  if (process.env.ANTIGRAVITY_LS_BIN) candidates.push(process.env.ANTIGRAVITY_LS_BIN);
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    candidates.push(join(localApp, 'Programs', 'antigravity', 'resources', 'bin', 'language_server.exe'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app/Contents/Resources/bin/language_server');
  } else {
    findLinuxLsBins(join(homedir(), '.antigravity-server', 'bin'), 0, candidates);
    candidates.push('/usr/lib/antigravity/resources/bin/language_server');
    candidates.push('/opt/antigravity/resources/bin/language_server');
  }
  return [...new Set(candidates)].filter((p) => p && existsSync(p));
}

function extractOAuthClientsFromBinary(binPath) {
  const byId = new Map();
  const bySec = new Map();
  const wantIds = new Set(Object.values(OAUTH_CLIENT_FP).map((v) => v.idSha12));
  const wantSecs = new Set(Object.values(OAUTH_CLIENT_FP).map((v) => v.secretSha12));
  const CHUNK = 8 * 1024 * 1024;
  const OVERLAP = 256;
  const buf = Buffer.allocUnsafe(CHUNK + OVERLAP);
  const idRe = /(?<!\d)(\d{12,13}-[a-z0-9]{32}\.apps\.googleusercontent\.com)/g;
  const secRe = /GOCSPX-[A-Za-z0-9_-]{28}/g;
  const fd = openSync(binPath, 'r');
  try {
    let pos = 0;
    let carry = 0;
    while (true) {
      const n = readSync(fd, buf, carry, CHUNK, pos);
      if (n <= 0) break;
      const str = buf.subarray(0, carry + n).toString('latin1');
      let m;
      idRe.lastIndex = 0;
      while ((m = idRe.exec(str))) {
        const h = sha12(m[1]);
        if (wantIds.has(h) && !byId.has(h)) byId.set(h, m[1]);
      }
      secRe.lastIndex = 0;
      while ((m = secRe.exec(str))) {
        const h = sha12(m[0]);
        if (wantSecs.has(h) && !bySec.has(h)) bySec.set(h, m[0]);
      }
      if (byId.size >= wantIds.size && bySec.size >= wantSecs.size) break;
      pos += n;
      if (n < CHUNK) break;
      buf.copy(buf, 0, carry + n - OVERLAP, carry + n);
      carry = OVERLAP;
    }
  } finally {
    closeSync(fd);
  }
  const found = {};
  for (const [key, fp] of Object.entries(OAUTH_CLIENT_FP)) {
    const client_id = byId.get(fp.idSha12);
    const client_secret = bySec.get(fp.secretSha12);
    if (client_id && client_secret) found[key] = { client_id, client_secret };
  }
  return found;
}

export function resolveOAuthClients() {
  const out = {};
  const envMap = {
    antigravity_enterprise: [
      process.env.ANTIGRAVITY_OAUTH_ENTERPRISE_ID,
      process.env.ANTIGRAVITY_OAUTH_ENTERPRISE_SECRET,
    ],
    antigravity_gcp: [
      process.env.ANTIGRAVITY_OAUTH_GCP_ID,
      process.env.ANTIGRAVITY_OAUTH_GCP_SECRET,
    ],
    antigravity_unified: [
      process.env.ANTIGRAVITY_OAUTH_UNIFIED_ID,
      process.env.ANTIGRAVITY_OAUTH_UNIFIED_SECRET,
    ],
  };
  for (const [key, [id, sec]] of Object.entries(envMap)) {
    if (id && sec) out[key] = { client_id: String(id).trim(), client_secret: String(sec).trim() };
  }

  try {
    if (existsSync(OAUTH_CLIENTS_FILE)) {
      const cached = JSON.parse(readFileSync(OAUTH_CLIENTS_FILE, 'utf8'));
      for (const key of Object.keys(OAUTH_CLIENT_FP)) {
        if (!out[key] && cached?.[key]?.client_id && cached?.[key]?.client_secret) {
          out[key] = {
            client_id: String(cached[key].client_id).trim(),
            client_secret: String(cached[key].client_secret).trim(),
          };
        }
      }
    }
  } catch {}

  const needKeys = Object.keys(OAUTH_CLIENT_FP).filter((k) => !out[k]);
  if (needKeys.length > 0) {
    let discoveredAny = false;
    for (const binPath of findAntigravityLsBinaries()) {
      try {
        const scanned = extractOAuthClientsFromBinary(binPath);
        for (const k of Object.keys(OAUTH_CLIENT_FP)) {
          if (!out[k] && scanned[k]) {
            out[k] = scanned[k];
            discoveredAny = true;
          }
        }
        if (Object.keys(OAUTH_CLIENT_FP).every((k) => Boolean(out[k]))) break;
      } catch {}
    }
    if (discoveredAny) {
      try {
        ensureDirs();
        writeFileSync(OAUTH_CLIENTS_FILE, JSON.stringify(out, null, 2), { mode: 0o600 });
      } catch {}
    }
  }
  return out;
}

export const OAUTH_CLIENTS = resolveOAuthClients();

export function getOAuthClient(clientKey = 'antigravity_enterprise') {
  if (OAUTH_CLIENTS[clientKey]?.client_id && OAUTH_CLIENTS[clientKey]?.client_secret) {
    return OAUTH_CLIENTS[clientKey];
  }
  const fresh = resolveOAuthClients();
  Object.assign(OAUTH_CLIENTS, fresh);
  return OAUTH_CLIENTS[clientKey] || OAUTH_CLIENTS.antigravity_enterprise || null;
}

export const OAUTH_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs',
  'https://www.googleapis.com/auth/aicode',
].join(' ');

const UA = 'antigravity/hub/2.40.1 (aidev_client; os_type=windows; arch=amd64)';
const DAILY = 'https://daily-cloudcode-pa.googleapis.com';
const SANDBOX = 'https://daily-cloudcode-pa.sandbox.googleapis.com';
const PROD = 'https://cloudcode-pa.googleapis.com';

async function httpJson(url, opts, timeoutMs = 12000, { proxyUrl = null } = {}) {
  if (proxyUrl) {
    return fetchJsonViaProxy(url, opts, { timeoutMs, proxyUrl });
  }
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ac.signal });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text.slice(0, 1000); }
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: String(e?.message || e) };
  } finally {
    clearTimeout(t);
  }
}

export async function refreshAccessToken(refreshToken, clientKey = 'antigravity_enterprise', { proxyUrl = null, _httpJson = httpJson } = {}) {
  const candidates = [];
  const seenClientIds = new Set();
  for (const candKey of [clientKey || 'antigravity_enterprise', ...Object.keys(OAUTH_CLIENT_FP)]) {
    if (!candKey) continue;
    const c = getOAuthClient(candKey);
    if (c?.client_id && c?.client_secret && !seenClientIds.has(c.client_id)) {
      seenClientIds.add(c.client_id);
      candidates.push({ key: candKey, client: c });
    }
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      status: 0,
      network: false,
      error: 'OAuth client credentials unavailable: ensure Antigravity is installed or configure oauth-clients.json / env vars',
    };
  }

  for (let i = 0; i < candidates.length; i++) {
    const { key: candKey, client } = candidates[i];
    const body = new URLSearchParams({
      client_id: client.client_id,
      client_secret: client.client_secret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });
    const r = await _httpJson('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    }, 12000, { proxyUrl });
    if (r.ok) {
      return {
        ok: true,
        access_token: r.data.access_token,
        expires_in: r.data.expires_in ?? 3599,
        id_token: r.data.id_token ?? null,
        token_type: r.data.token_type ?? 'Bearer',
        scope: r.data.scope ?? null,
        clientKey: candKey,
      };
    }
    if (r.status === 0) {
      return { ok: false, status: 0, network: true, error: r.error || 'network unreachable' };
    }
    const errCode = r.data?.error ?? null;
    if (errCode === 'unauthorized_client' && i + 1 < candidates.length) {
      continue;
    }
    return {
      ok: false,
      status: r.status,
      network: false,
      error: errCode || r.error || 'refresh failed',
      tokenDead: errCode === 'invalid_grant',
      needsReauth: errCode === 'invalid_grant'
        || errCode === 'unauthorized_client'
        || errCode === 'invalid_client',
      raw: r.data,
    };
  }
  return {
    ok: false,
    status: 401,
    network: false,
    error: 'unauthorized_client',
    tokenDead: false,
    needsReauth: true,
  };
}

export async function exchangeAuthCode({ code, codeVerifier, redirectUri, clientKey, proxyUrl = null }) {
  const client = getOAuthClient(clientKey) || getOAuthClient('antigravity_enterprise');
  if (!client?.client_id || !client?.client_secret) {
    return {
      ok: false,
      status: 0,
      error: 'OAuth client credentials unavailable: ensure Antigravity is installed or configure oauth-clients.json / env vars',
    };
  }
  const body = new URLSearchParams({
    client_id: client.client_id,
    client_secret: client.client_secret,
    code,
    code_verifier: codeVerifier,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });
  const r = await httpJson('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  }, 15000, { proxyUrl });
  if (!r.ok) return { ok: false, status: r.status, error: r.data?.error ?? r.error, raw: r.data };
  return {
    ok: true,
    access_token: r.data.access_token,
    refresh_token: r.data.refresh_token,
    id_token: r.data.id_token ?? null,
    expires_in: r.data.expires_in ?? 3599,
    token_type: r.data.token_type ?? 'Bearer',
    scope: r.data.scope ?? null,
  };
}

export async function fetchUserInfo(accessToken, { proxyUrl = null } = {}) {
  const r = await httpJson('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  }, 10000, { proxyUrl });
  if (!r.ok) return { ok: false, status: r.status, error: r.error ?? 'userinfo failed' };
  return { ok: true, email: r.data.email ?? null, name: r.data.name ?? null, picture: r.data.picture ?? null };
}

/** Resolve Cloud Code project id + subscription tier for an account. */
export async function fetchProjectId(accessToken, { proxyUrl = null } = {}) {
  const r = await httpJson(`${DAILY}/v1internal:loadCodeAssist`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'User-Agent': UA,
    },
    body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
  }, 10000, { proxyUrl });
  if (!r.ok) return { ok: false, status: r.status };
  const payload = r.data?.response ?? r.data ?? {};
  const paidTierId = payload?.paidTier?.id ?? null;
  const currentTierId = payload?.currentTier?.id ?? null;
  return {
    ok: true,
    projectId: payload?.cloudaicompanionProject ?? null,
    paidTierId,
    currentTierId,
    tier: normalizeTier(paidTierId, currentTierId),
  };
}

export const RECOVERY_BACKOFF_SEC = [180, 300, 600, 1800, 3600];
const TOS_RECOVERY_BACKOFF_SEC = [900, 1800, 3600, 7200, 14400];
const RECOVERY_FLAP_WINDOW_MS = 15 * 60 * 1000;

export function isAutoRecoverableDisabled(account) {
  if (!account?.disabled) return false;
  if (account.disabledSource === 'manual') return false;
  if (account.disabledSource === 'auto') return true;
  return Boolean(account.disabledReason) && account.disabledReason !== '手动停用';
}

export function computeNextRecoveryProbeAt(account, {
  now = Date.now(),
  networkError = false,
  needsReauth = false,
  tosRestricted = false,
  resetTime = null,
  isDisableEvent = false,
  error = null,
} = {}) {
  const rec = account?.recovery || {};
  let failStreak;
  if (isDisableEvent) {
    const recentRecovery = account?.recoveredAt && (now - Date.parse(account.recoveredAt) < RECOVERY_FLAP_WINDOW_MS);
    failStreak = recentRecovery ? (rec.failStreak ?? 0) + 1 : 0;
  } else if (networkError) {
    failStreak = rec.failStreak ?? 0;
  } else if (needsReauth) {
    failStreak = Math.max(rec.failStreak ?? 0, 1);
  } else {
    failStreak = (rec.failStreak ?? 0) + 1;
  }

  const schedule = tosRestricted ? TOS_RECOVERY_BACKOFF_SEC : RECOVERY_BACKOFF_SEC;
  let delayMs;
  if (networkError) delayMs = 120 * 1000;
  else if (needsReauth) delayMs = 3600 * 1000;
  else delayMs = schedule[Math.min(failStreak, schedule.length - 1)] * 1000;

  let nextMs = now + delayMs;
  if (!isDisableEvent && !networkError && !needsReauth && resetTime) {
    const resetMs = Date.parse(resetTime);
    if (Number.isFinite(resetMs) && resetMs > now) {
      nextMs = Math.min(Math.max(resetMs + 30000, now + 60000), now + 24 * 3600 * 1000);
    }
  }

  return {
    failStreak,
    lastProbeAt: isDisableEvent ? (rec.lastProbeAt ?? null) : new Date(now).toISOString(),
    lastRecoveredAt: rec.lastRecoveredAt ?? account?.recoveredAt ?? null,
    lastProbeOk: isDisableEvent ? (rec.lastProbeOk ?? null) : false,
    lastProbeError: isDisableEvent ? null : (error ? String(error).slice(0, 160) : null),
    nextProbeAt: new Date(nextMs).toISOString(),
  };
}

export function isRecoveryProbeDue(account, { now = Date.now(), force = false } = {}) {
  if (!isAutoRecoverableDisabled(account)) return false;
  if (force) return true;
  if (account.recovery?.nextProbeAt) {
    const t = Date.parse(account.recovery.nextProbeAt);
    return !Number.isFinite(t) || now >= t;
  }
  if (account.disabledAt) {
    const t = Date.parse(account.disabledAt);
    return !Number.isFinite(t) || now >= t + RECOVERY_BACKOFF_SEC[0] * 1000;
  }
  return true;
}

export async function probeAccountInference(accessToken, {
  host = DAILY,
  projectId = null,
  modelId = null,
  proxyUrl = null,
} = {}) {
  const targetHost = host === SANDBOX ? SANDBOX : DAILY;
  const r = await httpJson(`${targetHost}/v1internal:generateContent`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'User-Agent': UA,
    },
    body: JSON.stringify({
      project: projectId || 'aicode-consumers',
      model: modelId || 'gemini-2.5-flash',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
        generationConfig: { maxOutputTokens: 1 },
      },
    }),
  }, 12000, { proxyUrl });

  if (r.status === 0) {
    return { ok: false, status: 0, network: true, error: r.error || 'inference probe unreachable' };
  }
  const errMsg = r.data?.error?.message || r.data?.error?.status || `http ${r.status}`;
  if (r.status === 403 || /TOS_VIOLATION|PERMISSION_DENIED|UNSUPPORTED_LOCATION/i.test(String(errMsg))) {
    return {
      ok: false,
      status: r.status || 403,
      forbidden: true,
      tosRestricted: true,
      error: errMsg,
    };
  }
  if (r.status === 429) {
    return {
      ok: false,
      status: 429,
      error: r.data?.error?.status || 'inference 429 (quota exhausted)',
    };
  }
  if (r.status >= 500) {
    return { ok: false, status: r.status, network: true, error: `inference HTTP ${r.status}` };
  }
  return { ok: true, status: r.status, projectId: projectId ?? null };
}

export async function checkAccountEligibility(accessToken, {
  proxyUrl = null,
  requireInferenceProbe = false,
  probeModel = null,
} = {}) {
  const attempts = [];
  for (const host of [DAILY, SANDBOX]) {
    const r = await httpJson(`${host}/v1internal:loadCodeAssist`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': UA,
      },
      body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
    }, 10000, { proxyUrl });
    attempts.push({ host, status: r.status, ok: r.ok });
    if (r.status === 403) {
      const msg = r.data?.error?.message || r.data?.error?.status || 'http 403';
      return {
        ok: false,
        status: 403,
        forbidden: true,
        tosRestricted: /TOS_VIOLATION|PERMISSION_DENIED|UNSUPPORTED_LOCATION/i.test(String(msg)),
        error: msg,
      };
    }
    if (r.status === 429) {
      return {
        ok: false,
        status: 429,
        error: r.data?.error?.status || 'http 429',
      };
    }
    if (r.ok) {
      const payload = r.data?.response ?? r.data ?? {};
      const inelig = Array.isArray(payload?.ineligibleTiers) ? payload.ineligibleTiers : [];
      const hasBlocking = inelig.length > 0 && (
        (!payload?.currentTier && !payload?.paidTier)
        || inelig.some((t) => /TOS_VIOLATION|UNSUPPORTED_LOCATION|INELIGIBLE|FORBIDDEN/i.test(String(t?.reasonCode || t?.reasonMessage || '')))
      );
      if (hasBlocking) {
        return {
          ok: false,
          status: 200,
          ineligible: true,
          tosRestricted: true,
          error: inelig[0]?.reasonMessage || inelig[0]?.reasonCode || 'account ineligible',
        };
      }
      const projectId = payload?.cloudaicompanionProject ?? null;
      const tier = normalizeTier(payload?.paidTier?.id, payload?.currentTier?.id);
      if (requireInferenceProbe) {
        const inf = await probeAccountInference(accessToken, {
          host,
          projectId,
          modelId: probeModel,
          proxyUrl,
        });
        if (!inf.ok) return { ...inf, projectId, tier };
      }
      return {
        ok: true,
        status: 200,
        projectId,
        tier,
      };
    }
  }
  return {
    ok: false,
    status: 0,
    network: attempts.every((a) => a.status === 0),
    error: 'loadCodeAssist failed',
  };
}

// ----------------------------------------------------- cross-account quota

function deriveCapabilities(enabled = []) {
  return {
    neon: enabled.some((x) => /^gemini-4-neon/i.test(x)),
    argon: enabled.some((x) => /^gemini-4-argon/i.test(x)),
    carbon: enabled.some((x) => /^gemini-4-carbon/i.test(x)),
    claude55: enabled.some((x) => /^claude-(opus|sonnet)-5-5/i.test(x)),
    claude46: enabled.some((x) => /^claude-(opus|sonnet)-4-6/i.test(x)),
  };
}

function parseModelCatalogData(data, host) {
  const models = data?.models ?? {};
  const enabled = [];
  const disabled = [];
  const disabledDetails = [];

  for (const [id, m] of Object.entries(models)) {
    if (/-disabled$/.test(id) || m?.disabled) {
      const cleanId = id.replace(/-disabled$/, '');
      disabled.push(cleanId);
      disabledDetails.push({
        id: cleanId,
        displayName: m?.displayName ?? cleanId,
        tagTitle: m?.tagTitle ?? null,
        tagDescription: m?.tagDescription ?? null,
      });
    } else {
      enabled.push(id);
    }
  }

  return {
    ok: true,
    host,
    enabled,
    disabled,
    disabledDetails,
    capabilities: deriveCapabilities(enabled),
    defaultAgentModelId: data?.defaultAgentModelId ?? null,
    total: Object.keys(models).length,
  };
}

/**
 * Fetch quota for an account.
 * Reuses stored access_token if expiry is >180s away (saves ~1s per account),
 * falling back to refreshAccessToken on expiry or 401.
 */
export async function fetchQuotaForToken(token, {
  clientKey,
  preferredHost = null,
  forceRefreshToken = false,
  proxyUrl = null,
} = {}) {
  const key = clientKey || token.oauth_client_key || 'antigravity_enterprise';
  let activeClientKey = key;
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = Number(token.expiry_timestamp || 0);
  const canReuse = !forceRefreshToken
    && Boolean(token.access_token)
    && Number.isFinite(expSec)
    && (expSec - nowSec > 600);

  let accessToken = canReuse ? token.access_token : null;
  let expiresIn = canReuse ? Math.max(60, expSec - nowSec) : 3599;
  let idToken = token.id_token ?? null;
  let tokenRotated = false;
  const rotatedFields = () => (tokenRotated ? { accessToken, expiresIn, idToken, clientKey: activeClientKey, tokenRotated: true } : {});

  const doRefresh = async () => {
    const ref = await refreshAccessToken(token.refresh_token, key, { proxyUrl });
    if (!ref.ok) return ref;
    accessToken = ref.access_token;
    expiresIn = ref.expires_in ?? 3599;
    if (ref.id_token) idToken = ref.id_token;
    if (ref.clientKey) activeClientKey = ref.clientKey;
    tokenRotated = true;
    return ref;
  };

  if (!accessToken) {
    const ref = await doRefresh();
    if (!ref.ok) {
      return {
        ok: false,
        stage: 'refresh',
        error: ref.error,
        status: ref.status,
        network: Boolean(ref.network),
        tokenDead: Boolean(ref.tokenDead),
        needsReauth: Boolean(ref.needsReauth),
      };
    }
  }

  const project = token.project_id || 'aicode-consumers';
  const makeHeaders = (tok) => ({
    Authorization: `Bearer ${tok}`,
    'Content-Type': 'application/json',
    'User-Agent': UA,
  });

  // Always query authoritative DAILY channel first (never lock onto PROD/SANDBOX fallback).
  const summaryHosts = [DAILY, SANDBOX];
  const attempts = [];
  let hit429 = null;

  for (let pass = 0; pass < 2; pass++) {
    let hit401 = false;
    for (const host of summaryHosts) {
      const r = await httpJson(`${host}/v1internal:retrieveUserQuotaSummary`, {
        method: 'POST',
        headers: makeHeaders(accessToken),
        body: JSON.stringify({ project }),
      }, 10000, { proxyUrl });
      attempts.push({ host, status: r.status, ok: r.ok });
      if (r.ok) {
        const buckets = normalizeQuotaSummary(r.data);
        if (!buckets.length) continue;
        return {
          ok: true,
          host,
          buckets,
          headroom: deriveHeadroom(buckets),
          accessToken,
          expiresIn,
          idToken,
          clientKey: activeClientKey,
          tokenRotated,
          attempts,
        };
      }
      if (r.status === 401 && !tokenRotated && pass === 0) {
        hit401 = true;
        break;
      }
      if (r.status === 403) {
        return {
          ok: false,
          stage: 'quota',
          error: r.data?.error?.status ?? 'http 403',
          status: 403,
          forbidden: true,
          attempts,
          ...rotatedFields(),
        };
      }
      if (r.status === 429) {
        hit429 = r.data?.error?.status ?? 'http 429';
        break;
      }
    }

    if (hit401) {
      const ref = await doRefresh();
      if (!ref.ok) {
        return {
          ok: false,
          stage: 'refresh',
          error: ref.error,
          status: ref.status,
          network: Boolean(ref.network),
          tokenDead: Boolean(ref.tokenDead),
          needsReauth: Boolean(ref.needsReauth),
          attempts,
        };
      }
      continue;
    }
    break;
  }

  // Group summary unavailable or rate-limited: fall back to per-model quota (and reuse catalog!).
  for (const host of [DAILY, SANDBOX]) {
    const r = await httpJson(`${host}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      headers: makeHeaders(accessToken),
      body: JSON.stringify({ project }),
    }, 10000, { proxyUrl });
    attempts.push({ host, status: r.status, ok: r.ok, fallback: 'models' });
    if (r.ok) {
      const buckets = modelQuotaToBuckets(r.data);
      const parsedCatalog = parseModelCatalogData(r.data, host);
      if (buckets.length > 0) {
        return {
          ok: true,
          host,
          buckets,
          headroom: deriveHeadroom(buckets),
          accessToken,
          expiresIn,
          idToken,
          clientKey: activeClientKey,
          tokenRotated,
          inlineCatalog: parsedCatalog,
          attempts,
          via: 'fetchAvailableModels',
        };
      }
      break;
    }
    if (r.status === 403) {
      return {
        ok: false,
        stage: 'quota',
        error: r.data?.error?.status ?? 'http 403',
        status: 403,
        forbidden: true,
        attempts,
        ...rotatedFields(),
      };
    }
    if (r.status === 429 && !hit429) {
      hit429 = r.data?.error?.status ?? 'http 429';
    }
  }

  if (hit429) {
    return {
      ok: false,
      stage: 'quota',
      error: hit429,
      status: 429,
      rateLimited: true,
      forbidden: false,
      network: false,
      attempts,
      ...rotatedFields(),
    };
  }

  return {
    ok: false,
    stage: 'quota',
    error: 'all hosts failed',
    network: attempts.every((a) => a.status === 0),
    attempts,
    ...rotatedFields(),
  };
}

export function normalizeQuotaSummary(data) {
  const resp = data?.response ?? data;
  const groups = resp?.groups;
  if (!Array.isArray(groups)) return [];
  const out = [];
  for (const g of groups) {
    for (const b of g.buckets ?? []) {
      out.push({
        group: g.displayName ?? null,
        bucketId: b.bucketId ?? null,
        window: b.window ?? null,
        remainingFraction: b.remainingFraction ?? null,
        pct: b.remainingFraction === undefined || b.remainingFraction === null
          ? null
          : Math.round(b.remainingFraction * 100),
        resetTime: b.resetTime ?? null,
      });
    }
  }
  return out;
}

export function modelQuotaToBuckets(data) {
  const models = data?.models;
  if (!models || typeof models !== 'object') return [];
  let min = null;
  let minReset = null;
  for (const [id, m] of Object.entries(models)) {
    if (!/gemini/i.test(id)) continue;
    const f = m?.quotaInfo?.remainingFraction;
    if (f === undefined || f === null) continue;
    if (min === null || f < min) {
      min = f;
      minReset = m?.quotaInfo?.resetTime ?? null;
    }
  }
  if (min === null) return [];
  return [{
    group: 'Gemini Models (per-model fallback)',
    bucketId: 'gemini-model-min',
    window: 'model',
    remainingFraction: min,
    pct: Math.round(min * 100),
    resetTime: minReset,
  }];
}

export async function fetchModelCatalog(accessToken, project = 'aicode-consumers', { proxyUrl = null } = {}) {
  const hosts = [DAILY, SANDBOX];
  for (const host of hosts) {
    const r = await httpJson(`${host}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'User-Agent': UA,
      },
      body: JSON.stringify({ project }),
    }, 10000, { proxyUrl });
    if (!r.ok) continue;
    return parseModelCatalogData(r.data, host);
  }
  return { ok: false, error: 'fetchAvailableModels failed' };
}

export function describeModelLimit(account) {
  const cat = account?.quota?.modelCatalog;
  if (!cat || !Array.isArray(cat.disabled) || !cat.disabled.length) return null;
  if (!Array.isArray(cat.enabled) || cat.enabled.length < 5) return null;

  const premium = cat.disabled.filter((id) => /neon|argon|carbon/i.test(id));
  if (!premium.length) return null;

  const details = Array.isArray(cat.disabledDetails)
    ? cat.disabledDetails.filter((d) => /neon|argon|carbon/i.test(d.id))
    : [];
  const sampleTag = details.find((d) => d.tagDescription)?.tagDescription || null;
  const isPaidProGate = /paid google ai pro/i.test(String(sampleTag || ''));

  const message = isPaidProGate
    ? `Google 后端标记这些模型为「Paid Pro」（当前计划未包含付费 Pro 权益，常见于试用/学生优惠/家庭组共享或权限未同步）：${premium.join(' / ')}。`
    : `该账号的 Pro 级模型（${premium.join(' / ')}）在 Antigravity 后端被标记为不可用。`;

  return {
    kind: 'premium-models-disabled',
    models: premium,
    details,
    backendReason: sampleTag,
    message,
  };
}

export function accountSupportsModel(account, modelId) {
  if (!modelId) return true;
  const cat = account?.quota?.modelCatalog;
  if (!cat || !Array.isArray(cat.enabled) || cat.enabled.length < 5) return true;

  const id = String(modelId);
  const family = id.replace(/-(low|medium|high|xhigh|tiered(-high|-xhigh)?|sonar|agent)$/i, '');

  if (cat.enabled.includes(id)) return true;
  if (cat.enabled.some((e) => e === family || e.startsWith(family))) return true;
  if (cat.disabled.some((d) => d === family || id.startsWith(d))) return false;
  return true;
}

export function deriveHeadroom(buckets) {
  const pick = (id) => buckets.find((b) => b.bucketId === id)?.remainingFraction ?? null;
  const five = pick('gemini-5h');
  const week = pick('gemini-weekly');
  const modelMin = pick('gemini-model-min');

  const vals = [five, week].filter((v) => v !== null && v !== undefined);
  if (!vals.length) {
    let fallbackFrac = (modelMin !== null && modelMin !== undefined) ? Number(modelMin) : null;
    if (fallbackFrac === null || !Number.isFinite(fallbackFrac)) {
      const geminiFracs = (Array.isArray(buckets) ? buckets : [])
        .filter((b) => /^gemini-/i.test(String(b?.bucketId || ''))
          && b?.remainingFraction !== null
          && b?.remainingFraction !== undefined
          && Number.isFinite(Number(b.remainingFraction)))
        .map((b) => Number(b.remainingFraction));
      if (geminiFracs.length > 0) fallbackFrac = Math.min(...geminiFracs);
    }
    if (fallbackFrac === null || !Number.isFinite(fallbackFrac)) {
      return {
        headroom: null, headroomPct: null, binding: null,
        fiveHourPct: null, weeklyPct: null, complete: false,
      };
    }
    return {
      headroom: fallbackFrac,
      headroomPct: Math.round(fallbackFrac * 100),
      binding: 'model-fallback',
      fiveHourPct: null,
      weeklyPct: null,
      complete: false,
    };
  }

  const headroom = Math.min(...vals);
  const binding = (five !== null && week !== null)
    ? (five <= week ? 'gemini-5h' : 'gemini-weekly')
    : (five !== null ? 'gemini-5h' : 'gemini-weekly');

  return {
    headroom,
    headroomPct: Math.round(headroom * 100),
    binding,
    fiveHourPct: five === null ? null : Math.round(five * 100),
    weeklyPct: week === null ? null : Math.round(week * 100),
    complete: five !== null && week !== null,
  };
}

/**
 * Refresh and store quota for enabled accounts in parallel.
 * Uses batch async DPAPI warm-up, reuses valid access tokens, and runs
 * catalog + tier checks concurrently with zero event-loop blocking.
 */
export async function refreshAllQuotas(pool, {
  concurrency = 8,
  force = false,
  forceCatalog = false,
  accountIds = null,
  onProgress = null,
  resolveProxyUrl = null,
} = {}) {
  const filterSet = Array.isArray(accountIds) && accountIds.length ? new Set(accountIds) : null;
  const now = Date.now();
  const targets = filterSet
    ? pool.accounts.filter((a) => filterSet.has(a.id))
    : pool.accounts.filter((a) => !a.disabled || isRecoveryProbeDue(a, { now, force }));

  const staleMs = Math.max(5000, (pool.settings.pollSec ?? 60) * 1000 - 5000);

  const nowSec = Math.floor(now / 1000);
  const todo = targets.filter((a) => {
    if (a.disabled && !filterSet) return isRecoveryProbeDue(a, { now, force });
    if (force || filterSet) return true;
    if (a.quota?.host === PROD) return true;
    const expSec = Number(a.tokenMeta?.expiryTimestamp || 0);
    const tokenExpiringSoon = Boolean(a.tokenMeta?.hasRefresh) && (!expSec || (expSec - nowSec) <= 600);
    if (tokenExpiringSoon) return true;
    const at = a.quota?.fetchedAt ? Date.parse(a.quota.fetchedAt) : 0;
    return !at || now - at > staleMs;
  });

  if (!todo.length) {
    return { checked: 0, results: [], recoveredIds: [], recovered: [] };
  }

  // Batch decrypt all target accounts in a single PowerShell invocation.
  await warmTokenCache(todo);

  const results = [];
  const recoveredIds = [];
  const recovered = [];
  let cursor = 0;
  let completed = 0;
  const total = todo.length;

  async function worker() {
    while (cursor < todo.length) {
      const acct = todo[cursor++];
      const isRecoveryAttempt = Boolean(acct.disabled && isAutoRecoverableDisabled(acct));
      const token = await decodeTokenAsync(acct);
      if (!token?.refresh_token) {
        if (pool.accounts.some((a) => a.id === acct.id)) {
          acct.quota = { ...(acct.quota || {}), fetchedAt: new Date().toISOString(), error: 'no refresh_token' };
          if (isRecoveryAttempt) {
            acct.recovery = computeNextRecoveryProbeAt(acct, {
              now: Date.now(),
              needsReauth: true,
              error: 'no refresh_token',
            });
          }
        }
        results.push({ id: acct.id, ok: false, error: 'no refresh_token' });
        completed++;
        onProgress?.({ completed, total, accountId: acct.id, ok: false });
        continue;
      }

      const proxyUrl = resolveProxyUrl ? await resolveProxyUrl(acct).catch(() => null) : null;
      const q = await fetchQuotaForToken(token, {
        preferredHost: null,
        forceRefreshToken: isRecoveryAttempt,
        proxyUrl,
      });

      // Account may have been deleted while network requests were in flight.
      if (!pool.accounts.some((a) => a.id === acct.id)) {
        completed++;
        onProgress?.({ completed, total, accountId: acct.id, ok: false, skipped: true });
        continue;
      }

      if (q.ok) {
        const nextToken = q.tokenRotated ? {
          ...token,
          access_token: q.accessToken,
          expires_in: q.expiresIn,
          expiry_timestamp: Math.floor(Date.now() / 1000) + (q.expiresIn ?? 3599),
          ...(q.idToken ? { id_token: q.idToken } : {}),
          ...(q.clientKey ? { oauth_client_key: q.clientKey } : {}),
        } : token;

        const cachedCat = acct.quota?.modelCatalog;
        const cachedOk = cachedCat
          && Array.isArray(cachedCat.enabled)
          && cachedCat.enabled.length >= 5;
        const catAge = acct.quota?.modelCatalogAt
          ? Date.now() - Date.parse(acct.quota.modelCatalogAt)
          : Infinity;
        const needCatalog = isRecoveryAttempt
          ? !q.inlineCatalog
          : (!q.inlineCatalog && (forceCatalog || !cachedOk || catAge > 60 * 60 * 1000));
        const needTier = !acct.tier || forceCatalog;

        const tasks = [];
        let catalogPromise = null;
        let tierPromise = null;
        let eligPromise = null;

        if (needCatalog) {
          catalogPromise = fetchModelCatalog(q.accessToken, nextToken.project_id, { proxyUrl })
            .catch((e) => ({ ok: false, error: String(e?.message || e) }));
          tasks.push(catalogPromise);
        }
        if (isRecoveryAttempt) {
          eligPromise = checkAccountEligibility(q.accessToken, { proxyUrl })
            .catch((e) => ({ ok: false, network: true, error: String(e?.message || e) }));
          tasks.push(eligPromise);
        } else if (needTier) {
          tierPromise = fetchProjectId(q.accessToken, { proxyUrl })
            .catch(() => ({ ok: false }));
          tasks.push(tierPromise);
        }
        if (q.tokenRotated) {
          tasks.push(
            encodeTokenAsync(nextToken)
              .then((cipher) => {
                acct.tokenCipher = cipher;
              })
              .catch(() => { /* keep existing cipher */ })
          );
        }

        if (tasks.length) await Promise.all(tasks);

        acct.tokenMeta = extractTokenMeta(nextToken);

        let modelCatalog = cachedOk ? cachedCat : null;
        let catalogError = null;
        if (q.inlineCatalog) {
          modelCatalog = {
            enabled: q.inlineCatalog.enabled,
            disabled: q.inlineCatalog.disabled,
            disabledDetails: q.inlineCatalog.disabledDetails,
            capabilities: q.inlineCatalog.capabilities,
            total: q.inlineCatalog.total,
          };
        } else if (catalogPromise) {
          const cat = await catalogPromise;
          if (cat?.ok) {
            modelCatalog = {
              enabled: cat.enabled,
              disabled: cat.disabled,
              disabledDetails: cat.disabledDetails,
              capabilities: cat.capabilities,
              total: cat.total,
            };
          } else {
            catalogError = cat?.error || 'fetch failed';
          }
        }

        let elig = null;
        if (eligPromise) {
          elig = await eligPromise;
          if (elig?.ok && elig.tier && needTier) acct.tier = elig.tier;
        } else if (tierPromise) {
          const proj = await tierPromise;
          if (proj?.ok && proj.tier) acct.tier = proj.tier;
        }

        const prevTos = acct.quota?.tosStrikes ?? 0;
        let recoveredNow = false;
        const isTosOrRestricted = /TOS_VIOLATION|403|PERMISSION_DENIED|UNSUPPORTED_LOCATION/i.test(String(acct.disabledReason || ''));

        if (isRecoveryAttempt) {
          const thresholdPct = pool.settings?.thresholdPct ?? 8;
          const hasHeadroom = q.headroom.headroomPct !== null && q.headroom.headroomPct > thresholdPct;
          const catalogOk = Boolean(modelCatalog && Array.isArray(modelCatalog.enabled) && modelCatalog.enabled.length > 0);
          if (hasHeadroom && elig?.ok && catalogOk && isTosOrRestricted) {
            const probeModel = modelCatalog.enabled.find((id) => /^gemini-(?:2\.5|3(?:\.\d+)?)-flash/i.test(id))
              || modelCatalog.enabled.find((id) => /^gemini-.*flash/i.test(id))
              || modelCatalog.enabled.find((id) => /^gemini-/i.test(id))
              || modelCatalog.enabled[0];
            elig = await probeAccountInference(q.accessToken, {
              host: q.host || DAILY,
              projectId: elig.projectId || nextToken.project_id,
              modelId: probeModel,
              proxyUrl,
            }).catch((e) => ({ ok: false, network: true, error: String(e?.message || e) }));
          }
          const eligOk = Boolean(elig?.ok);

          if (hasHeadroom && eligOk && catalogOk) {
            const prevReason = acct.disabledReason || null;
            const recoveredAt = new Date().toISOString();
            acct.disabled = false;
            delete acct.disabledReason;
            delete acct.disabledSource;
            acct.disabledAt = null;
            acct.recoveredAt = recoveredAt;
            acct.recovery = {
              failStreak: acct.recovery?.failStreak ?? 0,
              lastProbeAt: recoveredAt,
              lastRecoveredAt: recoveredAt,
              lastProbeOk: true,
              lastProbeError: null,
              nextProbeAt: null,
            };
            recoveredNow = true;
            recoveredIds.push(acct.id);
            recovered.push({ id: acct.id, email: acct.email, prevReason, pct: q.headroom.headroomPct });
          } else {
            const failReason = !hasHeadroom
              ? `额度仍偏低 (${q.headroom.headroomPct ?? '未知'}% <= ${thresholdPct}%)`
              : (!eligOk ? (elig?.error || '上游资格校验未通过') : '模型列表暂不可用');
            const matchBucket = (q.buckets || []).find((b) => b.bucketId === q.headroom.binding)
              || (q.buckets || []).find((b) => b.resetTime);
            acct.disabled = true;
            acct.recovery = computeNextRecoveryProbeAt(acct, {
              now: Date.now(),
              networkError: Boolean(elig?.network),
              tosRestricted: Boolean(elig?.tosRestricted || isTosOrRestricted),
              resetTime: !hasHeadroom ? (matchBucket?.resetTime ?? null) : null,
              error: failReason,
            });
          }
        } else if (!acct.disabled && acct.recoveredAt && acct.recovery?.failStreak) {
          if (Date.now() - Date.parse(acct.recoveredAt) >= RECOVERY_FLAP_WINDOW_MS) {
            acct.recovery = { ...acct.recovery, failStreak: 0 };
          }
        }

        acct.quota = {
          fetchedAt: new Date().toISOString(),
          buckets: q.buckets,
          headroom: q.headroom.headroom,
          headroomPct: q.headroom.headroomPct,
          binding: q.headroom.binding,
          fiveHourPct: q.headroom.fiveHourPct,
          weeklyPct: q.headroom.weeklyPct,
          host: q.host,
          error: null,
          rateLimited: false,
          tosStrikes: recoveredNow ? 0 : prevTos,
          lastTosAt: recoveredNow ? null : (acct.quota?.lastTosAt ?? null),
          modelCatalog,
          catalogError,
          modelCatalogAt: (q.inlineCatalog || catalogPromise) && modelCatalog
            ? new Date().toISOString()
            : (acct.quota?.modelCatalogAt ?? null),
        };
        results.push({ id: acct.id, ok: true, pct: q.headroom.headroomPct, recovered: recoveredNow });
        completed++;
        onProgress?.({ completed, total, accountId: acct.id, ok: true, recovered: recoveredNow });
      } else {
        if (q.tokenRotated && q.accessToken) {
          const nextToken = {
            ...token,
            access_token: q.accessToken,
            expires_in: q.expiresIn ?? 3599,
            expiry_timestamp: Math.floor(Date.now() / 1000) + (q.expiresIn ?? 3599),
            ...(q.idToken ? { id_token: q.idToken } : {}),
            ...(q.clientKey ? { oauth_client_key: q.clientKey } : {}),
          };
          await encodeTokenAsync(nextToken)
            .then((cipher) => { acct.tokenCipher = cipher; })
            .catch(() => { /* keep existing cipher */ });
          acct.tokenMeta = extractTokenMeta(nextToken);
        }
        const network = Boolean(q.network);
        acct.quota = {
          ...(acct.quota || {}),
          fetchedAt: new Date().toISOString(),
          error: q.error ? `${q.stage}: ${q.error}` : 'quota failed',
          network,
          rateLimited: Boolean(q.rateLimited),
          tokenDead: Boolean(q.tokenDead),
          needsReauth: Boolean(q.needsReauth),
        };
        if (q.forbidden) acct.quota.forbidden = true;
        else delete acct.quota.forbidden;
        if (network) {
          acct.quota.staleSince = acct.quota.staleSince || new Date().toISOString();
        } else {
          delete acct.quota.staleSince;
        }
        if (isRecoveryAttempt) {
          const isTosOrRestricted = /TOS_VIOLATION|403|PERMISSION_DENIED|UNSUPPORTED_LOCATION/i.test(String(acct.disabledReason || '')) || Boolean(q.forbidden);
          acct.disabled = true;
          acct.recovery = computeNextRecoveryProbeAt(acct, {
            now: Date.now(),
            networkError: network,
            needsReauth: Boolean(q.needsReauth || q.tokenDead),
            tosRestricted: isTosOrRestricted,
            error: acct.quota.error,
          });
        }
        results.push({ id: acct.id, ok: false, network, error: acct.quota.error });
        completed++;
        onProgress?.({ completed, total, accountId: acct.id, ok: false });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
  return { checked: todo.length, results, recoveredIds, recovered };
}

export function rankCandidates(pool, { excludeId = null, thresholdPct = 8 } = {}) {
  const bonus = pool.settings.preferTierBonus || {};
  const ranked = [];
  for (const a of pool.accounts) {
    if (a.disabled) continue;
    if (a.id === excludeId) continue;
    if (a.quota?.tokenDead) continue;
    if (a.quota?.forbidden) continue;

    const pct = a.quota?.headroomPct;
    if (pct === null || pct === undefined) continue;
    if (pct <= thresholdPct) continue;

    const tier = String(a.tier || '').toUpperCase();
    const tierBonus = bonus[tier] ?? 0;
    ranked.push({
      id: a.id,
      email: a.email,
      pct,
      tier: a.tier ?? null,
      stale: Boolean(a.quota?.network),
      score: pct + tierBonus / 100,
      lastUsedAt: a.lastUsedAt ?? null,
    });
  }
  ranked.sort((x, y) => (Number(x.stale) - Number(y.stale)) || (y.score - x.score));
  return ranked;
}

export const _internals = { SUB2API_DIR, UA, DAILY, SANDBOX, PROD, emptyPool };
