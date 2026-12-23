#!/usr/bin/env node
/**
 * Account-pool relay for Antigravity.
 *
 * Intercepts v1internal:* traffic via CLOUD_CODE_URL and swaps Authorization
 * per pooled account, enabling zero-restart hot switching and automatic
 * failover across quota / TOS / 404 errors.
 */

import { createServer } from 'node:http';
import net from 'node:net';
import { existsSync, appendFileSync, mkdirSync, statSync, readFileSync, renameSync, truncateSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';
import { createHash } from 'node:crypto';

import {
  loadPool, decodeTokenAsync, warmTokenCache, refreshAccessToken, fetchProjectId,
  LOG_DIR, POOL_FILE, DATA_DIR, accountSupportsModel, pruneConversationBindings,
  OFFICIAL_TERMS_URL, OFFICIAL_APPEAL_URL, isValidGeminiApiKey,
} from './lib/pool.mjs';
import {
  ThoughtSignatureCache, buildAnthropicModelList, resolvePoolModelId,
  buildPublicGeminiModelList, resolvePublicGeminiModelId, translateAnthropicToGeminiPublic,
  translateAnthropicToV1Internal, createV1InternalToAnthropicStream,
  buildAnthropicNonStreamingResponse, estimateAnthropicInputTokens,
  formatAnthropicError,
} from './lib/anthropic-bridge.mjs';
import { requestViaProxy, openProxySocket } from './lib/proxy-http.mjs';
import {
  loadProxyStore, readProxyRuntime, resolveAccountProxyUrl,
  resolveEffectiveProxyNode, resolveAppProxyUrl, resolveEffectiveAppProxyNode,
  proxiesFileFor, proxyRuntimeFileFor, invalidateMihomoAliveCache,
} from './lib/proxy-manager.mjs';
import {
  loadTokenUsage, saveTokenUsage, recordTokenUsage, resetTokenUsage,
  summarizePoolTokenUsage, summarizePoolTokenUsageByRange, attachUsageTap,
  createTokenSpeedTracker, tokenUsageFileFor,
} from './lib/token-usage.mjs';

// ------------------------------------------------------------------ config

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const PORT = Number(arg('port', '18090'));
const APP_PROXY_PORT = Number(arg('app-proxy-port', '24088'));
const UPSTREAM = arg('upstream', 'https://daily-cloudcode-pa.googleapis.com');
const GEMINI_PUBLIC_BASE_DEFAULT = arg('gemini-api-base', 'https://generativelanguage.googleapis.com');
const HOST = arg('host', '127.0.0.1');
const QUIET = args.includes('--quiet');

const __dirname = dirname(fileURLToPath(import.meta.url));
export const RELAY_BUILD_ID = (() => {
  try {
    const h = createHash('sha256');
    for (const rel of ['relay.mjs', 'relay-daemon.mjs', 'lib/anthropic-bridge.mjs', 'lib/proxy-manager.mjs', 'lib/proxy-parser.mjs', 'lib/proxy-http.mjs', 'lib/pool.mjs', 'lib/token-usage.mjs', 'lib/autopatch.mjs', 'lib/agy-cli.mjs']) {
      const p = join(__dirname, rel);
      if (!existsSync(p)) continue;
      h.update(rel);
      h.update(readFileSync(p));
    }
    return h.digest('hex').slice(0, 16);
  } catch {
    return 'v2';
  }
})();

let upstreamBase = UPSTREAM;
let geminiApiBase = GEMINI_PUBLIC_BASE_DEFAULT;
let logSink = null;
let pruneTimer = null;
let shuttingDown = false;
let loggedLegacyCloudCodeWarning = false;

mkdirSync(LOG_DIR, { recursive: true });
const LOG_FILE = join(LOG_DIR, 'relay.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024;
let stdoutBroken = false;
let inLog = false;
let logWrites = 0;

process.stdout?.on?.('error', () => { stdoutBroken = true; });
process.stderr?.on?.('error', () => { /* ignore broken pipe */ });

function rotateLogIfNeeded(file = LOG_FILE, maxBytes = MAX_LOG_BYTES) {
  try {
    const st = statSync(file, { throwIfNoEntry: false });
    if (st && st.size > maxBytes) {
      try {
        renameSync(file, `${file}.1`);
      } catch {
        try { truncateSync(file, 0); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
}

rotateLogIfNeeded();

function log(msg) {
  if (inLog) return;
  inLog = true;
  try {
    const line = `${new Date().toISOString()} ${msg}\n`;
    if ((++logWrites % 100) === 1) rotateLogIfNeeded();
    try { appendFileSync(LOG_FILE, line, 'utf8'); } catch { /* ignore */ }
    if (logSink) { try { logSink(line.trimEnd()); } catch { /* ignore */ } }
    if (!QUIET && !stdoutBroken && process.stdout?.writable) {
      try { process.stdout.write(line); } catch { stdoutBroken = true; }
    }
  } finally {
    inLog = false;
  }
}

// ------------------------------------------------------------------ state

const state = {
  pool: null,
  poolInjected: false,
  dataDir: DATA_DIR,
  proxyStore: null,
  proxyRuntime: null,
  activeId: null,
  lastSwitchAt: 0,
  cooldownMs: 15000,
  consecutive429: 0,
  startedAt: new Date().toISOString(),
  sidecarControls: new Map(), // port -> { port, token, lastSeen }
  bindings: new Map(), // explicit conversationId -> accountId
  inFlightByAccount: new Map(), // accountId -> active request count
  appProxy: {
    port: null,
    url: null,
    requests: 0,
    lastProxyName: null,
  },
  tokenUsage: null,
  stats: {
    requests: 0,
    switched: 0,
    failures: 0,
    byAccount: {},
  },
};

const speedTracker = createTokenSpeedTracker();
const externalStreams = new Map(); // streamKey -> { id, model, startedAt }
const EXTERNAL_STREAM_TTL_MS = 10 * 60 * 1000;
let tokenUsageDirty = false;
let tokenUsageSig = null;

function pruneExternalStreams(now = Date.now()) {
  for (const [k, entry] of externalStreams.entries()) {
    if (now - (entry.updatedAt || entry.startedAt) > EXTERNAL_STREAM_TTL_MS) {
      externalStreams.delete(k);
    }
  }
}

function normalizeTelemetryUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const toInt = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const inputTokens = toInt(raw.inputTokens ?? raw.input_tokens);
  const rawOut = toInt(raw.outputTokens ?? raw.output_tokens);
  const thoughtTokens = toInt(raw.thoughtTokens ?? raw.thought_tokens);
  const cachedTokens = toInt(raw.cachedTokens ?? raw.cachedReadTokens ?? raw.cached_read_tokens);
  const rawTotal = toInt(raw.totalTokens ?? raw.total_tokens);
  // ACP `usage.outputTokens` can include `thoughtTokens` (`totalTokens === input + output`).
  // Split out thoughtTokens when rawTotal matches input + output so token-usage won't double-count.
  const outputTokens = (thoughtTokens > 0 && rawOut >= thoughtTokens && rawTotal > 0 && rawTotal <= inputTokens + rawOut)
    ? (rawOut - thoughtTokens)
    : rawOut;
  const totalTokens = Math.max(rawTotal, inputTokens + outputTokens + thoughtTokens);
  if (inputTokens <= 0 && outputTokens <= 0 && thoughtTokens <= 0 && cachedTokens <= 0 && totalTokens <= 0) {
    return null;
  }
  return { inputTokens, outputTokens, thoughtTokens, cachedTokens, totalTokens };
}

function fileSig(filePath) {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}` : '0:0';
  } catch {
    return '0:0';
  }
}

function reloadTokenUsageIfChanged() {
  const file = tokenUsageFileFor(state.dataDir);
  const sig = fileSig(file);
  if (!state.tokenUsage || sig !== tokenUsageSig) {
    state.tokenUsage = loadTokenUsage(state.dataDir);
    tokenUsageSig = fileSig(file);
    return true;
  }
  return false;
}

function flushTokenUsageNow() {
  if (!tokenUsageDirty || !state.tokenUsage) return;
  try {
    saveTokenUsage(state.tokenUsage, state.dataDir);
    tokenUsageSig = fileSig(tokenUsageFileFor(state.dataDir));
    tokenUsageDirty = false;
  } catch (e) {
    log(`failed to save token-usage.json: ${e?.message || e}`);
  }
}

function isAllNetworkFailures(tried, triedReasons) {
  if (!tried || tried.size === 0) return false;
  return [...tried].every((id) => {
    const rr = triedReasons.get(id);
    if (rr === 'transport' || rr === 'token-network') return true;
    const acct = state.pool?.accounts?.find((x) => x.id === id);
    return Boolean(acct?.quota?.network);
  });
}

/** Access token cache: accountId -> { token, expiresAt } */
const tokenCache = new Map();

/** Per-conversation account affinity */
const affinity = new Map(); // conversationKey -> { accountId, lastSeen }
const AFFINITY_TTL_MS = 30 * 60 * 1000;

function isCompliantMode() {
  return state.pool?.settings?.complianceMode === 'compliant';
}

function resolveOfficialGeminiApiKey(req = null) {
  const candidates = [];
  if (req?.headers) {
    const xApiKey = req.headers['x-api-key'];
    if (typeof xApiKey === 'string') candidates.push(xApiKey);
    const authHdr = String(req.headers.authorization || '');
    const m = authHdr.match(/^Bearer\s+(.+)$/i);
    if (m?.[1]) candidates.push(m[1]);
  }
  if (typeof state.pool?.settings?.geminiApiKey === 'string') {
    candidates.push(state.pool.settings.geminiApiKey);
  }
  if (typeof process.env.GEMINI_API_KEY === 'string') {
    candidates.push(process.env.GEMINI_API_KEY);
  }
  for (const cand of candidates) {
    const trimmed = String(cand || '').trim();
    if (isValidGeminiApiKey(trimmed)) return trimmed;
  }
  return null;
}

function multiConvMode() {
  return state.pool?.settings?.multiConversationMode === 'shared' ? 'shared' : 'isolate';
}

function syncBindingsFromPool(pool) {
  if (!pool) return;
  const cleaned = pruneConversationBindings(pool);
  state.bindings.clear();
  for (const [k, v] of Object.entries(cleaned)) {
    state.bindings.set(k, v);
  }
}

function incInFlight(accountId) {
  if (!accountId) return () => {};
  state.inFlightByAccount.set(accountId, (state.inFlightByAccount.get(accountId) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = state.inFlightByAccount.get(accountId) || 0;
    if (cur <= 1) state.inFlightByAccount.delete(accountId);
    else state.inFlightByAccount.set(accountId, cur - 1);
  };
}

const PROJECT_ID_TTL_MS = 6 * 3600 * 1000;
const projectIdCache = new Map(); // accountId -> { projectId, at }
const signatureCache = new ThoughtSignatureCache();

async function resolveAccountProjectId(account, accessToken, proxyUrl = null) {
  if (!account) return 'aicode-consumers';
  const cached = projectIdCache.get(account.id);
  if (cached && (Date.now() - cached.at < PROJECT_ID_TTL_MS)) {
    return cached.projectId;
  }
  const rawMetaPid = account.tokenMeta?.projectId || account.tokenMeta?.project_id || null;
  const metaPid = account.projectId
    || (rawMetaPid && rawMetaPid !== 'aicode-consumers' ? rawMetaPid : null);
  if (metaPid) {
    projectIdCache.set(account.id, { projectId: metaPid, at: Date.now() });
    return metaPid;
  }
  try {
    const res = await fetchProjectId(accessToken, { proxyUrl });
    const pid = res?.ok && res.projectId ? String(res.projectId) : 'aicode-consumers';
    projectIdCache.set(account.id, { projectId: pid, at: Date.now() });
    return pid;
  } catch {
    return 'aicode-consumers';
  }
}

function parseJsonBody(req, bodyBuf) {
  if (!bodyBuf?.length) return null;
  try {
    const enc = String(req.headers['content-encoding'] || '').toLowerCase();
    const isGzip = enc.includes('gzip') || (bodyBuf.length >= 2 && bodyBuf[0] === 0x1f && bodyBuf[1] === 0x8b);
    const rawBuf = isGzip ? gunzipSync(bodyBuf, { maxOutputLength: 16 * 1024 * 1024 }) : bodyBuf;
    return JSON.parse(rawBuf.toString('utf8'));
  } catch {
    return null;
  }
}

async function readStreamBuffer(stream, maxBytes = 16 * 1024 * 1024) {
  if (!stream) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  for await (const c of stream) {
    total += c.length;
    if (total > maxBytes) {
      stream.destroy?.();
      throw new Error('upstream response too large');
    }
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function decompressResponseBuffer(buf, encodingHeader) {
  if (!buf?.length) return Buffer.alloc(0);
  const enc = String(encodingHeader || '').toLowerCase();
  if (enc.includes('gzip') || (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b)) {
    return gunzipSync(buf);
  }
  if (enc.includes('br')) return brotliDecompressSync(buf);
  if (enc.includes('deflate')) return inflateSync(buf);
  return buf;
}

function extractAnthropicConvKey(req, parsedBody) {
  const fromHeaders = extractConversationKey(req, null);
  if (fromHeaders) return fromHeaders;
  const userId = parsedBody?.metadata?.user_id;
  if (typeof userId === 'string' && userId.trim()) {
    const trimmed = userId.trim();
    if (trimmed.startsWith('{')) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj?.session_id) return `mm:${String(obj.session_id).toLowerCase()}`;
        if (obj?.sessionId) return `mm:${String(obj.sessionId).toLowerCase()}`;
      } catch { /* fall through */ }
    }
    const m = trimmed.match(/session[_:]([0-9a-f-]+)/i);
    if (m) return `mm:${m[1].toLowerCase()}`;
    return `mm:${createHash('sha1').update(trimmed).digest('hex').slice(0, 16)}`;
  }
  const msgs = parsedBody?.messages;
  if (Array.isArray(msgs) && msgs.length > 0) {
    try {
      const digest = createHash('sha1').update(JSON.stringify(msgs[0])).digest('hex').slice(0, 16);
      return `fp:${digest}`;
    } catch { /* ignore */ }
  }
  return null;
}

function sendAnthropicJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  });
  res.end(JSON.stringify(payload));
}

export function extractConversationKey(req, parsedBody) {
  const headers = req?.headers || {};
  const hdr = headers['x-conversation-id']
    || headers['x-cascade-id']
    || headers['x-trajectory-id']
    || headers['x-session-id'];
  if (hdr) return String(hdr).trim();
  if (!parsedBody || typeof parsedBody !== 'object') return null;

  const direct = parsedBody?.labels?.trajectory_id
    || parsedBody?.labels?.last_execution_id
    || parsedBody?.cascadeId
    || parsedBody?.trajectoryId
    || parsedBody?.request?.sessionId
    || parsedBody?.request?.session_id
    || parsedBody?.sessionId
    || parsedBody?.session_id;
  if (direct) return String(direct).trim();

  const promptRef = parsedBody?.userPromptId || parsedBody?.requestId;
  if (typeof promptRef === 'string') {
    const m = promptRef.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[:/_]|$)/i);
    if (m) return m[1].toLowerCase();
  }

  const contents = parsedBody?.request?.contents ?? parsedBody?.contents;
  if (Array.isArray(contents) && contents.length > 0) {
    try {
      const digest = createHash('sha1').update(JSON.stringify(contents[0])).digest('hex').slice(0, 16);
      return `fp:${digest}`;
    } catch { /* ignore unserializable */ }
  }
  return null;
}

function conversationKey(req, parsedBody) {
  return extractConversationKey(req, parsedBody);
}

function modelOf(parsedBody) {
  if (!parsedBody || typeof parsedBody !== 'object') return null;
  return parsedBody?.model ?? parsedBody?.modelId ?? parsedBody?.model_id ?? null;
}

function pruneAffinity() {
  const now = Date.now();
  for (const [k, v] of affinity) {
    if (now - v.lastSeen > AFFINITY_TTL_MS) affinity.delete(k);
  }
}

// ------------------------------------------------------------- account pick

let poolMtime = 0;
let proxyStoreMtime = 0;
let proxyRuntimeMtime = 0;
let lastStatCheckMs = 0;
const TOS_STRIKES_BEFORE_DISABLE = 5;
const bannedByRelay = new Map(); // accountId -> bannedAtMs
const cooldownUntil = new Map(); // accountId -> untilMs

function reloadPoolIfChanged() {
  const now = Date.now();
  if (state.pool && now - lastStatCheckMs < 500) return;
  lastStatCheckMs = now;

  try {
    const pFile = proxiesFileFor(state.dataDir);
    const prSt = statSync(pFile, { throwIfNoEntry: false });
    const m = prSt ? prSt.mtimeMs : 0;
    if (m !== proxyStoreMtime || !state.proxyStore) {
      proxyStoreMtime = m;
      state.proxyStore = loadProxyStore(state.dataDir);
      invalidateMihomoAliveCache(state.dataDir);
      cooldownUntil.clear();
    }
    const rFile = proxyRuntimeFileFor(state.dataDir);
    const rtSt = statSync(rFile, { throwIfNoEntry: false });
    const rm = rtSt ? rtSt.mtimeMs : 0;
    if (rm !== proxyRuntimeMtime) {
      proxyRuntimeMtime = rm;
      state.proxyRuntime = readProxyRuntime(state.dataDir);
      invalidateMihomoAliveCache(state.dataDir);
    }
  } catch { /* ignore */ }

  try {
    const targetPoolFile = state.dataDir === DATA_DIR
      ? POOL_FILE
      : join(state.dataDir, 'pool.json');
    if (state.poolInjected && targetPoolFile === POOL_FILE) return;
    const st = statSync(targetPoolFile, { throwIfNoEntry: false });
    if (!st) return;
    if (st.mtimeMs === poolMtime) return;
    poolMtime = st.mtimeMs;
    const fresh = targetPoolFile === POOL_FILE
      ? loadPool()
      : JSON.parse(readFileSync(targetPoolFile, 'utf8'));

    for (const acct of fresh.accounts || []) {
      if (bannedByRelay.has(acct.id)) {
        const bannedAt = bannedByRelay.get(acct.id);
        const recAt = acct.recoveredAt ? Date.parse(acct.recoveredAt) : 0;
        if (!acct.disabled && recAt && recAt >= bannedAt) {
          bannedByRelay.delete(acct.id);
          tokenCache.delete(acct.id);
          log(`relay auto-unbanned recovered account ${acct.email}`);
        } else {
          acct.disabled = true;
          acct.disabledReason = acct.disabledReason || 'Google 账号因违反服务条款被停用（TOS_VIOLATION）';
        }
      }
    }

    state.pool = fresh;
    syncBindingsFromPool(fresh);
    if (!state.activeId || !(fresh.accounts || []).some((a) => a.id === state.activeId && !a.disabled)) {
      const first = (fresh.accounts || []).find((a) => !a.disabled);
      state.activeId = first?.id ?? null;
    }

    if (!isCompliantMode()) {
      warmTokenCache(fresh.accounts).catch(() => {});
    }
  } catch { /* file may be mid-write; next request retries */ }
}

function accountById(id) {
  return state.pool?.accounts.find((a) => a.id === id && !a.disabled) ?? null;
}

function isRestrictedOrCooledDown(acct, now = Date.now()) {
  if (!acct) return true;
  if (acct.quota?.tokenDead || acct.quota?.needsReauth || acct.quota?.forbidden) return true;
  const until = cooldownUntil.get(acct.id);
  if (until && until > now) return true;
  if (until && until <= now) cooldownUntil.delete(acct.id);
  return false;
}

function usableAccounts() {
  const now = Date.now();
  return (state.pool?.accounts || []).filter((a) => !a.disabled && !isRestrictedOrCooledDown(a, now));
}

function headroomOf(acct) {
  const p = acct.quota?.headroomPct;
  return p === null || p === undefined ? 100 : p;
}

function pickBest(excludeIds = [], modelId = null) {
  const skip = new Set(Array.isArray(excludeIds) ? excludeIds : [excludeIds]);
  const cands = usableAccounts().filter(
    (a) => !skip.has(a.id) && accountSupportsModel(a, modelId));
  if (!cands.length) return null;
  cands.sort((a, b) => headroomOf(b) - headroomOf(a));
  return cands[0];
}

function accountConversationLoad() {
  const counts = new Map();
  const seenKeys = new Set();
  for (const [k, id] of state.bindings) {
    seenKeys.add(k);
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  for (const [k, v] of affinity) {
    if (seenKeys.has(k)) continue;
    counts.set(v.accountId, (counts.get(v.accountId) || 0) + 1);
  }
  return counts;
}

function pickBestForNewConversation(modelId = null, excludeIds = []) {
  const skip = new Set(Array.isArray(excludeIds) ? excludeIds : [excludeIds]);
  const cands = usableAccounts().filter(
    (a) => !skip.has(a.id) && headroomOf(a) > 2 && accountSupportsModel(a, modelId));
  if (!cands.length) return null;
  const convCounts = accountConversationLoad();
  cands.sort((a, b) => {
    const loadA = (state.inFlightByAccount.get(a.id) || 0) * 10 + (convCounts.get(a.id) || 0);
    const loadB = (state.inFlightByAccount.get(b.id) || 0) * 10 + (convCounts.get(b.id) || 0);
    if (loadA !== loadB) return loadA - loadB;
    const hDiff = headroomOf(b) - headroomOf(a);
    if (hDiff !== 0) return hDiff;
    if (a.id === state.activeId) return -1;
    if (b.id === state.activeId) return 1;
    return 0;
  });
  return cands[0];
}

const IDENTITY_PATHS = [
  'loadCodeAssist',
  'fetchUserInfo',
  'onboardUser',
  'listExperiments',
];

function isIdentityRequest(path) {
  return IDENTITY_PATHS.some((p) => path.includes(p));
}

function chooseAccount(key, modelId = null) {
  const now = Date.now();
  if (key) {
    const boundId = state.bindings.get(key);
    if (boundId) {
      const boundAcct = accountById(boundId);
      if (boundAcct && !isRestrictedOrCooledDown(boundAcct, now) && headroomOf(boundAcct) > 2 && accountSupportsModel(boundAcct, modelId)) {
        return { account: boundAcct, reason: 'bound' };
      }
    }

    const pinned = affinity.get(key);
    if (pinned) {
      const a = accountById(pinned.accountId);
      if (a && !isRestrictedOrCooledDown(a, now) && headroomOf(a) > 2 && accountSupportsModel(a, modelId)) {
        pinned.lastSeen = now;
        return { account: a, reason: 'affinity' };
      }
      if (!a || isRestrictedOrCooledDown(a, now) || headroomOf(a) <= 2 || !accountSupportsModel(a, modelId)) {
        affinity.delete(key);
      }
    }

    if (multiConvMode() === 'isolate') {
      const isolated = pickBestForNewConversation(modelId);
      if (isolated) {
        return { account: isolated, reason: 'isolate-new' };
      }
    }
  }

  const active = accountById(state.activeId);
  if (active && !isRestrictedOrCooledDown(active, now) && headroomOf(active) > 2 && accountSupportsModel(active, modelId)) {
    return { account: active, reason: 'active' };
  }

  const best = pickBest(state.activeId ? [state.activeId] : [], modelId);
  if (best) return { account: best, reason: 'best' };

  const anyHeadroom = active && !isRestrictedOrCooledDown(active, now) && headroomOf(active) > 2;
  if (anyHeadroom) return { account: active, reason: 'no-capable-account' };

  const firstUsable = usableAccounts()[0] ?? null;
  if (firstUsable) return { account: firstUsable, reason: 'fallback-first' };

  const nonDead = (state.pool?.accounts || []).filter((a) => !a.disabled && !a.quota?.tokenDead && !a.quota?.needsReauth);
  return (active && !active.quota?.tokenDead && !active.quota?.needsReauth)
    ? { account: active, reason: 'fallback-active' }
    : { account: nonDead[0] ?? null, reason: 'fallback-last' };
}

function pin(key, accountId) {
  if (!key) return;
  affinity.set(key, { accountId, lastSeen: Date.now() });
}

// ------------------------------------------------------------- token supply

async function accessTokenFor(acct, { force = false, proxyUrl = null } = {}) {
  const cachedTok = tokenCache.get(acct.id);
  if (!force && cachedTok && cachedTok.expiresAt > Date.now() + 60000) {
    return { ok: true, token: cachedTok.token, cached: true };
  }

  const stored = await decodeTokenAsync(acct);
  if (!stored?.refresh_token) {
    return { ok: false, error: 'no refresh_token' };
  }

  // Reuse stored access_token if not rotated recently & still valid (> 120s left)
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = Number(stored.expiry_timestamp || 0);
  if (!force && stored.access_token && expSec - nowSec > 120) {
    tokenCache.set(acct.id, {
      token: stored.access_token,
      expiresAt: expSec * 1000,
    });
    return { ok: true, token: stored.access_token, cached: true };
  }

  const ref = await refreshAccessToken(stored.refresh_token, stored.oauth_client_key, { proxyUrl });
  if (!ref.ok) {
    return { ok: false, error: ref.error, network: ref.network, tokenDead: ref.tokenDead };
  }

  tokenCache.set(acct.id, {
    token: ref.access_token,
    expiresAt: Date.now() + (ref.expires_in ?? 3599) * 1000,
  });

  return { ok: true, token: ref.access_token, cached: false };
}

// -------------------------------------------------------------- accounting

function noteUsage(acct, path, proxyName = null) {
  const k = acct.id;
  if (!state.stats.byAccount[k]) state.stats.byAccount[k] = { email: acct.email, requests: 0, paths: {}, proxyName: null };
  const s = state.stats.byAccount[k];
  s.requests++;
  s.proxyName = proxyName || null;
  s.paths[path] = (s.paths[path] || 0) + 1;
}

function noteUpstreamStatus(acct, status, path, bodyText = '') {
  if (status < 400) {
    state.consecutive429 = 0;
    cooldownUntil.delete(acct.id);
    return 'ok';
  }

  const body = String(bodyText || '').slice(0, 4000);
  const isTos = /TOS_VIOLATION/.test(body);
  const isQuota = /RESOURCE_EXHAUSTED|rateLimitExceeded|"status"\s*:\s*"RESOURCE_EXHAUSTED"/.test(body);

  if (status === 429 || (status === 403 && isQuota && !isTos)) {
    state.consecutive429++;
    log(`upstream ${status} (quota) from ${acct.email} on ${path} — cooling down`);
    const qPatch = {
      ...(acct.quota || {}),
      headroomPct: 0,
      lastExhaustedAt: new Date().toISOString(),
      error: `upstream ${status}: quota`,
    };
    if (qPatch.fiveHourPct !== null && qPatch.fiveHourPct !== undefined) {
      qPatch.fiveHourPct = 0;
    }
    acct.quota = qPatch;
    cooldownUntil.set(acct.id, Date.now() + 60 * 1000);
    tokenCache.delete(acct.id);
    for (const [k, v] of affinity) if (v.accountId === acct.id) affinity.delete(k);
    persistAccountPatch(acct.id, { quota: { ...acct.quota } });
    return 'quota';
  }

  if (status === 403 && isTos) {
    const strikes = (acct.quota?.tosStrikes ?? 0) + 1;
    acct.quota = { ...(acct.quota || {}), tosStrikes: strikes, lastTosAt: new Date().toISOString() };
    persistAccountPatch(acct.id, { quota: { tosStrikes: strikes, lastTosAt: acct.quota.lastTosAt } });

    if (strikes < TOS_STRIKES_BEFORE_DISABLE) {
      log(`upstream 403 TOS on ${acct.email} (strike ${strikes}/${TOS_STRIKES_BEFORE_DISABLE}) — routing around, not disabling`);
      cooldownUntil.set(acct.id, Date.now() + 2 * 60 * 1000);
      tokenCache.delete(acct.id);
      for (const [k, v] of affinity) if (v.accountId === acct.id) affinity.delete(k);
      if (state.activeId === acct.id) {
        const next = pickBest([acct.id]);
        if (next) state.activeId = next.id;
      }
      return 'suspended';
    }

    log(`upstream 403 TOS on ${acct.email} (${strikes} strikes) — taking out of rotation`);
    acct.disabled = true;
    acct.disabledSource = 'auto';
    acct.disabledReason = `连续 ${strikes} 次 403（TOS_VIOLATION），已暂时停用`;
    acct.disabledAt = new Date().toISOString();
    bannedByRelay.set(acct.id, Date.now());
    tokenCache.delete(acct.id);
    for (const [k, v] of affinity) if (v.accountId === acct.id) affinity.delete(k);
    persistAccountPatch(acct.id, {
      disabled: true,
      disabledSource: 'auto',
      disabledReason: acct.disabledReason,
      disabledAt: acct.disabledAt,
    });
    if (state.activeId === acct.id) {
      const next = pickBest([acct.id]);
      state.activeId = next?.id ?? null;
      log(`active account taken out of rotation; routing moved to ${next?.email ?? 'none'}`);
    }
    return 'suspended';
  }

  if (status === 403) {
    const coolMs = 5 * 60 * 1000;
    cooldownUntil.set(acct.id, Date.now() + coolMs);
    const briefErr = body.replace(/\s+/g, ' ').slice(0, 140);
    acct.quota = { ...(acct.quota || {}), error: `upstream 403: ${briefErr}` };
    for (const [k, v] of affinity) if (v.accountId === acct.id) affinity.delete(k);
    persistAccountPatch(acct.id, { quota: { error: acct.quota.error } });
    if (state.activeId === acct.id) {
      const next = pickBest([acct.id]);
      if (next) {
        state.activeId = next.id;
        log(`upstream 403 (restricted) on ${acct.email} — cooling down 5m, routing moved to ${next.email}`);
        return 'restricted';
      }
    }
    log(`upstream 403 (restricted) on ${acct.email} — cooling down 5m`);
    return 'restricted';
  }

  return 'other';
}

// --------------------------------------------------------------- proxying

function upstreamUrl(path) {
  return new URL(path, upstreamBase);
}

function peekStream(stream, maxBytes = 8192, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (!stream) return resolve('');
    const chunks = [];
    let size = 0;
    let settled = false;

    const finish = (text) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onErr);
      resolve(text);
    };

    const timer = setTimeout(() => {
      stream.destroy();
      finish(Buffer.concat(chunks).toString('utf8'));
    }, timeoutMs);

    function onData(c) {
      chunks.push(c);
      size += c.length;
      if (size >= maxBytes) {
        stream.destroy();
        finish(Buffer.concat(chunks).toString('utf8'));
      }
    }
    function onEnd() { finish(Buffer.concat(chunks).toString('utf8')); }
    function onErr() { finish(Buffer.concat(chunks).toString('utf8')); }

    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onErr);
  });
}

async function reportToSidecar(accountId, patch) {
  if (!state.sidecarControls || state.sidecarControls.size === 0) return false;
  const entries = [...state.sidecarControls.entries()];
  const settled = await Promise.all(entries.map(async ([port, ctl]) => {
    try {
      const headers = { 'content-type': 'application/json' };
      if (ctl.token) headers['x-sidecar-token'] = ctl.token;
      const r = await fetch(`http://127.0.0.1:${port}/api/relay-report`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ accountId, patch }),
        signal: AbortSignal.timeout(5000),
      });
      return r.ok;
    } catch {
      state.sidecarControls.delete(port);
      return false;
    }
  }));
  return settled.some(Boolean);
}

