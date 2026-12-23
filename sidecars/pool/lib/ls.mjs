/**
 * Language server discovery + Connect RPC client.
 *
 * Verified against Antigravity 2.0 hub 2.34.0 on Windows:
 *   - endpoint descriptors live at ~/.gemini/antigravity/daemon/hub_<httpPort>.json
 *   - /healthz answers {"instanceId":...,"status":"ok"} over plain HTTP
 *   - the HTTPS port does not accept ordinary fetch() on this build
 *   - RPC path is /exa.language_server_pb.LanguageServerService/<Method>
 *   - auth is the x-codeium-csrf-token header
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DAEMON_DIR = join(homedir(), '.gemini', 'antigravity', 'daemon');
const HEALTH_TIMEOUT_MS = 2500;
const RPC_TIMEOUT_MS = 15000;

/** Cached live endpoint. */
let cached = null;
let cachedAt = 0;
const ENDPOINT_TTL_MS = 30000;

function mask(s) {
  if (typeof s !== 'string' || s.length < 12) return '<masked>';
  return s.slice(0, 4) + '...' + s.slice(-4);
}

/** Every hub_*.json / ls_*.json descriptor present on disk, newest first. */
export function listEndpointFiles() {
  if (!existsSync(DAEMON_DIR)) return [];
  const out = [];
  for (const f of readdirSync(DAEMON_DIR)) {
    if (!/^(hub_\d+|ls_[a-zA-Z0-9_-]+)\.json$/.test(f)) continue;
    const p = join(DAEMON_DIR, f);
    try {
      const st = statSync(p);
      const data = JSON.parse(readFileSync(p, 'utf8'));
      if (!data.httpPort) continue;
      out.push({ file: f, mtime: st.mtimeMs, ...data });
    } catch {
      /* skip unreadable descriptor */
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

export function envEndpoint(env = process.env) {
  const rawAddr = env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN;
  if (!rawAddr || !csrfToken) return null;
  let host = '127.0.0.1';
  let httpPort = null;
  const trimmed = rawAddr.trim().replace(/^https?:\/\//i, '');
  if (/^\d+$/.test(trimmed)) {
    httpPort = Number(trimmed);
  } else {
    const idx = trimmed.lastIndexOf(':');
    if (idx > 0) {
      host = trimmed.slice(0, idx) || '127.0.0.1';
      httpPort = Number(trimmed.slice(idx + 1));
    }
  }
  if (!Number.isFinite(httpPort) || httpPort <= 0) return null;
  const lsVersion = typeof env.ANTIGRAVITY_LS_VERSION === 'string' && env.ANTIGRAVITY_LS_VERSION.trim()
    ? env.ANTIGRAVITY_LS_VERSION.trim().replace(/^hub-/, '')
    : undefined;
  return { file: 'env:ANTIGRAVITY_LS_ADDRESS', host, httpPort, csrfToken, ...(lsVersion ? { lsVersion } : {}) };
}

export function buildEndpointCandidates({
  fromEnv = envEndpoint(),
  descriptors = listEndpointFiles(),
} = {}) {
  const candidates = [];
  const seenFiles = new Set();
  const list = Array.isArray(descriptors) ? descriptors : [];

  // Antigravity 2.40.0 enables scoped sidecar CSRF tokens in env (`principal="sidecar"`),
  // whereas hub_<port>.json holds the full admin token + lsVersion for that same port.
  if (fromEnv) {
    const matched = list.find((d) => Number(d?.httpPort) === Number(fromEnv.httpPort) && d?.csrfToken);
    if (matched) {
      seenFiles.add(matched.file);
      candidates.push({
        ...matched,
        file: `${matched.file} (matched env)`,
        host: matched.host || fromEnv.host,
        lsVersion: matched.lsVersion || fromEnv.lsVersion,
      });
    }
    candidates.push(fromEnv);
  }
  for (const d of list.slice(0, 8)) {
    if (d?.file && seenFiles.has(d.file)) continue;
    candidates.push(d);
  }
  return candidates;
}

async function timedFetch(url, opts, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Returns true when /healthz reports status ok. */
export async function checkHealth(port, ms = HEALTH_TIMEOUT_MS, host = '127.0.0.1') {
  try {
    const res = await timedFetch(`http://${host}:${port}/healthz`, {}, ms);
    if (!res.ok) return false;
    const text = (await res.text()).trim();
    try {
      const parsed = JSON.parse(text);
      return parsed.status === 'ok';
    } catch {
      return /^ok/i.test(text);
    }
  } catch {
    return false;
  }
}

/** POST one Connect RPC. Always resolves; never throws. */
export async function rpc(ep, method, body = {}, timeoutMs = RPC_TIMEOUT_MS) {
  const host = ep.host || '127.0.0.1';
  const url = `http://${host}:${ep.httpPort}/exa.language_server_pb.LanguageServerService/${method}`;
  try {
    const res = await timedFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': ep.csrfToken || '',
      },
      body: JSON.stringify(body),
    }, timeoutMs);
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text.slice(0, 4000);
    }
    return { ok: res.ok, status: res.status, data, error: res.ok ? null : String(text).slice(0, 600) };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: String(e?.message || e) };
  }
}

