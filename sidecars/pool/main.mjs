/**
 * Antigravity Account Pool — sidecar backend.
 *
 * Runs as a long-lived Node process started by Antigravity for this plugin.
 * Serves the Liquid Glass side panel UI and exposes fast JSON APIs over loopback.
 */

import {
  existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync,
  openSync, readSync, closeSync, statSync, readdirSync, renameSync, truncateSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, hostname } from 'node:os';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { SidecarApp, Response } from 'sidecar_sdk';

import {
  loadPool, savePool, publicAccount, refreshAllQuotas, rankCandidates,
  DATA_DIR, LOG_DIR,
  refreshAccessToken, fetchUserInfo, fetchProjectId, fetchModelCatalog,
  accountIdFor, encodeTokenAsync, warmTokenCache, extractTokenMeta,
  getDpapiCacheStats, describeModelLimit, pruneConversationBindings,
  isRecoveryProbeDue, computeNextRecoveryProbeAt,
} from './lib/pool.mjs';
import {
  parseManualInput, buildSanitizedExport,
} from './lib/importers.mjs';
import { getLiveEndpoint, getUserStatus, getQuotaSummary, getModelQuotas, geminiHeadroom } from './lib/ls.mjs';
import { switchAccount, detectActiveAccount, describeBackend } from './lib/switch.mjs';
import {
  loadHistory, saveHistory, recordSamples, accountTrend, purgeAccountHistory,
} from './lib/history.mjs';
import {
  startFlow, getFlow, listFlows, cancelFlow, forgetFlow, openInBrowser,
} from './lib/oauth-flow.mjs';
import { accountHealth, recordAvailability, availabilityFor } from './lib/health.mjs';
import {
  startRelay, relayStatus, relaySetActive, relayBindConversation, relayUnbanAccounts,
  relayResetTokenUsage,
  connectRemoteRelay, remoteSetActive, remoteSyncPool, remoteBindConversation,
  remoteResetTokenUsage,
  RELAY_BUILD_ID,
} from './relay.mjs';
import {
  loadTokenUsage, saveTokenUsage, resetTokenUsage, publicAccountTokenUsage,
  publicAccountTokenUsageByRange, summarizePoolTokenUsage, summarizePoolTokenUsageByRange,
  normalizeTokenRange, tokenUsageFileFor,
} from './lib/token-usage.mjs';
import { listTrajectories } from './lib/session.mjs';
import { parseProxyText, fetchSubscription } from './lib/proxy-parser.mjs';
import {
  loadProxyStore, saveProxyStore, pruneProxyStore,
  publicProxyNode, publicProxySubscription, getAccountProxySetting,
  resolveEffectiveProxyNode, resolveEffectiveAppProxyNode, upsertImportedProxies, updateProxyNode,
  installMihomoCore, syncProxyCore, getProxyCoreStatus, readProxyRuntime,
  resolveAccountProxyUrl, resolveAppProxyUrl, testProxyNode,
} from './lib/proxy-manager.mjs';
import {
  getPatchStatus, applyAllPatches, ensureAutoUpdateEnabled,
  loadAutopatchState, saveAutopatchState,
  resolveStandaloneNodeExe, cleanChildEnv,
} from './lib/autopatch.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = dirname(dirname(__dirname));
const UI_DIR = join(__dirname, 'ui');
const UI_FONTS_DIR = join(UI_DIR, 'fonts');
const uiAssetCache = new Map(); // filename -> { mtimeMs, text }
const fontAssetCache = new Map(); // filename -> { mtimeMs, buf }

function readUiAsset(filename) {
  const p = join(UI_DIR, filename);
  const mtimeMs = statSync(p).mtimeMs;
  const cached = uiAssetCache.get(filename);
  if (cached && cached.mtimeMs === mtimeMs) return cached.text;
  const text = readFileSync(p, 'utf8');
  uiAssetCache.set(filename, { mtimeMs, text });
  return text;
}

function readFontAsset(filename) {
  const p = join(UI_FONTS_DIR, filename);
  const mtimeMs = statSync(p).mtimeMs;
  const cached = fontAssetCache.get(filename);
  if (cached && cached.mtimeMs === mtimeMs) return cached.buf;
  const buf = readFileSync(p);
  fontAssetCache.set(filename, { mtimeMs, buf });
  return buf;
}

// ------------------------------------------------------------------ logging

mkdirSync(LOG_DIR, { recursive: true });
const LOG_FILE = join(LOG_DIR, 'sidecar.log');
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
    try {
      appendFileSync(LOG_FILE, line, 'utf8');
    } catch { /* logging must never break the sidecar */ }
    if (!stdoutBroken && process.stdout?.writable) {
      try {
        process.stdout.write(line);
      } catch {
        stdoutBroken = true;
      }
    }
  } finally {
    inLog = false;
  }
}

// ------------------------------------------------------------------- state

const state = {
  pool: null,
  history: null,
  rev: 1,
  lastPollAt: null,
  lastPollError: null,
  polling: false,
  pollProgress: {
    running: false,
    completed: 0,
    total: 0,
    startedAt: null,
    finishedAt: null,
    mode: null,
  },
  lastSwitchAt: 0,
  lastSwitchResult: null,
  events: [],
  trash: new Map(), // undoToken -> { account, deletedAt, timer }
  liveCache: { data: null, at: 0 },
  backendCache: { data: null, at: 0 },
  convCache: { data: [], at: 0 },
  relayHealthCache: { data: null, at: 0 },
  proxyStore: null,
  proxyCoreCache: { data: null, at: 0 },
  tokenUsage: null,
  tokenUsageMtime: 0,
  startedAt: new Date().toISOString(),
  relay: null,
  sidecarPort: null,
  pendingManualRefresh: null,
};

function reloadTokenUsageIfChanged({ bump = false } = {}) {
  const prevLoaded = Boolean(state.tokenUsage);
  const file = tokenUsageFileFor(DATA_DIR);
  const st = statSync(file, { throwIfNoEntry: false });
  const m = st ? st.mtimeMs : 0;
  if (!state.tokenUsage || m !== state.tokenUsageMtime) {
    state.tokenUsageMtime = m;
    state.tokenUsage = loadTokenUsage(DATA_DIR);
    if (bump && prevLoaded) bumpRev();
    return true;
  }
  return false;
}

function detectEnv() {
  return {
    platform: process.platform,
    hostname: hostname(),
    isRemoteSsh: Boolean(
      process.env.SSH_CONNECTION
      || process.env.SSH_CLIENT
      || existsSync(join(homedir(), '.antigravity-hub-server'))
    ),
    dataDir: DATA_DIR,
  };
}

const EVENT_LIMIT = 80;
const LIVE_CACHE_TTL_MS = 5000;
const TRASH_TTL_MS = 60000;

function bumpRev() {
  state.rev++;
  return state.rev;
}

function invalidateLiveCache() {
  state.liveCache = { data: null, at: 0 };
}