function persistAccountPatch(accountId, patch) {
  const acct = state.pool?.accounts.find((a) => a.id === accountId);
  if (acct && patch.disabled !== undefined) acct.disabled = patch.disabled;
  if (acct && patch.disabledReason !== undefined) acct.disabledReason = patch.disabledReason;
  reportToSidecar(accountId, patch).catch(() => {});
  return true;
}

const DEFAULT_UA = 'antigravity/hub/2.34.0 (aidev_client; os_type=windows; arch=amd64)';

function buildHeaders(inbound, token) {
  const out = {};
  let clientUa = null;
  for (const [k, v] of Object.entries(inbound)) {
    const lk = k.toLowerCase();
    if (lk === 'authorization') continue;
    if (lk === 'host') continue;
    if (lk === 'content-length') continue;
    if (lk === 'connection' || lk === 'keep-alive' || lk === 'transfer-encoding') continue;
    if (lk === 'accept-encoding') continue;
    if (lk === 'user-agent') { clientUa = String(v); continue; }
    out[k] = v;
  }
  out['user-agent'] = (clientUa && /antigravity/i.test(clientUa)) ? clientUa : DEFAULT_UA;
  out.authorization = `Bearer ${token}`;
  return out;
}

async function resolveRelayProxy(account) {
  if (!state.proxyStore) {
    try { state.proxyStore = loadProxyStore(state.dataDir); } catch { return { proxyUrl: null, proxyName: null, proxyId: null }; }
  }
  const eff = resolveEffectiveProxyNode(state.proxyStore, account?.id ?? null);
  if (!eff?.node) {
    return { proxyUrl: null, proxyName: null, proxyId: null };
  }
  const proxyUrl = await resolveAccountProxyUrl(state.proxyStore, account?.id ?? null, {
    dataDir: state.dataDir,
    autoStart: true,
    log,
  }).catch(() => null);
  if (!proxyUrl) {
    log(`warning: proxy node "${eff.node.name}" unavailable for ${account?.email ?? 'account'}; falling back direct`);
  }
  return {
    proxyUrl,
    proxyName: proxyUrl ? eff.node.name : null,
    proxyId: proxyUrl ? eff.node.id : null,
  };
}

