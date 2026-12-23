/**
 * Unified multi-source account importer & sanitized exporter.
 *
 * All external account stores are strictly READ-ONLY:
 *   - antigravity-live : Windows Credential Manager (`gemini:antigravity-unified` / `gemini:antigravity`)
 *   - sub2api          : SUB2API_DIR (optional env var)
 *   - antigravity-tools: %USERPROFILE%\.antigravity_tools
 *   - custom-dir       : user-supplied folder containing accounts/*.json or *.json
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { readCredential, DEFAULT_TARGET } from './cred.mjs';
import { emailFromToken, sanitizePoolSettings } from './pool.mjs';
import { publicAccountTokenUsage, summarizePoolTokenUsageByRange } from './token-usage.mjs';

export const DEFAULT_SUB2API_DIR = process.env.SUB2API_DIR || null;
export const DEFAULT_TOOLS_DIR = join(homedir(), '.antigravity_tools');

export const SOURCE_META = {
  'antigravity-live': {
    id: 'antigravity-live',
    label: '当前 Antigravity 登录凭据',
    description: process.platform === 'win32'
      ? '只读读取系统凭据库（gemini:antigravity-unified / gemini:antigravity）中当前已登录账号'
      : '只读读取本机 ~/.gemini/jetski-standalone-oauth-token 当前登录账号',
  },
  sub2api: {
    id: 'sub2api',
    label: 'Sub2api 本地账号库',
    description: DEFAULT_SUB2API_DIR ? `扫描 ${DEFAULT_SUB2API_DIR}\\accounts` : '未配置 SUB2API_DIR',
  },
  'antigravity-tools': {
    id: 'antigravity-tools',
    label: 'Antigravity Tools 账号库',
    description: '扫描 ~/.antigravity_tools/accounts',
  },
  'custom-dir': {
    id: 'custom-dir',
    label: '自定义目录',
    description: '扫描指定目录中的账号 JSON 文件',
  },
};

function normalizeTierTag(rawTier) {
  if (!rawTier) return null;
  const s = String(rawTier).toUpperCase();
  if (s.includes('ULTRA')) return 'ULTRA';
  if (s.includes('PRO')) return 'PRO';
  if (s.includes('FREE')) return 'FREE';
  return String(rawTier);
}

function parseExpirySeconds(expiryStr, fallbackTimestamp = null) {
  if (fallbackTimestamp && Number.isFinite(Number(fallbackTimestamp))) {
    return Number(fallbackTimestamp);
  }
  if (typeof expiryStr === 'string' && expiryStr.trim()) {
    const ms = Date.parse(expiryStr);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return null;
}

function scanJsonAccountDir(dir, sourceId) {
  if (!dir) {
    return {
      path: null,
      available: false,
      scanned: 0,
      records: [],
      skipped: [],
      errors: ['未配置目录路径'],
    };
  }
  const subAccounts = join(dir, 'accounts');
  const accDir = existsSync(subAccounts) ? subAccounts : dir;
  const out = {
    path: accDir,
    available: existsSync(accDir),
    scanned: 0,
    records: [],
    skipped: [],
    errors: [],
  };
  if (!out.available) {
    out.errors.push(`目录不存在: ${accDir}`);
    return out;
  }

  let files;
  try {
    files = readdirSync(accDir).filter((x) => x.endsWith('.json'));
  } catch (e) {
    out.available = false;
    out.errors.push(`无法读取目录: ${e.message}`);
    return out;
  }

  for (const f of files) {
    // Skip index files like accounts.json when scanning top-level directory
    if (f === 'accounts.json' || f === 'gui_config.json' || f === 'update_settings.json' || f === 'pool.json') {
      continue;
    }
    out.scanned++;
    let raw;
    try {
      raw = JSON.parse(readFileSync(join(accDir, f), 'utf8'));
    } catch (e) {
      out.errors.push(`${f}: ${e.message}`);
      continue;
    }
    const items = Array.isArray(raw) ? raw : (Array.isArray(raw?.accounts) ? raw.accounts : [raw]);
    for (const item of items) {
      const t = item?.token ?? item;
      const email = item?.email ?? t?.email ?? item?.id_token_email ?? emailFromToken(t);
      if (!email) {
        out.skipped.push({ file: f, reason: 'no email' });
        continue;
      }
      if (!t?.refresh_token) {
        out.skipped.push({ file: f, email, reason: 'no refresh_token' });
        continue;
      }
      const expTs = parseExpirySeconds(t.expiry, t.expiry_timestamp);
      out.records.push({
        source: sourceId,
        file: f,
        sourceId: item?.id ?? null,
        email: String(email).trim(),
        name: item?.name ?? null,
        tier: normalizeTierTag(item?.subscription_tier ?? item?.tier),
        token: {
          access_token: t.access_token ?? null,
          refresh_token: t.refresh_token,
          id_token: t.id_token ?? null,
          token_type: t.token_type ?? 'Bearer',
          expires_in: t.expires_in ?? 3599,
          expiry_timestamp: expTs,
          project_id: t.project_id ?? 'aicode-consumers',
          oauth_client_key: t.oauth_client_key ?? 'antigravity_enterprise',
          email: String(email).trim(),
          is_gcp_tos: Boolean(t.is_gcp_tos),
        },
      });
    }
  }
  return out;
}

function scanLiveCredential() {
  const out = {
    path: `Windows Credential Manager (${DEFAULT_TARGET})`,
    available: false,
    scanned: 1,
    records: [],
    skipped: [],
    errors: [],
  };
  try {
    const rec = readCredential();
    const targetName = rec?.target || DEFAULT_TARGET;
    out.path = process.platform === 'win32'
      ? `Windows Credential Manager (${targetName})`
      : targetName;
    const b = rec?.blob;
    const t = b?.token;
    if (!b || !t?.refresh_token) {
      out.skipped.push({ file: targetName, reason: '无有效 refresh_token' });
      return out;
    }
    const email = b.id_token_email || t.email || emailFromToken(t);
    if (!email) {
      out.skipped.push({ file: targetName, reason: '无法解析邮箱' });
      return out;
    }
    out.available = true;
    out.records.push({
      source: 'antigravity-live',
      file: targetName,
      sourceId: 'credential-manager',
      email: String(email).trim(),
      name: null,
      tier: null,
      token: {
        access_token: t.access_token ?? null,
        refresh_token: t.refresh_token,
        id_token: t.id_token ?? null,
        token_type: t.token_type ?? 'Bearer',
        expires_in: t.expires_in ?? 3599,
        expiry_timestamp: parseExpirySeconds(t.expiry, t.expiry_timestamp),
        project_id: t.project_id ?? 'aicode-consumers',
        oauth_client_key: t.oauth_client_key ?? 'antigravity_enterprise',
        email: String(email).trim(),
        is_gcp_tos: Boolean(t.is_gcp_tos),
      },
    });
  } catch (e) {
    out.errors.push(String(e?.message || e));
  }
  return out;
}

function toPreview(sourceId, scanResult, existingEmails) {
  const meta = SOURCE_META[sourceId] || { id: sourceId, label: sourceId, description: '' };
  return {
    id: sourceId,
    label: meta.label,
    description: meta.description,
    path: scanResult.path,
    available: scanResult.available && scanResult.records.length > 0,
    dirExists: scanResult.available,
    scanned: scanResult.scanned,
    accounts: scanResult.records.map((r) => ({
      email: r.email,
      name: r.name,
      tier: r.tier,
      file: r.file,
      existsInPool: existingEmails.has(r.email.toLowerCase()),
      hasRefresh: Boolean(r.token?.refresh_token),
    })),
    skipped: scanResult.skipped,
    errors: scanResult.errors,
  };
}

/**
 * Scan all configured local sources (plus optional customDir) and return a
 * sanitized preview with zero token material.
 */