function pushEvent(kind, detail) {
  state.events.push({ kind, detail, at: new Date().toISOString() });
  if (state.events.length > EVENT_LIMIT) state.events.splice(0, state.events.length - EVENT_LIMIT);
  log(`event ${kind}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
}

// ---------------------------------------------------------- active account

async function currentActive() {
  const relayLive = Boolean(state.relay && !state.relay.error
    && (state.relay.remote || relayStatus().listening));

  if (relayLive) {
    let relayEmail = null;
    let relayId = null;

    if (state.relay.remote) {
      const remote = await connectRemoteRelay(state.relay.url);
      relayEmail = remote?.active ?? null;
      relayId = remote?.activeId ?? null;
    }
    if (!relayEmail) {
      const st = relayStatus();
      relayEmail = st.activeEmail ?? null;
    }

    if (!relayEmail && state.pool.activeId) {
      const a = state.pool.accounts.find((x) => x.id === state.pool.activeId);
      relayEmail = a?.email ?? null;
      relayId = a?.id ?? null;
    }

    if (relayEmail) {
      const match = state.pool.accounts.find(
        (a) => a.email.toLowerCase() === String(relayEmail).toLowerCase());
      const id = relayId || match?.id || null;
      if (id && state.pool.activeId !== id) {
        state.pool.activeId = id;
        savePool(state.pool);
      }
      return { email: relayEmail, source: 'relay', inPool: Boolean(match), id: match?.id ?? id };
    }
  }

  const live = await detectActiveAccount();
  if (live.ok && live.email) {
    const match = state.pool.accounts.find(
      (a) => a.email.toLowerCase() === String(live.email).toLowerCase());
    if (match && state.pool.activeId !== match.id) {
      state.pool.activeId = match.id;
      savePool(state.pool);
    }
    return { email: live.email, source: live.source, inPool: Boolean(match), id: match?.id ?? null };
  }
  return { email: null, source: null, inPool: false, id: null };
}

// --------------------------------------------------------------- polling

async function poll({ force = false, forceCatalog = false, accountIds = null } = {}) {
  const isTargeted = Array.isArray(accountIds) && accountIds.length > 0;
  if (state.polling && !isTargeted) {
    return { skipped: 'already polling', pollProgress: state.pollProgress };
  }

  if (!isTargeted) {
    state.polling = true;
    const enabledCount = state.pool.accounts.filter((a) => !a.disabled || isRecoveryProbeDue(a, { force })).length;
    state.pollProgress = {
      running: true,
      completed: 0,
      total: enabledCount,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      mode: force ? 'manual' : 'auto',
    };
    bumpRev();
  }

  try {
    const res = await refreshAllQuotas(state.pool, {
      force,
      forceCatalog,
      accountIds,
      resolveProxyUrl: (acct) => resolveProxyUrlForAccount(acct),
      onProgress: ({ completed, total }) => {
        if (!isTargeted) {
          state.pollProgress.completed = completed;
          state.pollProgress.total = total;
          bumpRev();
        }
      },
    });
    const recoveredIds = Array.isArray(res.recoveredIds) ? res.recoveredIds : [];
    if (Array.isArray(res.recovered) && res.recovered.length) {
      for (const rec of res.recovered) {
        log(`auto-recovered account ${rec.email} (headroom=${rec.pct ?? '?'}%, was: ${rec.prevReason || 'auto-disabled'})`);
        pushEvent('account-auto-recovered', {
          email: rec.email,
          headroomPct: rec.pct,
          prevReason: rec.prevReason,
        });
      }
      if (relayStatus().listening) {
        relayUnbanAccounts(recoveredIds);
      }
    }
    state.lastPollAt = new Date().toISOString();
    state.lastPollError = null;
    savePool(state.pool);
    bumpRev();

    if (state.relay?.remote) relaySyncIfRemote({ unbanIds: recoveredIds }).catch(() => {});
    if (state.relay?.url && !isTargeted) ensureRelayAlive().catch(() => {});

    try {
      const n = recordSamples(state.pool, state.history, { force });
      if (n) {
        saveHistory(state.history);
        log(`recorded ${n} quota sample(s)`);
      }
    } catch (e) {
      log(`history record failed: ${e.message}`);
    }

    try {
      let touched = 0;
      for (const acct of state.pool.accounts) {
        const h = accountHealth(acct, { lowPct: state.pool.settings.lowPct ?? 25 });
        recordAvailability(state.history, acct.id, h);
        touched++;
      }
      if (touched) saveHistory(state.history);
    } catch (e) {
      log(`availability record failed: ${e.message}`);
    }

    const bad = res.results.filter((r) => !r.ok);
    if (bad.length) {
      const net = bad.filter((r) => r.network).length;
      state.lastPollError = net === bad.length
        ? `${bad.length}/${res.results.length} accounts unreachable (network)`
        : `${bad.length}/${res.results.length} accounts failed`;
    }
    return res;
  } catch (e) {
    state.lastPollError = String(e?.message || e);
    log(`poll failed: ${e?.stack || e}`);
    return { error: state.lastPollError };
  } finally {
    if (!isTargeted) {
      state.polling = false;
      state.pollProgress = {
        ...state.pollProgress,
        running: false,
        finishedAt: new Date().toISOString(),
      };
      bumpRev();
    }
    if (!isTargeted && state.pendingManualRefresh) {
      const queued = state.pendingManualRefresh;
      state.pendingManualRefresh = null;
      setTimeout(() => { poll({ force: true, forceCatalog: queued.forceCatalog }).catch(() => {}); }, 20);
    }
  }
}

let liveInFlight = null;
async function liveQuota({ force = false } = {}) {
  const now = Date.now();
  if (!force && state.liveCache.data && now - state.liveCache.at < LIVE_CACHE_TTL_MS) {
    return state.liveCache.data;
  }
  if (!force && liveInFlight) return liveInFlight;
  const run = (async () => {
    const ep = await getLiveEndpoint();
    if (!ep) return null;
    const [us, qs, mq] = await Promise.all([
      getUserStatus(ep), getQuotaSummary(ep), getModelQuotas(ep),
    ]);
    if (!us.ok && !qs.ok) return null;
    const data = {
      email: us.email ?? null,
      plan: us.plan?.planName ?? null,
      teamsTier: us.plan?.teamsTier ?? null,
      availablePromptCredits: us.availablePromptCredits ?? null,
      availableFlowCredits: us.availableFlowCredits ?? null,
      buckets: qs.buckets ?? [],
      headroom: geminiHeadroom(qs.buckets ?? [], mq.models ?? []),
      port: ep.httpPort,
      lsVersion: ep.lsVersion,
    };
    state.liveCache = { data, at: Date.now() };
    return data;
  })();
  liveInFlight = run;
  try {
    return await run;
  } finally {
    if (liveInFlight === run) liveInFlight = null;
  }
}

async function fetchRelaySnapshot({ force = false } = {}) {
  if (!state.relay || state.relay.error) return null;
  if (state.relay.remote && state.relay.url) {
    const now = Date.now();
    if (!force && state.relayHealthCache.data && now - state.relayHealthCache.at < 3000) {
      return state.relayHealthCache.data;
    }
    const remote = await connectRemoteRelay(state.relay.url);
    if (remote) {
      state.relayHealthCache = { data: remote, at: now };
      return remote;
    }
    return state.relayHealthCache.data;
  }
  const local = relayStatus();
  return local.listening ? local : null;
}

let convInFlight = null;
async function collectConversations({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - state.convCache.at < 2500 && Array.isArray(state.convCache.data)) {
    return state.convCache.data;
  }
  if (!force && convInFlight) return convInFlight;
  const run = (async () => {
    const [traj, relaySnap] = await Promise.all([
      listTrajectories().catch(() => ({ ok: false, trajectories: [] })),
      fetchRelaySnapshot({ force }),
    ]);

    const acctEmail = (id) => state.pool.accounts.find((a) => a.id === id)?.email ?? null;
    const bindings = state.pool.conversationBindings || {};
    const byId = new Map();

    for (const t of traj?.trajectories || []) {
      const boundAccountId = bindings[t.cascadeId] ?? null;
      byId.set(t.cascadeId, {
        id: t.cascadeId,
        shortId: String(t.cascadeId).slice(0, 8),
        title: t.title || `对话 ${String(t.cascadeId).slice(0, 8)}`,
        status: t.status || null,
        busy: Boolean(t.busy),
        lastModified: t.lastModified || null,
        stepCount: t.stepCount ?? null,
        boundAccountId,
        activeAccountId: boundAccountId,
        activeEmail: boundAccountId ? acctEmail(boundAccountId) : null,
        source: 'ls',
      });
    }

    for (const c of relaySnap?.activeConversations || []) {
      const existing = byId.get(c.key);
      const activeId = c.accountId || bindings[c.key] || null;
      if (existing) {
        if (activeId) {
          existing.activeAccountId = activeId;
          existing.activeEmail = c.email || acctEmail(activeId);
        }
        if (c.lastSeen && !existing.lastModified) {
          existing.lastModified = new Date(c.lastSeen).toISOString();
        }
      } else {
        const isFp = String(c.key).startsWith('fp:');
        byId.set(c.key, {
          id: c.key,
          shortId: isFp ? c.key.slice(3, 9) : String(c.key).slice(0, 8),
          title: isFp ? `实时对话流 · #${c.key.slice(3, 9)}` : `对话 ${String(c.key).slice(0, 8)}`,
          status: 'ACTIVE',
          busy: Boolean(c.lastSeen && Date.now() - c.lastSeen < 120000),
          lastModified: c.lastSeen ? new Date(c.lastSeen).toISOString() : null,
          stepCount: null,
          boundAccountId: bindings[c.key] ?? null,
          activeAccountId: activeId,
          activeEmail: c.email || (activeId ? acctEmail(activeId) : null),
          source: 'relay',
        });
      }
    }

    for (const [convId, accId] of Object.entries(bindings)) {
      if (!byId.has(convId)) {
        byId.set(convId, {
          id: convId,
          shortId: String(convId).slice(0, 8),
          title: `已绑定对话 ${String(convId).slice(0, 8)}`,
          status: null,
          busy: false,
          lastModified: null,
          stepCount: null,
          boundAccountId: accId,
          activeAccountId: accId,
          activeEmail: acctEmail(accId),
          source: 'binding',
        });
      }
    }

    const out = [...byId.values()];
    out.sort((a, b) => {
      if (Boolean(a.busy) !== Boolean(b.busy)) return a.busy ? -1 : 1;
      if (Boolean(a.boundAccountId) !== Boolean(b.boundAccountId)) return a.boundAccountId ? -1 : 1;
      return String(b.lastModified ?? '').localeCompare(String(a.lastModified ?? ''));
    });
    const sliced = out.slice(0, 20);
    state.convCache = { data: sliced, at: Date.now() };
    return sliced;
  })();
  convInFlight = run;
  try {
    return await run;
  } finally {
    if (convInFlight === run) convInFlight = null;
  }
}

/** Build state snapshot in <5ms (zero PowerShell/DPAPI calls). */
async function getCachedProxyCoreStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && state.proxyCoreCache.data && now - state.proxyCoreCache.at < 4000) {
    return state.proxyCoreCache.data;
  }
  const st = await getProxyCoreStatus(state.proxyStore);
  state.proxyCoreCache = { data: st, at: now };
  return st;
}

async function resolveProxyUrlForAccount(acct) {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  return resolveAccountProxyUrl(state.proxyStore, acct?.id ?? null, { autoStart: true, log });
}

async function resolveGlobalProxyUrl() {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  return resolveAccountProxyUrl(state.proxyStore, null, { autoStart: true, log });
}

function isAppProxyAttached(appPort) {
  if (!appPort) return false;
  const p = String(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '');
  return p.includes(`127.0.0.1:${appPort}`) || p.includes(`localhost:${appPort}`);
}

function buildAppProxyPayload(relayInfo = null) {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const effApp = resolveEffectiveAppProxyNode(state.proxyStore);
  const apPort = relayInfo?.appProxyPort ?? relayInfo?.appProxy?.port ?? null;
  const apUrl = relayInfo?.appProxyUrl ?? relayInfo?.appProxy?.url ?? (apPort ? `http://127.0.0.1:${apPort}` : null);
  return {
    port: apPort,
    url: apUrl,
    mode: effApp.mode,
    proxyId: effApp.proxyId,
    effectiveName: effApp.node?.name ?? null,
    attached: isAppProxyAttached(apPort),
    requests: relayInfo?.appProxy?.requests ?? 0,
  };
}

export async function buildStatePayload({ slim = false } = {}) {
  const [active, live, relaySnap, conversations, proxyCore] = await Promise.all([
    currentActive(),
    slim ? Promise.resolve(state.liveCache.data) : liveQuota(),
    slim ? Promise.resolve(state.relay?.remote ? state.relayHealthCache.data : (relayStatus().listening ? relayStatus() : null)) : fetchRelaySnapshot(),
    slim ? Promise.resolve(state.convCache.data || []) : collectConversations(),
    getCachedProxyCoreStatus({ force: !slim }),
  ]);

  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const proxyRuntime = readProxyRuntime();
  reloadTokenUsageIfChanged();

  const nowMs = Date.now();
  const activeRange = normalizeTokenRange(state.pool.settings?.tokenRange);
  const thresholdPct = state.pool.settings.thresholdPct ?? 8;
  const lowPct = state.pool.settings.lowPct ?? 25;
  const relayMeta = buildRelayStatus();
  const appProxy = buildAppProxyPayload(relaySnap || relayMeta);
  const tokenUsageByRange = summarizePoolTokenUsageByRange(state.tokenUsage, { nowMs });

  return {
    ok: true,
    rev: state.rev,
    now: new Date(nowMs).toISOString(),
    env: detectEnv(),
    active,
    live,
    settings: state.pool.settings,
    conversationBindings: state.pool.conversationBindings || {},
    conversations,
    inFlightByAccount: relaySnap?.inFlightByAccount || {},
    relay: relayMeta,
    pollProgress: state.pollProgress,
    trashCount: state.trash.size,
    proxies: (state.proxyStore.proxies || []).map((p) => publicProxyNode(p, proxyRuntime)),
    proxySubscriptions: (state.proxyStore.subscriptions || []).map(publicProxySubscription),
    globalProxyId: state.proxyStore.globalProxyId ?? null,
    appProxyMode: state.proxyStore.appProxyMode ?? 'inherit',
    appProxyId: state.proxyStore.appProxyId ?? null,
    appProxy,
    proxyCore,
    patchStatus: safeGetPatchStatus(),
    tokenUsage: tokenUsageByRange[activeRange],
    tokenUsageByRange,
    accounts: state.pool.accounts.map((a) => {
      const pub = publicAccount(a, state.pool.activeId);
      const trend = accountTrend(a.id, state.history, thresholdPct);
      pub.quota.spark = trend.spark;
      pub.quota.prediction = trend.prediction;
      pub.quota.samples = trend.samples;
      pub.health = accountHealth(a, { lowPct });
      pub.availability = availabilityFor(state.history, a.id);
      pub.modelLimit = describeModelLimit(a);
      const tokByRange = publicAccountTokenUsageByRange(state.tokenUsage, a.id, { nowMs });
      pub.tokenUsage = tokByRange[activeRange];
      pub.tokenUsageByRange = tokByRange;
      const pref = getAccountProxySetting(state.proxyStore, a.id);
      const eff = resolveEffectiveProxyNode(state.proxyStore, a.id);
      pub.proxyMode = pref.mode;
      pub.proxyId = pref.proxyId;
      pub.effectiveProxy = {
        mode: eff.mode,
        proxyId: eff.proxyId,
        name: eff.node?.name ?? null,
        type: eff.node?.type ?? null,
        inherited: eff.inherited,
        direct: eff.mode === 'direct',
      };
      return pub;
    }),
    lastPollAt: state.lastPollAt,
    lastPollError: state.lastPollError,
    lastSwitchResult: state.lastSwitchResult,
    events: state.events.slice(-30).reverse(),
    startedAt: state.startedAt,
  };
}

// -------------------------------------------------------- auto switch

const AUTO_SWITCH_COOLDOWN_MS_DEFAULT = 120000;