async function resolveAppProxy() {
  if (!state.proxyStore) {
    try { state.proxyStore = loadProxyStore(state.dataDir); } catch { return { mode: 'inherit', proxyUrl: null, proxyName: null, proxyId: null }; }
  }
  const eff = resolveEffectiveAppProxyNode(state.proxyStore);
  if (!eff?.node) {
    return { mode: eff?.mode || 'inherit', proxyUrl: null, proxyName: null, proxyId: null };
  }
  const proxyUrl = await resolveAppProxyUrl(state.proxyStore, {
    dataDir: state.dataDir,
    autoStart: true,
    log,
  }).catch(() => null);
  if (!proxyUrl) {
    log(`warning: app proxy node "${eff.node.name}" unavailable; falling back direct`);
  }
  return {
    mode: eff.mode,
    proxyUrl,
    proxyName: proxyUrl ? eff.node.name : null,
    proxyId: proxyUrl ? eff.node.id : null,
  };
}

async function proxyPassthrough({ req, path, bodyBuf, res, tapUsage = false, preserveUa = false }) {
  const headers = {};
  let clientUa = null;
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'content-length' || lk === 'accept-encoding') continue;
    if (lk === 'connection' || lk === 'keep-alive' || lk === 'transfer-encoding') continue;
    if (lk === 'user-agent') { clientUa = String(v); continue; }
    headers[k] = v;
  }
  if (preserveUa) {
    if (clientUa) headers['user-agent'] = clientUa;
  } else {
    headers['user-agent'] = (clientUa && /antigravity/i.test(clientUa)) ? clientUa : DEFAULT_UA;
  }

  let px = await resolveAppProxy();
  if (!px.proxyUrl && !preserveUa) {
    px = await resolveRelayProxy(accountById(state.activeId));
  }
  const r = await proxyOnce({ method: req.method, path, headers, bodyBuf, proxyUrl: px.proxyUrl });
  if (r.status === 0) {
    if (px.proxyUrl) invalidateMihomoAliveCache(state.dataDir);
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 502, message: r.error, status: 'UNAVAILABLE' } }));
    return { status: 502, proxyName: px.proxyName };
  }

  const started = Date.now();
  const parsedReq = tapUsage ? parseJsonBody(req, bodyBuf) : null;
  const reqModel = parsedReq ? modelOf(parsedReq) : null;
  if (tapUsage && r.status >= 200 && r.status < 300 && /generateContent|streamGenerateContent/i.test(path)) {
    const streamId = speedTracker.startStream({ model: reqModel, startedAt: started });
    attachUsageTap(r.stream, {
      path,
      headers: r.headers,
      requestModel: reqModel,
      onProgress: (prog) => speedTracker.recordProgress(streamId, prog),
      onEnd: (fin) => speedTracker.endStream(streamId, fin),
      onUsage: ({ model, usage }) => {
        const activeAcct = accountById(state.activeId);
        const accId = activeAcct?.id || 'antigravity-local';
        const accEmail = activeAcct?.email || 'Antigravity';
        reloadTokenUsageIfChanged();
        recordTokenUsage(state.tokenUsage, {
          accountId: accId,
          email: accEmail,
          model,
          usage,
        });
        tokenUsageDirty = true;
        flushTokenUsageNow();
      },
    });
  }

  res.once('close', () => {
    if (!res.writableEnded) r.stream?.destroy();
  });
  res.writeHead(r.status, filterResponseHeaders(r.headers ?? {}));
  r.stream.pipe(res);
  r.stream.on('error', () => res.end());
  return { status: r.status, proxyName: px.proxyName };
}