export function scanAllSources({ pool = null, customDir = null } = {}) {
  const existing = new Set(
    (pool?.accounts || []).map((a) => String(a.email || '').toLowerCase().trim()).filter(Boolean)
  );

  const sources = [
    toPreview('antigravity-live', scanLiveCredential(), existing),
    toPreview('sub2api', scanJsonAccountDir(DEFAULT_SUB2API_DIR, 'sub2api'), existing),
    toPreview('antigravity-tools', scanJsonAccountDir(DEFAULT_TOOLS_DIR, 'antigravity-tools'), existing),
  ];

  if (customDir && String(customDir).trim()) {
    sources.push(
      toPreview('custom-dir', scanJsonAccountDir(String(customDir).trim(), 'custom-dir'), existing)
    );
  }

  return { ok: true, sources };
}

/** Read full normalized records (with tokens) for selected sources / emails. */
export function readSourceRecords(sourceIds = ['sub2api'], { customDir = null, emails = null } = {}) {
  const wantEmails = Array.isArray(emails) && emails.length
    ? new Set(emails.map((e) => String(e).toLowerCase().trim()))
    : null;

  const records = [];
  const errors = [];
  const skipped = [];
  let scanned = 0;

  for (const sid of sourceIds) {
    let res;
    if (sid === 'antigravity-live') res = scanLiveCredential();
    else if (sid === 'sub2api') res = scanJsonAccountDir(DEFAULT_SUB2API_DIR, 'sub2api');
    else if (sid === 'antigravity-tools') res = scanJsonAccountDir(DEFAULT_TOOLS_DIR, 'antigravity-tools');
    else if (sid === 'custom-dir' && customDir) res = scanJsonAccountDir(String(customDir).trim(), 'custom-dir');
    else continue;

    scanned += res.scanned;
    errors.push(...res.errors);
    skipped.push(...res.skipped);
    for (const r of res.records) {
      if (wantEmails && !wantEmails.has(r.email.toLowerCase())) continue;
      records.push(r);
    }
  }

  // Deduplicate by lowercase email: later sources override earlier if duplicated,
  // or keep first? Prefer explicit sub2api/tools over live if both selected unless
  // live is newest — actually keep last-wins in sourceIds order, and caller controls order.
  const byEmail = new Map();
  for (const r of records) {
    byEmail.set(r.email.toLowerCase(), r);
  }

  return {
    scanned,
    imported: [...byEmail.values()],
    skipped,
    errors,
  };
}