async function maybeAutoSwitch(reason = 'poll', { cascadeId = null, resumeMessage = null } = {}) {
  const s = state.pool.settings;
  if (!s.autoSwitch) return { action: 'none', why: 'autoSwitch disabled' };

  const rawCooldown = Number(s.cooldownSec);
  const cooldownMs = Number.isFinite(rawCooldown) && rawCooldown >= 0
    ? rawCooldown * 1000
    : AUTO_SWITCH_COOLDOWN_MS_DEFAULT;
  if (Date.now() - state.lastSwitchAt < cooldownMs) {
    return { action: 'none', why: `cooldown (${Math.round((Date.now() - state.lastSwitchAt) / 1000)}s)` };
  }

  const active = await currentActive();
  if (!active.id) return { action: 'none', why: 'active account is not in the pool' };

  const activeAcct = state.pool.accounts.find((a) => a.id === active.id);
  const threshold = s.thresholdPct ?? 8;

  let headroomPct = activeAcct?.quota?.headroomPct ?? null;
  const live = active.source !== 'relay' ? await liveQuota({ force: true }) : null;
  if (
    active.source !== 'relay'
    && live?.email
    && active.email
    && live.email.toLowerCase() === active.email.toLowerCase()
    && live?.headroom?.headroomPct !== null
    && live?.headroom?.headroomPct !== undefined
  ) {
    const livePct = live.headroom.headroomPct;
    headroomPct = headroomPct === null ? livePct : Math.min(headroomPct, livePct);
  }

  const exhausted = headroomPct !== null && headroomPct <= threshold;
  const forbidden = Boolean(activeAcct?.quota?.forbidden);
  const tokenDead = Boolean(activeAcct?.quota?.tokenDead);

  if (!exhausted && !forbidden && !tokenDead && reason !== 'force') {
    const stale = activeAcct?.quota?.network ? ' (quota data stale: network)' : '';
    return {
      action: 'none',
      why: `headroom ${headroomPct ?? '?'}% > ${threshold}%${stale}`,
      headroomPct,
    };
  }

  const anyFresh = state.pool.accounts.some(
    (a) => !a.disabled && !a.quota?.network && a.quota?.headroomPct !== null && a.quota?.headroomPct !== undefined
  );
  if (!anyFresh && !(live?.headroom?.headroomPct !== null && live?.headroom?.headroomPct !== undefined)) {
    return { action: 'none', why: 'no fresh quota data for any account; not switching blind', headroomPct };
  }

  const candidates = rankCandidates(state.pool, { excludeId: active.id, thresholdPct: threshold });
  if (!candidates.length) {
    return {
      action: 'none',
      why: `no candidate above ${threshold}%`,
      headroomPct,
      activeEmail: activeAcct?.email,
    };
  }

  const best = candidates[0];
  const target = state.pool.accounts.find((a) => a.id === best.id);
  if (!target) return { action: 'none', why: 'candidate vanished' };

  pushEvent('auto-switch-start', {
    reason,
    from: activeAcct?.email ?? active.email,
    to: target.email,
    fromPct: headroomPct,
    toPct: best.pct,
  });

  const relayLive = Boolean(state.relay && !state.relay.error && (state.relay.remote || relayStatus().listening));
  if (relayLive) {
    const routed = await relayRouteTo(target.id);
    if (routed.ok) {
      state.lastSwitchAt = Date.now();
      state.lastSwitchResult = {
        ok: true,
        mode: 'hot',
        usedLevel: 'relay',
        email: target.email,
        at: new Date().toISOString(),
        reason,
      };
      target.lastUsedAt = new Date().toISOString();
      target.lastSwitchResult = { ok: true, usedLevel: 'relay', at: state.lastSwitchResult.at };
      state.pool.activeId = target.id;
      invalidateLiveCache();
      bumpRev();
      savePool(state.pool);
      pushEvent('auto-switch-ok', { to: target.email, level: 'relay', mode: 'hot' });
      log(`hot switch -> ${target.email} (relay routing only, no restart)`);
      return {
        action: 'switched',
        mode: 'hot',
        email: target.email,
        result: state.lastSwitchResult,
        candidate: best,
      };
    }
    log(`relay routing rejected (${routed.error}); falling back to credential write`);
  }

  const proxyUrl = await resolveProxyUrlForAccount(target).catch(() => null);
  const res = await switchAccount(target, {
    level: 'auto',
    cascadeId,
    resumeMessage,
    idleWaitMs: 20000,
    proxyUrl,
  }, log);
  state.lastSwitchAt = Date.now();
  state.lastSwitchResult = { ...res, at: new Date().toISOString(), reason, mode: 'restart' };

  target.lastUsedAt = new Date().toISOString();
  target.lastSwitchResult = { ok: res.ok, usedLevel: res.usedLevel, at: state.lastSwitchResult.at };

  if (res.ok) {
    state.pool.activeId = target.id;
    invalidateLiveCache();
    pushEvent('auto-switch-ok', { to: target.email, level: res.usedLevel, mode: 'restart' });
  } else {
    pushEvent('auto-switch-fail', { to: target.email, error: res.error });
  }
  bumpRev();
  savePool(state.pool);
  return { action: res.ok ? 'switched' : 'failed', result: res, candidate: best };
}

// ------------------------------------------------------------ auto repatch

let autopatchInFlight = false;

function safeGetPatchStatus(opts = {}) {
  try {
    return getPatchStatus({ dataDir: DATA_DIR, ...opts });
  } catch (e) {
    const msg = e?.message || String(e);
    log(`patchStatus check failed: ${msg}`);
    return {
      ok: false,
      installed: false,
      version: null,
      appUpdateEnabled: false,
      asarPatched: false,
      lsPatched: false,
      needsRepatch: false,
      staged: false,
      error: msg,
      checkedAt: new Date().toISOString(),
    };
  }
}

function spawnSwapAndRelaunch({ relaunch = true } = {}) {
  const scriptPath = join(PLUGIN_ROOT, 'scripts', 'auto-patch.mjs');
  if (!existsSync(scriptPath)) {
    throw new Error(`auto-patch script not found: ${scriptPath}`);
  }
  const nodeExe = resolveStandaloneNodeExe();
  if (!nodeExe) {
    throw new Error('standalone node.exe not found; staged patches will apply on next Antigravity launch');
  }
  const args = [scriptPath, '--swap-and-relaunch'];
  if (!relaunch) args.push('--no-relaunch');
  const child = spawn(nodeExe, args, {
    detached: true,
    env: cleanDaemonEnv(),
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child.pid ?? null;
}

async function maybeAutoRepatchAfterUpdate() {
  if (autopatchInFlight || process.platform !== 'win32') return { ok: true, skipped: 'platform-or-busy' };
  if (state.pool?.settings?.autoPatchOnUpdate === false) return { ok: true, skipped: 'disabled' };
  autopatchInFlight = true;
  try {
    const ps = safeGetPatchStatus();
    if (!ps.ok || !ps.installed || !ps.needsRepatch) return { ok: true, status: ps.ok ? 'clean' : 'unavailable', ps };

    const apState = loadAutopatchState(DATA_DIR);
    if (apState.lastAttemptFingerprint === ps.fingerprint) {
      return { ok: true, skipped: 'already-attempted-fingerprint', ps };
    }

    if (!resolveStandaloneNodeExe()) {
      log(`detected unpatched Antigravity v${ps.version} but standalone node.exe not found; staging patches for next launch`);
      applyAllPatches({ dataDir: DATA_DIR, stageOnly: true, ensureUpdate: true, log });
      return { ok: true, deferred: true, reason: 'no-standalone-node', ps };
    }

    let inFlight = {};
    if (state.relay?.remote && state.relay?.url) {
      const rh = await connectRemoteRelay(state.relay.url).catch(() => null);
      inFlight = rh?.inFlightByAccount || {};
    } else if (relayStatus().listening) {
      inFlight = relayStatus().inFlightByAccount || {};
    }
    if (Object.keys(inFlight).length > 0) {
      log(`detected unpatched Antigravity v${ps.version} while model turn in-flight; staging patches until idle`);
      applyAllPatches({ dataDir: DATA_DIR, stageOnly: true, ensureUpdate: true, log });
      return { ok: true, deferred: true, reason: 'in-flight', ps };
    }

    apState.lastAttemptFingerprint = ps.fingerprint;
    apState.lastAttemptAt = new Date().toISOString();
    saveAutopatchState(DATA_DIR, apState);

    pushEvent('autopatch-start', { version: ps.version, asarPatched: ps.asarPatched, lsPatched: ps.lsPatched });
    log(`detected unpatched Antigravity v${ps.version} after update; launching auto-patch swap & relaunch`);
    const pid = spawnSwapAndRelaunch({ relaunch: true });
    return { ok: true, relaunching: true, pid, ps };
  } catch (e) {
    log(`auto-repatch failed: ${e?.message || e}`);
    return { ok: false, error: e?.message || String(e) };
  } finally {
    autopatchInFlight = false;
  }
}

// ------------------------------------------------------------ poll loop

let pollTimer = null;

function startPollLoop() {
  const period = Math.max(15, state.pool.settings.pollSec ?? 60) * 1000;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    try {
      await poll();
      await maybeAutoSwitch('poll');
      await maybeAutoRepatchAfterUpdate();
    } catch (e) {
      log(`poll loop error: ${e?.stack || e}`);
    }
  }, period);
  log(`poll loop started (${period / 1000}s)`);
}

// --------------------------------------------------------------- HTTP API

