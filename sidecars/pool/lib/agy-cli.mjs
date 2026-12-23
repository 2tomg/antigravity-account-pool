/**
 * Helper for inspecting and invoking the unmodified official Antigravity CLI (`agy`).
 *
 * Strictly complies with https://antigravity.google/terms/ Section 6:
 *   - Never extracts or swaps OAuth tokens
 *   - Never sets CLOUD_CODE_URL
 *   - Routes outbound traffic only through local network proxy (:24088) when healthy
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

import { DATA_DIR } from './pool.mjs';

const execFileAsync = promisify(execFile);

export const OFFICIAL_CLI_INSTALL_URL = 'https://antigravity.google/product/antigravity-cli/';
export const DEFAULT_APP_PROXY_PORT = Number(process.env.ANTIGRAVITY_POOL_APP_PROXY_PORT || '24088');

export const FALLBACK_AGY_MODELS = [
  { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
  { id: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
  { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
  { id: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { id: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { id: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
  { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
  { id: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
  { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  { id: 'gemini-pro-orchestrator-argon', name: 'Orchestrator (Argon)' },
  { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
  { id: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
  { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
  { id: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
  { id: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
  { id: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
];

export function findAgyCli() {
  const candidates = [];
  if (process.env.ANTIGRAVITY_CLI_PATH) {
    candidates.push(process.env.ANTIGRAVITY_CLI_PATH);
  }
  const home = homedir();
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    candidates.push(
      join(localApp, 'agy', 'bin', 'agy.exe'),
      join(localApp, 'Programs', 'agy', 'agy.exe'),
      join(home, '.local', 'bin', 'agy.exe'),
      join(home, '.antigravity', 'bin', 'agy.exe'),
    );
  } else {
    candidates.push(
      '/usr/local/bin/agy',
      '/opt/homebrew/bin/agy',
      join(home, '.local', 'bin', 'agy'),
      join(home, '.agy', 'bin', 'agy'),
    );
  }

  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }

  try {
    const finder = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(finder, ['agy'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim();
      if (p && existsSync(p)) return p;
    }
  } catch { /* not on PATH */ }

  return null;
}

export function readRecordedAppProxyUrl(dataDir = DATA_DIR) {
  try {
    const p = join(dataDir || DATA_DIR, 'relay.json');
    if (!existsSync(p)) return null;
    const j = JSON.parse(readFileSync(p, 'utf8'));
    if (j?.appProxyUrl && /^https?:\/\//.test(String(j.appProxyUrl))) {
      return String(j.appProxyUrl);
    }
  } catch { /* ignore */ }
  return null;
}