/**
 * Parse manual user input into normalized token items without throwing.
 * Supports:
 *   - single refresh token ("1//0e...")
 *   - multi-line refresh tokens (one per line, ignoring blank/# lines)
 *   - single JSON object ({ refresh_token } or { token: { refresh_token } })
 *   - JSON array ([...]) or { accounts: [...] }
 */
export function parseManualInput(rawText) {
  const raw = String(rawText || '').trim();
  if (!raw) {
    return { ok: false, items: [], errors: ['输入为空'] };
  }

  const items = [];
  const errors = [];

  if (raw.startsWith('{') || raw.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return { ok: false, items: [], errors: [`JSON 格式无效：${e.message}`] };
    }

    const list = Array.isArray(parsed)
      ? parsed
      : (Array.isArray(parsed?.accounts) ? parsed.accounts : [parsed]);

    list.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') {
        errors.push(`第 ${idx + 1} 项不是对象`);
        return;
      }
      const tok = entry.token && typeof entry.token === 'object' ? entry.token : entry;
      if (!tok.refresh_token || typeof tok.refresh_token !== 'string') {
        errors.push(`第 ${idx + 1} 项缺少 refresh_token`);
        return;
      }
      items.push({
        token: tok,
        email: entry.email || tok.email || entry.id_token_email || null,
        name: entry.name || null,
        tier: normalizeTierTag(entry.subscription_tier || entry.tier),
      });
    });

    return {
      ok: items.length > 0,
      items,
      errors,
    };
  }

  // Plain text: one or multiple lines of refresh tokens
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  for (const line of lines) {
    // Allow "email refresh_token" or bare "1//..."
    const parts = line.split(/[\s,;]+/).filter(Boolean);
    const rt = parts.find((p) => p.startsWith('1//')) || (parts.length === 1 ? parts[0] : null);
    const mail = parts.find((p) => p.includes('@')) || null;
    if (!rt || rt.length < 16) {
      errors.push(`无法识别的行：${line.slice(0, 32)}...`);
      continue;
    }
    items.push({
      token: { refresh_token: rt },
      email: mail,
      name: null,
      tier: null,
    });
  }

  return {
    ok: items.length > 0,
    items,
    errors,
  };
}

/**
 * Produce a sanitized pool snapshot (no tokenCipher, no secrets) for diagnostics
 * or configuration backup.
 */
export function buildSanitizedExport(pool, proxyStore = null, tokenUsageStore = null) {
  const nowMs = Date.now();
  return {
    exportedAt: new Date(nowMs).toISOString(),
    version: pool?.version ?? 2,
    activeId: pool?.activeId ?? null,
    settings: sanitizePoolSettings(pool?.settings),
    tokenUsage: tokenUsageStore ? {
      version: tokenUsageStore.version ?? 2,
      updatedAt: tokenUsageStore.updatedAt ?? null,
      summaryByRange: summarizePoolTokenUsageByRange(tokenUsageStore, { nowMs }),
    } : undefined,
    proxySummary: proxyStore ? {
      globalProxyId: proxyStore.globalProxyId ?? null,
      nodeCount: (proxyStore.proxies || []).length,
      subscriptionCount: (proxyStore.subscriptions || []).length,
      nodes: (proxyStore.proxies || []).map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        server: p.server,
        port: p.port,
        latencyMs: p.latencyMs ?? null,
        exitIp: p.exitIp ?? null,
        lastTestedAt: p.lastTestedAt ?? null,
      })),
      accountProxies: proxyStore.accountProxies ?? {},
    } : undefined,
    accounts: (pool?.accounts || []).map((a) => ({
      id: a.id,
      email: a.email,
      name: a.name ?? null,
      tier: a.tier ?? null,
      pinned: Boolean(a.pinned),
      note: a.note ?? null,
      disabled: Boolean(a.disabled),
      disabledReason: a.disabledReason ?? null,
      source: a.source ?? null,
      addedAt: a.addedAt ?? null,
      lastUsedAt: a.lastUsedAt ?? null,
      tokenMeta: a.tokenMeta ?? null,
      tokenUsage: tokenUsageStore ? publicAccountTokenUsage(tokenUsageStore, a.id, { range: 'all', nowMs }) : null,
      quota: {
        fetchedAt: a.quota?.fetchedAt ?? null,
        headroomPct: a.quota?.headroomPct ?? null,
        fiveHourPct: a.quota?.fiveHourPct ?? null,
        weeklyPct: a.quota?.weeklyPct ?? null,
        binding: a.quota?.binding ?? null,
        buckets: a.quota?.buckets ?? [],
        modelCatalog: a.quota?.modelCatalog ?? null,
        error: a.quota?.error ?? null,
      },
    })),
  };
}