function registerRoutes(app) {
  app.page('/', () => {
  return new Response(readUiAsset('index.html'), { contentType: 'text/html; charset=utf-8' });
});

app.page('/app.js', () => {
  return new Response(readUiAsset('app.js'), { contentType: 'application/javascript; charset=utf-8' });
});

app.page('/liquid-glass.js', () => {
  return new Response(readUiAsset('liquid-glass.js'), { contentType: 'application/javascript; charset=utf-8' });
});

app.page('/react-bits.js', () => {
  return new Response(readUiAsset('react-bits.js'), { contentType: 'application/javascript; charset=utf-8' });
});

app.page('/aero-shards.js', () => {
  return new Response(readUiAsset('aero-shards.js'), { contentType: 'application/javascript; charset=utf-8' });
});

app.page('/style.css', () => {
  return new Response(readUiAsset('style.css'), { contentType: 'text/css; charset=utf-8' });
});

try {
  if (existsSync(UI_FONTS_DIR)) {
    for (const fontFile of readdirSync(UI_FONTS_DIR).filter((x) => x.endsWith('.woff2'))) {
      app.page(`/fonts/${fontFile}`, () => new Response(readFontAsset(fontFile), {
        contentType: 'font/woff2',
        headers: { 'Cache-Control': 'public, max-age=31536000, immutable' },
      }));
    }
  }
} catch (e) {
  log(`font routes init skipped: ${e?.message || e}`);
}

/** Snapshot for the panel. Supports ?slim=1&sinceRev=<rev> for fast no-op poll ticks. */
app.api('/api/state', async (body = {}) => {
  reloadTokenUsageIfChanged({ bump: true });
  const slim = body.slim === '1' || body.slim === true || body.slim === 'true';
  const sinceRev = body.sinceRev !== undefined && body.sinceRev !== '' ? Number(body.sinceRev) : null;
  if (slim && sinceRev !== null && sinceRev === state.rev && !state.pollProgress.running) {
    return { ok: true, unchanged: true, rev: state.rev };
  }
  return buildStatePayload({ slim });
}, 'GET');

/** Force a quota refresh (all accounts, single account, or non-blocking async). */
app.api('/api/refresh', async (body = {}) => {
  const id = body.id ? String(body.id) : null;
  const forceCatalog = body.forceCatalog !== false;
  const isAsync = Boolean(body.async) && !id;

  if (id) {
    const acct = state.pool.accounts.find((a) => a.id === id);
    if (!acct) return { ok: false, error: 'account not found' };
    const res = await poll({ force: true, forceCatalog, accountIds: [acct.id] });
    return {
      ok: true,
      res,
      lastPollAt: state.lastPollAt,
      state: await buildStatePayload({ slim: true }),
    };
  }

  if (isAsync) {
    if (!state.polling) {
      poll({ force: true, forceCatalog }).catch((e) => log(`async refresh error: ${e.message}`));
    } else if (state.pollProgress.mode === 'auto') {
      state.pendingManualRefresh = { forceCatalog };
    }
    return { ok: true, started: true, pollProgress: state.pollProgress };
  }

  const res = await poll({ force: true, forceCatalog });
  return {
    ok: true,
    res,
    lastPollAt: state.lastPollAt,
    state: await buildStatePayload({ slim: true }),
  };
});

/** Switch to a specific account by id or email. */
app.api('/api/switch', async (body = {}) => {
  const key = String(body.id || body.email || '').toLowerCase();
  const acct = state.pool.accounts.find(
    (a) => a.id === key || a.email.toLowerCase() === key);
  if (!acct) {
    return new Response(JSON.stringify({ ok: false, error: 'account not found' }), {
      contentType: 'application/json', status: 404,
    });
  }
  if (acct.disabled) {
    return { ok: false, error: 'account is disabled' };
  }

  pushEvent('manual-switch-start', { to: acct.email });

  const relayLive = Boolean(state.relay && !state.relay.error && (state.relay.remote || relayStatus().listening));
  if (relayLive && body.mode !== 'restart') {
    const hot = await relayRouteTo(acct.id);
    if (hot.ok) {
      state.lastSwitchAt = Date.now();
      state.lastSwitchResult = {
        ok: true, mode: 'hot', usedLevel: 'relay', email: acct.email,
        at: new Date().toISOString(), reason: 'manual',
      };
      acct.lastUsedAt = new Date().toISOString();
      acct.lastSwitchResult = { ok: true, usedLevel: 'relay', at: state.lastSwitchResult.at };
      state.pool.activeId = acct.id;
      invalidateLiveCache();
      bumpRev();
      savePool(state.pool);
      pushEvent('manual-switch-ok', { to: acct.email, level: 'relay', mode: 'hot' });
      return {
        ok: true,
        mode: 'hot',
        result: state.lastSwitchResult,
        state: await buildStatePayload({ slim: true }),
      };
    }
    log(`relay switch rejected (${hot.error}); falling back to credential write`);
  }

  const proxyUrl = await resolveProxyUrlForAccount(acct).catch(() => null);
  const res = await switchAccount(acct, {
    level: body.level || 'auto',
    cascadeId: body.cascadeId || null,
    idleWaitMs: body.idleWaitMs !== undefined ? Number(body.idleWaitMs) : 180000,
    proxyUrl,
  }, log);
  state.lastSwitchAt = Date.now();
  state.lastSwitchResult = { ...res, at: new Date().toISOString(), reason: 'manual', mode: 'restart' };
  acct.lastUsedAt = new Date().toISOString();
  acct.lastSwitchResult = { ok: res.ok, usedLevel: res.usedLevel, at: state.lastSwitchResult.at };
  if (res.ok) {
    state.pool.activeId = acct.id;
    invalidateLiveCache();
    pushEvent('manual-switch-ok', { to: acct.email, level: res.usedLevel, mode: 'restart' });
  } else {
    pushEvent('manual-switch-fail', { to: acct.email, error: res.error });
  }
  bumpRev();
  savePool(state.pool);
  return {
    ok: res.ok,
    mode: 'restart',
    result: res,
    state: await buildStatePayload({ slim: true }),
  };
});

app.api('/api/oauth/start', async (body = {}) => {
  const proxyUrl = await resolveGlobalProxyUrl();
  const flow = await startFlow({
    clientKey: body.clientKey || 'antigravity_enterprise',
    loginHint: body.loginHint || null,
    openBrowser: body.openBrowser !== false,
    proxyUrl,
  });
  if (!flow.ok) return { ok: false, error: flow.error };
  pushEvent('oauth-start', { flowId: flow.flowId, redirect: flow.redirectUri });
  return flow;
});

app.api('/api/oauth/poll', async (body = {}) => {
  const f = getFlow(String(body.flowId || ''));
  if (!f) return { ok: false, error: 'flow not found' };

  if (f.status === 'done' && f.account) {
    const acct = f.account;
    const id = accountIdFor(acct.email);
    const existing = state.pool.accounts.find((a) => a.id === id);
    const wasReauth = Boolean(existing);
    const tokenCipher = await encodeTokenAsync(acct.token);
    const tokenMeta = extractTokenMeta(acct.token);

    if (existing) {
      existing.tokenCipher = tokenCipher;
      existing.tokenMeta = tokenMeta;
      existing.disabled = false;
      delete existing.disabledReason;
      existing.disabledAt = null;
      existing.email = acct.email;
      existing.name = acct.name ?? existing.name;
      existing.tier = acct.tier ?? existing.tier;
      existing.quota = {
        ...(existing.quota || {}),
        error: null,
        needsReauth: false,
        tokenDead: false,
        forbidden: false,
        network: false,
        tosStrikes: 0,
      };
    } else {
      state.pool.accounts.push({
        id,
        email: acct.email,
        name: acct.name ?? null,
        note: null,
        tier: acct.tier ?? null,
        pinned: false,
        disabled: false,
        addedAt: new Date().toISOString(),
        lastUsedAt: null,
        tokenCipher,
        tokenMeta,
        source: 'oauth',
        quota: {},
      });
    }
    bumpRev();
    savePool(state.pool);
    pushEvent(wasReauth ? 'oauth-reauth' : 'oauth-added', { email: acct.email });
    forgetFlow(f.id);
    relaySyncIfRemote({ unbanIds: [id] }).catch(() => {});
    poll({ force: true, forceCatalog: true, accountIds: [id] }).catch(() => {});
    return {
      ok: true,
      status: 'done',
      email: acct.email,
      reauth: wasReauth,
      state: await buildStatePayload({ slim: true }),
    };
  }

  return {
    ok: true,
    status: f.status,
    error: f.error,
    email: f.email,
    authUrl: f.authUrl,
    redirectUri: f.redirectUri,
  };
});

app.api('/api/oauth/reopen', async (body = {}) => {
  const f = getFlow(String(body.flowId || ''));
  if (!f) return { ok: false, error: 'flow not found' };
  if (f.status !== 'pending' && f.status !== 'exchanging') {
    return { ok: false, error: `flow is ${f.status}` };
  }
  const r = openInBrowser(f.authUrl);
  return { ok: r.ok, error: r.error, authUrl: f.authUrl };
});

app.api('/api/oauth/cancel', async (body = {}) => {
  const r = cancelFlow(String(body.flowId || ''));
  if (r.ok) pushEvent('oauth-cancel', { flowId: body.flowId });
  return r;
});

app.api('/api/oauth/flows', async () => ({ ok: true, flows: listFlows() }), 'GET');

app.api('/api/oauth/reauth', async (body = {}) => {
  const key = String(body.id || body.email || '').toLowerCase();
  const acct = state.pool.accounts.find(
    (a) => a.id === key || a.email.toLowerCase() === key);
  if (!acct) return { ok: false, error: 'account not found' };

  const proxyUrl = await resolveProxyUrlForAccount(acct);
  const flow = await startFlow({
    clientKey: body.clientKey || 'antigravity_enterprise',
    loginHint: acct.email,
    openBrowser: body.openBrowser !== false,
    proxyUrl,
  });
  if (!flow.ok) return { ok: false, error: flow.error };
  pushEvent('oauth-reauth-start', { email: acct.email });
  return { ...flow, forEmail: acct.email };
});

const relayExhaustRefreshTimers = new Map();

app.api('/api/relay-report', async (body = {}) => {
  const id = String(body.accountId || '');
  const patch = body.patch || {};
  const acct = state.pool.accounts.find((a) => a.id === id);
  if (!acct) return { ok: false, error: 'account not found' };

  let changed = false;

  if (patch.quota && typeof patch.quota === 'object') {
    const q = {};
    for (const k of ['headroomPct', 'fiveHourPct', 'weeklyPct', 'error', 'network', 'tokenDead', 'needsReauth', 'forbidden', 'tosStrikes', 'lastTosAt']) {
      if (patch.quota[k] !== undefined) { q[k] = patch.quota[k]; changed = true; }
    }
    if (Object.keys(q).length) acct.quota = { ...(acct.quota || {}), ...q };
  }

  if (patch.disabled === true) {
    acct.disabled = true;
    acct.disabledSource = patch.disabledSource || 'auto';
    acct.disabledReason = patch.disabledReason || '中继检测到上游持续拒绝';
    acct.disabledAt = patch.disabledAt || new Date().toISOString();
    acct.recovery = computeNextRecoveryProbeAt(acct, { now: Date.now(), isDisableEvent: true, tosRestricted: true });
    changed = true;
    pushEvent('relay-disable', { email: acct.email, reason: acct.disabledReason });
  }

  if (changed) {
    bumpRev();
    savePool(state.pool);
  }

  if (patch.quota?.headroomPct === 0 && !acct.disabled && !relayExhaustRefreshTimers.has(acct.id)) {
    const t = setTimeout(() => {
      relayExhaustRefreshTimers.delete(acct.id);
      poll({ force: true, forceCatalog: false, accountIds: [acct.id] }).catch(() => {});
    }, 2000);
    t.unref?.();
    relayExhaustRefreshTimers.set(acct.id, t);
  }
  return { ok: true, changed };
});

/** Add single or batch accounts from pasted refresh tokens or JSON. */
app.api('/api/add-token', async (body = {}) => {
  const parsed = parseManualInput(body.token);
  if (!parsed.ok) {
    return { ok: false, error: parsed.errors[0] || '未识别到有效的 refresh token', errors: parsed.errors };
  }

  const results = [];
  const errors = [...parsed.errors];
  const addedIds = [];
  let added = 0;
  let updated = 0;
  const proxyUrl = await resolveGlobalProxyUrl();

  await Promise.all(parsed.items.map(async (item) => {
    const token = item.token;
    const clientKey = token.oauth_client_key || body.clientKey || 'antigravity_enterprise';
    const ref = await refreshAccessToken(token.refresh_token, clientKey, { proxyUrl });
    if (!ref.ok) {
      errors.push(`${item.email || 'token'}: ${ref.error}`);
      results.push({ ok: false, email: item.email ?? null, error: ref.error });
      return;
    }

    const info = await fetchUserInfo(ref.access_token, { proxyUrl });
    const email = info.email || item.email || body.email;
    if (!email) {
      errors.push('无法从 token 读取邮箱');
      results.push({ ok: false, error: 'could not determine email' });
      return;
    }

    const [proj, cat] = await Promise.all([
      fetchProjectId(ref.access_token, { proxyUrl }).catch(() => ({ ok: false })),
      fetchModelCatalog(ref.access_token, token.project_id || 'aicode-consumers', { proxyUrl }).catch(() => ({ ok: false })),
    ]);

    const full = {
      access_token: ref.access_token,
      refresh_token: token.refresh_token,
      id_token: ref.id_token ?? token.id_token ?? null,
      token_type: ref.token_type ?? 'Bearer',
      expires_in: ref.expires_in ?? 3599,
      expiry_timestamp: Math.floor(Date.now() / 1000) + (ref.expires_in ?? 3599),
      project_id: token.project_id || proj.projectId || 'aicode-consumers',
      oauth_client_key: clientKey,
      email,
      is_gcp_tos: Boolean(token.is_gcp_tos),
    };

    const tokenCipher = await encodeTokenAsync(full);
    const tokenMeta = extractTokenMeta(full);
    const id = accountIdFor(email);
    const existing = state.pool.accounts.find((a) => a.id === id);

    const modelCatalog = cat?.ok ? {
      enabled: cat.enabled,
      disabled: cat.disabled,
      disabledDetails: cat.disabledDetails,
      capabilities: cat.capabilities,
      total: cat.total,
    } : undefined;

    if (existing) {
      existing.tokenCipher = tokenCipher;
      existing.tokenMeta = tokenMeta;
      existing.disabled = false;
      delete existing.disabledReason;
      existing.disabledAt = null;
      existing.email = email;
      if (info.name || item.name) existing.name = info.name ?? item.name;
      if (proj.tier || item.tier) existing.tier = proj.tier ?? item.tier;
      if (modelCatalog) {
        existing.quota = { ...(existing.quota || {}), modelCatalog, modelCatalogAt: new Date().toISOString() };
      }
      updated++;
    } else {
      state.pool.accounts.push({
        id,
        email,
        name: info.name ?? item.name ?? null,
        note: null,
        tier: proj.tier ?? item.tier ?? null,
        pinned: false,
        disabled: false,
        addedAt: new Date().toISOString(),
        lastUsedAt: null,
        tokenCipher,
        tokenMeta,
        source: 'manual',
        quota: modelCatalog ? { modelCatalog, modelCatalogAt: new Date().toISOString() } : {},
      });
      added++;
    }
    addedIds.push(id);
    results.push({ ok: true, email, updated: Boolean(existing) });
    pushEvent('add-account', { email, updated: Boolean(existing) });
  }));

  if (!addedIds.length) {
    return { ok: false, error: errors[0] || '全部 token 验证失败', errors, results };
  }

  bumpRev();
  savePool(state.pool);
  relaySyncIfRemote({ unbanIds: addedIds }).catch(() => {});
  poll({ force: true, forceCatalog: false, accountIds: addedIds }).catch(() => {});

  return {
    ok: true,
    email: results.find((r) => r.ok)?.email ?? null,
    added,
    updated,
    failed: results.filter((r) => !r.ok).length,
    results,
    errors,
    state: await buildStatePayload({ slim: true }),
  };
});

app.api('/api/settings', async (body = {}) => {
  const s = state.pool.settings;
  if (body.autoSwitch !== undefined) s.autoSwitch = Boolean(body.autoSwitch);
  if (body.thresholdPct !== undefined) {
    const v = Number(body.thresholdPct);
    if (Number.isFinite(v)) s.thresholdPct = Math.max(0, Math.min(50, Math.round(v)));
  }
  if (body.pollSec !== undefined) {
    const v = Number(body.pollSec);
    if (Number.isFinite(v)) s.pollSec = Math.max(15, Math.min(600, Math.round(v)));
  }
  if (body.cooldownSec !== undefined) {
    const v = Number(body.cooldownSec);
    if (Number.isFinite(v)) s.cooldownSec = Math.max(0, Math.min(1800, Math.round(v)));
  }
  if (body.multiConversationMode === 'isolate' || body.multiConversationMode === 'shared') {
    s.multiConversationMode = body.multiConversationMode;
  }
  if (['5h', '7d', '30d', 'all'].includes(body.tokenRange)) {
    s.tokenRange = body.tokenRange;
  }
  if (body.autoPatchOnUpdate !== undefined) {
    s.autoPatchOnUpdate = Boolean(body.autoPatchOnUpdate);
  }
  bumpRev();
  savePool(state.pool);
  relaySyncIfRemote().catch(() => {});
  startPollLoop();
  pushEvent('settings', {
    autoSwitch: s.autoSwitch,
    thresholdPct: s.thresholdPct,
    pollSec: s.pollSec,
    multiConversationMode: s.multiConversationMode,
    tokenRange: s.tokenRange,
    autoPatchOnUpdate: s.autoPatchOnUpdate,
  });
  return { ok: true, settings: s, state: await buildStatePayload({ slim: true }) };
});

app.api('/api/conversation/bind', async (body = {}) => {
  const convId = String(body.conversationId || '').trim();
  if (!convId) return { ok: false, error: 'conversationId is required' };

  const rawAccId = body.accountId ? String(body.accountId).trim() : '';
  let boundAcct = null;
  state.pool.conversationBindings = state.pool.conversationBindings || {};

  if (!rawAccId) {
    delete state.pool.conversationBindings[convId];
  } else {
    boundAcct = state.pool.accounts.find((a) => a.id === rawAccId);
    if (!boundAcct) return { ok: false, error: 'account not found' };
    if (boundAcct.disabled) return { ok: false, error: 'account is disabled' };
    state.pool.conversationBindings[convId] = boundAcct.id;
  }

  const relayRes = await relayBindTo(convId, boundAcct ? boundAcct.id : null);
  pruneConversationBindings(state.pool);
  state.convCache = { data: [], at: 0 };
  bumpRev();
  savePool(state.pool);
  relaySyncIfRemote().catch(() => {});
  pushEvent('conversation-bind', {
    conversationId: convId.slice(0, 12),
    email: boundAcct?.email ?? null,
  });
  return {
    ok: relayRes?.ok !== false,
    conversationId: convId,
    accountId: boundAcct?.id ?? null,
    email: boundAcct?.email ?? null,
    state: await buildStatePayload({ slim: false }),
  };
});

/** Enable/disable, pin/unpin, rename/note, delete, or restore an account. */
app.api('/api/account', async (body = {}) => {
  const act = String(body.action || '');

  if (act === 'restore') {
    const undoToken = String(body.undoToken || '');
    const entry = state.trash.get(undoToken);
    if (!entry) return { ok: false, error: '撤销已过期或不存在' };
    clearTimeout(entry.timer);
    state.trash.delete(undoToken);

    const acct = entry.account;
    if (!state.pool.accounts.some((a) => a.id === acct.id)) {
      state.pool.accounts.push(acct);
    }
    bumpRev();
    savePool(state.pool);
    relaySyncIfRemote({ unbanIds: [acct.id] }).catch(() => {});
    pushEvent('account-restore', { email: acct.email });
    return { ok: true, email: acct.email, state: await buildStatePayload({ slim: true }) };
  }

  const key = String(body.id || body.email || '').toLowerCase();
  const idx = state.pool.accounts.findIndex(
    (a) => a.id === key || a.email.toLowerCase() === key);
  if (idx < 0) return { ok: false, error: 'account not found' };

  const acct = state.pool.accounts[idx];
  const unbanIds = [];

  if (act === 'delete') {
    const [gone] = state.pool.accounts.splice(idx, 1);
    if (state.pool.activeId === gone.id) state.pool.activeId = null;

    const undoToken = randomUUID();
    const timer = setTimeout(() => { state.trash.delete(undoToken); }, TRASH_TTL_MS);
    timer.unref?.();
    state.trash.set(undoToken, { account: gone, deletedAt: Date.now(), timer });

    if (purgeAccountHistory(state.history, gone.id)) {
      try { saveHistory(state.history); } catch { /* ignore */ }
    }

    bumpRev();
    pruneConversationBindings(state.pool);
    savePool(state.pool);
    relaySyncIfRemote().catch(() => {});
    pushEvent('account-delete', { email: gone.email });
    return {
      ok: true,
      deletedId: gone.id,
      email: gone.email,
      undoToken,
      state: await buildStatePayload({ slim: true }),
    };
  } else if (act === 'disable' || act === 'enable') {
    const disabling = act === 'disable';
    acct.disabled = disabling;
    if (disabling) {
      acct.disabledSource = body.source === 'auto' ? 'auto' : 'manual';
      acct.disabledReason = body.reason ? String(body.reason) : '手动停用';
      acct.disabledAt = new Date().toISOString();
      if (acct.disabledSource === 'manual') delete acct.recovery;
      pruneConversationBindings(state.pool);
    } else {
      delete acct.disabledReason;
      delete acct.disabledSource;
      delete acct.recovery;
      acct.disabledAt = null;
      acct.recoveredAt = new Date().toISOString();
      if (acct.quota) {
        acct.quota.tosStrikes = 0;
        acct.quota.forbidden = false;
        acct.quota.error = null;
      }
      unbanIds.push(acct.id);
      if (relayStatus().listening) relayUnbanAccounts(unbanIds);
    }
    pushEvent('account-' + act, { email: acct.email });
  } else if (act === 'pin' || act === 'unpin') {
    acct.pinned = act === 'pin';
    pushEvent('account-' + act, { email: acct.email });
  } else if (act === 'rename') {
    if (body.note !== undefined) {
      const note = String(body.note).trim();
      acct.note = note || null;
    }
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      acct.name = name || null;
    }
  } else {
    return { ok: false, error: `unknown action ${act}` };
  }

  bumpRev();
  savePool(state.pool);
  relaySyncIfRemote({ unbanIds }).catch(() => {});
  return { ok: true, state: await buildStatePayload({ slim: true }) };
});