function proxyOnce({ method, path, headers, bodyBuf, proxyUrl = null }) {
  return requestViaProxy({
    url: upstreamUrl(path),
    method,
    headers,
    body: bodyBuf,
    proxyUrl,
    timeoutMs: 180000,
  });
}

// ------------------------------------------------------------------ server

const server = createServer(async (req, res) => {
  const started = Date.now();
  const path = req.url || '/';

  reloadPoolIfChanged();
  const pathname = path.split('?')[0];

  if (pathname === '/__pool/speed' && req.method === 'GET') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    });
    res.end(JSON.stringify({ ok: true, ...speedTracker.getSnapshot() }));
    return;
  }

  if (pathname === '/__pool/health') {
    reloadTokenUsageIfChanged();
    const activeConvs = [];
    const seen = new Set();
    for (const [k, accId] of state.bindings) {
      seen.add(k);
      activeConvs.push({
        key: k,
        accountId: accId,
        email: state.pool?.accounts.find((a) => a.id === accId)?.email ?? null,
        bound: true,
        lastSeen: affinity.get(k)?.lastSeen ?? null,
      });
    }
    for (const [k, v] of affinity) {
      if (seen.has(k)) continue;
      activeConvs.push({
        key: k,
        accountId: v.accountId,
        email: state.pool?.accounts.find((a) => a.id === v.accountId)?.email ?? null,
        bound: false,
        lastSeen: v.lastSeen,
      });
    }
    res.writeHead(200, {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
    });
    res.end(JSON.stringify({
      ok: true,
      pid: process.pid,
      buildId: RELAY_BUILD_ID,
      startedAt: state.startedAt,
      complianceMode: isCompliantMode() ? 'compliant' : 'legacy',
      rawOAuthProxyDisabled: isCompliantMode(),
      geminiApiConfigured: Boolean(resolveOfficialGeminiApiKey(null)),
      termsUrl: OFFICIAL_TERMS_URL,
      appealUrl: OFFICIAL_APPEAL_URL,
      appProxyPort: state.appProxy.port,
      appProxyUrl: state.appProxy.url,
      appProxy: state.appProxy,
      active: state.activeId ? accountById(state.activeId)?.email ?? null : null,
      activeId: state.activeId,
      multiConversationMode: multiConvMode(),
      bindings: Object.fromEntries(state.bindings),
      inFlightByAccount: Object.fromEntries(state.inFlightByAccount),
      activeConversations: activeConvs,
      bannedIds: [...bannedByRelay.keys()],
      accounts: (state.pool?.accounts || []).filter((a) => !a.disabled).map((a) => ({
        id: a.id,
        email: a.email,
        tier: a.tier ?? null,
        headroomPct: headroomOf(a),
        disabled: Boolean(a.disabled),
      })),
      stats: state.stats,
      tokenUsageUpdatedAt: state.tokenUsage?.updatedAt ?? null,
      tokenUsageSummary: summarizePoolTokenUsage(state.tokenUsage),
      tokenUsageByRange: summarizePoolTokenUsageByRange(state.tokenUsage),
      tokenSpeed: speedTracker.getSnapshot(),
      affinitySize: affinity.size,
    }));
    return;
  }

  if (path === '/__pool/token-usage/reset' && req.method === 'POST') {
    const ra = String(req.socket?.remoteAddress || '');
    const isLocal = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    if (!isLocal) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'loopback only' }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
    const targetId = body.accountId ? String(body.accountId) : null;
    relayResetTokenUsage(targetId);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      accountId: targetId,
      summary: summarizePoolTokenUsage(state.tokenUsage),
    }));
    return;
  }

  if (pathname === '/__pool/telemetry' && req.method === 'POST') {
    const ra = String(req.socket?.remoteAddress || '');
    const isLocal = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    if (!isLocal) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'loopback only' }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'invalid json' }));
      return;
    }

    const now = Date.now();
    pruneExternalStreams(now);
    const streamKey = String(body.streamKey || '').trim() || `ext-${now}`;
    const event = String(body.event || 'end').trim().toLowerCase();
    const model = String(body.model || 'unknown').trim() || 'unknown';

    if (event === 'start') {
      const prev = externalStreams.get(streamKey);
      if (prev) {
        speedTracker.endStream(prev.id, { model: prev.model, usage: null, endedAt: now });
        externalStreams.delete(streamKey);
      }
      const startedAt = Number.isFinite(Number(body.startedAt)) ? Number(body.startedAt) : now;
      const id = speedTracker.startStream({ model, startedAt });
      externalStreams.set(streamKey, { id, model, startedAt, updatedAt: now });
    } else if (event === 'progress') {
      let ext = externalStreams.get(streamKey);
      if (!ext) {
        const startedAt = Number.isFinite(Number(body.startedAt)) ? Number(body.startedAt) : now;
        const id = speedTracker.startStream({ model, startedAt });
        ext = { id, model, startedAt, updatedAt: now };
        externalStreams.set(streamKey, ext);
      }
      ext.model = model !== 'unknown' ? model : ext.model;
      ext.updatedAt = now;
      speedTracker.recordProgress(ext.id, {
        model: ext.model,
        deltaTokens: Number(body.deltaTokens || 0),
        deltaOutputTokens: Number(body.deltaOutputTokens || 0),
        deltaThoughtTokens: Number(body.deltaThoughtTokens || 0),
        totalGenTokens: Number(body.totalGenTokens || 0),
        at: now,
      });
    } else if (event === 'end') {
      const ext = externalStreams.get(streamKey);
      externalStreams.delete(streamKey);
      const usage = normalizeTelemetryUsage(body.usage);
      const endedAt = Number.isFinite(Number(body.endedAt)) ? Number(body.endedAt) : now;
      if (ext) {
        speedTracker.endStream(ext.id, {
          model: model !== 'unknown' ? model : ext.model,
          usage,
          estGenTokens: Number(body.estGenTokens || 0),
          estOutTokens: Number(body.estOutTokens || 0),
          estThoughtTokens: Number(body.estThoughtTokens || 0),
          endedAt,
        });
      }
      if (usage && usage.totalTokens > 0) {
        const emailHint = typeof body.accountEmail === 'string' ? body.accountEmail.trim().toLowerCase() : '';
        const acct = (emailHint && (state.pool?.accounts || []).find((a) => a.email?.toLowerCase() === emailHint))
          || accountById(state.activeId)
          || (state.pool?.accounts || []).find((a) => !a.disabled)
          || null;
        const accountId = acct?.id || 'agy-cli';
        const email = acct?.email || (emailHint || 'antigravity-cli');
        reloadTokenUsageIfChanged();
        recordTokenUsage(state.tokenUsage, {
          accountId,
          email,
          model,
          usage,
        });
        tokenUsageDirty = true;
        flushTokenUsageNow();
      }
      if (body.countRequest !== false) {
        state.stats.requests++;
      }
    }

    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify({ ok: true, tokenSpeed: speedTracker.getSnapshot() }));
    return;
  }

  if (path === '/__pool/shutdown' && req.method === 'POST') {
    const ra = String(req.socket?.remoteAddress || '');
    const isLocal = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    if (!isLocal) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'loopback only' }));
      return;
    }
    shuttingDown = true;
    log(`shutdown requested via /__pool/shutdown (pid ${process.pid})`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, pid: process.pid }));
    const forceExit = setTimeout(() => process.exit(0), 2000);
    forceExit.unref?.();
    setTimeout(() => {
      stopRelay().catch(() => {}).finally(() => process.exit(0));
    }, 30);
    return;
  }

  if (path === '/__pool/active' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
    const r = relaySetActive(String(body.accountId || ''));
    res.writeHead(r.ok ? 200 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(r));
    return;
  }

  if (path === '/__pool/bind' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }
    const r = relayBindConversation(body.conversationId, body.accountId ?? null);
    res.writeHead(r.ok ? 200 : 400, { 'content-type': 'application/json' });
    res.end(JSON.stringify(r));
    return;
  }

  if (path === '/__pool/sync' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* ignore */ }

    if (body.sidecar?.port) {
      const sp = Number(body.sidecar.port);
      if (Number.isInteger(sp) && sp > 0 && sp <= 65535) {
        state.sidecarControls.set(sp, {
          port: sp,
          token: body.sidecar.token || null,
          lastSeen: Date.now(),
        });
      }
    }

    if (Array.isArray(body.unbanIds)) {
      for (const uid of body.unbanIds) {
        bannedByRelay.delete(uid);
        cooldownUntil.delete(uid);
        tokenCache.delete(uid);
        const existing = state.pool.accounts.find((a) => a.id === uid);
        if (existing) {
          existing.disabled = false;
          delete existing.disabledReason;
          delete existing.disabledSource;
          existing.disabledAt = null;
          if (existing.quota) existing.quota.tosStrikes = 0;
        }
      }
    }

    let applied = 0;
    if (Array.isArray(body.accounts)) {
      const incoming = body.accounts;
      const keep = new Set(incoming.map((a) => a.id));

      for (const inc of incoming) {
        let acct = state.pool.accounts.find((a) => a.id === inc.id);
        if (!acct) {
          acct = {
            id: inc.id,
            email: inc.email,
            name: inc.name ?? null,
            tier: inc.tier ?? null,
            pinned: Boolean(inc.pinned),
            disabled: Boolean(inc.disabled),
            disabledReason: inc.disabledReason ?? null,
            disabledSource: inc.disabledSource ?? null,
            recoveredAt: inc.recoveredAt ?? null,
            tokenCipher: inc.tokenCipher ?? null,
            tokenMeta: inc.tokenMeta ?? null,
            quota: inc.quota ? { ...inc.quota } : {},
          };
          state.pool.accounts.push(acct);
        } else {
          if (inc.email) acct.email = inc.email;
          if (inc.name !== undefined) acct.name = inc.name;
          if (inc.tier !== undefined) acct.tier = inc.tier;
          if (inc.pinned !== undefined) acct.pinned = Boolean(inc.pinned);
          acct.disabled = Boolean(inc.disabled);
          if (!acct.disabled) {
            delete acct.disabledReason;
            delete acct.disabledSource;
            cooldownUntil.delete(acct.id);
          } else {
            if (inc.disabledReason !== undefined) acct.disabledReason = inc.disabledReason;
            if (inc.disabledSource !== undefined) acct.disabledSource = inc.disabledSource;
          }
          if (inc.recoveredAt !== undefined) acct.recoveredAt = inc.recoveredAt;
          if (inc.tokenCipher && inc.tokenCipher !== acct.tokenCipher) {
            acct.tokenCipher = inc.tokenCipher;
            tokenCache.delete(acct.id);
          }
          if (inc.tokenMeta !== undefined) acct.tokenMeta = inc.tokenMeta;
          if (inc.quota && typeof inc.quota === 'object') {
            acct.quota = { ...(acct.quota || {}), ...inc.quota };
          }
        }
        if (bannedByRelay.has(acct.id)) {
          const bannedAt = bannedByRelay.get(acct.id);
          const recAt = inc.recoveredAt ? Date.parse(inc.recoveredAt) : 0;
          if (!inc.disabled && recAt && recAt >= bannedAt) {
            bannedByRelay.delete(acct.id);
            cooldownUntil.delete(acct.id);
            tokenCache.delete(acct.id);
          } else {
            acct.disabled = true;
          }
        }
        applied++;
      }

      // Remove accounts deleted from the authoritative pool (never ban deleted accounts!).
      const removedIds = state.pool.accounts.filter((a) => !keep.has(a.id)).map((a) => a.id);
      if (removedIds.length) {
        const rm = new Set(removedIds);
        state.pool.accounts = state.pool.accounts.filter((a) => keep.has(a.id));
        for (const id of rm) {
          tokenCache.delete(id);
          bannedByRelay.delete(id);
          for (const [k, v] of affinity) {
            if (v.accountId === id) affinity.delete(k);
          }
          for (const [k, accId] of state.bindings) {
            if (accId === id) state.bindings.delete(k);
          }
        }
      }

      if (!isCompliantMode()) {
        warmTokenCache(state.pool.accounts).catch(() => {});
      }
    }

    if (body.complianceMode === 'compliant' || body.complianceMode === 'legacy') {
      state.pool.settings = state.pool.settings || {};
      state.pool.settings.complianceMode = body.complianceMode;
    }
    if (typeof body.geminiApiKey === 'string') {
      state.pool.settings = state.pool.settings || {};
      state.pool.settings.geminiApiKey = body.geminiApiKey.trim();
    }
    if (body.multiConversationMode === 'shared' || body.multiConversationMode === 'isolate') {
      state.pool.settings = state.pool.settings || {};
      state.pool.settings.multiConversationMode = body.multiConversationMode;
    }
    if (body.conversationBindings && typeof body.conversationBindings === 'object') {
      state.pool.conversationBindings = { ...body.conversationBindings };
      syncBindingsFromPool(state.pool);
    }

    if (body.proxyStore && typeof body.proxyStore === 'object') {
      state.proxyStore = body.proxyStore;
      invalidateMihomoAliveCache(state.dataDir);
      cooldownUntil.clear();
    }
    if (body.proxyRuntime && typeof body.proxyRuntime === 'object') {
      state.proxyRuntime = body.proxyRuntime;
      invalidateMihomoAliveCache(state.dataDir);
    }

    if (body.activeId && accountById(body.activeId) && !state.activeId) {
      state.activeId = body.activeId;
    }
    if (state.activeId && !accountById(state.activeId)) {
      state.activeId = pickBest([])?.id ?? null;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, applied, count: state.pool.accounts.length, sidecarControl: state.sidecarControls.size > 0 }));
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type, authorization, x-api-key, anthropic-version, anthropic-beta, x-session-id, x-conversation-id, x-sidecar-token',
      'access-control-max-age': '86400',
    });
    res.end();
    return;
  }

  if ((pathname === '/v1/models' || pathname === '/models') && req.method === 'GET') {
    const list = isCompliantMode()
      ? buildPublicGeminiModelList()
      : buildAnthropicModelList(state.pool);
    sendAnthropicJson(res, 200, list);
    return;
  }

  if ((pathname === '/v1/messages/count_tokens' || pathname === '/messages/count_tokens') && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = chunks.length ? Buffer.concat(chunks) : null;
    const parsed = parseJsonBody(req, bodyBuf);
    if (!parsed) {
      sendAnthropicJson(res, 400, formatAnthropicError(400, 'invalid JSON request body', 'invalid_request_error'));
      return;
    }
    sendAnthropicJson(res, 200, { input_tokens: estimateAnthropicInputTokens(parsed) });
    return;
  }

  if ((pathname === '/v1/messages' || pathname === '/messages') && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = chunks.length ? Buffer.concat(chunks) : null;
    const parsedBody = parseJsonBody(req, bodyBuf);
    if (!parsedBody || !Array.isArray(parsedBody.messages)) {
      sendAnthropicJson(res, 400, formatAnthropicError(400, 'invalid Anthropic Messages request body', 'invalid_request_error'));
      return;
    }

    state.stats.requests++;
    const requestedModel = modelOf(parsedBody) || 'gemini-2.5-flash';
    const wantsStream = Boolean(parsedBody.stream);
    const convKey = extractAnthropicConvKey(req, parsedBody);

    if (isCompliantMode()) {
      const apiKey = resolveOfficialGeminiApiKey(req);
      if (!apiKey) {
        sendAnthropicJson(
          res,
          403,
          formatAnthropicError(
            403,
            `合规模式已停用 Antigravity OAuth 原始模型代理（依据 ${OFFICIAL_TERMS_URL}）。请在插件「策略与参数」填入 Google AI Studio 官方 GEMINI_API_KEY（https://aistudio.google.com/apikey），或在 MathModel 中使用已注册的 antigravity-cli MCP 子代理（agy -p）。`,
            'permission_error'
          )
        );
        return;
      }

      const targetModel = resolvePublicGeminiModelId(requestedModel);
      const publicPayload = translateAnthropicToGeminiPublic(
        { ...parsedBody, model: targetModel },
        { sessionId: convKey, signatureCache }
      );
      const publicBuf = Buffer.from(JSON.stringify(publicPayload), 'utf8');
      const apiPath = `/v1beta/models/${encodeURIComponent(targetModel)}:${wantsStream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
      const apiUrl = new URL(apiPath, geminiApiBase);
      const px = await resolveAppProxy();

      const r = await requestViaProxy({
        url: apiUrl,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
          accept: wantsStream ? 'text/event-stream' : 'application/json',
          'user-agent': 'antigravity-compliant-bridge/1.0',
        },
        body: publicBuf,
        proxyUrl: px.proxyUrl,
        timeoutMs: 180000,
      });

      if (r.status === 0 || !r.stream) {
        if (px.proxyUrl) invalidateMihomoAliveCache(state.dataDir);
        state.stats.failures++;
        log(`official gemini transport error: ${r.error}`);
        sendAnthropicJson(res, 502, formatAnthropicError(502, r.error || 'Gemini API unreachable', 'api_error'));
        return;
      }

      if (r.status >= 400) {
        let errText = '';
        try {
          const rawErrBuf = await readStreamBuffer(r.stream, 2 * 1024 * 1024);
          errText = decompressResponseBuffer(rawErrBuf, r.headers?.['content-encoding']).toString('utf8');
        } catch {
          errText = `upstream HTTP ${r.status}`;
        }
        let msg = errText;
        try {
          const j = JSON.parse(errText);
          msg = j?.error?.message || j?.message || errText;
        } catch { /* plain text */ }
        log(`official gemini ${r.status} (${targetModel}): ${String(msg).replace(/\s+/g, ' ').slice(0, 320)}`);
        sendAnthropicJson(res, r.status, formatAnthropicError(r.status, msg));
        return;
      }

      const recordOfficialUsage = ({ model, usage }) => {
        reloadTokenUsageIfChanged();
        recordTokenUsage(state.tokenUsage, {
          accountId: 'gemini-api-key',
          email: 'Gemini Official API',
          model,
          usage,
        });
        tokenUsageDirty = true;
        flushTokenUsageNow();
        log(`tokens official-api ${model}: in=${usage.inputTokens} out=${usage.outputTokens}${usage.thoughtTokens ? ` think=${usage.thoughtTokens}` : ''}${usage.cachedTokens ? ` cache=${usage.cachedTokens}` : ''} total=${usage.totalTokens}`);
      };

      if (res.destroyed || res.closed || res.writableEnded) {
        r.stream?.destroy();
        return;
      }

      if (wantsStream) {
        const streamId = speedTracker.startStream({ model: targetModel, startedAt: started });
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'access-control-allow-origin': '*',
        });
        const abortStream = createV1InternalToAnthropicStream({
          res,
          upstreamStream: r.stream,
          headers: r.headers,
          model: requestedModel || targetModel,
          telemetryModel: targetModel,
          sessionId: convKey || 'mathmodel-default',
          signatureCache,
          onProgress: (prog) => speedTracker.recordProgress(streamId, prog),
          onUsage: recordOfficialUsage,
          onEnd: (fin) => speedTracker.endStream(streamId, fin),
        });
        res.once('close', () => {
          if (!res.writableEnded) abortStream();
        });
        log(`POST ${pathname} (${targetModel}) -> 200 stream via Official Gemini API${px.proxyName ? ` [proxy: ${px.proxyName}]` : ''} (${Date.now() - started}ms)`);
        return;
      }

      const streamId = speedTracker.startStream({ model: targetModel, startedAt: started });
      let decodedText;
      try {
        const rawRespBuf = await readStreamBuffer(r.stream, 16 * 1024 * 1024);
        decodedText = decompressResponseBuffer(rawRespBuf, r.headers?.['content-encoding']).toString('utf8');
      } catch (err) {
        speedTracker.endStream(streamId, { model: targetModel, usage: null, endedAt: Date.now() });
        throw err;
      }

      let v1Json;
      try {
        v1Json = JSON.parse(decodedText);
      } catch {
        speedTracker.endStream(streamId, { model: targetModel, usage: null, endedAt: Date.now() });
        sendAnthropicJson(res, 502, formatAnthropicError(502, 'invalid JSON from Gemini generateContent', 'api_error'));
        return;
      }

      const built = buildAnthropicNonStreamingResponse(v1Json, {
        model: requestedModel || targetModel,
        sessionId: convKey || 'mathmodel-default',
        signatureCache,
      });
      if (built.usage) recordOfficialUsage({ model: targetModel, usage: built.usage });
      speedTracker.endStream(streamId, { model: targetModel, usage: built.usage, endedAt: Date.now() });
      sendAnthropicJson(res, 200, built.message);
      log(`POST ${pathname} (${targetModel}) -> 200 sync via Official Gemini API${px.proxyName ? ` [proxy: ${px.proxyName}]` : ''} (${Date.now() - started}ms)`);
      return;
    }

    const targetModel = resolvePoolModelId(requestedModel, state.pool);
    const upstreamPath = wantsStream ? '/v1internal:streamGenerateContent?alt=sse' : '/v1internal:generateContent';

    const chosen = chooseAccount(convKey, targetModel);
    if (chosen.reason === 'no-capable-account') {
      const capable = state.pool.accounts.filter((a) => !a.disabled && accountSupportsModel(a, targetModel));
      if (!capable.length) {
        sendAnthropicJson(res, 404, formatAnthropicError(404, `没有账号可以调用模型 ${targetModel}`, 'not_found_error'));
        return;
      }
    }
    if (!chosen.account) {
      sendAnthropicJson(res, 503, formatAnthropicError(503, 'account pool empty', 'api_error'));
      return;
    }

    const tried = new Set();
    const triedReasons = new Map();

    async function attemptAnthropic(account, reason) {
      tried.add(account.id);
      const releaseInFlight = incInFlight(account.id);
      try {
        const px = await resolveRelayProxy(account);
        const tok = await accessTokenFor(account, { proxyUrl: px.proxyUrl });
        if (!tok.ok) {
          releaseInFlight();
          log(`token failed for ${account.email}: ${tok.error}${tok.network ? ' (network)' : ''}`);
          persistAccountPatch(account.id, {
            quota: { tokenDead: Boolean(tok.tokenDead), network: Boolean(tok.network), error: tok.error },
          });
          if (tok.network) return { retry: true, reason: 'token-network' };
          return { retry: !tok.tokenDead, reason: 'token' };
        }

        const projectId = await resolveAccountProjectId(account, tok.token, px.proxyUrl);
        const v1Payload = translateAnthropicToV1Internal({ ...parsedBody, model: targetModel }, {
          projectId,
          sessionId: convKey || 'mathmodel-default',
          signatureCache,
          pool: state.pool,
        });
        const v1Buf = Buffer.from(JSON.stringify(v1Payload), 'utf8');

        noteUsage(account, pathname, px.proxyName);
        const headers = {
          authorization: `Bearer ${tok.token}`,
          'content-type': 'application/json',
          'user-agent': DEFAULT_UA,
          accept: wantsStream ? 'text/event-stream' : 'application/json',
        };

        const r = await proxyOnce({
          method: 'POST',
          path: upstreamPath,
          headers,
          bodyBuf: v1Buf,
          proxyUrl: px.proxyUrl,
        });

        if (r.status === 0) {
          if (px.proxyUrl) invalidateMihomoAliveCache(state.dataDir);
          releaseInFlight();
          state.stats.failures++;
          log(`anthropic transport error on ${account.email}: ${r.error}`);
          if (tried.size < usableAccounts().length) return { retry: true, reason: 'transport' };
          sendAnthropicJson(res, 502, formatAnthropicError(502, r.error || 'upstream unreachable', 'api_error'));
          return { done: true };
        }

        if (r.status === 429 || r.status === 403) {
          const peek = await peekStream(r.stream, 8192, 4000);
          releaseInFlight();
          const brief = String(peek || '').replace(/\s+/g, ' ').slice(0, 220);
          log(`anthropic upstream ${r.status} on ${account.email}: ${brief}`);
          const verdict = noteUpstreamStatus(account, r.status, upstreamPath, peek);
          if (verdict === 'suspended') return { retry: true, reason: 'tos-suspended' };
          if (verdict === 'restricted') return { retry: true, reason: 'http-403-restricted' };
          return { retry: true, reason: `http-${r.status}` };
        }

        if (r.status >= 500 && tried.size < usableAccounts().length) {
          r.stream?.resume();
          releaseInFlight();
          log(`anthropic upstream ${r.status} on ${account.email}; trying another account`);
          return { retry: true, reason: 'upstream-5xx' };
        }

        if (r.status === 404 && tried.size < usableAccounts().length) {
          r.stream?.resume();
          releaseInFlight();
          log(`anthropic upstream 404 on ${account.email} for ${targetModel}; trying another account`);
          return { retry: true, reason: 'upstream-404' };
        }

        if (r.status >= 400) {
          let errText = '';
          try {
            const rawErrBuf = await readStreamBuffer(r.stream, 2 * 1024 * 1024);
            errText = decompressResponseBuffer(rawErrBuf, r.headers?.['content-encoding']).toString('utf8');
          } catch {
            errText = `upstream HTTP ${r.status}`;
          }
          releaseInFlight();
          let msg = errText;
          try {
            const j = JSON.parse(errText);
            msg = j?.error?.message || j?.message || errText;
          } catch { /* plain text */ }
          log(`anthropic upstream ${r.status} on ${account.email} (${targetModel}): ${String(msg).replace(/\s+/g, ' ').slice(0, 320)}`);
          sendAnthropicJson(res, r.status, formatAnthropicError(r.status, msg));
          return { done: true };
        }

        if (convKey) pin(convKey, account.id);
        const shouldUpdateGlobalActive = !state.activeId
          || reason === 'failover'
          || (!convKey && state.activeId !== account.id)
          || (multiConvMode() === 'shared' && reason !== 'bound' && state.activeId !== account.id);
        if (shouldUpdateGlobalActive && state.activeId !== account.id) {
          const prev = accountById(state.activeId)?.email ?? null;
          state.activeId = account.id;
          state.lastSwitchAt = Date.now();
          state.stats.switched++;
          log(`routed to ${account.email} (${reason}) was=${prev ?? 'none'} ${pathname} (${targetModel}) -> ${r.status}`);
        }

        const recordAcctUsage = ({ model, usage }) => {
          reloadTokenUsageIfChanged();
          recordTokenUsage(state.tokenUsage, {
            accountId: account.id,
            email: account.email,
            model,
            usage,
          });
          const accStat = state.stats.byAccount[account.id];
          if (accStat) accStat.totalTokens = (accStat.totalTokens || 0) + usage.totalTokens;
          tokenUsageDirty = true;
          flushTokenUsageNow();
          log(`tokens ${account.email} ${model}: in=${usage.inputTokens} out=${usage.outputTokens}${usage.thoughtTokens ? ` think=${usage.thoughtTokens}` : ''}${usage.cachedTokens ? ` cache=${usage.cachedTokens}` : ''} total=${usage.totalTokens}`);
        };

        if (res.destroyed || res.closed || res.writableEnded) {
          releaseInFlight();
          r.stream?.destroy();
          return { done: true };
        }

        if (wantsStream) {
          const streamId = speedTracker.startStream({ model: targetModel, startedAt: started });
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
            'access-control-allow-origin': '*',
          });
          const abortStream = createV1InternalToAnthropicStream({
            res,
            upstreamStream: r.stream,
            headers: r.headers,
            model: requestedModel || targetModel,
            telemetryModel: targetModel,
            sessionId: convKey || 'mathmodel-default',
            signatureCache,
            onProgress: (prog) => speedTracker.recordProgress(streamId, prog),
            onUsage: recordAcctUsage,
            onEnd: (fin) => {
              releaseInFlight();
              speedTracker.endStream(streamId, fin);
            },
          });
          res.once('close', () => {
            releaseInFlight();
            if (!res.writableEnded) abortStream();
          });
          res.once('finish', releaseInFlight);
          log(`POST ${pathname} (${targetModel}) -> 200 stream via ${account.email}${px.proxyName ? ` [proxy: ${px.proxyName}]` : ''} (${Date.now() - started}ms)`);
          return { done: true };
        }

        const streamId = speedTracker.startStream({ model: targetModel, startedAt: started });
        let decodedText;
        try {
          const rawRespBuf = await readStreamBuffer(r.stream, 16 * 1024 * 1024);
          decodedText = decompressResponseBuffer(rawRespBuf, r.headers?.['content-encoding']).toString('utf8');
        } catch (err) {
          speedTracker.endStream(streamId, { model: targetModel, usage: null, endedAt: Date.now() });
          throw err;
        }
        releaseInFlight();

        let v1Json;
        try {
          v1Json = JSON.parse(decodedText);
        } catch {
          speedTracker.endStream(streamId, { model: targetModel, usage: null, endedAt: Date.now() });
          sendAnthropicJson(res, 502, formatAnthropicError(502, 'invalid JSON from upstream generateContent', 'api_error'));
          return { done: true };
        }

        const built = buildAnthropicNonStreamingResponse(v1Json, {
          model: requestedModel || targetModel,
          sessionId: convKey || 'mathmodel-default',
          signatureCache,
        });
        if (built.usage) recordAcctUsage({ model: targetModel, usage: built.usage });
        speedTracker.endStream(streamId, { model: targetModel, usage: built.usage, endedAt: Date.now() });
        sendAnthropicJson(res, 200, built.message);
        log(`POST ${pathname} (${targetModel}) -> 200 sync via ${account.email}${px.proxyName ? ` [proxy: ${px.proxyName}]` : ''} (${Date.now() - started}ms)`);
        return { done: true };
      } catch (err) {
        releaseInFlight();
        throw err;
      }
    }

    let current = chosen.account;
    let reason = chosen.reason;
    const maxAttempts = Math.max(1, (state.pool?.accounts || []).filter((a) => !a.disabled && !a.quota?.tokenDead).length);
    for (let i = 0; i < maxAttempts; i++) {
      const r = await attemptAnthropic(current, reason);
      if (r.done) return;
      triedReasons.set(current.id, r.reason);
      if (!r.retry) {
        sendAnthropicJson(res, 503, formatAnthropicError(503, 'no usable account', 'api_error'));
        return;
      }
      const next = pickBest([...tried], targetModel);
      if (!next) {
        const networkOnly = isAllNetworkFailures(tried, triedReasons);
        const st = networkOnly ? 502 : 429;
        sendAnthropicJson(res, st, formatAnthropicError(
          st,
          networkOnly
            ? 'cannot reach Google (network unreachable)'
            : `all pooled accounts exhausted (tried ${tried.size})`
        ));
        return;
      }
      log(`anthropic failover: ${current.email} -> ${next.email} (${r.reason})`);
      current = next;
      reason = 'failover';
    }
    const anthExhaustNet = isAllNetworkFailures(tried, triedReasons);
    sendAnthropicJson(
      res,
      anthExhaustNet ? 502 : 429,
      formatAnthropicError(anthExhaustNet ? 502 : 429, anthExhaustNet ? 'cannot reach Google (network unreachable)' : 'failover budget exhausted')
    );
    return;
  }

  const chunks = [];
  for await (const c of req) chunks.push(c);
  const bodyBuf = chunks.length ? Buffer.concat(chunks) : null;

  state.stats.requests++;

  if (isIdentityRequest(path)) {
    const passthrough = await proxyPassthrough({ req, path, bodyBuf, res, preserveUa: isCompliantMode() });
    log(`${req.method} ${path} -> ${passthrough.status} (identity, own token${passthrough.proxyName ? `, proxy: ${passthrough.proxyName}` : ''}) in ${Date.now() - started}ms`);
    return;
  }

  if (isCompliantMode()) {
    if (!loggedLegacyCloudCodeWarning) {
      loggedLegacyCloudCodeWarning = true;
      log('compliant mode: passing through caller-authenticated request transparently (no OAuth token swap). Relaunch Antigravity via launch.ps1 to remove CLOUD_CODE_URL.');
    }
    const passthrough = await proxyPassthrough({ req, path, bodyBuf, res, tapUsage: true, preserveUa: true });
    log(`${req.method} ${path} -> ${passthrough.status} (compliant passthrough, own auth${passthrough.proxyName ? `, proxy: ${passthrough.proxyName}` : ''}) in ${Date.now() - started}ms`);
    return;
  }

  const parsedBody = parseJsonBody(req, bodyBuf);
  const key = conversationKey(req, parsedBody);
  const modelId = modelOf(parsedBody);
  const chosen = chooseAccount(key, modelId);

  if (chosen.reason === 'no-capable-account') {
    const capable = state.pool.accounts
      .filter((a) => !a.disabled && accountSupportsModel(a, modelId))
      .map((a) => a.email);
    if (!capable.length) {
      log(`no account can serve model ${modelId}; refusing`);
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        error: {
          code: 404,
          message: `没有账号可以调用模型 ${modelId}。该账号所在套餐可能不含这个模型。`,
          status: 'NOT_FOUND',
        },
      }));
      return;
    }
  }

  if (!chosen.account) {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 503, message: 'account pool empty', status: 'UNAVAILABLE' } }));
    return;
  }

  const tried = new Set();
  const triedReasons = new Map();

  async function attempt(account, reason) {
    tried.add(account.id);
    const releaseInFlight = incInFlight(account.id);

    try {
      const px = await resolveRelayProxy(account);
      const tok = await accessTokenFor(account, { proxyUrl: px.proxyUrl });
      if (!tok.ok) {
        releaseInFlight();
        log(`token failed for ${account.email}: ${tok.error}${tok.network ? ' (network)' : ''}`);
        persistAccountPatch(account.id, {
          quota: {
            tokenDead: Boolean(tok.tokenDead),
            network: Boolean(tok.network),
            error: tok.error,
          },
        });
        if (tok.network) return { retry: true, reason: 'token-network' };
        return { retry: !tok.tokenDead, reason: 'token' };
      }

      noteUsage(account, path, px.proxyName);
      const headers = buildHeaders(req.headers, tok.token);
      let outboundBody = bodyBuf;
      if (parsedBody && typeof parsedBody.project === 'string') {
        const acctProject = await resolveAccountProjectId(account, tok.token, px.proxyUrl);
        if (acctProject && acctProject !== 'aicode-consumers' && acctProject !== parsedBody.project) {
          outboundBody = Buffer.from(JSON.stringify({ ...parsedBody, project: acctProject }), 'utf8');
          delete headers['content-encoding'];
          headers['content-type'] = 'application/json';
        }
      }
      const r = await proxyOnce({ method: req.method, path, headers, bodyBuf: outboundBody, proxyUrl: px.proxyUrl });

      if (r.status === 404) {
        const enc = req.headers['content-encoding'] || 'none';
        const bodyKind = parsedBody
          ? `json ${bodyBuf?.length ?? 0}b`
          : (bodyBuf?.length ? `raw ${bodyBuf.length}b` : 'empty');
        log(`404 on ${path} via ${account.email}: content-encoding=${enc} body=${bodyKind} model=${modelId ?? 'none'}`);
      }

      if (r.status === 0) {
        if (px.proxyUrl) invalidateMihomoAliveCache(state.dataDir);
        releaseInFlight();
        state.stats.failures++;
        log(`transport error on ${account.email}: ${r.error}`);
        if (tried.size < usableAccounts().length) return { retry: true, reason: 'transport' };
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 502, message: r.error, status: 'UNAVAILABLE' } }));
        return { done: true };
      }

      if (r.status === 429 || r.status === 403) {
        const peek = await peekStream(r.stream, 8192, 4000);
        releaseInFlight();
        const brief = String(peek || '').replace(/\s+/g, ' ').slice(0, 220);
        log(`upstream ${r.status} on ${account.email}: ${brief}`);
        const verdict = noteUpstreamStatus(account, r.status, path, peek);

        if (verdict === 'suspended') {
          log(`skipping suspended account ${account.email}, trying next`);
          return { retry: true, reason: 'tos-suspended' };
        }
        if (verdict === 'restricted') {
          log(`skipping restricted account ${account.email}, trying next`);
          return { retry: true, reason: 'http-403-restricted' };
        }
        return { retry: true, reason: `http-${r.status}` };
      }

      if (r.status >= 500 && tried.size < usableAccounts().length) {
        r.stream?.resume();
        releaseInFlight();
        log(`upstream ${r.status} on ${account.email}; trying another account`);
        return { retry: true, reason: 'upstream-5xx' };
      }

      if (r.status === 404 && tried.size < usableAccounts().length && /streamGenerateContent|generateContent/.test(path)) {
        r.stream?.resume();
        releaseInFlight();
        log(`upstream 404 on ${account.email} for inference; trying another account`);
        return { retry: true, reason: 'upstream-404' };
      }

      if (key) pin(key, account.id);
      const shouldUpdateGlobalActive = !state.activeId
        || reason === 'failover'
        || (!key && state.activeId !== account.id)
        || (multiConvMode() === 'shared' && reason !== 'bound' && state.activeId !== account.id);
      if (shouldUpdateGlobalActive && state.activeId !== account.id) {
        const prev = accountById(state.activeId)?.email ?? null;
        state.activeId = account.id;
        state.lastSwitchAt = Date.now();
        state.stats.switched++;
        log(`routed to ${account.email} (${reason}) was=${prev ?? 'none'} ${path} -> ${r.status}`);
      } else if (key && reason !== 'affinity' && reason !== 'bound') {
        log(`conv ${key.slice(0, 14)} routed to ${account.email} (${reason}) ${path} -> ${r.status}`);
      }

      const respHeaders = { ...(r.headers ?? {}) };
      delete respHeaders['set-cookie'];

      if (res.destroyed || res.closed || res.writableEnded) {
        releaseInFlight();
        r.stream?.destroy();
        return { done: true };
      }

      if (r.status >= 200 && r.status < 300 && /generateContent|streamGenerateContent/i.test(path)) {
        const streamId = speedTracker.startStream({ model: modelId, startedAt: started });
        attachUsageTap(r.stream, {
          path,
          headers: r.headers,
          requestModel: modelId,
          onProgress: (prog) => speedTracker.recordProgress(streamId, prog),
          onEnd: (fin) => {
            releaseInFlight();
            speedTracker.endStream(streamId, fin);
          },
          onUsage: ({ model, usage }) => {
            reloadTokenUsageIfChanged();
            recordTokenUsage(state.tokenUsage, {
              accountId: account.id,
              email: account.email,
              model,
              usage,
            });
            const accStat = state.stats.byAccount[account.id];
            if (accStat) accStat.totalTokens = (accStat.totalTokens || 0) + usage.totalTokens;
            tokenUsageDirty = true;
            flushTokenUsageNow();
            log(`tokens ${account.email} ${model}: in=${usage.inputTokens} out=${usage.outputTokens}${usage.thoughtTokens ? ` think=${usage.thoughtTokens}` : ''}${usage.cachedTokens ? ` cache=${usage.cachedTokens}` : ''} total=${usage.totalTokens}`);
          },
        });
      }

      res.once('close', () => {
        releaseInFlight();
        if (!res.writableEnded) r.stream?.destroy();
      });
      res.once('finish', releaseInFlight);
      res.writeHead(r.status, filterResponseHeaders(respHeaders));
      r.stream.pipe(res);
      r.stream.once('end', releaseInFlight);
      r.stream.once('close', releaseInFlight);
      r.stream.on('error', () => {
        releaseInFlight();
        res.end();
      });

      log(`${req.method} ${path} -> ${r.status} via ${account.email}${px.proxyName ? ` [proxy: ${px.proxyName}]` : ''} (${Date.now() - started}ms)`);
      return { done: true };
    } catch (err) {
      releaseInFlight();
      throw err;
    }
  }

  let current = chosen.account;
  let reason = chosen.reason;
  const maxAttempts = Math.max(1, (state.pool?.accounts || []).filter((a) => !a.disabled && !a.quota?.tokenDead).length);
  for (let i = 0; i < maxAttempts; i++) {
    const r = await attempt(current, reason);
    if (r.done) return;
    triedReasons.set(current.id, r.reason);
    if (!r.retry) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 503, message: 'no usable account', status: 'UNAVAILABLE' } }));
      return;
    }
    const next = pickBest([...tried], modelId);
    if (!next) {
      const networkOnly = isAllNetworkFailures(tried, triedReasons);
      res.writeHead(networkOnly ? 502 : 429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        error: {
          code: networkOnly ? 502 : 429,
          message: networkOnly
            ? 'cannot reach Google (network unreachable); accounts were not marked exhausted'
            : `all pooled accounts exhausted (tried ${tried.size})`,
          status: networkOnly ? 'UNAVAILABLE' : 'RESOURCE_EXHAUSTED',
        },
      }));
      return;
    }
    log(`failover: ${current.email} -> ${next.email} (${r.reason})`);
    current = next;
    reason = 'failover';
  }

  const v1ExhaustNet = isAllNetworkFailures(tried, triedReasons);
  res.writeHead(v1ExhaustNet ? 502 : 429, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    error: {
      code: v1ExhaustNet ? 502 : 429,
      message: v1ExhaustNet ? 'cannot reach Google (network unreachable)' : 'failover budget exhausted',
      status: v1ExhaustNet ? 'UNAVAILABLE' : 'RESOURCE_EXHAUSTED',
    },
  }));
});

function filterResponseHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h)) {
    const lk = k.toLowerCase();
    if (lk === 'connection' || lk === 'keep-alive' || lk === 'transfer-encoding') continue;
    out[k] = v;
  }
  return out;
}

// --------------------------------------------------- Antigravity App Proxy

function parseConnectAuthority(raw) {
  const s = String(raw || '').trim();
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end > 0) {
      return {
        host: s.slice(1, end),
        port: Number(s.slice(end + 1).replace(/^:/, '')) || 443,
      };
    }
  }
  const idx = s.lastIndexOf(':');
  if (idx > 0) {
    return {
      host: s.slice(0, idx),
      port: Number(s.slice(idx + 1)) || 443,
    };
  }
  return { host: s, port: 443 };
}

function isLoopbackHost(h) {
  const clean = String(h || '').replace(/^\[|\]$/g, '').toLowerCase();
  return clean === 'localhost' || clean === '::1' || clean === '127.0.0.1' || /^127\./.test(clean);
}

function connectDirectTcp(host, port, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = net.connect({ host, port });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`direct connect timeout to ${host}:${port}`));
    }, timeoutMs);
    sock.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    });
    sock.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(sock);
    });
  });
}

const appProxyServer = createServer(async (req, res) => {
  const rawUrl = req.url || '/';
  if (rawUrl === '/__app_proxy/health' && req.method === 'GET') {
    reloadPoolIfChanged();
    const eff = resolveEffectiveAppProxyNode(state.proxyStore);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      port: state.appProxy.port,
      url: state.appProxy.url,
      mode: eff.mode,
      proxyId: eff.proxyId,
      proxyName: eff.node?.name ?? null,
      requests: state.appProxy.requests,
    }));
    return;
  }

  let targetUrl;
  try {
    targetUrl = new URL(rawUrl);
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('Bad proxy request');
    return;
  }

  reloadPoolIfChanged();
  state.appProxy.requests++;

  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = chunks.length ? Buffer.concat(chunks) : null;

    const outHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (lk === 'proxy-connection' || lk === 'proxy-authorization' || lk === 'connection' || lk === 'keep-alive' || lk === 'transfer-encoding' || lk === 'content-length') continue;
      outHeaders[k] = v;
    }

    let proxyUrl = null;
    if (!isLoopbackHost(targetUrl.hostname)) {
      const px = await resolveAppProxy();
      proxyUrl = px.proxyUrl;
      state.appProxy.lastProxyName = px.proxyName;
    }

    const r = await requestViaProxy({
      url: targetUrl,
      method: req.method,
      headers: outHeaders,
      body: bodyBuf,
      proxyUrl,
      timeoutMs: 120000,
    });
    if (r.status === 0 || !r.stream) {
      if (proxyUrl) invalidateMihomoAliveCache(state.dataDir);
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(r.error || 'Bad Gateway');
      return;
    }

    res.once('close', () => {
      if (!res.writableEnded) r.stream?.destroy();
    });
    res.writeHead(r.status, filterResponseHeaders(r.headers ?? {}));
    r.stream.pipe(res);
    r.stream.on('error', () => res.end());
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain' });
    }
    res.end(String(e?.message || e));
  }
});

appProxyServer.on('connect', async (req, clientSocket, head) => {
  reloadPoolIfChanged();
  state.appProxy.requests++;

  const { host, port } = parseConnectAuthority(req.url);
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    try { clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ }
    return;
  }

  let clientClosed = false;
  let upstream = null;
  const onClientGone = () => {
    clientClosed = true;
    try { upstream?.destroy(); } catch { /* ignore */ }
  };
  clientSocket.on('error', onClientGone);
  clientSocket.on('close', onClientGone);

  let usedProxyUrl = null;
  try {
    if (isLoopbackHost(host)) {
      upstream = await connectDirectTcp(host, port, 10000);
    } else {
      const px = await resolveAppProxy();
      usedProxyUrl = px.proxyUrl;
      state.appProxy.lastProxyName = px.proxyName;
      if (usedProxyUrl) {
        upstream = await openProxySocket({
          proxyUrl: usedProxyUrl,
          targetHost: host,
          targetPort: port,
          isHttps: false,
          timeoutMs: 20000,
        });
      } else {
        upstream = await connectDirectTcp(host, port, 15000);
      }
    }

    if (clientClosed) {
      try { upstream.destroy(); } catch { /* ignore */ }
      return;
    }

    clientSocket.setNoDelay?.(true);
    upstream.setNoDelay?.(true);
    upstream.on('error', () => {
      if (usedProxyUrl) invalidateMihomoAliveCache(state.dataDir);
      try { clientSocket.destroy(); } catch { /* ignore */ }
    });
    upstream.on('close', () => {
      try { clientSocket.end(); } catch { /* ignore */ }
    });

    clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: AntigravityAccountPool\r\n\r\n');
    if (head?.length) upstream.write(head);
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  } catch (e) {
    if (usedProxyUrl) invalidateMihomoAliveCache(state.dataDir);
    if (!clientClosed && clientSocket.writable) {
      try {
        clientSocket.end(`HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\n\r\n${String(e?.message || e)}\r\n`);
      } catch { /* ignore */ }
    }
    try { upstream?.destroy(); } catch { /* ignore */ }
  }
});

appProxyServer.on('clientError', (_err, socket) => {
  if (socket.writable) {
    try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ }
  }
});

// ------------------------------------------------------------------- boot

export async function startRelay({
  port = PORT,
  appProxyPort = APP_PROXY_PORT,
  host = HOST,
  upstream = UPSTREAM,
  geminiApiBase: nextGeminiApiBase = GEMINI_PUBLIC_BASE_DEFAULT,
  pool = null,
  dataDir = DATA_DIR,
  onLog = null,
} = {}) {
  shuttingDown = false;
  loggedLegacyCloudCodeWarning = false;
  state.dataDir = dataDir || DATA_DIR;
  state.poolInjected = Boolean(pool);
  tokenUsageSig = null;
  reloadTokenUsageIfChanged();
  try {
    state.proxyStore = loadProxyStore(state.dataDir);
    state.proxyRuntime = readProxyRuntime(state.dataDir);
  } catch { /* optional */ }
  if (pool) {
    state.pool = pool;
    tokenCache.clear();
    affinity.clear();
  } else {
    state.pool = loadPool();
  }

  if (upstream) upstreamBase = upstream;
  if (nextGeminiApiBase) geminiApiBase = nextGeminiApiBase;
  if (onLog) logSink = onLog;

  state.startedAt = new Date().toISOString();
  syncBindingsFromPool(state.pool);
  const usable = usableAccounts();
  if (!state.activeId && usable.length) state.activeId = usable[0].id;

  if (!isCompliantMode()) {
    warmTokenCache(state.pool.accounts).catch(() => {});
  }
  resolveAppProxy().catch(() => {});

  if (isCompliantMode()) {
    log(`relay starting (mode=compliant): bridge=http://${host}:${port}, appProxyPort=${appProxyPort}`);
  } else {
    log(`relay starting: ${usable.length} usable of ${state.pool.accounts.length} accounts, port ${port}, upstream ${upstreamBase}`);
    if (!usable.length) log('WARNING: pool has no usable account; requests will fail until one is added');
  }

  if (!pruneTimer) pruneTimer = setInterval(pruneAffinity, 60000);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      const addr = server.address();
      log(`listening on http://${host}:${addr.port}`);
      if (isCompliantMode()) {
        log(`compliant network proxy mode active; use app proxy for HTTP_PROXY/HTTPS_PROXY`);
      } else {
        log(`point Antigravity at this relay with: CLOUD_CODE_URL=http://${host}:${addr.port}`);
      }
      resolve(addr);
    });
  });

  if (!appProxyServer.listening) {
    const appCandidates = appProxyPort === 0
      ? [0]
      : [appProxyPort, appProxyPort + 1, appProxyPort + 10, appProxyPort + 11]
        .filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
    for (const ap of appCandidates) {
      try {
        await new Promise((resolve, reject) => {
          appProxyServer.once('error', reject);
          appProxyServer.listen(ap, host, () => {
            appProxyServer.removeListener('error', reject);
            resolve();
          });
        });
        const actualPort = appProxyServer.address().port;
        state.appProxy.port = actualPort;
        state.appProxy.url = `http://${host}:${actualPort}`;
        log(`app proxy listening on ${state.appProxy.url}`);
        break;
      } catch {
        // try next candidate port
      }
    }
  } else {
    const actualPort = appProxyServer.address().port;
    state.appProxy.port = actualPort;
    state.appProxy.url = `http://${host}:${actualPort}`;
  }

  return {
    port: server.address().port,
    host,
    upstream: upstreamBase,
    url: `http://${host}:${server.address().port}`,
    appProxyPort: state.appProxy.port,
    appProxyUrl: state.appProxy.url,
    buildId: RELAY_BUILD_ID,
    complianceMode: isCompliantMode() ? 'compliant' : 'legacy',
  };
}

