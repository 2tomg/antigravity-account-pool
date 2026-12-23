#!/usr/bin/env node
/**
 * Sync Antigravity Account Pool Gemini (and pool) models into MathModel Desktop's
 * SQLite database (`%APPDATA%\@mathmodel\desktop\mathmodel.db` -> settings.app.providers).
 *
 * Creates a timestamped backup before modifying the database (unless --no-backup).
 */

import { existsSync, copyFileSync, readdirSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { loadPool, isValidGeminiApiKey } from '../sidecars/pool/lib/pool.mjs';
import {
  buildAnthropicModelList,
  buildPublicGeminiModelList,
  resolvePublicGeminiModelId,
} from '../sidecars/pool/lib/anthropic-bridge.mjs';
import { findAgyCli, listAgyModelsSync, getAgyVersion } from '../sidecars/pool/lib/agy-cli.mjs';

export const MATHMODEL_PROVIDER_ID = 'antigravity-account-pool';
export const MATHMODEL_PROVIDER_NAME = 'Gemini 官方 API (合规网桥)';
export const MATHMODEL_ACP_PROVIDER_NAME = 'Antigravity CLI (ACP 官方合规)';
export const MATHMODEL_MCP_ID = 'antigravity-cli-mcp';
export const MATHMODEL_MCP_NAME = 'antigravity-cli';

export function defaultMathModelDbPath() {
  const appData = process.env.APPDATA || join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
  return join(appData, '@mathmodel', 'desktop', 'mathmodel.db');
}

function timestampTag(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function backupDb(dbPath, maxKeep = 5) {
  const dir = dirname(dbPath);
  const base = basename(dbPath);
  const bakPath = join(dir, `${base}.bak.${timestampTag()}`);
  copyFileSync(dbPath, bakPath);

  try {
    const prefix = `${base}.bak.`;
    const old = readdirSync(dir)
      .filter((f) => f.startsWith(prefix))
      .sort()
      .reverse();
    for (const f of old.slice(maxKeep)) {
      try { unlinkSync(join(dir, f)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return bakPath;
}

export function defaultMcpScriptPath() {
  const installed = join(
    homedir(),
    '.gemini',
    'config',
    'plugins',
    'antigravity-account-pool',
    'mathmodel',
    'antigravity-mcp.mjs'
  );
  if (existsSync(installed)) return installed;
  return join(dirname(fileURLToPath(import.meta.url)), 'antigravity-mcp.mjs');
}

function defaultNodeExePath() {
  const winDefault = 'C:\\Program Files\\nodejs\\node.exe';
  if (process.platform === 'win32' && existsSync(winDefault)) return winDefault;
  if (process.execPath && !/antigravity|mathmodel/i.test(process.execPath)) return process.execPath;
  return 'node';
}

export function pickPreferredGeminiModel(models = []) {
  const order = [
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
    'gemini-4-carbon-high',
    'claude-opus-5-5-high',
    'claude-sonnet-5-5-high',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-3.1-pro-preview',
    'gemini-3-flash-preview',
    'gemini-3.8-flash-tiered',
    'gemini-3-flash',
  ];
  for (const cand of order) {
    if (models.includes(cand)) return cand;
  }
  return models.find((m) => /^gemini-/i.test(m)) || models[0] || 'gemini-2.5-flash';
}

export function syncMathModelProvider({
  dbPath = defaultMathModelDbPath(),
  relayUrl = 'http://127.0.0.1:18090',
  activate = false,
  noBackup = false,
  geminiOnly = false,
  geminiApiOnly = false,
  geminiApiKey = null,
  proxyUrl = undefined,
  registerMcp = true,
  mcpScriptPath = null,
  nodeExe = null,
} = {}) {
  if (!existsSync(dbPath)) {
    return { ok: false, error: `MathModel database not found: ${dbPath}` };
  }

  let backupPath = null;
  if (!noBackup) {
    backupPath = backupDb(dbPath);
  }

  const pool = loadPool();
  const compliant = pool.settings?.complianceMode === 'compliant';
  const agyPath = !geminiApiOnly ? findAgyCli() : null;
  const useAgyAcp = Boolean(agyPath);

  let models;
  let agyInfo = null;
  if (useAgyAcp) {
    const agyList = listAgyModelsSync({ agyPath, proxyUrl });
    models = agyList.models;
    agyInfo = {
      path: agyPath,
      version: getAgyVersion(agyPath),
      source: agyList.source,
    };
  } else {
    const modelList = compliant
      ? buildPublicGeminiModelList()
      : buildAnthropicModelList(pool, { geminiOnly });
    models = modelList.data.map((m) => m.id);
  }

  const preferredModel = pickPreferredGeminiModel(models);
  const providerName = useAgyAcp ? MATHMODEL_ACP_PROVIDER_NAME : MATHMODEL_PROVIDER_NAME;

  const resolvedMcpPath = mcpScriptPath || defaultMcpScriptPath();
  const resolvedNodeExe = nodeExe || defaultNodeExePath();

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const row = db.prepare("SELECT value FROM settings WHERE key = 'app'").get();
    if (!row?.value) {
      return { ok: false, error: 'settings.app row missing in mathmodel.db', backupPath };
    }

    const appCfg = JSON.parse(row.value);
    const providers = Array.isArray(appCfg.providers) ? [...appCfg.providers] : [];
    const existingIdx = providers.findIndex((p) => p?.id === MATHMODEL_PROVIDER_ID);
    const existingKey = existingIdx >= 0 ? providers[existingIdx]?.apiKey : null;

    const resolvedApiKey = isValidGeminiApiKey(geminiApiKey)
      ? String(geminiApiKey).trim()
      : (isValidGeminiApiKey(pool.settings?.geminiApiKey)
        ? String(pool.settings.geminiApiKey).trim()
        : (isValidGeminiApiKey(existingKey) ? String(existingKey).trim() : (useAgyAcp ? 'agy-acp-local' : 'ag-pool-local')));

    const entry = {
      id: MATHMODEL_PROVIDER_ID,
      name: providerName,
      kind: 'claude',
      apiFormat: 'anthropic-messages',
      baseUrl: String(relayUrl).replace(/\/+$/, ''),
      apiKey: resolvedApiKey,
      anthropicAuthMode: 'auth-token',
      models,
      customModels: models,
    };

    if (existingIdx >= 0) {
      providers[existingIdx] = { ...providers[existingIdx], ...entry };
    } else {
      providers.push(entry);
    }

    appCfg.providers = providers;

    if (registerMcp) {
      const mcpServers = Array.isArray(appCfg.mcpServers) ? [...appCfg.mcpServers] : [];
      const mcpEntry = {
        id: MATHMODEL_MCP_ID,
        name: MATHMODEL_MCP_NAME,
        enabled: true,
        transport: 'stdio',
        command: resolvedNodeExe,
        args: [resolvedMcpPath],
        env: {},
        url: '',
        headers: {},
      };
      const mcpIdx = mcpServers.findIndex(
        (s) => s?.id === MATHMODEL_MCP_ID || s?.name === MATHMODEL_MCP_NAME
      );
      if (mcpIdx >= 0) {
        mcpServers[mcpIdx] = { ...mcpServers[mcpIdx], ...mcpEntry };
      } else {
        mcpServers.push(mcpEntry);
      }
      appCfg.mcpServers = mcpServers;
    }

    if (activate) {
      appCfg.activeProviderId = MATHMODEL_PROVIDER_ID;
      appCfg.activeModel = (useAgyAcp && appCfg.activeModel && models.includes(appCfg.activeModel))
        ? appCfg.activeModel
        : preferredModel;
    } else if (compliant && appCfg.activeProviderId === MATHMODEL_PROVIDER_ID && appCfg.activeModel && !models.includes(appCfg.activeModel)) {
      appCfg.activeModel = useAgyAcp ? preferredModel : resolvePublicGeminiModelId(appCfg.activeModel);
    }

    db.prepare("UPDATE settings SET value = ? WHERE key = 'app'").run(JSON.stringify(appCfg));

    return {
      ok: true,
      dbPath,
      backupPath,
      complianceMode: compliant ? 'compliant' : 'legacy',
      transportMode: useAgyAcp ? 'acp' : (compliant ? 'gemini-api-bridge' : 'legacy-relay'),
      agyCli: agyInfo,
      providerId: MATHMODEL_PROVIDER_ID,
      providerName,
      baseUrl: entry.baseUrl,
      apiKeyConfigured: isValidGeminiApiKey(resolvedApiKey),
      activated: Boolean(activate),
      activeProviderId: appCfg.activeProviderId,
      activeModel: appCfg.activeModel,
      modelCount: models.length,
      models,
      preferredModel,
      mcpRegistered: Boolean(registerMcp),
      mcpServerName: registerMcp ? MATHMODEL_MCP_NAME : null,
      mcpScriptPath: registerMcp ? resolvedMcpPath : null,
    };
  } finally {
    db.close();
  }
}

export function removeMathModelProvider({
  dbPath = defaultMathModelDbPath(),
  noBackup = false,
} = {}) {
  if (!existsSync(dbPath)) {
    return { ok: true, skipped: 'db missing', dbPath };
  }
  const backupPath = noBackup ? null : backupDb(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const row = db.prepare("SELECT value FROM settings WHERE key = 'app'").get();
    if (!row?.value) return { ok: true, skipped: 'no app settings', dbPath, backupPath };

    const appCfg = JSON.parse(row.value);
    const prevProviders = Array.isArray(appCfg.providers) ? appCfg.providers : [];
    const nextProviders = prevProviders.filter((p) => p?.id !== MATHMODEL_PROVIDER_ID);
    const removed = prevProviders.length - nextProviders.length;

    const prevMcp = Array.isArray(appCfg.mcpServers) ? appCfg.mcpServers : [];
    const nextMcp = prevMcp.filter(
      (s) => s?.id !== MATHMODEL_MCP_ID && s?.name !== MATHMODEL_MCP_NAME
    );

    appCfg.providers = nextProviders;
    appCfg.mcpServers = nextMcp;
    if (appCfg.activeProviderId === MATHMODEL_PROVIDER_ID) {
      const fallback = nextProviders[0] || null;
      appCfg.activeProviderId = fallback?.id ?? null;
      appCfg.activeModel = fallback?.models?.[0] ?? null;
    }

    db.prepare("UPDATE settings SET value = ? WHERE key = 'app'").run(JSON.stringify(appCfg));
    return {
      ok: true,
      removed,
      dbPath,
      backupPath,
      activeProviderId: appCfg.activeProviderId,
      activeModel: appCfg.activeModel,
    };
  } finally {
    db.close();
  }
}

const isEntrypoint = process.argv[1] && /sync-provider\.mjs$/.test(process.argv[1]);
if (isEntrypoint) {
  const args = process.argv.slice(2);
  const getArg = (name, def = null) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const dbPath = getArg('db', defaultMathModelDbPath());
  const relayUrl = getArg('relay-url', 'http://127.0.0.1:18090');
  const geminiApiKey = getArg('gemini-api-key', null);
  const noBackup = args.includes('--no-backup');

  if (args.includes('--remove')) {
    const res = removeMathModelProvider({ dbPath, noBackup });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } else {
    const res = syncMathModelProvider({
      dbPath,
      relayUrl,
      activate: args.includes('--activate'),
      noBackup,
      geminiOnly: args.includes('--gemini-only'),
      geminiApiOnly: args.includes('--gemini-api-only'),
      geminiApiKey,
      registerMcp: !args.includes('--no-mcp'),
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }
}