app.api('/api/token-usage/reset', async (body = {}) => {
  const rawId = body.id ? String(body.id).trim() : null;
  let acct = null;
  let accountId = null;
  if (rawId) {
    const key = rawId.toLowerCase();
    acct = state.pool.accounts.find((a) => a.id.toLowerCase() === key || a.email.toLowerCase() === key);
    if (!acct) return { ok: false, error: 'account not found' };
    accountId = acct.id;
  }

  let resetViaRelay = false;
  if (state.relay?.remote && state.relay?.url) {
    const rr = await remoteResetTokenUsage(state.relay.url, accountId);
    resetViaRelay = Boolean(rr?.ok);
  } else if (relayStatus().listening) {
    const rr = relayResetTokenUsage(accountId);
    resetViaRelay = Boolean(rr?.ok);
  }

  if (!resetViaRelay) {
    reloadTokenUsageIfChanged();
    resetTokenUsage(state.tokenUsage, { accountId });
    saveTokenUsage(state.tokenUsage, DATA_DIR);
  }

  state.tokenUsageMtime = -1;
  reloadTokenUsageIfChanged();
  bumpRev();
  pushEvent('token-usage-reset', { target: acct ? acct.email : 'all' });
  return { ok: true, state: await buildStatePayload({ slim: true }) };
});

app.api('/api/export', async () => {
  reloadTokenUsageIfChanged();
  return buildSanitizedExport(state.pool, state.proxyStore, state.tokenUsage);
}, 'GET');

app.api('/api/diagnostics', async () => {
  const now = Date.now();
  if (!state.backendCache.data || now - state.backendCache.at > 15000) {
    state.backendCache = { data: describeBackend(), at: now };
  }
  let remoteHealth = null;
  if (state.relay?.remote && state.relay?.url) {
    remoteHealth = await connectRemoteRelay(state.relay.url);
  }
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  reloadTokenUsageIfChanged();
  const proxyCore = await getCachedProxyCoreStatus({ force: true });
  const gNode = state.proxyStore.globalProxyId
    ? state.proxyStore.proxies.find((p) => p.id === state.proxyStore.globalProxyId)
    : null;
  const relayMeta = buildRelayStatus();
  const appProxy = buildAppProxyPayload(remoteHealth || relayMeta);
  return {
    ok: true,
    now: new Date().toISOString(),
    startedAt: state.startedAt,
    env: detectEnv(),
    poolCount: state.pool.accounts.length,
    multiConversationMode: state.pool.settings.multiConversationMode || 'isolate',
    bindingsCount: Object.keys(state.pool.conversationBindings || {}).length,
    dpapiCache: getDpapiCacheStats(),
    backend: state.backendCache.data,
    relay: relayMeta,
    relayHealth: remoteHealth || relayStatus(),
    appProxy,
    tokenUsage: summarizePoolTokenUsage(state.tokenUsage, { range: 'all' }),
    tokenUsageByRange: summarizePoolTokenUsageByRange(state.tokenUsage),
    proxy: {
      core: proxyCore,
      nodeCount: state.proxyStore.proxies.length,
      subCount: state.proxyStore.subscriptions.length,
      globalProxyName: gNode?.name ?? null,
      accountOverrides: Object.keys(state.proxyStore.accountProxies || {}).length,
    },
  };
}, 'GET');