export async function stopRelay() {
  if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
  flushTokenUsageNow();
  const closers = [];
  if (server.listening) {
    closers.push(new Promise((resolve) => server.close(resolve)));
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  }
  if (appProxyServer.listening) {
    closers.push(new Promise((resolve) => appProxyServer.close(resolve)));
    appProxyServer.closeIdleConnections?.();
    appProxyServer.closeAllConnections?.();
  }
  if (closers.length) {
    await Promise.race([
      Promise.all(closers),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  }
  state.appProxy.port = null;
  state.appProxy.url = null;
}

export async function connectRemoteRelay(url) {
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/__pool/health`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!r.ok) return null;
    const info = await r.json();
    return { url, ...info, remote: true };
  } catch {
    return null;
  }
}

export async function remoteTokenSpeed(url) {
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/__pool/speed`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!r.ok) return null;
    return await r.json().catch(() => null);
  } catch {
    return null;
  }
}

export async function remoteSetActive(url, accountId) {
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/__pool/active`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId }),
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok && j.ok !== false, ...j };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

export async function remoteSyncPool(url, pool, sidecar = null, { unbanIds = [], proxyStore = null, proxyRuntime = null } = {}) {
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/__pool/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sidecar: sidecar ? { port: sidecar.port, token: sidecar.token } : undefined,
        activeId: pool.activeId ?? null,
        complianceMode: pool.settings?.complianceMode === 'compliant' ? 'compliant' : 'legacy',
        geminiApiKey: typeof pool.settings?.geminiApiKey === 'string' ? pool.settings.geminiApiKey : '',
        multiConversationMode: pool.settings?.multiConversationMode ?? 'isolate',
        conversationBindings: pool.conversationBindings ?? {},
        proxyStore: proxyStore || undefined,
        proxyRuntime: proxyRuntime || undefined,
        unbanIds,
        accounts: pool.accounts.map((a) => ({
          id: a.id,
          email: a.email,
          name: a.name ?? null,
          tier: a.tier ?? null,
          pinned: Boolean(a.pinned),
          disabled: Boolean(a.disabled),
          disabledSource: a.disabledSource ?? null,
          disabledReason: a.disabledReason ?? null,
          recoveredAt: a.recoveredAt ?? null,
          tokenCipher: a.tokenCipher,
          tokenMeta: a.tokenMeta ?? null,
          quota: {
            headroomPct: a.quota?.headroomPct ?? null,
            fiveHourPct: a.quota?.fiveHourPct ?? null,
            weeklyPct: a.quota?.weeklyPct ?? null,
            tokenDead: Boolean(a.quota?.tokenDead),
            needsReauth: Boolean(a.quota?.needsReauth),
            forbidden: Boolean(a.quota?.forbidden),
            tosStrikes: a.quota?.tosStrikes ?? 0,
            modelCatalog: a.quota?.modelCatalog ?? null,
          },
        })),
      }),
      signal: AbortSignal.timeout(8000),
    });
    return { ok: r.ok };
  } catch {
    return { ok: false };
  }
}

export async function remoteBindConversation(url, conversationId, accountId = null) {
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/__pool/bind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId, accountId }),
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok && j.ok !== false, ...j };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

export async function remoteResetTokenUsage(url, accountId = null) {
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/__pool/token-usage/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: accountId || null }),
      signal: AbortSignal.timeout(5000),
    });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok && j.ok !== false, ...j };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

export function relayStatus() {
  reloadTokenUsageIfChanged();
  const activeConvs = [];
  const seen = new Set();
  for (const [k, accId] of state.bindings) {
    seen.add(k);
    activeConvs.push({
      key: k,
      accountId: accId,
      email: state.pool?.accounts.find((a) => a.id === accId)?.email ?? null,
      bound: true,
      lastSeen: affinity.get(k)?.lastSeen ?? null,
    });
  }
  for (const [k, v] of affinity) {
    if (seen.has(k)) continue;
    activeConvs.push({
      key: k,
      accountId: v.accountId,
      email: state.pool?.accounts.find((a) => a.id === v.accountId)?.email ?? null,
      bound: false,
      lastSeen: v.lastSeen,
    });
  }
  return {
    listening: server.listening,
    shuttingDown,
    port: server.listening ? server.address()?.port ?? null : null,
    buildId: RELAY_BUILD_ID,
    complianceMode: isCompliantMode() ? 'compliant' : 'legacy',
    rawOAuthProxyDisabled: isCompliantMode(),
    geminiApiConfigured: Boolean(resolveOfficialGeminiApiKey(null)),
    termsUrl: OFFICIAL_TERMS_URL,
    appealUrl: OFFICIAL_APPEAL_URL,
    appProxyPort: state.appProxy.port,
    appProxyUrl: state.appProxy.url,
    appProxy: state.appProxy,
    upstream: upstreamBase,
    activeEmail: state.activeId ? (state.pool?.accounts.find((a) => a.id === state.activeId)?.email ?? null) : null,
    multiConversationMode: multiConvMode(),
    bindings: Object.fromEntries(state.bindings),
    inFlightByAccount: Object.fromEntries(state.inFlightByAccount),
    activeConversations: activeConvs,
    stats: state.stats,
    tokenUsageUpdatedAt: state.tokenUsage?.updatedAt ?? null,
    tokenUsageSummary: summarizePoolTokenUsage(state.tokenUsage),
    tokenUsageByRange: summarizePoolTokenUsageByRange(state.tokenUsage),
    tokenSpeed: speedTracker.getSnapshot(),
    affinitySize: affinity.size,
  };
}

export function relayTokenSpeed() {
  return speedTracker.getSnapshot();
}

export function relayBindConversation(conversationId, accountId = null) {
  const key = String(conversationId || '').trim();
  if (!key) return { ok: false, error: 'conversationId is required' };
  if (!accountId) {
    state.bindings.delete(key);
    affinity.delete(key);
    if (state.pool?.conversationBindings) {
      delete state.pool.conversationBindings[key];
    }
    log(`conversation ${key} unbound`);
    return { ok: true, conversationId: key, accountId: null, bindings: Object.fromEntries(state.bindings) };
  }
  const acct = state.pool?.accounts.find((a) => a.id === accountId);
  if (!acct) return { ok: false, error: 'account not found' };
  if (acct.disabled) return { ok: false, error: 'account disabled' };
  state.bindings.set(key, accountId);
  affinity.set(key, { accountId, lastSeen: Date.now() });
  state.pool.conversationBindings = state.pool.conversationBindings || {};
  state.pool.conversationBindings[key] = accountId;
  if (!isCompliantMode()) accessTokenFor(acct).catch(() => {});
  log(`conversation ${key} bound -> ${acct.email}`);
  return {
    ok: true,
    conversationId: key,
    accountId,
    email: acct.email,
    bindings: Object.fromEntries(state.bindings),
  };
}

export function relaySetActive(accountId) {
  const acct = state.pool?.accounts.find((a) => a.id === accountId);
  if (!acct) return { ok: false, error: 'account not found' };
  if (acct.disabled) return { ok: false, error: 'account disabled' };

  const previous = state.activeId;
  state.activeId = accountId;
  state.lastSwitchAt = Date.now();

  const now = Date.now();
  for (const [k, v] of affinity) {
    if (state.bindings.has(k)) continue;
    if (v.accountId === previous || v.accountId !== accountId) {
      affinity.set(k, { accountId, lastSeen: now });
    }
  }

  if (!isCompliantMode()) accessTokenFor(acct).catch(() => {});

  log(`relay active -> ${acct.email} (was ${state.pool.accounts.find((a) => a.id === previous)?.email ?? 'none'})`);
  return { ok: true, email: acct.email, previousId: previous };
}

export function relayResetTokenUsage(accountId = null) {
  reloadTokenUsageIfChanged();
  resetTokenUsage(state.tokenUsage, { accountId: accountId || null });
  tokenUsageDirty = true;
  flushTokenUsageNow();
  if (accountId && state.stats.byAccount[accountId]) {
    state.stats.byAccount[accountId].totalTokens = 0;
  } else if (!accountId) {
    for (const st of Object.values(state.stats.byAccount)) st.totalTokens = 0;
    speedTracker.reset();
  }
  log(`token usage reset (${accountId ? `account=${accountId}` : 'all'})`);
  return { ok: true, accountId: accountId || null };
}

export function relayUnbanAccounts(accountIds = []) {
  const list = Array.isArray(accountIds) ? accountIds : [accountIds];
  let unbanned = 0;
  for (const id of list) {
    if (!id) continue;
    bannedByRelay.delete(id);
    cooldownUntil.delete(id);
    tokenCache.delete(id);
    const acct = state.pool?.accounts?.find((a) => a.id === id);
    if (acct) {
      acct.disabled = false;
      delete acct.disabledReason;
      delete acct.disabledSource;
      acct.disabledAt = null;
      if (acct.quota) acct.quota.tosStrikes = 0;
      unbanned++;
    }
  }
  return unbanned;
}

export function relayActiveId() {
  return state.activeId;
}

process.on('beforeExit', () => flushTokenUsageNow());

const invokedDirectly = process.argv[1] && /relay\.mjs$/.test(process.argv[1]);
if (invokedDirectly) {
  process.on('SIGTERM', () => {
    log('SIGTERM');
    flushTokenUsageNow();
    process.exit(0);
  });
  process.on('SIGINT', () => {
    log('SIGINT');
    flushTokenUsageNow();
    process.exit(0);
  });
  process.on('uncaughtException', (e) => log(`uncaught: ${e?.stack || e}`));
  process.on('unhandledRejection', (e) => log(`unhandled: ${e?.stack || e}`));

  startRelay().then((r) => {
    log(`standalone relay ready on ${r.url}`);
  }).catch((e) => {
    log(`relay failed to start: ${e?.message || e}`);
    process.exit(1);
  });
}
