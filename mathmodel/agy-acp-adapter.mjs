/**
 * Self-contained ACP (Agent Client Protocol) adapter for MathModel Desktop.
 *
 * Wraps the unmodified official Antigravity CLI (`agy acp --stdio`) as a native
 * MathModel provider adapter without touching OAuth tokens, setting CLOUD_CODE_URL,
 * or modifying official Antigravity binaries (compliant with https://antigravity.google/terms/ §6).
 *
 * IMPORTANT: Packed directly into MathModel's app.asar (out/main/agy-acp-adapter.mjs),
 * so this file must ONLY import Node built-in modules.
 */

import {
  existsSync, readFileSync, mkdirSync, readdirSync, lstatSync,
  symlinkSync, unlinkSync, rmdirSync, realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export const MATHMODEL_POOL_PROVIDER_ID = 'antigravity-account-pool';
export const DEFAULT_RELAY_PORT = Number(process.env.ANTIGRAVITY_POOL_RELAY_PORT || '18090');
export const DEFAULT_SIDECAR_PORT = Number(process.env.ANTIGRAVITY_POOL_UI_PORT || '18091');
export const DEFAULT_APP_PROXY_PORT = Number(process.env.ANTIGRAVITY_POOL_APP_PROXY_PORT || '24088');
export const DEFAULT_GEMINI_CONTEXT_TOKENS = 512000;

export function readActivePoolAccountId(poolFilePath = null) {
  try {
    const target = poolFilePath || join(
      process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
      'AntigravityAccountPool',
      'pool.json'
    );
    if (!existsSync(target)) return null;
    const raw = JSON.parse(readFileSync(target, 'utf8'));
    return typeof raw?.activeId === 'string' && raw.activeId.trim() ? raw.activeId.trim() : null;
  } catch {
    return null;
  }
}

export function isQuotaExhaustedError(err) {
  const msg = typeof err === 'string' ? err : (err?.message || String(err || ''));
  return /RESOURCE_EXHAUSTED|quota|rate.?limit|429|capacity|exhaust|limit.*reached|usage.*limit/i.test(msg);
}

const IDLE_TTL_MS = 15 * 60 * 1000;
const MAX_IDLE_SESSIONS = 4;
const ACP_INIT_TIMEOUT_MS = 20000;
const ACP_CONTROL_TIMEOUT_MS = 25000;
const MAX_TOOL_RESULT_CHARS = 2000;

export const AGY_ACP_CAPABILITIES = {
  sessionModelSwitch: 'in-session',
  conversationRollback: 'resume-cursor',
  toolApproval: 'per-tool',
  backgroundTasks: false,
  planMode: true,
  effort: true,
  thinkingToggle: true,
  userInputRequests: true,
  inProcessMcp: false,
  turnSteering: false,
  goal: 'prompt-command',
};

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
    const out = execFileSync(finder, ['agy'], { encoding: 'utf8', windowsHide: true, timeout: 2500 });
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim();
      if (p && existsSync(p)) return p;
    }
  } catch { /* not on PATH */ }

  return null;
}

export function isAgyAcpProvider(provider) {
  if (!provider || typeof provider !== 'object') return false;
  if (provider.id !== MATHMODEL_POOL_PROVIDER_ID) return false;
  if (provider.apiKey === '__force_gemini_api__') return false;
  return Boolean(findAgyCli());
}

export function buildAgyEnv({ proxyUrl = null, isolatedHome = null } = {}) {
  const env = { ...process.env };
  delete env.CLOUD_CODE_URL;
  delete env.ELECTRON_RUN_AS_NODE;
  if (isolatedHome) {
    const h = String(isolatedHome).trim();
    env.HOME = h;
    env.USERPROFILE = h;
  }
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
  return env;
}