// ------------------------------------------------------------ autopatch routes

app.api('/api/autopatch/status', async (body = {}) => {
  try {
    const force = body?.force !== false;
    const patchStatus = getPatchStatus({ dataDir: DATA_DIR, force });
    bumpRev();
    return { ok: patchStatus.ok !== false, error: patchStatus.error || null, patchStatus, state: await buildStatePayload({ slim: true }) };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
});

app.api('/api/autopatch/enable-update', async () => {
  try {
    const update = ensureAutoUpdateEnabled();
    const patchStatus = getPatchStatus({ dataDir: DATA_DIR, force: true });
    bumpRev();
    pushEvent('autopatch-enable-update', { ok: update.ok, enabled: patchStatus.appUpdateEnabled });
    return { ok: update.ok, update, patchStatus, state: await buildStatePayload({ slim: true }) };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
});

app.api('/api/autopatch/apply', async (body = {}) => {
  try {
    const relaunch = body?.relaunch !== false;
    const res = applyAllPatches({ dataDir: DATA_DIR, stageOnly: false, ensureUpdate: true, log });
    if (!res.ok) {
      return { ok: false, error: res.error || 'autopatch failed', ...res };
    }
    if (res.locked && relaunch && process.platform === 'win32') {
      const apState = loadAutopatchState(DATA_DIR);
      apState.lastAttemptFingerprint = res.patchStatus?.fingerprint ?? null;
      apState.lastAttemptAt = new Date().toISOString();
      saveAutopatchState(DATA_DIR, apState);
      const pid = spawnSwapAndRelaunch({ relaunch: true });
      pushEvent('autopatch-relaunch', { version: res.version, pid });
      return { ok: true, relaunching: true, pid, patchStatus: res.patchStatus };
    }
    bumpRev();
    pushEvent('autopatch-apply', { version: res.version, locked: res.locked, staged: res.staged });
    return { ok: true, relaunching: false, ...res, state: await buildStatePayload({ slim: true }) };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
});

// --------------------------------------------------------------- proxy routes

async function afterProxyMutation() {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  saveProxyStore(state.proxyStore);
  const core = await syncProxyCore(state.proxyStore, { log });
  state.proxyCoreCache = { data: await getProxyCoreStatus(state.proxyStore), at: Date.now() };
  bumpRev();
  relaySyncIfRemote().catch(() => {});
  return { core, status: state.proxyCoreCache.data };
}

app.api('/api/proxies/status', async () => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const core = await getCachedProxyCoreStatus({ force: true });
  return {
    ok: true,
    core,
    globalProxyId: state.proxyStore.globalProxyId ?? null,
    count: state.proxyStore.proxies.length,
  };
}, 'GET');

app.api('/api/proxies/core/install', async () => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const inst = await installMihomoCore({ onLog: log });
  if (!inst.ok) return { ok: false, error: inst.error };
  state.proxyStore.corePath = inst.path;
  saveProxyStore(state.proxyStore);
  const synced = await syncProxyCore(state.proxyStore, { forceRestart: true, log });
  const core = await getProxyCoreStatus(state.proxyStore);
  state.proxyCoreCache = { data: core, at: Date.now() };
  bumpRev();
  relaySyncIfRemote().catch(() => {});
  pushEvent('proxy-core-install', { version: inst.version, running: core.running });
  return {
    ok: true,
    version: inst.version,
    path: inst.path,
    synced,
    core,
    state: await buildStatePayload({ slim: true }),
  };
});

app.api('/api/proxies/core/restart', async () => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const synced = await syncProxyCore(state.proxyStore, { forceRestart: true, log });
  const core = await getProxyCoreStatus(state.proxyStore);
  state.proxyCoreCache = { data: core, at: Date.now() };
  bumpRev();
  relaySyncIfRemote().catch(() => {});
  pushEvent('proxy-core-restart', { ok: synced.ok, listeners: core.listenerCount });
  return {
    ok: synced.ok,
    error: synced.error || null,
    core,
    state: await buildStatePayload({ slim: true }),
  };
});

app.api('/api/proxies/import', async (body = {}) => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const url = body.url ? String(body.url).trim() : '';
  const text = body.text ? String(body.text) : '';
  const format = ['clash', 'v2ray'].includes(body.format) ? body.format : 'auto';
  const customName = body.name ? String(body.name).trim() : '';
  const autoInstallCore = Boolean(body.autoInstallCore);

  let parsed;
  let subInfo = null;
  if (url) {
    parsed = await fetchSubscription(url, { formatHint: format });
    if (!parsed.ok) {
      const px = await resolveGlobalProxyUrl().catch(() => null);
      if (px) parsed = await fetchSubscription(url, { formatHint: format, proxyUrl: px });
    }
    if (!parsed.ok) return { ok: false, error: parsed.error || parsed.errors?.[0] || '订阅导入失败' };
    subInfo = {
      url: parsed.url,
      name: customName || parsed.name,
      format: parsed.format,
      userInfo: parsed.userInfo,
    };
  } else if (text.trim()) {
    parsed = parseProxyText(text, { formatHint: format });
    if (!parsed.ok) return { ok: false, error: parsed.errors?.[0] || '未解析到有效代理节点' };
  } else {
    return { ok: false, error: '请提供订阅链接或粘贴 Clash YAML / V2Ray 节点' };
  }

  const counts = upsertImportedProxies(state.proxyStore, parsed.nodes, {
    subscription: subInfo,
    replaceSubscriptionNodes: Boolean(subInfo),
  });
  saveProxyStore(state.proxyStore);

  let core = await getProxyCoreStatus(state.proxyStore);
  const needsCore = parsed.nodes.some((n) => n.type !== 'http' && n.type !== 'socks5');
  if (autoInstallCore && !core.installed && needsCore) {
    const inst = await installMihomoCore({ onLog: log });
    if (inst.ok) {
      state.proxyStore.corePath = inst.path;
      saveProxyStore(state.proxyStore);
    }
  }

  const { status: coreAfter } = await afterProxyMutation();
  pushEvent('proxy-import', { format: parsed.format, added: counts.added, updated: counts.updated, total: counts.total });
  return {
    ok: true,
    format: parsed.format,
    ...counts,
    subscription: subInfo,
    warnings: parsed.warnings || [],
    core: coreAfter,
    state: await buildStatePayload({ slim: true }),
  };
});

app.api('/api/proxies/refresh-sub', async (body = {}) => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const id = String(body.id || '').trim();
  const sub = state.proxyStore.subscriptions.find((s) => s.id === id);
  if (!sub) return { ok: false, error: '订阅不存在' };

  let res = await fetchSubscription(sub.url, { formatHint: sub.format || 'auto' });
  if (!res.ok) {
    const px = await resolveGlobalProxyUrl().catch(() => null);
    if (px) res = await fetchSubscription(sub.url, { formatHint: sub.format || 'auto', proxyUrl: px });
  }
  if (!res.ok) {
    sub.lastError = res.error || '更新失败';
    saveProxyStore(state.proxyStore);
    bumpRev();
    return { ok: false, error: sub.lastError, state: await buildStatePayload({ slim: true }) };
  }

  const counts = upsertImportedProxies(state.proxyStore, res.nodes, {
    subscription: {
      id: sub.id,
      url: sub.url,
      name: sub.name || res.name,
      format: res.format,
      userInfo: res.userInfo,
    },
    replaceSubscriptionNodes: true,
  });
  const { status: core } = await afterProxyMutation();
  pushEvent('proxy-refresh-sub', { name: sub.name, added: counts.added, updated: counts.updated, removed: counts.removed });
  return {
    ok: true,
    ...counts,
    subscription: publicProxySubscription(sub),
    core,
    state: await buildStatePayload({ slim: true }),
  };
});

app.api('/api/proxies/delete-sub', async (body = {}) => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const id = String(body.id || '').trim();
  const deleteNodes = body.deleteNodes !== false;
  const idx = state.proxyStore.subscriptions.findIndex((s) => s.id === id);
  if (idx < 0) return { ok: false, error: '订阅不存在' };

  const [removedSub] = state.proxyStore.subscriptions.splice(idx, 1);
  if (deleteNodes) {
    state.proxyStore.proxies = state.proxyStore.proxies.filter((p) => p.subscriptionId !== id);
  } else {
    for (const p of state.proxyStore.proxies) {
      if (p.subscriptionId === id) p.subscriptionId = null;
    }
  }
  pruneProxyStore(state.proxyStore);
  await afterProxyMutation();
  pushEvent('proxy-delete-sub', { name: removedSub.name, deleteNodes });
  return { ok: true, state: await buildStatePayload({ slim: true }) };
});

app.api('/api/proxies/global', async (body = {}) => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const proxyId = body.proxyId ? String(body.proxyId).trim() : null;
  if (proxyId) {
    const node = state.proxyStore.proxies.find((p) => p.id === proxyId);
    if (!node) return { ok: false, error: '代理节点不存在' };
  }
  state.proxyStore.globalProxyId = proxyId || null;
  const { status: core } = await afterProxyMutation();
  const gName = proxyId ? (state.proxyStore.proxies.find((p) => p.id === proxyId)?.name || proxyId) : '直连';
  pushEvent('proxy-global', { globalProxy: gName });
  return { ok: true, globalProxyId: state.proxyStore.globalProxyId, core, state: await buildStatePayload({ slim: true }) };
});

app.api('/api/proxies/app', async (body = {}) => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const mode = ['inherit', 'direct', 'node'].includes(body.mode) ? body.mode : 'inherit';
  const proxyId = mode === 'node' && body.proxyId ? String(body.proxyId).trim() : null;
  if (mode === 'node') {
    const node = state.proxyStore.proxies.find((p) => p.id === proxyId);
    if (!node) return { ok: false, error: '代理节点不存在' };
  }
  state.proxyStore.appProxyMode = mode;
  state.proxyStore.appProxyId = proxyId;
  const { status: core } = await afterProxyMutation();
  const eff = resolveEffectiveAppProxyNode(state.proxyStore);
  pushEvent('proxy-app', { mode, node: eff.node?.name ?? '直连' });
  return {
    ok: true,
    appProxyMode: state.proxyStore.appProxyMode,
    appProxyId: state.proxyStore.appProxyId,
    core,
    state: await buildStatePayload({ slim: true }),
  };
});

app.api('/api/proxies/delete', async (body = {}) => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  if (body.clearAll) {
    state.proxyStore.proxies = [];
    state.proxyStore.subscriptions = [];
    state.proxyStore.globalProxyId = null;
    state.proxyStore.accountProxies = {};
    await afterProxyMutation();
    pushEvent('proxy-clear', {});
    return { ok: true, state: await buildStatePayload({ slim: true }) };
  }

  const id = String(body.id || '').trim();
  const idx = state.proxyStore.proxies.findIndex((p) => p.id === id);
  if (idx < 0) return { ok: false, error: '节点不存在' };
  const [gone] = state.proxyStore.proxies.splice(idx, 1);
  pruneProxyStore(state.proxyStore);
  await afterProxyMutation();
  pushEvent('proxy-delete', { name: gone.name });
  return { ok: true, state: await buildStatePayload({ slim: true }) };
});