/**
 * Find a live endpoint: env-injected sidecar endpoint first, then newest
 * descriptor whose /healthz says ok and that answers a cheap read RPC.
 *
 * Uses GetUserStatus rather than GetAuthStatus: on this build GetAuthStatus
 * blocks on an upstream token check and times out whenever the network is
 * degraded, which would make a healthy local server look dead.
 */
export async function getLiveEndpoint({ force = false } = {}) {
  const now = Date.now();
  if (!force && cached && now - cachedAt < ENDPOINT_TTL_MS) return cached;

  const candidates = buildEndpointCandidates();

  for (const ep of candidates) {
    if (!(await checkHealth(ep.httpPort, HEALTH_TIMEOUT_MS, ep.host || '127.0.0.1'))) continue;
    const probe = await rpc(ep, 'GetUserStatus', {}, 6000);
    if (!probe.ok) continue;
    cached = { ...ep, csrfMasked: mask(ep.csrfToken) };
    cachedAt = now;
    return cached;
  }
  cached = null;
  return null;
}

export function invalidateEndpoint() {
  cached = null;
  cachedAt = 0;
}

// ---------------------------------------------------------- typed helpers

/** Current account email + plan + credit counters, or null. */
export async function getUserStatus(ep = null) {
  const e = ep || (await getLiveEndpoint());
  if (!e) return { ok: false, error: 'no live language server' };
  const r = await rpc(e, 'GetUserStatus', {});
  if (!r.ok) return { ok: false, error: r.error, status: r.status };
  const us = r.data?.userStatus ?? {};
  return {
    ok: true,
    email: us.email ?? null,
    name: us.name ?? null,
    disableTelemetry: us.disableTelemetry ?? null,
    plan: us.planStatus?.planInfo ?? null,
    availablePromptCredits: us.planStatus?.availablePromptCredits ?? null,
    availableFlowCredits: us.planStatus?.availableFlowCredits ?? null,
    raw: r.data,
  };
}

/** Quota buckets for the LOGGED-IN account. */
export async function getQuotaSummary(ep = null) {
  const e = ep || (await getLiveEndpoint());
  if (!e) return { ok: false, error: 'no live language server' };
  const r = await rpc(e, 'RetrieveUserQuotaSummary', {});
  if (!r.ok) return { ok: false, error: r.error, status: r.status };
  return { ok: true, buckets: parseBuckets(r.data), raw: r.data };
}

/** Per-model quota for the LOGGED-IN account (more conservative than groups). */
export async function getModelQuotas(ep = null) {
  const e = ep || (await getLiveEndpoint());
  if (!e) return { ok: false, error: 'no live language server' };
  const r = await rpc(e, 'GetCascadeModelConfigData', {});
  if (!r.ok) return { ok: false, error: r.error, status: r.status };
  const models = [];
  for (const m of r.data?.clientModelConfigs ?? []) {
    if (!m.quotaInfo) continue;
    models.push({
      modelId: m.modelId ?? m.modelOrAlias?.model ?? null,
      label: m.label ?? null,
      remainingFraction: m.quotaInfo.remainingFraction ?? null,
      pct: m.quotaInfo.remainingFraction === undefined
        ? null
        : Math.round(m.quotaInfo.remainingFraction * 100),
      resetTime: m.quotaInfo.resetTime ?? null,
    });
  }
  return { ok: true, models, raw: r.data };
}