export async function probeLocalAppProxy(port = DEFAULT_APP_PROXY_PORT, timeoutMs = 1200) {
  const portNum = Number(port || DEFAULT_APP_PROXY_PORT);
  const url = `http://127.0.0.1:${portNum}`;
  try {
    const r = await fetch(`${url}/__app_proxy/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return { url, port: portNum, healthy: false, proxyName: null };
    const data = await r.json().catch(() => null);
    return {
      url,
      port: portNum,
      healthy: Boolean(data?.ok),
      proxyName: data?.proxyName ?? null,
    };
  } catch {
    return { url, port: portNum, healthy: false, proxyName: null };
  }
}

export function buildAgyEnv({ proxyUrl = null, extraEnv = null } = {}) {
  const env = { ...process.env };
  delete env.CLOUD_CODE_URL;
  delete env.ELECTRON_RUN_AS_NODE;
  if (proxyUrl) {
    const p = String(proxyUrl).trim();
    env.HTTP_PROXY = p;
    env.HTTPS_PROXY = p;
    env.ALL_PROXY = p;
    env.http_proxy = p;
    env.https_proxy = p;
    env.all_proxy = p;
    env.NO_PROXY = '127.0.0.1,localhost,::1';
    env.no_proxy = '127.0.0.1,localhost,::1';
  }
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (k === 'CLOUD_CODE_URL' || k === 'ELECTRON_RUN_AS_NODE') continue;
      if (v === undefined || v === null) delete env[k];
      else env[k] = String(v);
    }
  }
  return env;
}

export function getAgyVersion(agyPath = findAgyCli()) {
  if (!agyPath) return null;
  try {
    const out = execFileSync(agyPath, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    });
    return String(out || '').trim() || null;
  } catch {
    return null;
  }
}

export function parseAgyModelsOutput(text) {
  const entries = [];
  const seen = new Set();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line) || /^[-=]+$/.test(line) || /^model\b/i.test(line)) {
      continue;
    }
    const m = line.match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i);
    if (!m) continue;
    const id = m[1].trim();
    const name = m[2].trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, name });
  }
  return entries;
}

export function listAgyModelsSync({
  agyPath = findAgyCli(),
  proxyUrl = undefined,
  timeoutMs = 15000,
} = {}) {
  const effectiveProxy = proxyUrl === undefined ? readRecordedAppProxyUrl() : proxyUrl;
  if (!agyPath) {
    return {
      ok: false,
      installed: false,
      source: 'fallback',
      entries: FALLBACK_AGY_MODELS,
      models: FALLBACK_AGY_MODELS.map((m) => m.id),
    };
  }
  try {
    const stdout = execFileSync(agyPath, ['models'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      env: buildAgyEnv({ proxyUrl: effectiveProxy }),
    });
    const parsed = parseAgyModelsOutput(stdout);
    if (parsed.length > 0) {
      return {
        ok: true,
        installed: true,
        source: 'cli',
        entries: parsed,
        models: parsed.map((m) => m.id),
      };
    }
  } catch { /* fall back gracefully */ }

  return {
    ok: true,
    installed: true,
    source: 'fallback',
    entries: FALLBACK_AGY_MODELS,
    models: FALLBACK_AGY_MODELS.map((m) => m.id),
  };
}

export async function listAgyModels({
  agyPath = findAgyCli(),
  proxyUrl = undefined,
  timeoutMs = 15000,
} = {}) {
  let effectiveProxy = proxyUrl;
  if (effectiveProxy === undefined) {
    const probed = await probeLocalAppProxy();
    effectiveProxy = probed.healthy ? probed.url : null;
  }
  if (!agyPath) {
    return {
      ok: false,
      installed: false,
      source: 'fallback',
      entries: FALLBACK_AGY_MODELS,
      models: FALLBACK_AGY_MODELS.map((m) => m.id),
    };
  }
  try {
    const { stdout } = await execFileAsync(agyPath, ['models'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      env: buildAgyEnv({ proxyUrl: effectiveProxy }),
    });
    const parsed = parseAgyModelsOutput(stdout);
    if (parsed.length > 0) {
      return {
        ok: true,
        installed: true,
        source: 'cli',
        entries: parsed,
        models: parsed.map((m) => m.id),
      };
    }
  } catch { /* fall back gracefully */ }

  return {
    ok: true,
    installed: true,
    source: 'fallback',
    entries: FALLBACK_AGY_MODELS,
    models: FALLBACK_AGY_MODELS.map((m) => m.id),
  };
}

export function parseAgyUsageOutput(text) {
  const items = [];
  const buckets = new Map();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const cols = rawLine.includes('\t')
      ? rawLine.split('\t').map((s) => s.trim())
      : rawLine.trim().split(/\s{2,}/).map((s) => s.trim());
    if (cols.length < 3) continue;
    const pctMatch = cols[2].match(/(\d+(?:\.\d+)?)%/);
    if (!pctMatch) continue;
    const group = cols[0];
    const windowLabel = cols[1];
    const remainingPct = Number(pctMatch[1]);
    const resetAt = cols[3] && cols[3].length > 0 ? cols[3] : null;
    items.push({ group, windowLabel, remainingPct, resetAt });

    let b = buckets.get(group);
    if (!b) {
      b = { group, weeklyPct: null, weeklyResetAt: null, fiveHourPct: null, fiveHourResetAt: null };
      buckets.set(group, b);
    }
    if (/weekly/i.test(windowLabel)) {
      b.weeklyPct = remainingPct;
      if (resetAt) b.weeklyResetAt = resetAt;
    } else if (/five\s*hour|5h/i.test(windowLabel)) {
      b.fiveHourPct = remainingPct;
      if (resetAt) b.fiveHourResetAt = resetAt;
    }
  }
  return {
    items,
    buckets: [...buckets.values()],
  };
}

export async function getAgyUsage({
  agyPath = findAgyCli(),
  proxyUrl = undefined,
  timeoutMs = 15000,
} = {}) {
  if (!agyPath) {
    return { ok: false, installed: false, error: 'agy CLI not installed', items: [], buckets: [] };
  }
  let effectiveProxy = proxyUrl;
  if (effectiveProxy === undefined) {
    const probed = await probeLocalAppProxy();
    effectiveProxy = probed.healthy ? probed.url : null;
  }
  try {
    const { stdout } = await execFileAsync(agyPath, ['usage'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      env: buildAgyEnv({ proxyUrl: effectiveProxy }),
    });
    const parsed = parseAgyUsageOutput(stdout);
    return {
      ok: true,
      installed: true,
      fetchedAt: new Date().toISOString(),
      raw: String(stdout || '').trim(),
      ...parsed,
    };
  } catch (err) {
    const errText = String(err?.stderr || err?.message || err || '').trim();
    return {
      ok: false,
      installed: true,
      error: errText || 'agy usage failed',
      needsLogin: /please sign in/i.test(errText),
      items: [],
      buckets: [],
    };
  }
}

export async function getAgyCliInfo({ checkProxy = true } = {}) {
  const path = findAgyCli();
  const version = path ? getAgyVersion(path) : null;
  const proxy = checkProxy ? await probeLocalAppProxy() : null;
  return {
    installed: Boolean(path),
    path,
    version,
    acpCommand: 'agy acp',
    installUrl: OFFICIAL_CLI_INSTALL_URL,
    proxy,
  };
}