app.api('/api/proxies/get', async (body = {}) => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const id = String(body.id || '').trim();
  const node = state.proxyStore.proxies.find((p) => p.id === id);
  if (!node) return { ok: false, error: '代理节点不存在' };
  return {
    ok: true,
    node: {
      id: node.id,
      name: node.name,
      type: node.type,
      server: node.server,
      port: node.port,
      sourceFormat: node.sourceFormat || 'unknown',
      subscriptionId: node.subscriptionId ?? null,
      config: node.config || {},
    },
  };
});

app.api('/api/proxies/update', async (body = {}) => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const id = String(body.id || '').trim();
  const res = updateProxyNode(state.proxyStore, id, {
    name: body.name,
    type: body.type,
    server: body.server,
    port: body.port,
    fields: body.fields,
    rawConfig: body.rawConfig,
  });
  if (!res.ok) return { ok: false, error: res.error };

  const { core: syncRes, status: core } = await afterProxyMutation();
  let testResult = null;
  if (body.testAfterSave) {
    testResult = await testProxyNode(state.proxyStore, res.node.id, { checkIp: true, log });
    saveProxyStore(state.proxyStore);
    bumpRev();
  }

  pushEvent('proxy-update', {
    name: res.node.name,
    type: res.node.type,
    server: res.node.server,
    port: res.node.port,
  });
  return {
    ok: true,
    node: publicProxyNode(res.node, readProxyRuntime()),
    connChanged: res.connChanged,
    core,
    coreSyncError: syncRes?.ok === false ? (syncRes.error || null) : null,
    testResult,
    state: await buildStatePayload({ slim: true }),
  };
});

app.api('/api/proxies/test', async (body = {}) => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const id = body.id ? String(body.id).trim() : null;

  if (id) {
    const checkIp = body.checkIp !== false;
    const res = await testProxyNode(state.proxyStore, id, { checkIp, log });
    saveProxyStore(state.proxyStore);
    bumpRev();
    return { ok: res.ok, ...res, state: await buildStatePayload({ slim: true }) };
  }

  const nodes = [...state.proxyStore.proxies];
  if (!nodes.length) return { ok: false, error: '暂无可测试节点' };

  const checkIp = Boolean(body.checkIp);
  let cursor = 0;
  const results = [];
  async function worker() {
    while (cursor < nodes.length) {
      const n = nodes[cursor++];
      const r = await testProxyNode(state.proxyStore, n.id, { checkIp, log });
      results.push(r);
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, nodes.length) }, worker));
  saveProxyStore(state.proxyStore);
  bumpRev();
  return { ok: true, results, state: await buildStatePayload({ slim: true }) };
});

app.api('/api/account/proxy', async (body = {}) => {
  if (!state.proxyStore) state.proxyStore = loadProxyStore();
  const key = String(body.id || body.email || '').toLowerCase();
  const acct = state.pool.accounts.find((a) => a.id === key || a.email.toLowerCase() === key);
  if (!acct) return { ok: false, error: 'account not found' };

  const mode = ['inherit', 'direct', 'node'].includes(body.proxyMode) ? body.proxyMode : 'inherit';
  const proxyId = body.proxyId ? String(body.proxyId).trim() : null;

  if (mode === 'node') {
    const node = state.proxyStore.proxies.find((p) => p.id === proxyId);
    if (!node) return { ok: false, error: '代理节点不存在' };
    state.proxyStore.accountProxies[acct.id] = { mode: 'node', proxyId: node.id };
  } else if (mode === 'direct') {
    state.proxyStore.accountProxies[acct.id] = { mode: 'direct', proxyId: null };
  } else {
    delete state.proxyStore.accountProxies[acct.id];
  }

  const { status: core } = await afterProxyMutation();
  const label = mode === 'node'
    ? (state.proxyStore.proxies.find((p) => p.id === proxyId)?.name || proxyId)
    : (mode === 'direct' ? '直连' : '跟随全局');
  pushEvent('account-proxy', { email: acct.email, proxy: label });
  return {
    ok: true,
    accountId: acct.id,
    proxyMode: mode,
    proxyId: mode === 'node' ? proxyId : null,
    core,
    state: await buildStatePayload({ slim: true }),
  };
});

/** Hook endpoint for PreInvocation + Stop. */
app.api('/api/hook', async (body = {}) => {
  const event = String(body.event || '');
  const errorText = String(body.error || '');
  const isQuotaError = /RESOURCE_EXHAUSTED|quota|429|rate.?limit|capacity|exhaust/i.test(errorText);

  if (event === 'PreInvocation') {
    const r = await maybeAutoSwitch('pre-invocation', {
      cascadeId: body.conversationId || null,
      resumeMessage: body.lastUserInput || null,
    });
    if (r.action === 'switched') {
      const switchedEmail = r.email ?? r.result?.email ?? 'unknown';
      const resumed = r.result?.resume?.ok;
      return {
        injectSteps: [{
          systemMessage: {
            systemMessage: `Account pool switched to ${switchedEmail} before this call.`
              + (resumed ? ' The interrupted turn was resumed automatically; continue from there.' : ' Continue the task.'),
            metadata: {
              user_markdown: `已切换到 **${switchedEmail}**（额度 ${r.candidate?.pct ?? '?'}%）`
                + (resumed ? '，已自动续跑当前任务' : ''),
            },
          },
        }],
      };
    }
    return {};
  }

  if (event === 'Stop') {
    if (!isQuotaError) return {};

    const convId = body.conversationId ? String(body.conversationId) : null;
    const [active, relaySnap] = await Promise.all([currentActive(), fetchRelaySnapshot()]);
    const convAcctId = (convId && state.pool.conversationBindings?.[convId])
      || (convId && relaySnap?.activeConversations?.find((c) => c.key === convId)?.accountId)
      || active.id
      || null;
    const convAcct = convAcctId ? state.pool.accounts.find((a) => a.id === convAcctId) : null;

    let convPct = convAcct?.quota?.headroomPct ?? null;
    if (active.source !== 'relay' && convAcct?.email) {
      const live = await liveQuota({ force: true });
      if (live?.email && live.email.toLowerCase() === convAcct.email.toLowerCase()) {
        const lp = live.headroom?.headroomPct ?? null;
        if (lp !== null && lp !== undefined) convPct = lp;
      }
    }
    const threshold = state.pool.settings.thresholdPct ?? 8;

    if (convPct !== null && convPct > Math.max(threshold, 15)) {
      pushEvent('stop-hook-skip', {
        reason: `error looked like quota but headroom is ${convPct}% (${convAcct?.email ?? 'active'})`,
        error: errorText.slice(0, 120),
      });
      return {};
    }

    const r = await maybeAutoSwitch('stop-hook', {
      cascadeId: body.conversationId || null,
      resumeMessage: body.lastUserInput || null,
    });
    if (r.action === 'switched') {
      const switchedEmail = r.email ?? r.result?.email ?? 'unknown';
      if (r.mode === 'hot') {
        return {
          decision: 'continue',
          reason: `Quota was exhausted; the pool hot-switched to ${switchedEmail} (${r.candidate?.pct ?? '?'}% headroom) without interrupting the session. Retry the failed step.`,
        };
      }
      const resumed = r.result?.resume?.ok;
      return {
        decision: 'continue',
        reason: `Quota exhausted on the previous account. Switched to ${switchedEmail} (${r.candidate?.pct ?? '?'}% headroom).`
          + (resumed ? ' The interrupted turn was resumed; continue the task from where it stopped.' : ' Continue the task from where it stopped.'),
      };
    }
    if (r.action === 'none') {
      pushEvent('stop-hook-noop', { why: r.why });
    }
    return {};
  }

  return {};
  });
}

// ------------------------------------------------------------------ relay glue