function normPathKey(p) {
  const resolved = resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function removeJunctionSafely(linkPath) {
  try {
    const st = lstatSync(linkPath, { throwIfNoEntry: false });
    if (!st || !st.isSymbolicLink()) return false;
    try {
      unlinkSync(linkPath);
    } catch {
      rmdirSync(linkPath);
    }
    return true;
  } catch {
    return false;
  }
}

function ensureJunction(targetPath, linkPath) {
  if (!targetPath || !existsSync(targetPath)) return false;
  const st = lstatSync(linkPath, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink()) {
      try {
        const curTarget = realpathSync(linkPath);
        const wantTarget = realpathSync(targetPath);
        if (normPathKey(curTarget) === normPathKey(wantTarget)) return true;
      } catch { /* broken link; recreate */ }
      removeJunctionSafely(linkPath);
    } else {
      // Do not overwrite an unexpected real directory/file not created as a junction
      return false;
    }
  }
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(resolve(targetPath), linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  return true;
}

export function defaultMathModelSkillsPluginDir() {
  const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  return join(appData, '@mathmodel', 'desktop', 'skills-plugin');
}

export function resolveMathModelPluginDirs({ skillsPluginPath = null, extraPluginPaths = [] } = {}) {
  const raw = [];
  if (skillsPluginPath) raw.push(skillsPluginPath);
  if (Array.isArray(extraPluginPaths)) raw.push(...extraPluginPaths);
  if (raw.length === 0) {
    const fallback = defaultMathModelSkillsPluginDir();
    if (existsSync(fallback)) raw.push(fallback);
  }
  const out = [];
  const seen = new Set();
  for (const cand of raw) {
    if (!cand || typeof cand !== 'string') continue;
    const abs = resolve(cand);
    const key = normPathKey(abs);
    if (seen.has(key) || !existsSync(abs)) continue;
    seen.add(key);
    out.push(abs);
  }
  return out;
}

export function collectMathModelSkillDirs(pluginDirs = []) {
  const out = [];
  const seen = new Set();
  for (const dir of pluginDirs) {
    const skillsRoot = join(dir, 'skills');
    if (!existsSync(skillsRoot)) continue;
    let entries = [];
    try {
      entries = readdirSync(skillsRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const name = ent.name;
      if (!name || seen.has(name.toLowerCase())) continue;
      const skillDir = join(skillsRoot, name);
      if (!existsSync(join(skillDir, 'SKILL.md'))) continue;
      seen.add(name.toLowerCase());
      out.push({ name, path: skillDir });
    }
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

export function defaultIsolatedAgyHomeDir(realHomeDir = homedir()) {
  const localApp = process.env.LOCALAPPDATA || join(realHomeDir, 'AppData', 'Local');
  return join(localApp, 'AntigravityAccountPool', 'mathmodel-agy-home');
}

export function prepareIsolatedAgyHome({
  pluginDirs = [],
  isolatedHomeDir = null,
  realHomeDir = homedir(),
} = {}) {
  const homeDir = resolve(isolatedHomeDir || defaultIsolatedAgyHomeDir(realHomeDir));
  const isoGeminiDir = join(homeDir, '.gemini');
  const isoSkillsDir = join(homeDir, '.agents', 'skills');
  mkdirSync(isoGeminiDir, { recursive: true });
  mkdirSync(isoSkillsDir, { recursive: true });

  // Share official antigravity-cli auth & conversation state ONLY (no .gemini/config/plugins, no GEMINI.md, no hooks.json).
  const realAuthDir = join(realHomeDir, '.gemini', 'antigravity-cli');
  const isoAuthDir = join(isoGeminiDir, 'antigravity-cli');
  const authLinked = existsSync(realAuthDir) ? ensureJunction(realAuthDir, isoAuthDir) : false;

  const desiredSkills = collectMathModelSkillDirs(pluginDirs);
  const desiredMap = new Map(desiredSkills.map((s) => [s.name, s.path]));

  // Reconcile stale junctions safely without touching real target directories.
  try {
    for (const ent of readdirSync(isoSkillsDir, { withFileTypes: true })) {
      const linkPath = join(isoSkillsDir, ent.name);
      const st = lstatSync(linkPath, { throwIfNoEntry: false });
      if (!st || !st.isSymbolicLink()) continue;
      if (!desiredMap.has(ent.name)) {
        removeJunctionSafely(linkPath);
      }
    }
  } catch { /* ignore */ }

  let linkedCount = 0;
  for (const s of desiredSkills) {
    if (ensureJunction(s.path, join(isoSkillsDir, s.name))) {
      linkedCount++;
    }
  }

  return {
    homeDir,
    skillsDir: isoSkillsDir,
    skillCount: linkedCount,
    skillNames: desiredSkills.map((s) => s.name),
    authLinked,
  };
}

function expandPluginRoot(val, rootDir) {
  if (typeof val !== 'string') return '';
  return val.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, rootDir);
}

export function loadPluginMcpServers(pluginDirs = []) {
  const out = [];
  const seen = new Set();
  for (const dir of pluginDirs) {
    for (const filename of ['.mcp.json', 'mcp.json']) {
      const cfgPath = join(dir, filename);
      if (!existsSync(cfgPath)) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
      } catch {
        continue;
      }
      const serversMap = (parsed?.mcpServers && typeof parsed.mcpServers === 'object')
        ? parsed.mcpServers
        : (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null);
      if (!serversMap) continue;

      for (const [rawName, cfg] of Object.entries(serversMap)) {
        const name = String(rawName || '').trim();
        if (!name || !cfg || typeof cfg !== 'object') continue;
        if (cfg.disabled === true || cfg.enabled === false) continue;
        if (name === 'antigravity-cli' || name === 'antigravity-cli-mcp') continue;
        if (seen.has(name)) continue;

        const transport = String(cfg.type || cfg.transport || (cfg.url ? 'http' : 'stdio')).toLowerCase();
        if (transport === 'http' || transport === 'streamable-http' || transport === 'sse') {
          const url = expandPluginRoot(String(cfg.url || ''), dir).trim();
          if (!url) continue;
          const headers = Object.entries(cfg.headers || {})
            .filter(([k]) => Boolean(k))
            .map(([k, v]) => ({ name: String(k), value: expandPluginRoot(String(v ?? ''), dir) }));
          seen.add(name);
          out.push({ type: transport === 'sse' ? 'sse' : 'http', name, url, headers });
        } else if (cfg.command) {
          const command = expandPluginRoot(String(cfg.command), dir).trim();
          if (!command) continue;
          const args = Array.isArray(cfg.args)
            ? cfg.args.map((a) => expandPluginRoot(String(a), dir))
            : [];
          const env = Object.entries(cfg.env || {})
            .filter(([k]) => Boolean(k))
            .map(([k, v]) => ({ name: String(k), value: expandPluginRoot(String(v ?? ''), dir) }));
          seen.add(name);
          out.push({ name, command, args, env });
        }
      }
    }
  }
  return out;
}

export function buildBuiltinHttpMcpServers(endpoint, sessionKey) {
  if (!endpoint?.baseUrl || !endpoint?.token || !Array.isArray(endpoint.servers)) {
    return [];
  }
  const base = String(endpoint.baseUrl).replace(/\/+$/, '');
  const tok = String(endpoint.token);
  const sessParam = encodeURIComponent(String(sessionKey || 'default'));
  const out = [];
  for (const srv of endpoint.servers) {
    const name = String(srv || '').trim();
    if (!name) continue;
    out.push({
      type: 'http',
      name,
      url: `${base}/${encodeURIComponent(name)}?session=${sessParam}`,
      headers: [{ name: 'Authorization', value: `Bearer ${tok}` }],
    });
  }
  return out;
}

export function buildAcpMcpServerList({
  builtinMcpEnabled = true,
  builtinEndpoint = null,
  sessionKey = 'default',
  pluginDirs = [],
  userMcpServers = [],
} = {}) {
  const builtin = builtinMcpEnabled ? buildBuiltinHttpMcpServers(builtinEndpoint, sessionKey) : [];
  const plugin = loadPluginMcpServers(pluginDirs);
  const user = convertMathModelMcpServersToAcp(userMcpServers);

  const dedupe = (list) => {
    const seen = new Set();
    const res = [];
    for (const item of list) {
      if (!item?.name || seen.has(item.name)) continue;
      seen.add(item.name);
      res.push(item);
    }
    return res;
  };

  const core = dedupe([...builtin, ...plugin]);
  const all = dedupe([...core, ...user]);
  return {
    all,
    core,
    builtinNames: builtin.map((s) => s.name),
    pluginNames: plugin.map((s) => s.name),
    pluginServers: plugin,
  };
}

export function collectAdditionalDirs({ cwd = null, pluginDirs = [], pluginServers = [] } = {}) {
  const cands = [...pluginDirs];
  for (const srv of pluginServers) {
    if (!Array.isArray(srv?.args)) continue;
    for (const arg of srv.args) {
      if (typeof arg !== 'string') continue;
      if (!/[\\/].+\.(?:py|mjs|js|cjs)$/i.test(arg)) continue;
      const scriptDir = dirname(resolve(arg));
      const parentDir = dirname(scriptDir);
      if (basename(scriptDir).toLowerCase() === 'mcp' && existsSync(parentDir)) {
        cands.push(parentDir);
      } else if (existsSync(scriptDir)) {
        cands.push(scriptDir);
      }
    }
  }

  const cwdKey = cwd ? normPathKey(cwd) : null;
  const out = [];
  const seen = new Set();
  for (const c of cands) {
    if (!c) continue;
    const abs = resolve(c);
    if (!existsSync(abs)) continue;
    const key = normPathKey(abs);
    if (key === cwdKey || seen.has(key)) continue;
    seen.add(key);
    out.push(abs);
  }
  return out;
}

export function buildMathModelSystemPromptAppend({
  systemPrompt = '',
  workspaceInstructions = '',
  builtinMcpNames = [],
  pluginMcpNames = [],
} = {}) {
  const blocks = [
    '[mathmodel host context]',
    'You are running inside MathModel Desktop. Treat the current working directory as the active project workspace.',
    'Interactive UI tools in MathModel Desktop: Whenever you ask the user clarifying questions, preferences, or confirmations — or when any skill instructs you to use AskUserQuestion — invoke the `ask_question` tool (not plain text alone) so MathModel renders its interactive question popup. Whenever you execute a multi-step plan or workflow (including Modex modeling stages or instructions mentioning TodoWrite / TaskCreate / TaskUpdate), invoke the `update_steps` tool at the start and as steps progress (`pending` -> `in_progress` -> `done`) so MathModel displays the live step tracker.',
  ];
  if (pluginMcpNames.length > 0) {
    blocks.push(
      `MathModel domain asset MCP servers attached (${pluginMcpNames.join(', ')}): prefer their tools for Modex modeling workflows, figure/ref/recipe galleries, palettes, Draw.io rendering, and bundled analysis tools.`
    );
  }
  if (builtinMcpNames.length > 0) {
    blocks.push(
      `MathModel host MCP servers attached (${builtinMcpNames.join(', ')}): use them when interacting with MathModel app settings, paper uploads, automations, or the in-app browser.`
    );
  }
  if (typeof workspaceInstructions === 'string' && workspaceInstructions.trim()) {
    blocks.push(`[workspace instructions]\n${workspaceInstructions.trim()}`);
  }
  if (typeof systemPrompt === 'string' && systemPrompt.trim()) {
    blocks.push(`[user instructions]\n${systemPrompt.trim()}`);
  }
  return blocks.join('\n\n');
}

async function probeLocalAppProxy(port = DEFAULT_APP_PROXY_PORT, timeoutMs = 1000) {
  const portNum = Number(port || DEFAULT_APP_PROXY_PORT);
  const url = `http://127.0.0.1:${portNum}`;
  try {
    const r = await fetch(`${url}/__app_proxy/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const data = await r.json().catch(() => null);
    return data?.ok ? url : null;
  } catch {
    return null;
  }
}

export async function probeLocalHotRelay(port = DEFAULT_RELAY_PORT, timeoutMs = 1000) {
  const portNum = Number(port || DEFAULT_RELAY_PORT);
  const url = `http://127.0.0.1:${portNum}`;
  try {
    const r = await fetch(`${url}/__pool/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const data = await r.json().catch(() => null);
    if (!data?.ok || data?.rawOAuthProxyDisabled === true) return null;
    return { url, active: true, buildId: data.buildId ?? null };
  } catch {
    return null;
  }
}

function readConfiguredContextTokens() {
  try {
    const localApp = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    const markerPath = join(localApp, 'AntigravityAccountPool', 'mathmodel-plugin.json');
    if (existsSync(markerPath)) {
      const m = JSON.parse(readFileSync(markerPath, 'utf8'));
      const cfg = Number(m?.geminiContextTokens);
      if (Number.isFinite(cfg) && cfg >= 100000 && cfg <= 1048576) {
        return Math.round(cfg);
      }
    }
  } catch { /* ignore */ }
  return DEFAULT_GEMINI_CONTEXT_TOKENS;
}

export function resolveContextMaxTokens(model, acpReportedSize = null) {
  const custom = globalThis.__agPoolResolveGeminiContext?.(model);
  if (Number.isFinite(custom) && custom > 0) return custom;
  const raw = String(model || '').trim().toLowerCase();
  if (/^gemini(?:-|$)/.test(raw) && !/\[1m\]$/i.test(raw)) {
    return readConfiguredContextTokens();
  }
  const rep = Number(acpReportedSize);
  if (Number.isFinite(rep) && rep > 0) return Math.round(rep);
  return 200000;
}

export function convertMathModelPromptToAcp(prompt) {
  if (typeof prompt === 'string') {
    const text = prompt.trim().length > 0 ? prompt : ' ';
    return [{ type: 'text', text }];
  }
  if (!Array.isArray(prompt)) {
    return [{ type: 'text', text: String(prompt ?? '') || ' ' }];
  }
  const out = [];
  for (const blk of prompt) {
    if (!blk || typeof blk !== 'object') continue;
    if (blk.type === 'text' && typeof blk.text === 'string' && blk.text.length > 0) {
      out.push({ type: 'text', text: blk.text });
    } else if (blk.type === 'image') {
      if (blk.source?.type === 'base64' && blk.source?.data) {
        out.push({
          type: 'image',
          mimeType: blk.source.media_type || 'image/png',
          data: blk.source.data,
        });
      } else if (blk.path && existsSync(blk.path)) {
        try {
          const data = readFileSync(blk.path).toString('base64');
          const ext = String(blk.path).split('.').pop()?.toLowerCase();
          const mimeType = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
            : ext === 'webp' ? 'image/webp'
            : 'image/png';
          out.push({ type: 'image', mimeType, data });
        } catch { /* skip unreadable image */ }
      }
    }
  }
  if (out.length === 0) {
    out.push({ type: 'text', text: ' ' });
  }
  return out;
}

export function convertMathModelMcpServersToAcp(mcpServers) {
  if (!Array.isArray(mcpServers)) return [];
  const out = [];
  for (const srv of mcpServers) {
    if (!srv || typeof srv !== 'object' || srv.enabled === false) continue;
    const id = String(srv.id || '');
    const name = String(srv.name || srv.id || '').trim();
    if (!name) continue;
    // Never pass antigravity-cli MCP into agy acp itself (prevents recursive self-invocation)
    if (id === 'antigravity-cli-mcp' || name === 'antigravity-cli') continue;

    const transport = String(srv.transport || (srv.url ? 'http' : 'stdio')).toLowerCase();
    if (transport === 'http' || transport === 'streamable-http') {
      if (!srv.url) continue;
      const headers = Object.entries(srv.headers || {})
        .filter(([k]) => Boolean(k))
        .map(([k, v]) => ({ name: String(k), value: String(v ?? '') }));
      out.push({ type: 'http', name, url: String(srv.url), headers });
    } else if (transport === 'sse') {
      if (!srv.url) continue;
      const headers = Object.entries(srv.headers || {})
        .filter(([k]) => Boolean(k))
        .map(([k, v]) => ({ name: String(k), value: String(v ?? '') }));
      out.push({ type: 'sse', name, url: String(srv.url), headers });
    } else if (srv.command) {
      const env = Object.entries(srv.env || {})
        .filter(([k]) => Boolean(k))
        .map(([k, v]) => ({ name: String(k), value: String(v ?? '') }));
      out.push({
        name,
        command: String(srv.command),
        args: Array.isArray(srv.args) ? srv.args.map((a) => String(a)) : [],
        env,
      });
    }
  }
  return out;
}

export function mapAgyModeForTurn({ interactionMode, permissionMode } = {}) {
  if (interactionMode === 'plan') return 'plan';
  if (permissionMode === 'full-access') return 'auto';
  if (permissionMode === 'accept-edits') return 'accept-edits';
  return 'default';
}

export function normalizeAgyStepsToTodos(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  const out = [];
  for (const item of rawSteps) {
    if (!item || typeof item !== 'object') continue;
    const rawTitle = String(item.title ?? item.content ?? item.subject ?? '').trim();
    if (!rawTitle) continue;
    const rawStatus = String(item.status || 'pending').trim().toLowerCase();
    let status = 'pending';
    let content = rawTitle;
    if (rawStatus === 'done' || rawStatus === 'completed') {
      status = 'completed';
    } else if (rawStatus === 'skipped') {
      status = 'completed';
      if (!/\(skipped\)$/i.test(content)) content = `${content} (skipped)`;
    } else if (rawStatus === 'failed') {
      status = 'pending';
      if (!/\(failed\)$/i.test(content)) content = `${content} (failed)`;
    } else if (rawStatus === 'in_progress' || rawStatus === 'inprogress' || rawStatus === 'running') {
      status = 'in_progress';
    }
    const activeFormRaw = typeof item.activeForm === 'string' && item.activeForm.trim()
      ? item.activeForm.trim()
      : (status === 'in_progress' ? rawTitle : '');
    out.push({
      content,
      status,
      ...(activeFormRaw ? { activeForm: activeFormRaw } : {}),
    });
  }
  return out;
}

export function mapAgyToolToMathModel(u) {
  const rawName = String(u?.name || '').trim();
  const rawArgs = (u?.rawInput && typeof u.rawInput === 'object')
    ? u.rawInput
    : ((u?.args && typeof u.args === 'object') ? u.args : {});
  const locPath = Array.isArray(u?.locations) && u.locations[0]?.path ? u.locations[0].path : undefined;

  switch (rawName) {
    case 'update_steps':
      return {
        name: 'TodoWrite',
        input: {
          todos: normalizeAgyStepsToTodos(rawArgs.steps || rawArgs.entries || rawArgs.todos),
        },
      };
    case 'ask_question': {
      const rawQs = Array.isArray(rawArgs.questions) ? rawArgs.questions : [];
      return {
        name: 'AskUserQuestion',
        input: {
          questions: rawQs.map((q, idx) => ({
            header: typeof q?.header === 'string' && q.header.trim() ? q.header.trim() : `Q${idx + 1}`,
            question: String(q?.question || q?.title || `Question ${idx + 1}`),
            multiSelect: Boolean(q?.is_multi_select ?? q?.isMultiSelect ?? q?.multiSelect),
            options: Array.isArray(q?.options)
              ? q.options.map((o) => (typeof o === 'string'
                ? { label: o, description: '' }
                : { label: String(o?.label || o?.title || o?.value || ''), description: String(o?.description || '') }))
              : [],
          })),
        },
      };
    }
    case 'read_file':
      return {
        name: 'Read',
        input: {
          file_path: rawArgs.Path || rawArgs.path || rawArgs.file_path || locPath || '',
          ...(rawArgs.StartLine ? { offset: rawArgs.StartLine } : {}),
          ...(rawArgs.EndLine ? { limit: rawArgs.EndLine } : {}),
        },
      };
    case 'write_file':
      return {
        name: 'Write',
        input: {
          file_path: rawArgs.Path || rawArgs.path || rawArgs.file_path || locPath || '',
          ...(typeof rawArgs.Content === 'string' ? { content: rawArgs.Content } : {}),
        },
      };
    case 'edit_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return {
        name: 'Edit',
        input: {
          file_path: rawArgs.Path || rawArgs.path || rawArgs.TargetFile || rawArgs.file_path || locPath || '',
          ...(typeof rawArgs.Target === 'string' ? { old_string: rawArgs.Target } : {}),
          ...(typeof rawArgs.Replacement === 'string' ? { new_string: rawArgs.Replacement } : {}),
        },
      };
    case 'run_command':
      return {
        name: 'Bash',
        input: {
          command: rawArgs.CommandLine || rawArgs.command || rawArgs.Command || u?.title || '',
          ...(rawArgs.toolSummary ? { description: rawArgs.toolSummary } : {}),
        },
      };
    case 'search_web':
      return {
        name: 'WebSearch',
        input: { query: rawArgs.query || rawArgs.Query || u?.title || '' },
      };
    case 'grep_search':
      return {
        name: 'Grep',
        input: {
          pattern: rawArgs.Query || rawArgs.pattern || '',
          path: rawArgs.SearchPath || rawArgs.path || locPath || '',
        },
      };
    case 'find_by_name':
    case 'list_dir':
      return {
        name: rawName === 'find_by_name' ? 'Glob' : 'LS',
        input: {
          pattern: rawArgs.Pattern || rawArgs.pattern || '*',
          path: rawArgs.SearchDirectory || rawArgs.DirectoryPath || rawArgs.path || locPath || '',
        },
      };
    default:
      return {
        name: rawName || String(u?.title || 'Tool'),
        input: Object.keys(rawArgs).length > 0 ? rawArgs : (u?.title ? { title: String(u.title) } : {}),
      };
  }
}

export function extractToolResultPayload(u) {
  const parts = [];
  if (Array.isArray(u?.content)) {
    for (const item of u.content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'content' && item.content?.type === 'text' && typeof item.content.text === 'string') {
        parts.push(item.content.text);
      } else if (item.type === 'text' && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item.type === 'diff' && item.path) {
        parts.push(`Edited ${item.path}`);
      }
    }
  }
  let text = parts.join('\n').trim();
  if (!text && u?.rawOutput !== undefined && u?.rawOutput !== null) {
    text = typeof u.rawOutput === 'string'
      ? u.rawOutput.trim()
      : JSON.stringify(u.rawOutput, null, 2);
  }
  const isError = u?.status === 'failed';
  if (!text && isError) text = 'Tool call failed';
  const truncated = text.length > MAX_TOOL_RESULT_CHARS;
  const outText = truncated ? text.slice(0, MAX_TOOL_RESULT_CHARS) : text;
  return {
    text: outText,
    ...(isError ? { isError: true } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

export function isMutatingToolUpdate(u) {
  const kind = String(u?.kind || '').toLowerCase();
  if (kind === 'edit' || kind === 'delete' || kind === 'move' || kind === 'execute') return true;
  const name = String(u?.name || '').toLowerCase();
  return /^(edit_file|write_file|delete_file|run_command|replace_file_content|multi_replace_file_content)$/.test(name);
}

export function resolveAgyModelSelection(requestedModel, availableModels = []) {
  const raw = String(requestedModel || '').trim();
  const ids = Array.isArray(availableModels)
    ? availableModels.map((m) => (typeof m === 'string' ? m : m?.modelId)).filter(Boolean)
    : [];
  if (!raw) return ids[0] || null;
  if (ids.length === 0 || ids.includes(raw)) return raw;

  // Map legacy public Gemini / Anthropic aliases if user opened an older saved thread
  const lower = raw.toLowerCase();
  if (/^claude-opus/i.test(lower) && ids.includes('claude-opus-5-5-high')) return 'claude-opus-5-5-high';
  if (/^claude-sonnet/i.test(lower) && ids.includes('claude-sonnet-5-5-high')) return 'claude-sonnet-5-5-high';
  if (/flash/i.test(lower) && ids.includes('gemini-4-carbon-high')) return 'gemini-4-carbon-high';
  if (/gemini/i.test(lower)) {
    return ids.find((id) => /^gemini-4-neon-high$/i.test(id))
      || ids.find((id) => /^gemini-/i.test(id))
      || ids[0];
  }
  return ids[0] || raw;
}

export function extractElicitationSchemaOptions(prop) {
  if (!prop || typeof prop !== 'object') return [];
  const rawList = [];
  const collectChoices = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item && typeof item === 'object') {
        const val = item.const !== undefined ? String(item.const) : (item.value !== undefined ? String(item.value) : String(item.title || item.label || ''));
        const label = String(item.title ?? item.label ?? val);
        const description = String(item.description || '');
        if (val || label) rawList.push({ value: val || label, label: label || val, description });
      } else if (item !== undefined && item !== null) {
        const s = String(item);
        rawList.push({ value: s, label: s, description: '' });
      }
    }
  };
  collectChoices(prop.oneOf);
  collectChoices(prop.anyOf);
  collectChoices(prop.enum);
  if (prop.items && typeof prop.items === 'object') {
    collectChoices(prop.items.oneOf);
    collectChoices(prop.items.anyOf);
    collectChoices(prop.items.enum);
  }
  if (rawList.length === 0 && String(prop.type || '').toLowerCase() === 'boolean') {
    return [
      { value: 'true', label: 'Yes', description: '' },
      { value: 'false', label: 'No', description: '' },
    ];
  }
  return rawList;
}

export function parseAgyElicitationQuestions(params) {
  const props = params?.requestedSchema?.properties;
  if (!props || typeof props !== 'object') return [];

  const groups = new Map();
  const extraKeys = [];
  for (const [key, prop] of Object.entries(props)) {
    if (!prop || typeof prop !== 'object') continue;
    const m = key.match(/^q(\d+)(?:_(other))?$/i);
    if (m) {
      const idxNum = Number(m[1]);
      let g = groups.get(idxNum);
      if (!g) {
        g = { index: idxNum, selectKey: null, selectProp: null, otherKey: null, otherProp: null };
        groups.set(idxNum, g);
      }
      if (m[2]) {
        g.otherKey = key;
        g.otherProp = prop;
      } else {
        g.selectKey = key;
        g.selectProp = prop;
      }
    } else {
      extraKeys.push({ key, prop });
    }
  }

  const ordered = [...groups.values()].sort((a, b) => a.index - b.index);
  for (const item of extraKeys) {
    ordered.push({
      index: ordered.length + 1,
      selectKey: item.key,
      selectProp: item.prop,
      otherKey: null,
      otherProp: null,
    });
  }

  const fallbackMessage = typeof params?.message === 'string' ? params.message.trim() : '';
  return ordered.map((g, i) => {
    const num = i + 1;
    const header = `Q${num}`;
    const selectProp = g.selectProp;
    const otherProp = g.otherProp;
    const schemaOptions = extractElicitationSchemaOptions(selectProp);
    const otherTitle = typeof otherProp?.title === 'string' && !/^other$/i.test(otherProp.title.trim())
      ? otherProp.title.trim()
      : '';
    const otherDescRaw = typeof otherProp?.description === 'string'
      ? otherProp.description.replace(/^Optional free-form answer to:\s*/i, '').trim()
      : '';
    const question = (
      (typeof selectProp?.title === 'string' && selectProp.title.trim())
      || otherTitle
      || otherDescRaw
      || (typeof selectProp?.description === 'string' && selectProp.description.trim())
      || fallbackMessage
      || `Question ${num}`
    );
    const multiSelect = Boolean(
      selectProp && (String(selectProp.type || '').toLowerCase() === 'array' || selectProp.multiSelect === true)
    );
    return {
      id: header,
      header,
      question,
      multiSelect,
      options: schemaOptions.map((o) => ({ label: o.label, description: o.description || '' })),
      schemaOptions,
      selectKey: g.selectKey,
      otherKey: g.otherKey,
      selectType: selectProp ? String(selectProp.type || '').toLowerCase() : 'string',
    };
  });
}

function matchSingleSchemaOption(text, schemaOptions) {
  const needle = String(text ?? '').trim();
  if (!needle || !Array.isArray(schemaOptions) || schemaOptions.length === 0) return null;
  const exact = schemaOptions.find((o) => o.label === needle || o.value === needle);
  if (exact) return exact;
  const lower = needle.toLowerCase();
  return schemaOptions.find((o) => o.label.toLowerCase() === lower || o.value.toLowerCase() === lower) || null;
}

function matchMultiSelectLabels(rawAnswer, schemaOptions) {
  if (Array.isArray(rawAnswer)) {
    const matched = [];
    const custom = [];
    for (const item of rawAnswer) {
      const hit = matchSingleSchemaOption(item, schemaOptions);
      if (hit) matched.push(hit.value);
      else if (String(item ?? '').trim()) custom.push(String(item).trim());
    }
    return { matched, customText: custom.join(', ') };
  }

  const trimmed = String(rawAnswer ?? '').trim();
  if (!trimmed) return { matched: [], customText: '' };

  if (!Array.isArray(schemaOptions) || schemaOptions.length === 0) {
    return { matched: [], customText: trimmed };
  }

  const singleExact = matchSingleSchemaOption(trimmed, schemaOptions);
  if (singleExact) {
    return { matched: [singleExact.value], customText: '' };
  }

  // Greedily consume ", "-joined option labels longest-first so labels containing ", " stay intact.
  const sortedOpts = [...schemaOptions].sort((a, b) => b.label.length - a.label.length);
  let rest = trimmed;
  const greedyValues = [];
  let greedyOk = true;
  while (rest.length > 0) {
    let matchedOne = null;
    for (const opt of sortedOpts) {
      const candidates = opt.label === opt.value ? [opt.label] : [opt.label, opt.value];
      for (const cand of candidates) {
        if (!cand) continue;
        const matchesPrefix = rest === cand || rest.startsWith(`${cand},`);
        if (matchesPrefix) {
          matchedOne = { opt, len: cand.length };
          break;
        }
        const lowerRest = rest.toLowerCase();
        const lowerCand = cand.toLowerCase();
        if (lowerRest === lowerCand || lowerRest.startsWith(`${lowerCand},`)) {
          matchedOne = { opt, len: cand.length };
          break;
        }
      }
      if (matchedOne) break;
    }
    if (!matchedOne) {
      greedyOk = false;
      break;
    }
    if (!greedyValues.includes(matchedOne.opt.value)) {
      greedyValues.push(matchedOne.opt.value);
    }
    rest = rest.slice(matchedOne.len).replace(/^\s*,\s*/, '').trim();
  }
  if (greedyOk && greedyValues.length > 0) {
    return { matched: greedyValues, customText: '' };
  }

  return { matched: [], customText: trimmed };
}

function coerceScalarForSchema(val, selectType) {
  if (selectType === 'boolean') return val === 'true' || val === true;
  if (selectType === 'number' || selectType === 'integer') {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return val;
}

export function buildAgyElicitationContent(parsedQuestions, answersMap = {}) {
  const content = {};
  if (!Array.isArray(parsedQuestions)) return content;
  const answers = (answersMap && typeof answersMap === 'object') ? answersMap : {};

  for (const q of parsedQuestions) {
    const rawAns = answers[q.question] ?? answers[q.header] ?? answers[q.id];
    if (rawAns === undefined || rawAns === null) continue;

    if (!q.selectKey) {
      const txt = Array.isArray(rawAns) ? rawAns.join(', ').trim() : String(rawAns).trim();
      if (txt && q.otherKey) content[q.otherKey] = txt;
      continue;
    }

    if (q.multiSelect) {
      const { matched, customText } = matchMultiSelectLabels(rawAns, q.schemaOptions);
      if (matched.length > 0) content[q.selectKey] = matched;
      if (customText) {
        if (q.otherKey) content[q.otherKey] = customText;
        else if (matched.length === 0) content[q.selectKey] = [customText];
      }
      continue;
    }

    const txt = Array.isArray(rawAns) ? rawAns.join(', ').trim() : String(rawAns).trim();
    if (!txt) continue;
    const hit = matchSingleSchemaOption(txt, q.schemaOptions);
    if (hit) {
      content[q.selectKey] = coerceScalarForSchema(hit.value, q.selectType);
    } else if (q.otherKey) {
      content[q.otherKey] = txt;
    } else {
      content[q.selectKey] = coerceScalarForSchema(txt, q.selectType);
    }
  }
  return content;
}

export async function handleAgyElicitationRequest(params, { canUseTool, signal } = {}) {
  if (typeof canUseTool !== 'function') {
    return { action: 'cancel' };
  }
  const parsed = parseAgyElicitationQuestions(params);
  if (parsed.length === 0) {
    return { action: 'cancel' };
  }
  const questions = parsed.map((q) => ({
    header: q.header,
    question: q.question,
    multiSelect: q.multiSelect,
    options: q.options,
  }));
  const toolUseID = String(params?.toolCallId || params?.elicitationId || 'acp-ask-question');
  try {
    const decision = await canUseTool('AskUserQuestion', { questions }, {
      signal: signal || new AbortController().signal,
      requestId: toolUseID,
      toolUseID,
    });
    if (decision?.behavior !== 'allow') {
      return { action: 'cancel' };
    }
    const content = buildAgyElicitationContent(parsed, decision?.updatedInput?.answers || {});
    return { action: 'accept', content };
  } catch {
    return { action: 'cancel' };
  }
}

export async function handleAgyPermissionRequest(params, { permissionMode, canUseTool, signal } = {}) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const pickOption = (preferredKinds) => {
    for (const k of preferredKinds) {
      const hit = options.find((o) => o?.kind === k && o?.optionId);
      if (hit) return hit.optionId;
    }
    return options[0]?.optionId || null;
  };

  const allowOnce = pickOption(['allow_once', 'allow_always']);
  const allowAlways = pickOption(['allow_always', 'allow_once']);
  const rejectOnce = pickOption(['reject_once', 'reject_always']);

  if (permissionMode === 'full-access') {
    return allowAlways
      ? { outcome: { outcome: 'selected', optionId: allowAlways } }
      : { outcome: { outcome: 'cancelled' } };
  }

  if (typeof canUseTool !== 'function') {
    return allowOnce
      ? { outcome: { outcome: 'selected', optionId: allowOnce } }
      : { outcome: { outcome: 'cancelled' } };
  }

  const tc = params?.toolCall || {};
  const mapped = mapAgyToolToMathModel(tc);
  try {
    const decision = await canUseTool(mapped.name, mapped.input, {
      signal: signal || new AbortController().signal,
    });
    if (decision?.behavior === 'allow') {
      const optId = decision?.updatedPermissions ? (allowAlways || allowOnce) : (allowOnce || allowAlways);
      return optId
        ? { outcome: { outcome: 'selected', optionId: optId } }
        : { outcome: { outcome: 'cancelled' } };
    }
    if (decision?.interrupt) {
      return { outcome: { outcome: 'cancelled' } };
    }
    return rejectOnce
      ? { outcome: { outcome: 'selected', optionId: rejectOnce } }
      : { outcome: { outcome: 'cancelled' } };
  } catch {
    return { outcome: { outcome: 'cancelled' } };
  }
}

export class AcpProcessClient {
  constructor({ agyPath, cwd, proxyUrl = null, cloudCodeEndpoint = null, addDirs = [], isolatedHome = null, spawnFn = null, log = () => {} }) {
    this.agyPath = agyPath;
    this.cwd = cwd;
    this.proxyUrl = proxyUrl;
    this.cloudCodeEndpoint = cloudCodeEndpoint || null;
    this.addDirs = Array.isArray(addDirs) ? addDirs : [];
    this.isolatedHome = isolatedHome || null;
    this.spawnFn = typeof spawnFn === 'function' ? spawnFn : spawn;
    this.log = log;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuf = '';
    this.stderrTail = '';
    this.engineVersion = null;
    this.closed = false;
    this.onSessionUpdate = null;
    this.onPermissionRequest = null;
    this.onElicitationRequest = null;
    this.onUnexpectedExit = null;
  }

  start() {
    if (this.child && !this.closed) return;
    this.closed = false;
    const env = buildAgyEnv({ proxyUrl: this.proxyUrl, isolatedHome: this.isolatedHome });
    const acpArgs = ['acp', '--stdio', '--include-default-customizations=false'];
    if (this.cloudCodeEndpoint) {
      acpArgs.push('--cloud_code_endpoint', this.cloudCodeEndpoint);
    }
    for (const dir of this.addDirs) {
      if (dir && existsSync(dir)) {
        acpArgs.push('--add-dir', dir);
      }
    }
    this.child = this.spawnFn(this.agyPath, acpArgs, {
      cwd: this.cwd && existsSync(this.cwd) ? this.cwd : process.cwd(),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.child.stdout?.on('data', (chunk) => {
      this.stdoutBuf += chunk.toString('utf8');
      this.#drainStdout();
    });

    this.child.stderr?.on('data', (chunk) => {
      const txt = chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + txt).slice(-4096);
    });

    this.child.once('error', (err) => {
      this.#failAllPending(new Error(`agy acp spawn error: ${err.message}`));
    });

    this.child.once('exit', (code, sig) => {
      this.closed = true;
      const tail = this.stderrTail.trim();
      const err = new Error(`agy acp exited (${code ?? sig ?? 'unknown'})${tail ? `: ${tail.slice(-300)}` : ''}`);
      this.#failAllPending(err);
      this.onUnexpectedExit?.(err);
    });
  }

  #failAllPending(err) {
    for (const [id, item] of this.pending.entries()) {
      clearTimeout(item.timer);
      this.pending.delete(id);
      item.reject(err);
    }
  }

  #drainStdout() {
    let nl;
    while ((nl = this.stdoutBuf.indexOf('\n')) !== -1) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.#handleMessage(msg);
    }
  }

  #writeLine(obj) {
    if (!this.child?.stdin?.writable || this.closed) {
      throw new Error('agy acp stdio pipe is closed');
    }
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  #handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const item = this.pending.get(msg.id);
      if (!item) return;
      this.pending.delete(msg.id);
      clearTimeout(item.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `ACP error ${msg.error.code ?? ''}`.trim());
        err.code = msg.error.code;
        err.data = msg.error.data;
        item.reject(err);
      } else {
        item.resolve(msg.result);
      }
      return;
    }

    if (msg.method === 'session/update') {
      this.onSessionUpdate?.(msg.params);
      return;
    }

    if (msg.id !== undefined && msg.id !== null && msg.method) {
      if (msg.method === 'session/request_permission') {
        Promise.resolve(this.onPermissionRequest?.(msg.params))
          .then((result) => {
            try {
              this.#writeLine({
                jsonrpc: '2.0',
                id: msg.id,
                result: result || { outcome: { outcome: 'cancelled' } },
              });
            } catch { /* ignore if closed */ }
          })
          .catch(() => {
            try {
              this.#writeLine({
                jsonrpc: '2.0',
                id: msg.id,
                result: { outcome: { outcome: 'cancelled' } },
              });
            } catch { /* ignore */ }
          });
      } else if (msg.method === 'elicitation/create') {
        Promise.resolve(this.onElicitationRequest?.(msg.params))
          .then((result) => {
            try {
              this.#writeLine({
                jsonrpc: '2.0',
                id: msg.id,
                result: result || { action: 'cancel' },
              });
            } catch { /* ignore if closed */ }
          })
          .catch(() => {
            try {
              this.#writeLine({
                jsonrpc: '2.0',
                id: msg.id,
                result: { action: 'cancel' },
              });
            } catch { /* ignore */ }
          });
      } else {
        try {
          this.#writeLine({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          });
        } catch { /* ignore */ }
      }
    }
  }

  request(method, params, timeoutMs = ACP_CONTROL_TIMEOUT_MS) {
    if (!this.child || this.closed) {
      return Promise.reject(new Error('agy acp process is not running'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`agy acp request "${method}" timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.#writeLine({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    if (!this.child || this.closed) return;
    try {
      this.#writeLine({ jsonrpc: '2.0', method, params });
    } catch { /* ignore */ }
  }

  async initialize() {
    this.start();
    const res = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
      clientInfo: { name: 'mathmodel-antigravity-acp', version: '1.0.0' },
    }, ACP_INIT_TIMEOUT_MS);
    if (res?.agentInfo?.version) {
      this.engineVersion = `agy-${res.agentInfo.version}`;
    }
    return res;
  }

  dispose() {
    this.closed = true;
    this.#failAllPending(new Error('agy acp client disposed'));
    const child = this.child;
    this.child = null;
    if (!child) return;
    try { child.stdin?.end(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    const killer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, 1500);
    killer.unref?.();
  }
}

class AsyncEventQueue {
  constructor() {
    this.items = [];
    this.waiters = [];
    this.closed = false;
  }

  push(item) {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const w = this.waiters.shift();
      w({ value: undefined, done: true });
    }
  }

  async *[Symbol.asyncIterator]() {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift();
        continue;
      }
      if (this.closed) return;
      const next = await new Promise((resolve) => this.waiters.push(resolve));
      if (next.done) return;
      yield next.value;
    }
  }
}

function estimateTokensFromText(text) {
  const bytes = Buffer.byteLength(String(text || ''), 'utf8');
  return Math.max(1, Math.round(bytes / 3.5));
}

export class AgyAcpAdapter {
  constructor({
    relayPort = DEFAULT_RELAY_PORT,
    sidecarPort = DEFAULT_SIDECAR_PORT,
    appProxyPort = DEFAULT_APP_PROXY_PORT,
    readActiveAccountId = readActivePoolAccountId,
    requestAutoSwitch = null,
    probeHotRelay = null,
    findCli = null,
    spawnFn = null,
    isolatedHomeDir = null,
    log = () => {},
  } = {}) {
    this.kind = 'antigravity-acp';
    this.capabilities = { ...AGY_ACP_CAPABILITIES };
    this.relayPort = Number(relayPort || DEFAULT_RELAY_PORT);
    this.sidecarPort = Number(sidecarPort || DEFAULT_SIDECAR_PORT);
    this.appProxyPort = Number(appProxyPort || DEFAULT_APP_PROXY_PORT);
    this.readActiveAccountId = typeof readActiveAccountId === 'function' ? readActiveAccountId : readActivePoolAccountId;
    this._requestAutoSwitchOverride = typeof requestAutoSwitch === 'function' ? requestAutoSwitch : null;
    this._probeHotRelay = typeof probeHotRelay === 'function'
      ? probeHotRelay
      : () => probeLocalHotRelay(this.relayPort);
    this.findCli = typeof findCli === 'function' ? findCli : findAgyCli;
    this.spawnFn = typeof spawnFn === 'function' ? spawnFn : null;
    this.isolatedHomeDir = isolatedHomeDir || null;
    this.log = log;
    this.sessions = new Map(); // sessionKey -> sessionState
    this.#registerExitCleanup();
  }

  async #requestAutoSwitch({ reason = 'mathmodel', quotaError = false, error = null } = {}) {
    if (this._requestAutoSwitchOverride) {
      try {
        return await this._requestAutoSwitchOverride({ reason, quotaError, error });
      } catch {
        return null;
      }
    }
    try {
      const res = await fetch(`http://127.0.0.1:${this.sidecarPort}/api/auto-switch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason, quotaError, error }),
        signal: AbortSignal.timeout(quotaError ? 10000 : 1800),
      });
      if (!res.ok) return null;
      return await res.json().catch(() => null);
    } catch {
      return null;
    }
  }

  #registerExitCleanup() {
    if (this._exitHooked) return;
    this._exitHooked = true;
    const cleanup = () => {
      for (const s of this.sessions.values()) {
        try { s.client?.dispose(); } catch { /* ignore */ }
      }
      this.sessions.clear();
    };
    process.once('beforeExit', cleanup);
    process.once('exit', cleanup);
  }

  async prepareSession() {
    // Lazy startup on first runTurn keeps idle memory at 0 when Antigravity CLI isn't active.
  }

  stopTask() {
    return Promise.resolve();
  }

  backgroundTasksOf() {
    return [];
  }

  async disposeSession(sessionKey) {
    const sess = this.sessions.get(sessionKey);
    if (!sess) return;
    this.sessions.delete(sessionKey);
    if (sess.idleTimer) clearTimeout(sess.idleTimer);
    if (sess.acpSessionId && sess.client && !sess.client.closed) {
      try {
        await Promise.race([
          sess.client.request('session/close', { sessionId: sess.acpSessionId }, 1500),
          new Promise((r) => setTimeout(r, 800)),
        ]);
      } catch { /* ignore */ }
    }
    sess.client?.dispose();
  }

  async forgetSession(sessionKey) {
    await this.disposeSession(sessionKey);
  }

  async disposeAll() {
    const keys = [...this.sessions.keys()];
    await Promise.allSettled(keys.map((k) => this.disposeSession(k)));
  }

  #scheduleIdle(sessionKey, sess) {
    if (sess.idleTimer) clearTimeout(sess.idleTimer);
    sess.idleTimer = setTimeout(() => {
      this.disposeSession(sessionKey).catch(() => {});
    }, IDLE_TTL_MS);
    sess.idleTimer.unref?.();
  }

  async #evictIdleSessions(keepKey) {
    const entries = [...this.sessions.entries()]
      .filter(([k, s]) => k !== keepKey && !s.activeTurn);
    if (entries.length <= MAX_IDLE_SESSIONS) return;
    entries.sort((a, b) => (a[1].lastUsedAt || 0) - (b[1].lastUsedAt || 0));
    const excess = entries.slice(0, entries.length - MAX_IDLE_SESSIONS);
    for (const [k] of excess) {
      await this.disposeSession(k);
    }
  }

  async #postTelemetry(payload) {
    try {
      await fetch(`http://127.0.0.1:${this.relayPort}/__pool/telemetry`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(1200),
      });
    } catch { /* telemetry is best-effort */ }
  }

  async #ensureSession(sessionKey, opts) {
    const wantCwd = opts.cwd && existsSync(opts.cwd) ? opts.cwd : process.cwd();
    const pluginDirs = resolveMathModelPluginDirs({
      skillsPluginPath: opts.skillsPluginPath,
      extraPluginPaths: opts.extraPluginPaths,
    });
    const isolated = prepareIsolatedAgyHome({
      pluginDirs,
      isolatedHomeDir: opts.isolatedHomeDir ?? this.isolatedHomeDir,
    });
    const builtinEndpoint = globalThis.__agPoolBuiltinMcpEndpoint || null;
    const builtinMcpEnabled = Boolean(opts.builtinMcpServers ?? true);
    const mcpBundle = buildAcpMcpServerList({
      builtinMcpEnabled,
      builtinEndpoint,
      sessionKey,
      pluginDirs,
      userMcpServers: opts.mcpServers,
    });
    const addDirs = collectAdditionalDirs({
      cwd: wantCwd,
      pluginDirs,
      pluginServers: mcpBundle.pluginServers,
    });
    const hotRelay = await Promise.resolve(this._probeHotRelay()).catch(() => null);
    const cloudCodeEndpoint = hotRelay?.url || null;
    const viaHotRelay = Boolean(cloudCodeEndpoint);
    // In hot-relay mode (:18090), account switching happens transparently in HTTP headers
    // with ZERO child-process restart so native ACP conversation context stays intact.
    const activeAccountId = viaHotRelay ? null : this.readActiveAccountId();
    const fingerprint = JSON.stringify({
      cwd: normPathKey(wantCwd),
      addDirs,
      mcpNames: mcpBundle.all.map((m) => m.name),
      hasBuiltin: Boolean(builtinEndpoint?.baseUrl && builtinMcpEnabled),
      skillCount: isolated.skillCount,
      cloudCodeEndpoint,
      activeAccountId,
    });

    const existing = this.sessions.get(sessionKey);
    if (existing && existing.client && !existing.client.closed && existing.fingerprint === fingerprint) {
      if (existing.idleTimer) clearTimeout(existing.idleTimer);
      existing.lastUsedAt = Date.now();
      return existing;
    }
    const accountChanged = Boolean(
      !viaHotRelay && existing && existing.activeAccountId && activeAccountId && existing.activeAccountId !== activeAccountId
    );
    if (existing) {
      if (accountChanged) {
        this.log(`acp account switched (${existing.activeAccountId} -> ${activeAccountId}); restarting agy acp session`);
      }
      await this.disposeSession(sessionKey);
    }

    const agyPath = this.findCli();
    if (!agyPath) {
      throw new Error('Antigravity CLI (agy.exe) 未安装或未在系统路径找到');
    }

    const proxyUrl = await probeLocalAppProxy(this.appProxyPort);
    const client = new AcpProcessClient({
      agyPath,
      cwd: wantCwd,
      proxyUrl,
      cloudCodeEndpoint,
      addDirs,
      isolatedHome: isolated.homeDir,
      spawnFn: this.spawnFn,
      log: this.log,
    });
    await client.initialize();

    const appendSys = buildMathModelSystemPromptAppend({
      systemPrompt: opts.systemPrompt,
      workspaceInstructions: opts.workspaceInstructions,
      builtinMcpNames: mcpBundle.builtinNames,
      pluginMcpNames: mcpBundle.pluginNames,
    });

    let res = null;
    if (opts.resumeSessionId && !opts.resumeSessionAt && !accountChanged) {
      try {
        res = await client.request('session/resume', {
          sessionId: String(opts.resumeSessionId),
          cwd: wantCwd,
          mcpServers: mcpBundle.all,
        }, ACP_CONTROL_TIMEOUT_MS);
      } catch (err) {
        this.log(`acp session/resume fallback to session/new (${err?.message || err})`);
        res = null;
      }
    }

    if (!res) {
      const baseParams = {
        cwd: wantCwd,
        ...(appendSys ? { _meta: { systemPrompt: { append: appendSys } } } : {}),
      };
      try {
        res = await client.request('session/new', { ...baseParams, mcpServers: mcpBundle.all }, ACP_CONTROL_TIMEOUT_MS);
      } catch (err) {
        if (mcpBundle.core.length > 0 && mcpBundle.core.length < mcpBundle.all.length) {
          this.log(`acp session/new retrying with core builtin/plugin MCPs (${err?.message || err})`);
          try {
            res = await client.request('session/new', { ...baseParams, mcpServers: mcpBundle.core }, ACP_CONTROL_TIMEOUT_MS);
          } catch (errCore) {
            this.log(`acp session/new retrying without external mcpServers (${errCore?.message || errCore})`);
            res = await client.request('session/new', { ...baseParams, mcpServers: [] }, ACP_CONTROL_TIMEOUT_MS);
          }
        } else if (mcpBundle.all.length > 0) {
          this.log(`acp session/new retrying without external mcpServers (${err?.message || err})`);
          res = await client.request('session/new', { ...baseParams, mcpServers: [] }, ACP_CONTROL_TIMEOUT_MS);
        } else {
          client.dispose();
          throw err;
        }
      }
    }

    this.log(`acp session ready (skills=${isolated.skillCount}, mcp=[${mcpBundle.all.map((m) => m.name).join(',')}], addDirs=${addDirs.length})`);

    const sess = {
      sessionKey,
      fingerprint,
      activeAccountId,
      viaHotRelay,
      cloudCodeEndpoint,
      client,
      acpSessionId: res.sessionId,
      cwd: wantCwd,
      availableModels: res.models?.availableModels || [],
      currentModel: res.models?.currentModelId || null,
      currentMode: res.modes?.currentModeId || 'default',
      lastUsedAt: Date.now(),
      totalProcessedTokens: 0,
      idleTimer: null,
      activeTurn: false,
    };
    this.sessions.set(sessionKey, sess);
    return sess;
  }

  async *runTurn(opts = {}) {
    const startedAt = Date.now();
    const sessionKey = opts.sessionKey ?? `oneshot-${randomUUID()}`;
    const isOneShot = !opts.sessionKey;
    const queue = new AsyncEventQueue();
    let streamKey = `acp-${randomUUID()}`;

    await this.#requestAutoSwitch({ reason: 'mathmodel-pre-turn' }).catch(() => null);

    let sess;
    try {
      sess = await this.#ensureSession(sessionKey, opts);
    } catch (err) {
      yield {
        type: 'result',
        isError: true,
        errorMessage: err instanceof Error ? err.message : String(err),
        faultError: err,
      };
      return;
    }

    sess.activeTurn = true;
    sess.lastUsedAt = Date.now();

    const targetModel = resolveAgyModelSelection(opts.model, sess.availableModels);
    const targetMode = mapAgyModeForTurn({
      interactionMode: opts.interactionMode,
      permissionMode: opts.permissionMode,
    });
    const abortSignal = opts.abortController?.signal;
    const seenTools = new Map();
    const completedTools = new Set();

    let turnText = '';
    let lastUsageUsed = 0;
    let lastUsageSize = null;
    let pendingProgOut = 0;
    let pendingProgThought = 0;
    let totalEstOut = 0;
    let totalEstThought = 0;
    let lastTelemetryAt = 0;
    let turnDone = false;
    let initSent = false;
    let retriedAfterSwitch = false;

    const flushProgressTelemetry = (force = false) => {
      if (sess.viaHotRelay) return;
      const now = Date.now();
      const totalDelta = pendingProgOut + pendingProgThought;
      if (totalDelta <= 0) return;
      if (!force && now - lastTelemetryAt < 220) return;
      lastTelemetryAt = now;
      const deltaOutputTokens = pendingProgOut;
      const deltaThoughtTokens = pendingProgThought;
      pendingProgOut = 0;
      pendingProgThought = 0;
      this.#postTelemetry({
        event: 'progress',
        streamKey,
        model: targetModel || sess.currentModel || 'agy',
        deltaTokens: deltaOutputTokens + deltaThoughtTokens,
        deltaOutputTokens,
        deltaThoughtTokens,
        totalGenTokens: totalEstOut + totalEstThought,
      });
    };

    const bindSessionHandlers = (curSess) => {
      curSess.client.onPermissionRequest = (params) => handleAgyPermissionRequest(params, {
        permissionMode: opts.permissionMode,
        canUseTool: opts.canUseTool,
        signal: abortSignal,
      });
      curSess.client.onElicitationRequest = (params) => handleAgyElicitationRequest(params, {
        canUseTool: opts.canUseTool,
        signal: abortSignal,
      });

      curSess.client.onSessionUpdate = (params) => {
        if (turnDone || !params || params.sessionId !== curSess.acpSessionId) return;
        const u = params.update;
        if (!u || typeof u !== 'object') return;

        switch (u.sessionUpdate) {
          case 'agent_message_chunk': {
            const text = typeof u.content?.text === 'string' ? u.content.text : '';
            if (!text) break;
            turnText += text;
            const est = estimateTokensFromText(text);
            pendingProgOut += est;
            totalEstOut += est;
            flushProgressTelemetry(false);
            queue.push({ type: 'text-delta', text });
            break;
          }
          case 'agent_thought_chunk': {
            const text = typeof u.content?.text === 'string' ? u.content.text : '';
            if (!text) break;
            const est = estimateTokensFromText(text);
            pendingProgThought += est;
            totalEstThought += est;
            flushProgressTelemetry(false);
            queue.push({ type: 'thinking-delta', text });
            break;
          }
          case 'tool_call': {
            const callId = String(u.toolCallId || '');
            if (!callId) break;
            const mapped = mapAgyToolToMathModel(u);
            if (mapped.name === 'TodoWrite' && (!Array.isArray(mapped.input?.todos) || mapped.input.todos.length === 0)) {
              seenTools.set(callId, null);
              break;
            }
            const toolUse = { id: callId, name: mapped.name, input: mapped.input };
            seenTools.set(callId, toolUse);
            queue.push({ type: 'tool-use', toolUse });
            break;
          }
          case 'tool_call_update': {
            const callId = String(u.toolCallId || '');
            if (!callId) break;
            let toolUse = seenTools.get(callId);
            if (!toolUse) {
              const mapped = mapAgyToolToMathModel(u);
              if (mapped.name === 'TodoWrite' && (!Array.isArray(mapped.input?.todos) || mapped.input.todos.length === 0)) {
                if (!seenTools.has(callId)) seenTools.set(callId, null);
                if (u.status === 'completed' || u.status === 'failed') completedTools.add(callId);
                break;
              }
              toolUse = { id: callId, name: mapped.name, input: mapped.input };
              seenTools.set(callId, toolUse);
              queue.push({ type: 'tool-use', toolUse });
            }
            if ((u.status === 'completed' || u.status === 'failed') && !completedTools.has(callId)) {
              completedTools.add(callId);
              const result = extractToolResultPayload(u);
              queue.push({ type: 'tool-result', toolUseId: callId, result });
              if (u.status === 'completed' && isMutatingToolUpdate(u)) {
                queue.push({ type: 'files-changed' });
              }
            }
            break;
          }
          case 'plan': {
            const todos = normalizeAgyStepsToTodos(u.entries);
            if (todos.length > 0) {
              queue.push({
                type: 'tool-use',
                toolUse: {
                  id: `plan-${curSess.acpSessionId}-${Date.now()}`,
                  name: 'TodoWrite',
                  input: { todos },
                },
              });
            }
            break;
          }
          case 'usage_update': {
            const uUsed = Number(u.used);
            const uSize = Number(u.size);
            if (Number.isFinite(uUsed) && uUsed >= 0) lastUsageUsed = Math.round(uUsed);
            if (Number.isFinite(uSize) && uSize > 0) lastUsageSize = Math.round(uSize);
            if (lastUsageUsed > 0) {
              const activeM = targetModel || curSess.currentModel || 'gemini-4-neon-high';
              const liveMax = Math.max(1, Math.round(resolveContextMaxTokens(activeM, lastUsageSize)));
              const liveTotal = Math.max(curSess.totalProcessedTokens + lastUsageUsed, lastUsageUsed);
              queue.push({
                type: 'context-usage',
                usage: {
                  usedTokens: lastUsageUsed,
                  maxTokens: liveMax,
                  totalProcessedTokens: liveTotal,
                },
              });
            }
            break;
          }
          default:
            break;
        }
      };
    };

    bindSessionHandlers(sess);

    const onAbort = () => {
      sess.client?.notify('session/cancel', { sessionId: sess.acpSessionId });
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    const runPromise = (async () => {
      try {
        while (true) {
          try {
            if (!initSent) {
              initSent = true;
              queue.push({
                type: 'init',
                agentSessionId: sess.acpSessionId,
                ...(sess.client.engineVersion ? { engineVersion: sess.client.engineVersion } : {}),
              });
            }

            if (abortSignal?.aborted) {
              queue.close();
              return;
            }

            if (targetMode && targetMode !== sess.currentMode) {
              try {
                await sess.client.request('session/set_mode', {
                  sessionId: sess.acpSessionId,
                  modeId: targetMode,
                }, ACP_CONTROL_TIMEOUT_MS);
                sess.currentMode = targetMode;
              } catch (err) {
                this.log(`acp session/set_mode(${targetMode}) ignored: ${err?.message || err}`);
              }
            }

            if (targetModel && targetModel !== sess.currentModel) {
              try {
                await sess.client.request('session/set_model', {
                  sessionId: sess.acpSessionId,
                  modelId: targetModel,
                }, ACP_CONTROL_TIMEOUT_MS);
                sess.currentModel = targetModel;
              } catch (err) {
                this.log(`acp session/set_model(${targetModel}) failed: ${err?.message || err}`);
              }
            }

            const activeModel = targetModel || sess.currentModel || 'gemini-4-neon-high';
            if (!sess.viaHotRelay) {
              await this.#postTelemetry({
                event: 'start',
                streamKey,
                model: activeModel,
                startedAt,
              });
            }

            const acpPrompt = convertMathModelPromptToAcp(opts.prompt);
            const promptResult = await sess.client.request('session/prompt', {
              sessionId: sess.acpSessionId,
              prompt: acpPrompt,
            }, 0);

            flushProgressTelemetry(true);

            const rawU = promptResult?.usage || {};
            const inputTokens = Math.max(0, Math.round(Number(rawU.inputTokens || 0)));
            const outputTokens = Math.max(0, Math.round(Number(rawU.outputTokens || 0)));
            const thoughtTokens = Math.max(0, Math.round(Number(rawU.thoughtTokens || 0)));
            const totalTokens = Math.max(0, Math.round(Math.max(Number(rawU.totalTokens || 0), inputTokens + outputTokens)));

            const maxTokens = Math.max(1, Math.round(resolveContextMaxTokens(activeModel, lastUsageSize)));
            const usedTokens = lastUsageUsed > 0 ? lastUsageUsed : totalTokens;
            sess.totalProcessedTokens = Math.max(sess.totalProcessedTokens + totalTokens, usedTokens);

            if (opts.interactionMode === 'plan' && turnText.trim().length > 0) {
              queue.push({ type: 'proposed-plan', planMarkdown: turnText.trim() });
            }

            if (usedTokens > 0) {
              queue.push({
                type: 'context-usage',
                usage: {
                  usedTokens,
                  maxTokens,
                  totalProcessedTokens: sess.totalProcessedTokens,
                },
              });
            }

            queue.push({
              type: 'usage',
              inputTokens,
              outputTokens,
              usedTokens,
              maxTokens,
              totalProcessedTokens: sess.totalProcessedTokens,
            });

            if (!sess.viaHotRelay) {
              await this.#postTelemetry({
                event: 'end',
                streamKey,
                model: activeModel,
                usage: {
                  inputTokens,
                  outputTokens,
                  thoughtTokens,
                  cachedTokens: Number(rawU.cachedReadTokens || 0),
                  totalTokens,
                },
                estGenTokens: totalEstOut + totalEstThought,
                estOutTokens: totalEstOut,
                estThoughtTokens: totalEstThought,
                endedAt: Date.now(),
              });
            }

            queue.push({
              type: 'result',
              isError: false,
              durationMs: Date.now() - startedAt,
            });
            return;
          } catch (err) {
            if (!sess.viaHotRelay) {
              await this.#postTelemetry({
                event: 'end',
                streamKey,
                model: targetModel || sess.currentModel || 'agy',
                usage: null,
                estGenTokens: totalEstOut + totalEstThought,
                endedAt: Date.now(),
              });
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            if (!sess.viaHotRelay && !retriedAfterSwitch && !abortSignal?.aborted && totalEstOut === 0 && isQuotaExhaustedError(err)) {
              const sw = await this.#requestAutoSwitch({
                reason: 'mathmodel-quota-error',
                quotaError: true,
                error: errMsg,
              });
              if (sw?.action === 'switched') {
                retriedAfterSwitch = true;
                this.log(`auto-switched to ${sw.email || 'next account'} after quota error; retrying turn`);
                sess.client.onSessionUpdate = null;
                sess.client.onPermissionRequest = null;
                sess.client.onElicitationRequest = null;
                sess.activeTurn = false;
                await this.disposeSession(sessionKey).catch(() => {});
                sess = await this.#ensureSession(sessionKey, { ...opts, resumeSessionId: undefined });
                sess.activeTurn = true;
                sess.lastUsedAt = Date.now();
                lastUsageUsed = 0;
                lastUsageSize = null;
                streamKey = `acp-${randomUUID()}`;
                bindSessionHandlers(sess);
                continue;
              }
            }
            if (!abortSignal?.aborted) {
              queue.push({
                type: 'result',
                isError: true,
                errorMessage: errMsg,
                faultError: err,
                durationMs: Date.now() - startedAt,
              });
            }
            // Reset session if the child crashed/errored mid-prompt
            if (sess.client.closed) {
              this.sessions.delete(sessionKey);
            }
            return;
          }
        }
      } finally {
        turnDone = true;
        abortSignal?.removeEventListener('abort', onAbort);
        sess.client.onSessionUpdate = null;
        sess.client.onPermissionRequest = null;
        sess.client.onElicitationRequest = null;
        sess.activeTurn = false;
        sess.lastUsedAt = Date.now();
        queue.close();
      }
    })();

    try {
      for await (const ev of queue) {
        yield ev;
      }
      await runPromise;
    } finally {
      if (isOneShot || abortSignal?.aborted) {
        await this.disposeSession(sessionKey).catch(() => {});
      } else {
        this.#scheduleIdle(sessionKey, sess);
        await this.#evictIdleSessions(sessionKey).catch(() => {});
      }
    }
  }
}

const FALLBACK_REGISTRY_KEY = Object.create(null);

export function createAgyAcpResolver({
  relayPort = DEFAULT_RELAY_PORT,
  appProxyPort = DEFAULT_APP_PROXY_PORT,
  log = () => {},
} = {}) {
  const registeredByRegistry = new WeakMap();
  return function resolveAdapter(registry, provider /* , manager */) {
    if (!isAgyAcpProvider(provider)) return null;
    try {
      const cacheKey = (registry && typeof registry === 'object') ? registry : FALLBACK_REGISTRY_KEY;
      let adapter = registeredByRegistry.get(cacheKey);
      if (!adapter) {
        adapter = new AgyAcpAdapter({ relayPort, appProxyPort, log });
        if (registry && typeof registry.register === 'function') {
          try {
            registry.register(adapter);
          } catch (e) {
            if (!/already registered/i.test(String(e?.message || e))) {
              throw e;
            }
          }
        }
        registeredByRegistry.set(cacheKey, adapter);
      }
      return adapter;
    } catch (err) {
      log(`createAgyAcpResolver error: ${err?.message || err}`);
      return null;
    }
  };
}