/** Flatten RetrieveUserQuotaSummary into a bucket list. */
export function parseBuckets(data) {
  const resp = data?.response ?? data;
  const groups = resp?.groups;
  if (!Array.isArray(groups)) return [];
  const out = [];
  for (const g of groups) {
    for (const b of g.buckets ?? []) {
      out.push({
        group: g.displayName ?? null,
        bucketId: b.bucketId ?? null,
        displayName: b.displayName ?? null,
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

/**
 * Pick the Gemini pool's binding constraint.
 *
 * Scope is deliberately narrow: only the two Gemini buckets count.
 *   gemini-5h      — rolling 5-hour window
 *   gemini-weekly  — weekly window
 *
 * Whichever is lower decides. The 3p buckets (Claude / GPT) are ignored
 * entirely — they are a separate pool and must not influence switching.
 *
 * `models` is accepted for signature compatibility but no longer participates:
 * per-model quota is a sub-allocation of these same buckets, and mixing it in
 * made the number move for reasons unrelated to the account's real capacity.
 */
export function geminiHeadroom(buckets = [], models = []) {
  const pick = (id) => {
    const b = buckets.find((x) => x.bucketId === id);
    return b && b.remainingFraction !== null && b.remainingFraction !== undefined
      ? b.remainingFraction
      : null;
  };
  const five = pick('gemini-5h');
  const week = pick('gemini-weekly');
  const modelMin = pick('gemini-model-min');

  const candidates = [five, week].filter((v) => v !== null);
  let headroom = candidates.length ? Math.min(...candidates) : null;
  let binding = headroom === null ? null
    : (five !== null && week !== null)
      ? (five <= week ? 'gemini-5h' : 'gemini-weekly')
      : (five !== null ? 'gemini-5h' : 'gemini-weekly');

  if (headroom === null) {
    let fallbackFrac = (modelMin !== null && modelMin !== undefined) ? Number(modelMin) : null;
    if (fallbackFrac === null || !Number.isFinite(fallbackFrac)) {
      const bucketFracs = (Array.isArray(buckets) ? buckets : [])
        .filter((b) => /^gemini-/i.test(String(b?.bucketId || ''))
          && b?.remainingFraction !== null
          && b?.remainingFraction !== undefined
          && Number.isFinite(Number(b.remainingFraction)))
        .map((b) => Number(b.remainingFraction));
      if (bucketFracs.length > 0) fallbackFrac = Math.min(...bucketFracs);
    }
    if (fallbackFrac === null || !Number.isFinite(fallbackFrac)) {
      const modelFracs = (Array.isArray(models) ? models : [])
        .filter((m) => /^gemini-/i.test(String(m?.modelId || ''))
          && m?.remainingFraction !== null
          && m?.remainingFraction !== undefined
          && Number.isFinite(Number(m.remainingFraction)))
        .map((m) => Number(m.remainingFraction));
      if (modelFracs.length > 0) fallbackFrac = Math.min(...modelFracs);
    }
    if (fallbackFrac !== null && Number.isFinite(fallbackFrac)) {
      headroom = fallbackFrac;
      binding = 'model-fallback';
    }
  }

  return {
    fiveHour: five,
    weekly: week,
    headroom,
    headroomPct: headroom === null ? null : Math.round(headroom * 100),
    binding,
    // Both buckets must be known for the decision to be trusted; a single
    // known bucket can still bind, but the caller may want to surface it.
    complete: five !== null && week !== null,
  };
}

/** RegisterGdmUser — asks the server to re-read identity into memory. */
export async function registerGdmUser(ep = null) {
  const e = ep || (await getLiveEndpoint());
  if (!e) return { ok: false, error: 'no live language server' };
  return rpc(e, 'RegisterGdmUser', {}, 10000);
}

/** Restart the language server in place (Electron window stays open). */
export async function restartLanguageServer(ep = null) {
  const e = ep || (await getLiveEndpoint());
  if (!e) return { ok: false, error: 'no live language server' };
  return rpc(e, 'Restart', {}, 10000);
}

export const _internals = { DAEMON_DIR, mask, envEndpoint, buildEndpointCandidates };