function readTailUtf8(filePath, maxBytes = 256 * 1024) {
  const st = statSync(filePath);
  const readFrom = Math.max(0, st.size - maxBytes);
  const fd = openSync(filePath, 'r');
  try {
    const len = st.size - readFrom;
    const buf = Buffer.allocUnsafe(len);
    readSync(fd, buf, 0, len, readFrom);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function isRelayActive() {
  try {
    const want = String(state.relay?.port ?? process.env.ANTIGRAVITY_POOL_RELAY_PORT ?? 18090);
    const matchesRelayUrl = (url) => url.includes(`:${want}`) || url.includes('127.0.0.1') || url.includes('localhost');

    if (process.env.CLOUD_CODE_URL && matchesRelayUrl(process.env.CLOUD_CODE_URL)) {
      return true;
    }

    if (process.platform === 'win32') {
      const logPath = join(
        process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'),
        'Antigravity', 'logs', 'language_server.log'
      );
      if (!existsSync(logPath)) return false;
      const text = readTailUtf8(logPath);
      const m = text.match(/Overriding CloudCodeServerURL via CLOUD_CODE_URL environment variable:\s*"([^"]+)"/);
      return Boolean(m && matchesRelayUrl(m[1]));
    }

    const hubLogDir = join(homedir(), '.antigravity-hub-server', 'data');
    if (existsSync(hubLogDir)) {
      const files = readdirSync(hubLogDir)
        .filter((f) => /^ls.*\.log$/i.test(f))
        .map((f) => ({ f, p: join(hubLogDir, f), m: statSync(join(hubLogDir, f)).mtimeMs }))
        .sort((a, b) => b.m - a.m);
      for (const item of files.slice(0, 3)) {
        const text = readTailUtf8(item.p);
        const m = text.match(/Overriding CloudCodeServerURL via CLOUD_CODE_URL environment variable:\s*"([^"]+)"/);
        if (m && matchesRelayUrl(m[1])) return true;
      }
    }

    // Also inspect live language_server /proc/<pid>/environ if readable
    const daemonDir = join(homedir(), '.gemini', 'antigravity', 'daemon');
    if (existsSync(daemonDir)) {
      for (const f of readdirSync(daemonDir)) {
        if (!/^ls_.*\.json$/.test(f)) continue;
        try {
          const d = JSON.parse(readFileSync(join(daemonDir, f), 'utf8'));
          if (!d?.pid) continue;
          const envRaw = readFileSync(`/proc/${d.pid}/environ`, 'utf8');
          for (const kv of envRaw.split('\0')) {
            if (kv.startsWith('CLOUD_CODE_URL=') && matchesRelayUrl(kv.slice('CLOUD_CODE_URL='.length))) {
              return true;
            }
          }
        } catch { /* process may be exited or unreadable */ }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function writeRelayMarker(info) {
  try {
    writeFileSync(join(DATA_DIR, 'relay.json'), JSON.stringify({
      url: info.url,
      host: info.host,
      port: info.port,
      appProxyPort: info.appProxyPort ?? null,
      appProxyUrl: info.appProxyUrl ?? null,
      buildId: info.buildId ?? RELAY_BUILD_ID,
      upstream: info.upstream,
      writtenAt: new Date().toISOString(),
      note: 'Set CLOUD_CODE_URL to this URL before launching Antigravity to enable hot switching.',
    }, null, 2), 'utf8');
  } catch (e) {
    log(`relay.json write failed: ${e.message}`);
  }
}

async function relayBindTo(conversationId, accountId) {
  if (state.relay?.remote && state.relay?.url) {
    return remoteBindConversation(state.relay.url, conversationId, accountId);
  }
  if (relayStatus().listening) {
    return relayBindConversation(conversationId, accountId);
  }
  return { ok: true, localOnly: true };
}

async function relayRouteTo(accountId) {
  if (state.relay?.remote) {
    return remoteSetActive(state.relay.url, accountId);
  }
  if (relayStatus().listening) {
    return relaySetActive(accountId);
  }
  return { ok: false, error: 'relay not running' };
}

async function relaySyncIfRemote({ unbanIds = [] } = {}) {
  if (!state.relay?.remote) return;
  try {
    await remoteSyncPool(state.relay.url, state.pool, {
      port: state.sidecarPort ?? null,
      token: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || null,
    }, {
      unbanIds,
      proxyStore: state.proxyStore,
      proxyRuntime: readProxyRuntime(),
    });
  } catch { /* the next request retries */ }
}

function buildRelayStatus() {
  const local = relayStatus();
  const relay = state.relay || {};
  const remote = Boolean(relay.remote);
  const remoteHealth = remote ? state.relayHealthCache.data : null;
  const src = remote ? remoteHealth : local;

  return {
    listening: remote ? Boolean(relay.url) : local.listening,
    remote,
    port: remote ? (relay.port ?? null) : (local.port ?? null),
    url: relay.url ?? (local.port ? `http://127.0.0.1:${local.port}` : null),
    buildId: src?.buildId ?? relay.buildId ?? null,
    appProxyPort: src?.appProxyPort ?? relay.appProxyPort ?? null,
    appProxyUrl: src?.appProxyUrl ?? relay.appProxyUrl ?? null,
    appProxy: src?.appProxy ?? null,
    upstream: relay.upstream ?? local.upstream ?? null,
    activeEmail: src?.activeEmail ?? src?.active ?? null,
    multiConversationMode: src?.multiConversationMode ?? state.pool?.settings?.multiConversationMode ?? 'isolate',
    bindings: src?.bindings ?? state.pool?.conversationBindings ?? {},
    inFlightByAccount: src?.inFlightByAccount ?? {},
    activeConversations: src?.activeConversations ?? [],
    stats: src?.stats ?? local.stats ?? null,
    active: Boolean(relay.active),
    mode: relay.active ? 'hot' : 'restart',
    error: relay.error ?? null,
    downSince: relay.downSince ?? null,
    degraded: Boolean(relay.downSince),
  };
}

function cleanDaemonEnv(opts = {}) {
  return cleanChildEnv(opts);
}

async function replaceStaleRelayDaemon(wantedUrl, port, existingHealth) {
  log(`detected stale relay daemon (running=${existingHealth?.buildId ?? 'legacy'}, current=${RELAY_BUILD_ID}); replacing...`);
  try {
    await fetch(`${wantedUrl}/__pool/shutdown`, {
      method: 'POST',
      signal: AbortSignal.timeout(1500),
    });
  } catch { /* legacy daemon lacks /__pool/shutdown */ }

  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (!(await connectRemoteRelay(wantedUrl))) break;
  }

  if (await connectRemoteRelay(wantedUrl)) {
    let pid = Number(existingHealth?.pid || 0);
    if (!pid) {
      try {
        const j = JSON.parse(readFileSync(join(DATA_DIR, 'relay.json'), 'utf8'));
        pid = Number(j?.pid || 0);
      } catch { /* ignore */ }
    }
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try { process.kill(pid); } catch { /* ignore */ }
    }
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (!(await connectRemoteRelay(wantedUrl))) break;
    }
  }

  try {
    const daemonPath = join(dirname(fileURLToPath(import.meta.url)), 'relay-daemon.mjs');
    const standaloneNode = resolveStandaloneNodeExe();
    const nodeExe = standaloneNode || process.execPath;
    const child = spawn(nodeExe, [daemonPath, '--port', String(port)], {
      detached: true,
      env: cleanDaemonEnv({ keepElectronRunAsNode: !standaloneNode && Boolean(process.versions?.electron) }),
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    log(`spawned fresh relay daemon (pid ${child.pid}) on port ${port}`);
  } catch (e) {
    log(`failed to spawn fresh relay daemon: ${e.message}`);
    return null;
  }

  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 400));
    const h = await connectRemoteRelay(wantedUrl);
    if (h) return h;
  }
  return null;
}

async function ensureRelayAlive() {
  const url = state.relay?.url;
  if (!url) return { ok: false, error: 'relay never started' };

  const ping = await connectRemoteRelay(url);
  if (ping) {
    if (!state.relay.remote) state.relay.remote = true;
    state.relay.downSince = null;
    return { ok: true, recovered: false };
  }

  if (!state.relay.downSince) {
    state.relay.downSince = new Date().toISOString();
    log(`relay unreachable at ${url}; attempting restart`);
    pushEvent('relay-down', { url });
  }

  try {
    const daemonPath = join(dirname(fileURLToPath(import.meta.url)), 'relay-daemon.mjs');
    const standaloneNode = resolveStandaloneNodeExe();
    const nodeExe = standaloneNode || process.execPath;
    const port = Number(new URL(url).port) || 18090;
    const child = spawn(nodeExe, [daemonPath, '--port', String(port)], {
      detached: true,
      env: cleanDaemonEnv({ keepElectronRunAsNode: !standaloneNode && Boolean(process.versions?.electron) }),
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    log(`spawned relay daemon (pid ${child.pid}) on port ${port}`);
  } catch (e) {
    log(`failed to spawn relay daemon: ${e.message}`);
    return { ok: false, error: e.message };
  }

  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 700));
    const again = await connectRemoteRelay(url);
    if (again) {
      state.relay.downSince = null;
      state.relay.remote = true;
      state.relay.buildId = again.buildId ?? state.relay.buildId ?? null;
      state.relay.appProxyPort = again.appProxyPort ?? state.relay.appProxyPort ?? null;
      state.relay.appProxyUrl = again.appProxyUrl ?? state.relay.appProxyUrl ?? null;
      relaySyncIfRemote().catch(() => {});
      log(`relay recovered at ${url}`);
      pushEvent('relay-recovered', { url });
      return { ok: true, recovered: true };
    }
  }
  return { ok: false, error: 'relay did not come back' };
}

// ------------------------------------------------------------------- boot

/** Populate missing tokenMeta on legacy pool records so health needs zero DPAPI. */
async function backfillTokenMeta() {
  const missing = state.pool.accounts.filter((a) => a.tokenCipher && !a.tokenMeta);
  if (!missing.length) return;
  const { decodeTokenAsync } = await import('./lib/pool.mjs');
  let changed = false;
  for (const a of missing) {
    const tok = await decodeTokenAsync(a);
    if (tok) {
      a.tokenMeta = extractTokenMeta(tok);
      changed = true;
    }
  }
  if (changed) savePool(state.pool);
}

async function boot() {
  mkdirSync(DATA_DIR, { recursive: true });
  state.pool = loadPool();
  state.history = loadHistory();
  state.proxyStore = loadProxyStore();
  reloadTokenUsageIfChanged();
  pruneProxyStore(state.proxyStore, state.pool.accounts.map((a) => a.id));
  log(`loaded pool: ${state.pool.accounts.length} accounts, activeId=${state.pool.activeId}, proxies=${state.proxyStore.proxies.length}`);

  if (state.proxyStore.proxies.length > 0) {
    syncProxyCore(state.proxyStore, { log })
      .then(async () => {
        state.proxyCoreCache = { data: await getProxyCoreStatus(state.proxyStore), at: Date.now() };
        bumpRev();
        relaySyncIfRemote().catch(() => {});
      })
      .catch((e) => log(`proxy core auto-start skipped: ${e?.message || e}`));
  }

  // Warm DPAPI cache in a single PowerShell call, then backfill plaintext tokenMeta.
  const warm = await warmTokenCache(state.pool.accounts);
  log(`dpapi cache warmed: ${warm.warmed}/${warm.total} in ${warm.ms}ms`);
  await backfillTokenMeta().catch(() => {});

  try {
    const active = await currentActive();
    log(`active account: ${active.email ?? 'unknown'} (source ${active.source ?? 'n/a'})`);
  } catch (e) {
    log(`active detect failed: ${e.message}`);
  }

  startPollLoop();
  setTimeout(() => { poll().catch(() => {}); }, 1000);
  const autoPatchTimer = setTimeout(() => { maybeAutoRepatchAfterUpdate().catch(() => {}); }, 5000);
  autoPatchTimer.unref?.();

  const relayPort = Number(process.env.ANTIGRAVITY_POOL_RELAY_PORT || 18090);
  const wantedUrl = `http://127.0.0.1:${relayPort}`;
  let existing = await connectRemoteRelay(wantedUrl);

  if (existing && existing.buildId !== RELAY_BUILD_ID) {
    const replaced = await replaceStaleRelayDaemon(wantedUrl, relayPort, existing);
    if (replaced) existing = replaced;
    else existing = await connectRemoteRelay(wantedUrl);
  }

  if (existing) {
    state.relay = {
      url: wantedUrl,
      host: '127.0.0.1',
      port: relayPort,
      buildId: existing.buildId ?? null,
      appProxyPort: existing.appProxyPort ?? null,
      appProxyUrl: existing.appProxyUrl ?? null,
      upstream: 'https://daily-cloudcode-pa.googleapis.com',
      remote: true,
      active: isRelayActive(),
    };
    state.relayHealthCache = { data: existing, at: Date.now() };
    await remoteSyncPool(wantedUrl, state.pool, null, {
      proxyStore: state.proxyStore,
      proxyRuntime: readProxyRuntime(),
    });
    log(`adopted standalone relay on ${wantedUrl} (build=${existing.buildId ?? 'legacy'}, appProxy=${existing.appProxyUrl ?? 'none'}, antigravity using it: ${state.relay.active})`);
  } else {
    const candidates = [relayPort, relayPort + 1, relayPort + 2, relayPort + 3];
    let started = null;
    let lastErr = null;
    for (const p of candidates) {
      try {
        started = await startRelay({ port: p, pool: state.pool });
        break;
      } catch (e) {
        lastErr = e;
        if (!/EADDRINUSE/.test(String(e?.message || e))) break;
        log(`relay port ${p} busy, trying next`);
      }
    }
    if (started) {
      state.relay = { ...started, active: isRelayActive() };
      savePool(state.pool);
      writeRelayMarker(started);
      log(`relay started in-process on ${started.url} (antigravity using it: ${state.relay.active})`);
    } else {
      state.relay = { error: String(lastErr?.message || lastErr), active: false };
      log(`relay failed to start: ${lastErr?.message || lastErr}`);
    }
  }

  const app = new SidecarApp();
  registerRoutes(app);
  const server = await app.run();
  const addr = server.address();
  state.sidecarPort = addr.port;
  log(`sidecar listening on 127.0.0.1:${addr.port}`);

  relaySyncIfRemote().catch(() => {});

  try {
    const runtime = {
      pid: process.pid,
      port: addr.port,
      token: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || null,
      startedAt: state.startedAt,
    };
    writeFileSync(join(DATA_DIR, 'runtime.json'), JSON.stringify(runtime, null, 2), 'utf8');
    log('runtime.json written');
  } catch (e) {
    log(`runtime.json write failed: ${e.message}`);
  }

  process.on('SIGTERM', () => { log('SIGTERM'); process.exit(0); });
  process.on('SIGINT', () => { log('SIGINT'); process.exit(0); });
  process.on('uncaughtException', (e) => log(`uncaught: ${e?.stack || e}`));
  process.on('unhandledRejection', (e) => log(`unhandled: ${e?.stack || e}`));
}

const isEntrypoint = process.argv[1] && /main\.mjs$/.test(process.argv[1]);
if (isEntrypoint) {
  boot().catch((e) => {
    log(`boot failed: ${e?.stack || e}`);
    process.exit(1);
  });
}

export { state as _state, bumpRev as _bumpRev };
