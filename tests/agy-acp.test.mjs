import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync,
  copyFileSync, rmSync, openSync, readSync, closeSync, lstatSync, unlinkSync, rmdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import {
  parseAgyModelsOutput,
  parseAgyUsageOutput,
  buildAgyEnv,
  FALLBACK_AGY_MODELS,
} from '../sidecars/pool/lib/agy-cli.mjs';
import {
  MATHMODEL_POOL_PROVIDER_ID,
  isAgyAcpProvider,
  buildAgyEnv as buildAdapterAgyEnv,
  prepareIsolatedAgyHome,
  collectMathModelSkillDirs,
  defaultMathModelSkillsPluginDir,
  loadPluginMcpServers,
  buildBuiltinHttpMcpServers,
  buildAcpMcpServerList,
  collectAdditionalDirs,
  buildMathModelSystemPromptAppend,
  convertMathModelPromptToAcp,
  convertMathModelMcpServersToAcp,
  mapAgyToolToMathModel,
  extractToolResultPayload,
  isMutatingToolUpdate,
  resolveAgyModelSelection,
  resolveContextMaxTokens,
  normalizeAgyStepsToTodos,
  parseAgyElicitationQuestions,
  buildAgyElicitationContent,
  handleAgyElicitationRequest,
  handleAgyPermissionRequest,
  createAgyAcpResolver,
  mapAgyModeForTurn,
  findAgyCli,
  AGY_ACP_CAPABILITIES,
  AgyAcpAdapter,
  readActivePoolAccountId,
} from '../mathmodel/agy-acp-adapter.mjs';
import {
  installMathModelPatch,
  restoreMathModelPatch,
  getMathModelPatchStatus,
  defaultMathModelResourcesDir,
} from '../mathmodel/patch-mathmodel.mjs';
import {
  syncMathModelProvider,
  defaultMathModelDbPath,
  MATHMODEL_PROVIDER_ID,
  MATHMODEL_ACP_PROVIDER_NAME,
  MATHMODEL_MCP_NAME,
} from '../mathmodel/sync-provider.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

function makeTmpDir(prefix = 'agpool-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function readAsarText(asarPath, relPath) {
  const fd = openSync(asarPath, 'r');
  try {
    const hdr = Buffer.alloc(16);
    readSync(fd, hdr, 0, 16, 0);
    const dataOff = 8 + hdr.readUInt32LE(4);
    const jsonLen = hdr.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonLen);
    readSync(fd, jsonBuf, 0, jsonLen, 16);
    let node = JSON.parse(jsonBuf.toString('utf8'));
    for (const part of relPath.split('/')) node = node?.files?.[part];
    if (!node || node.unpacked) return null;
    const buf = Buffer.alloc(Number(node.size));
    readSync(fd, buf, 0, Number(node.size), dataOff + Number(node.offset));
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

test('agy-cli parsers and buildAgyEnv keep CLOUD_CODE_URL stripped', () => {
  const sampleModels = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'claude-opus-5-5-high   Claude Opus 5.5 (High)',
    'gemini-4-neon-high\tDuplicate Should Skip',
  ].join('\n');
  const parsedModels = parseAgyModelsOutput(sampleModels);
  assert.deepEqual(parsedModels, [
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { id: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
  ]);

  const sampleUsage = [
    'Gemini Models\tWeekly Limit Remaining\t19%\t2026-12-13T03:59:48Z',
    'Gemini Models\tFive Hour Limit Remaining\t44%\t2026-12-09T12:45:37Z',
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
  ].join('\n');
  const parsedUsage = parseAgyUsageOutput(sampleUsage);
  assert.equal(parsedUsage.buckets.length, 2);
  assert.equal(parsedUsage.buckets[0].weeklyPct, 19);
  assert.equal(parsedUsage.buckets[0].fiveHourPct, 44);
  assert.equal(parsedUsage.buckets[1].weeklyPct, 100);

  const prevCloud = process.env.CLOUD_CODE_URL;
  const prevElectron = process.env.ELECTRON_RUN_AS_NODE;
  process.env.CLOUD_CODE_URL = 'http://127.0.0.1:18090';
  process.env.ELECTRON_RUN_AS_NODE = '1';
  try {
    const env = buildAgyEnv({ proxyUrl: 'http://127.0.0.1:24088' });
    assert.equal(env.CLOUD_CODE_URL, undefined);
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:24088');
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:24088');
  } finally {
    if (prevCloud === undefined) delete process.env.CLOUD_CODE_URL;
    else process.env.CLOUD_CODE_URL = prevCloud;
    if (prevElectron === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = prevElectron;
  }

  assert.equal(FALLBACK_AGY_MODELS.length, 20);
});

test('agy-acp-adapter isolates non-Antigravity providers and translates prompts/MCP/tools/permissions', async () => {
  const agyPath = findAgyCli();
  if (agyPath) {
    assert.equal(isAgyAcpProvider({ id: MATHMODEL_POOL_PROVIDER_ID }), true);
    assert.equal(isAgyAcpProvider({ id: MATHMODEL_POOL_PROVIDER_ID, apiKey: '__force_gemini_api__' }), false);
  }
  assert.equal(isAgyAcpProvider({ id: 'deepseek', kind: 'claude' }), false);
  assert.equal(isAgyAcpProvider({ id: 'openai', kind: 'codex' }), false);
  assert.equal(isAgyAcpProvider(null), false);

  const resolver = createAgyAcpResolver();
  assert.equal(resolver({}, { id: 'anthropic' }), null);

  const acpPrompt = convertMathModelPromptToAcp([
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    { type: 'text', text: 'Analyze this' },
  ]);
  assert.deepEqual(acpPrompt, [
    { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    { type: 'text', text: 'Analyze this' },
  ]);

  const mcpList = convertMathModelMcpServersToAcp([
    { id: 'antigravity-cli-mcp', name: 'antigravity-cli', enabled: true, transport: 'stdio', command: 'node', args: ['x.mjs'] },
    { id: 'disabled', name: 'disabled', enabled: false, transport: 'stdio', command: 'node', args: [] },
    { id: 'zotero', name: 'zotero', enabled: true, transport: 'stdio', command: 'python', args: ['-m', 'z'], env: { FOO: '1' } },
    { id: 'remote', name: 'remote', enabled: true, transport: 'http', url: 'http://127.0.0.1:9000/mcp', headers: { Authorization: 'Bearer t' } },
  ]);
  assert.deepEqual(mcpList, [
    { name: 'zotero', command: 'python', args: ['-m', 'z'], env: [{ name: 'FOO', value: '1' }] },
    { type: 'http', name: 'remote', url: 'http://127.0.0.1:9000/mcp', headers: [{ name: 'Authorization', value: 'Bearer t' }] },
  ]);

  assert.deepEqual(
    mapAgyToolToMathModel({ name: 'read_file', args: { Path: 'D:/a.txt', StartLine: 1, EndLine: 20 } }),
    { name: 'Read', input: { file_path: 'D:/a.txt', offset: 1, limit: 20 } }
  );
  assert.deepEqual(
    mapAgyToolToMathModel({ name: 'run_command', args: { CommandLine: 'dir', toolSummary: 'List dir' } }),
    { name: 'Bash', input: { command: 'dir', description: 'List dir' } }
  );

  const tr = extractToolResultPayload({
    status: 'failed',
    rawOutput: 'ENOENT: missing',
  });
  assert.deepEqual(tr, { text: 'ENOENT: missing', isError: true });
  assert.equal(isMutatingToolUpdate({ kind: 'edit', name: 'edit_file' }), true);
  assert.equal(isMutatingToolUpdate({ kind: 'read', name: 'read_file' }), false);

  assert.equal(resolveAgyModelSelection('gemini-4-neon-xhigh', FALLBACK_AGY_MODELS.map((m) => m.id)), 'gemini-4-neon-xhigh');
  assert.equal(resolveAgyModelSelection('gemini-2.5-pro', FALLBACK_AGY_MODELS.map((m) => m.id)), 'gemini-4-neon-high');
  assert.equal(resolveContextMaxTokens('gemini-4-neon-high', 1048576), 512000);
  assert.equal(resolveContextMaxTokens('claude-opus-5-5-high', 200000), 200000);

  assert.equal(mapAgyModeForTurn({ interactionMode: 'plan', permissionMode: 'full-access' }), 'plan');
  assert.equal(mapAgyModeForTurn({ interactionMode: 'chat', permissionMode: 'full-access' }), 'auto');

  const permAuto = await handleAgyPermissionRequest({
    options: [
      { optionId: 'allow_once', kind: 'allow_once' },
      { optionId: 'allow_always', kind: 'allow_always' },
    ],
  }, { permissionMode: 'full-access' });
  assert.deepEqual(permAuto, { outcome: { outcome: 'selected', optionId: 'allow_always' } });

  const permAsk = await handleAgyPermissionRequest({
    toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } },
    options: [
      { optionId: 'allow_once', kind: 'allow_once' },
      { optionId: 'reject_once', kind: 'reject_once' },
    ],
  }, {
    permissionMode: 'default',
    canUseTool: async (name, input) => {
      assert.equal(name, 'Bash');
      assert.equal(input.command, 'echo hi');
      return { behavior: 'deny', interrupt: false };
    },
  });
  assert.deepEqual(permAsk, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
});

test('relay POST /__pool/telemetry tracks speed and records ACP token usage without double-counting thoughts', async () => {
  const { startRelay, stopRelay } = await import('../sidecars/pool/relay.mjs');
  const tmp = makeTmpDir('agpool-relay-');
  const pool = {
    version: 2,
    activeId: 'acc-1',
    settings: { complianceMode: 'compliant' },
    conversationBindings: {},
    accounts: [{ id: 'acc-1', email: 'test@example.com', disabled: false }],
  };
  try {
    const info = await startRelay({ port: 0, appProxyPort: 0, dataDir: tmp, pool });
    const streamKey = 'test-stream-1';

    const rStart = await fetch(`${info.url}/__pool/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'start', streamKey, model: 'gemini-4-neon-high', startedAt: Date.now() - 1500 }),
    });
    assert.equal(rStart.status, 200);

    const rProg1 = await fetch(`${info.url}/__pool/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'progress', streamKey, model: 'gemini-4-neon-high', deltaTokens: 40, deltaOutputTokens: 20, deltaThoughtTokens: 20, totalGenTokens: 40 }),
    });
    assert.equal(rProg1.status, 200);
    const jProg1 = await rProg1.json();
    assert.equal(jProg1.tokenSpeed.live, true);

    const rEnd = await fetch(`${info.url}/__pool/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        event: 'end',
        streamKey,
        model: 'gemini-4-neon-high',
        usage: { inputTokens: 1000, outputTokens: 150, thoughtTokens: 100, cachedTokens: 0, totalTokens: 1150 },
        endedAt: Date.now(),
      }),
    });
    assert.equal(rEnd.status, 200);
    const jEnd = await rEnd.json();
    assert.equal(jEnd.tokenSpeed.live, false);

    const rHealth = await fetch(`${info.url}/__pool/health`);
    const health = await rHealth.json();
    assert.equal(health.tokenUsageSummary.totalTokens, 1150);
    assert.equal(health.tokenUsageSummary.outputTokens, 50);
    assert.equal(health.tokenUsageSummary.thoughtTokens, 100);
    assert.equal(health.tokenUsageSummary.inputTokens, 1000);
  } finally {
    await stopRelay();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('patch-mathmodel installs ACP hook + preserves modex-assets-bootstrap + cleanly restores on temp app.asar copy', () => {
  const realResDir = defaultMathModelResourcesDir();
  const realAsar = join(realResDir, 'app.asar');
  if (!existsSync(realAsar)) return;

  const tmpRoot = makeTmpDir('agpool-mm-');
  const resDir = join(tmpRoot, 'resources');
  mkdirSync(resDir, { recursive: true });
  const asarCopy = join(resDir, 'app.asar');
  copyFileSync(realAsar, asarCopy);

  // Create dummy mathmodel.exe with initial unpatched sentinel hash so exe backup + hash rewrite are both exercised
  const exePath = join(tmpRoot, 'mathmodel.exe');
  const sentinel = `{"file":"resources\\\\app.asar","alg":"SHA256","value":"${'a'.repeat(64)}"}`;
  writeFileSync(exePath, Buffer.from(`MZ_DUMMY_${sentinel}_END`, 'latin1'));

  try {
    const inst = installMathModelPatch({ resourcesDir: resDir, geminiContextTokens: 512000 });
    assert.equal(inst.ok, true);
    assert.equal(inst.status.patched, true);
    assert.equal(inst.status.mainAcpHooked, true);
    assert.equal(inst.status.mainBuiltinMcpHooked, true);
    assert.equal(inst.status.hasAgyAcpAdapter, true);
    assert.equal(inst.status.mainGeminiCtxHooked, true);
    assert.equal(inst.status.rendererGeminiCtxHooked, true);
    assert.equal(inst.status.exeHashMatchesAsar, true);
    assert.equal(existsSync(join(tmpRoot, 'mathmodel.exe.agpool.bak')), true);

    const patchedMain = readAsarText(asarCopy, 'out/main/index.js');
    assert.match(patchedMain, /modex-assets-bootstrap\.mjs/);
    assert.match(patchedMain, /__agPoolResolveAdapter/);
    assert.match(patchedMain, /__agPoolSetBuiltinMcp/);

    const rest = restoreMathModelPatch({ resourcesDir: resDir });
    assert.equal(rest.ok, true);
    assert.equal(rest.status.patched, false);
    assert.equal(rest.status.mainAcpHooked, false);
    assert.equal(rest.status.mainBuiltinMcpHooked, false);
    assert.equal(rest.status.hasAgyAcpAdapter, false);
    assert.equal(rest.status.mainHooked, false);
    assert.equal(rest.status.exeHashMatchesAsar, true);

    const restoredMain = readAsarText(asarCopy, 'out/main/index.js');
    assert.match(restoredMain, /modex-assets-bootstrap\.mjs/);
    assert.doesNotMatch(restoredMain, /__agPoolResolveAdapter/);
    assert.doesNotMatch(restoredMain, /__agPoolSetBuiltinMcp/);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('sync-provider writes all ACP models on temp mathmodel.db copy without disturbing other providers', () => {
  const realDb = defaultMathModelDbPath();
  if (!existsSync(realDb)) return;

  const tmp = makeTmpDir('agpool-db-');
  const dbCopy = join(tmp, 'mathmodel.db');
  copyFileSync(realDb, dbCopy);

  try {
    const res = syncMathModelProvider({ dbPath: dbCopy, activate: true, noBackup: true });
    assert.equal(res.ok, true);
    assert.equal(res.transportMode, 'acp');
    assert.equal(res.providerName, MATHMODEL_ACP_PROVIDER_NAME);
    assert.ok(res.modelCount >= 20, `expected >= 20 models, got ${res.modelCount}`);
    assert.equal(res.mcpServerName, MATHMODEL_MCP_NAME);

    const db = new DatabaseSync(dbCopy);
    try {
      const row = db.prepare("SELECT value FROM settings WHERE key = 'app'").get();
      const cfg = JSON.parse(row.value);
      const p = cfg.providers.find((x) => x.id === MATHMODEL_PROVIDER_ID);
      assert.ok(p);
      assert.equal(p.kind, 'claude');
      assert.equal(p.apiFormat, 'anthropic-messages');
      assert.ok(p.models.includes('gemini-4-neon-xhigh'));
      assert.ok(p.models.includes('claude-opus-5-5-high'));
      assert.equal(cfg.activeProviderId, MATHMODEL_PROVIDER_ID);
      assert.ok(cfg.providers.some((x) => x.id !== MATHMODEL_PROVIDER_ID));
    } finally {
      db.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function unlinkJunction(p) {
  try {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      try { unlinkSync(p); } catch { rmdirSync(p); }
    }
  } catch { /* ignore */ }
}

test('isolated agy home links ONLY MathModel skills and excludes global skills/config', () => {
  const tmp = makeTmpDir('agpool-isohome-');
  const fakeRealHome = join(tmp, 'real-home');
  const fakeIsoHome = join(tmp, 'iso-home');
  const mmPlugin = join(tmp, 'mm-plugin');
  const projPlugin = join(tmp, 'proj-plugin');

  // Simulated global user skills + config that must NEVER enter MathModel isolated home
  mkdirSync(join(fakeRealHome, '.agents', 'skills', 'global-hack-skill'), { recursive: true });
  writeFileSync(join(fakeRealHome, '.agents', 'skills', 'global-hack-skill', 'SKILL.md'), '# Global Hack');
  mkdirSync(join(fakeRealHome, '.gemini', 'config', 'plugins'), { recursive: true });
  writeFileSync(join(fakeRealHome, '.gemini', 'GEMINI.md'), 'GLOBAL MEMORY');
  mkdirSync(join(fakeRealHome, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(fakeRealHome, '.gemini', 'antigravity-cli', 'auth.txt'), 'token-state');

  // Simulated MathModel skills
  mkdirSync(join(mmPlugin, 'skills', 'mma-paper'), { recursive: true });
  writeFileSync(join(mmPlugin, 'skills', 'mma-paper', 'SKILL.md'), '# mma-paper');
  mkdirSync(join(projPlugin, 'skills', 'custom-solver'), { recursive: true });
  writeFileSync(join(projPlugin, 'skills', 'custom-solver', 'SKILL.md'), '# custom-solver');

  // Simulated stale plugin junction later removed
  const staleSkill = join(tmp, 'stale-skill');
  mkdirSync(staleSkill, { recursive: true });
  writeFileSync(join(staleSkill, 'SKILL.md'), '# stale');
  const staleSentinel = join(staleSkill, 'keep.txt');
  writeFileSync(staleSentinel, 'do-not-delete');

  try {
    // First pass with stale-skill included
    const stalePlugin = join(tmp, 'stale-plugin');
    mkdirSync(join(stalePlugin, 'skills'), { recursive: true });
    // Create second pass test
    const r1 = prepareIsolatedAgyHome({
      pluginDirs: [mmPlugin, projPlugin],
      isolatedHomeDir: fakeIsoHome,
      realHomeDir: fakeRealHome,
    });
    assert.equal(r1.authLinked, true);
    assert.deepEqual(r1.skillNames, ['custom-solver', 'mma-paper']);
    assert.equal(existsSync(join(fakeIsoHome, '.agents', 'skills', 'mma-paper', 'SKILL.md')), true);
    assert.equal(existsSync(join(fakeIsoHome, '.agents', 'skills', 'custom-solver', 'SKILL.md')), true);
    assert.equal(existsSync(join(fakeIsoHome, '.agents', 'skills', 'global-hack-skill')), false);
    assert.equal(existsSync(join(fakeIsoHome, '.gemini', 'config')), false);
    assert.equal(existsSync(join(fakeIsoHome, '.gemini', 'GEMINI.md')), false);

    // Reconcile removing projPlugin: stale junction removed cleanly without touching original target files
    const r2 = prepareIsolatedAgyHome({
      pluginDirs: [mmPlugin],
      isolatedHomeDir: fakeIsoHome,
      realHomeDir: fakeRealHome,
    });
    assert.deepEqual(r2.skillNames, ['mma-paper']);
    assert.equal(existsSync(join(fakeIsoHome, '.agents', 'skills', 'custom-solver')), false);
    assert.equal(existsSync(join(projPlugin, 'skills', 'custom-solver', 'SKILL.md')), true);

    const env = buildAdapterAgyEnv({ proxyUrl: 'http://127.0.0.1:24088', isolatedHome: fakeIsoHome });
    assert.equal(env.USERPROFILE, fakeIsoHome);
    assert.equal(env.HOME, fakeIsoHome);
  } finally {
    // Safely unlink junctions before removing temp tree
    unlinkJunction(join(fakeIsoHome, '.gemini', 'antigravity-cli'));
    unlinkJunction(join(fakeIsoHome, '.agents', 'skills', 'mma-paper'));
    unlinkJunction(join(fakeIsoHome, '.agents', 'skills', 'custom-solver'));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('plugin .mcp.json loader, builtin HTTP MCP bridge, and --add-dir collector work together', () => {
  const tmp = makeTmpDir('agpool-mcpcfg-');
  const pluginDir = join(tmp, 'plugin');
  const assetsDir = join(tmp, 'AssetsRoot');
  const mcpDir = join(assetsDir, 'mcp');
  mkdirSync(pluginDir, { recursive: true });
  mkdirSync(mcpDir, { recursive: true });
  const scriptPath = join(mcpDir, 'modex_assets_mcp.py');
  writeFileSync(scriptPath, '# dummy');

  writeFileSync(join(pluginDir, '.mcp.json'), JSON.stringify({
    mcpServers: {
      'modex-assets': {
        command: '${CLAUDE_PLUGIN_ROOT}/python.exe',
        args: ['-X', 'utf8', scriptPath],
        env: { ROOT: '${CLAUDE_PLUGIN_ROOT}' },
      },
      disabledSrv: { disabled: true, command: 'node', args: [] },
      'antigravity-cli': { command: 'node', args: ['loop.mjs'] },
    },
  }));

  try {
    const pluginSrvs = loadPluginMcpServers([pluginDir]);
    assert.equal(pluginSrvs.length, 1);
    assert.equal(pluginSrvs[0].name, 'modex-assets');
    assert.equal(pluginSrvs[0].command, `${pluginDir}/python.exe`);
    assert.deepEqual(pluginSrvs[0].env, [{ name: 'ROOT', value: pluginDir }]);

    const builtinSrvs = buildBuiltinHttpMcpServers({
      baseUrl: 'http://127.0.0.1:51111/api/mcp',
      token: 'secret-tok',
      servers: ['mathmodel', 'browser'],
    }, 'sess-123');
    assert.deepEqual(builtinSrvs, [
      {
        type: 'http',
        name: 'mathmodel',
        url: 'http://127.0.0.1:51111/api/mcp/mathmodel?session=sess-123',
        headers: [{ name: 'Authorization', value: 'Bearer secret-tok' }],
      },
      {
        type: 'http',
        name: 'browser',
        url: 'http://127.0.0.1:51111/api/mcp/browser?session=sess-123',
        headers: [{ name: 'Authorization', value: 'Bearer secret-tok' }],
      },
    ]);

    const merged = buildAcpMcpServerList({
      builtinMcpEnabled: true,
      builtinEndpoint: { baseUrl: 'http://127.0.0.1:51111/api/mcp', token: 'secret-tok', servers: ['mathmodel'] },
      sessionKey: 'sess-123',
      pluginDirs: [pluginDir],
      userMcpServers: [
        { name: 'mathmodel', transport: 'stdio', command: 'shadow-attempt' },
        { name: 'arxiv', transport: 'stdio', command: 'uvx', args: ['arxiv-mcp-server'] },
      ],
    });
    assert.deepEqual(merged.core.map((s) => s.name), ['mathmodel', 'modex-assets']);
    assert.deepEqual(merged.all.map((s) => s.name), ['mathmodel', 'modex-assets', 'arxiv']);

    const addDirs = collectAdditionalDirs({ cwd: tmp, pluginDirs: [pluginDir], pluginServers: pluginSrvs });
    assert.ok(addDirs.includes(pluginDir));
    assert.ok(addDirs.includes(assetsDir));

    const sysPrompt = buildMathModelSystemPromptAppend({
      systemPrompt: 'Solve cleanly.',
      workspaceInstructions: 'Paper workspace.',
      builtinMcpNames: merged.builtinNames,
      pluginMcpNames: merged.pluginNames,
    });
    assert.match(sysPrompt, /modex-assets/);
    assert.match(sysPrompt, /mathmodel/);
    assert.match(sysPrompt, /Solve cleanly\./);

    // Check real MathModel skills-plugin on this host if installed
    const realSkillsPlugin = defaultMathModelSkillsPluginDir();
    if (existsSync(realSkillsPlugin)) {
      const realSkills = collectMathModelSkillDirs([realSkillsPlugin]);
      assert.ok(realSkills.some((s) => s.name === 'mma-paper'));
      assert.ok(realSkills.some((s) => s.name === 'modex-modeling-workflow'));
      const realPluginMcp = loadPluginMcpServers([realSkillsPlugin]);
      assert.ok(realPluginMcp.some((s) => s.name === 'modex-assets'));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('AgyAcpAdapter invokes pre-turn auto-switch and retries after quota exhaustion switch', async () => {
  const tmp = makeTmpDir('agpool-acpsw-');
  const poolFile = join(tmp, 'pool.json');
  const isoHome = join(tmp, 'iso-home');
  const fakeScript = join(tmp, 'fake-acp.mjs');
  const { spawn } = await import('node:child_process');

  writeFileSync(poolFile, JSON.stringify({ activeId: 'acct-a' }), 'utf8');
  writeFileSync(fakeScript, `
    import { readFileSync } from 'node:fs';
    let buf = '';
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    const curActive = () => JSON.parse(readFileSync(${JSON.stringify(poolFile)}, 'utf8')).activeId;
    process.stdin.on('end', () => process.exit(0));
    process.stdin.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { agentInfo: { version: 'mock-1' } } });
        } else if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'sess-' + curActive(),
              models: { availableModels: ['gemini-4-neon-high'], currentModelId: 'gemini-4-neon-high' },
              modes: { currentModeId: 'default' },
            },
          });
        } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          const active = curActive();
          if (active === 'acct-a') {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'RESOURCE_EXHAUSTED: 429 quota reached' } });
          } else {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK_FROM_' + active } },
              },
            });
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
            });
          }
        }
      }
    });
  `, 'utf8');

  const seenCalls = [];
  const spawnedChildren = [];
  const adapter = new AgyAcpAdapter({
    readActiveAccountId: () => readActivePoolAccountId(poolFile),
    isolatedHomeDir: isoHome,
    probeHotRelay: async () => null,
    findCli: () => process.execPath,
    spawnFn: (_exe, _args, spawnOpts) => {
      const ch = spawn(process.execPath, [fakeScript], spawnOpts);
      spawnedChildren.push(ch);
      return ch;
    },
    requestAutoSwitch: async ({ reason, quotaError }) => {
      seenCalls.push({ reason, quotaError });
      if (quotaError) {
        writeFileSync(poolFile, JSON.stringify({ activeId: 'acct-b' }), 'utf8');
        return { ok: true, action: 'switched', email: 'b@example.com' };
      }
      return { ok: true, action: 'none' };
    },
  });

  try {
    assert.equal(adapter.readActiveAccountId(), 'acct-a');

    const events = [];
    for await (const ev of adapter.runTurn({
      sessionKey: 'thread-1',
      cwd: tmp,
      prompt: 'solve it',
      model: 'gemini-4-neon-high',
      builtinMcpServers: false,
      skillsPluginPath: join(tmp, 'no-skills'),
    })) {
      events.push(ev);
    }

    assert.ok(seenCalls.some((c) => c.reason === 'mathmodel-pre-turn'));
    assert.ok(seenCalls.some((c) => c.reason === 'mathmodel-quota-error' && c.quotaError === true));
    const textOut = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('');
    assert.equal(textOut, 'OK_FROM_acct-b');
    const finalRes = events.find((e) => e.type === 'result');
    assert.equal(finalRes?.isError, false);
    assert.equal(adapter.sessions.get('thread-1')?.activeAccountId, 'acct-b');
  } finally {
    await adapter.disposeAll().catch(() => {});
    await Promise.all(spawnedChildren.map((ch) => (
      ch.exitCode !== null || ch.signalCode !== null
        ? Promise.resolve()
        : new Promise((r) => { ch.once('exit', r); setTimeout(r, 1000); })
    )));
    unlinkJunction(join(isoHome, '.gemini', 'antigravity-cli'));
    rmSync(tmp, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
  }
});

test('AgyAcpAdapter keeps ACP session alive across hot-relay account switches and emits valid context-usage/usage', async () => {
  const tmp = makeTmpDir('agpool-acphot-');
  const poolFile = join(tmp, 'pool.json');
  const isoHome = join(tmp, 'iso-home');
  const fakeScript = join(tmp, 'fake-hot-acp.mjs');
  const { spawn } = await import('node:child_process');

  writeFileSync(poolFile, JSON.stringify({ activeId: 'acct-a' }), 'utf8');
  writeFileSync(fakeScript, `
    let buf = '';
    let turnNum = 0;
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    process.stdin.on('end', () => process.exit(0));
    process.stdin.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { agentInfo: { version: 'mock-hot-1' } } });
        } else if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'persistent-acp-sess-1',
              models: { availableModels: ['gemini-4-neon-high'], currentModelId: 'gemini-4-neon-high' },
              modes: { currentModeId: 'default' },
            },
          });
        } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          turnNum++;
          const used = turnNum === 1 ? 12345 : 24690;
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: msg.params.sessionId,
              update: { sessionUpdate: 'usage_update', used, size: 1048576 },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: msg.params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TURN_' + turnNum } },
            },
          });
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: { usage: { inputTokens: 12000, outputTokens: 345, totalTokens: 12345 } },
          });
        }
      }
    });
  `, 'utf8');

  const spawnedChildren = [];
  const spawnCalls = [];
  const adapter = new AgyAcpAdapter({
    readActiveAccountId: () => readActivePoolAccountId(poolFile),
    isolatedHomeDir: isoHome,
    probeHotRelay: async () => ({ url: 'http://127.0.0.1:18090', active: true }),
    requestAutoSwitch: async () => ({ ok: true, action: 'none' }),
    findCli: () => process.execPath,
    spawnFn: (exe, args, spawnOpts) => {
      spawnCalls.push({ exe, args });
      const ch = spawn(process.execPath, [fakeScript], spawnOpts);
      spawnedChildren.push(ch);
      return ch;
    },
  });

  try {
    const turn1Events = [];
    for await (const ev of adapter.runTurn({
      sessionKey: 'shared-thread',
      cwd: tmp,
      prompt: 'turn 1',
      model: 'gemini-4-neon-high',
      builtinMcpServers: false,
      skillsPluginPath: join(tmp, 'no-skills'),
    })) {
      turn1Events.push(ev);
    }

    assert.equal(spawnCalls.length, 1);
    const epIdx = spawnCalls[0].args.indexOf('--cloud_code_endpoint');
    assert.ok(epIdx >= 0);
    assert.equal(spawnCalls[0].args[epIdx + 1], 'http://127.0.0.1:18090');

    const liveCtx1 = turn1Events.filter((e) => e.type === 'context-usage');
    assert.ok(liveCtx1.length >= 1);
    assert.equal(liveCtx1[0].usage.usedTokens, 12345);
    assert.equal(liveCtx1[0].usage.maxTokens, 512000);
    const usage1 = turn1Events.find((e) => e.type === 'usage');
    assert.equal(usage1?.usedTokens, 12345);
    assert.equal(usage1?.maxTokens, 512000);
    assert.equal(usage1?.totalProcessedTokens, 12345);
    assert.equal('costUsd' in usage1, false);

    // Hot-switch activeId on pool.json between turns -> MUST keep same child process & acpSessionId!
    writeFileSync(poolFile, JSON.stringify({ activeId: 'acct-b' }), 'utf8');

    const turn2Events = [];
    for await (const ev of adapter.runTurn({
      sessionKey: 'shared-thread',
      cwd: tmp,
      prompt: 'turn 2',
      model: 'gemini-4-neon-high',
      builtinMcpServers: false,
      skillsPluginPath: join(tmp, 'no-skills'),
    })) {
      turn2Events.push(ev);
    }

    assert.equal(spawnCalls.length, 1);
    assert.equal(adapter.sessions.get('shared-thread')?.acpSessionId, 'persistent-acp-sess-1');
    const txt2 = turn2Events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('');
    assert.equal(txt2, 'TURN_2');
    const usage2 = turn2Events.find((e) => e.type === 'usage');
    assert.equal(usage2?.usedTokens, 24690);
    assert.equal(usage2?.maxTokens, 512000);
    assert.equal('costUsd' in usage2, false);
  } finally {
    await adapter.disposeAll().catch(() => {});
    await Promise.all(spawnedChildren.map((ch) => (
      ch.exitCode !== null || ch.signalCode !== null
        ? Promise.resolve()
        : new Promise((r) => { ch.once('exit', r); setTimeout(r, 1000); })
    )));
    unlinkJunction(join(isoHome, '.gemini', 'antigravity-cli'));
    rmSync(tmp, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
  }
});

test('AGY_ACP_CAPABILITIES, normalizeAgyStepsToTodos, and elicitation handlers translate questions & steps cleanly', async () => {
  assert.equal(AGY_ACP_CAPABILITIES.userInputRequests, true);
  const sysAppend = buildMathModelSystemPromptAppend({});
  assert.match(sysAppend, /ask_question/);
  assert.match(sysAppend, /update_steps/);

  const mappedSteps = mapAgyToolToMathModel({
    name: 'update_steps',
    rawInput: {
      steps: [
        { title: 'Parse problem', status: 'done' },
        { title: 'Run solver', status: 'in_progress' },
        { title: 'Optional cleanup', status: 'skipped' },
        { title: 'Compile PDF', status: 'failed' },
        { title: 'Final review', status: 'pending' },
      ],
    },
  });
  assert.deepEqual(mappedSteps, {
    name: 'TodoWrite',
    input: {
      todos: [
        { content: 'Parse problem', status: 'completed' },
        { content: 'Run solver', status: 'in_progress', activeForm: 'Run solver' },
        { content: 'Optional cleanup (skipped)', status: 'completed' },
        { content: 'Compile PDF (failed)', status: 'pending' },
        { content: 'Final review', status: 'pending' },
      ],
    },
  });
  assert.deepEqual(normalizeAgyStepsToTodos([]), []);

  const mappedAsk = mapAgyToolToMathModel({
    name: 'ask_question',
    rawInput: {
      questions: [
        { question: 'Choose model?', is_multi_select: false, options: ['NSGA-II', 'MOEA/D'] },
      ],
    },
  });
  assert.deepEqual(mappedAsk, {
    name: 'AskUserQuestion',
    input: {
      questions: [
        {
          header: 'Q1',
          question: 'Choose model?',
          multiSelect: false,
          options: [
            { label: 'NSGA-II', description: '' },
            { label: 'MOEA/D', description: '' },
          ],
        },
      ],
    },
  });

  // Multi-question numeric ordering: JSON has q1, q10, q2 (alphabetical Go map order)
  const orderedParams = {
    message: 'The agent has 3 questions.',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: { type: 'string', title: 'First?', oneOf: [{ const: '1', title: 'A' }, { const: '2', title: 'B' }] },
        q10: { type: 'string', title: 'Tenth?', oneOf: [{ const: '1', title: 'X' }] },
        q2: { type: 'string', title: 'Second?', oneOf: [{ const: '1', title: 'Y' }] },
        q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Second?' },
      },
    },
  };
  const parsedOrder = parseAgyElicitationQuestions(orderedParams);
  assert.deepEqual(parsedOrder.map((q) => q.question), ['First?', 'Second?', 'Tenth?']);

  // Single-select option selection
  const singleRes = await handleAgyElicitationRequest({
    toolCallId: 'call_single',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: { type: 'string', title: 'Preferred style?', oneOf: [{ const: '1', title: 'Concise' }, { const: '2', title: 'Detailed' }] },
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Preferred style?' },
      },
    },
  }, {
    canUseTool: async () => ({
      behavior: 'allow',
      updatedInput: { answers: { 'Preferred style?': 'Concise' } },
    }),
  });
  assert.deepEqual(singleRes, { action: 'accept', content: { q1: '1' } });

  // Single-select custom free-form answer -> q1_other only
  const customRes = await handleAgyElicitationRequest({
    requestedSchema: {
      type: 'object',
      properties: {
        q1: { type: 'string', title: 'Preferred style?', oneOf: [{ const: '1', title: 'Concise' }] },
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Preferred style?' },
      },
    },
  }, {
    canUseTool: async () => ({
      behavior: 'allow',
      updatedInput: { answers: { 'Preferred style?': 'Balanced with tables' } },
    }),
  });
  assert.deepEqual(customRes, { action: 'accept', content: { q1_other: 'Balanced with tables' } });

  // Multi-select with ", "-joined labels (including label with embedded ", ")
  const multiRes = await handleAgyElicitationRequest({
    requestedSchema: {
      type: 'object',
      properties: {
        q1: {
          type: 'array',
          title: 'Stacks?',
          items: {
            oneOf: [
              { const: '1', title: 'Python (NumPy, SciPy)' },
              { const: '2', title: 'R' },
              { const: '3', title: 'MATLAB' },
            ],
          },
        },
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Stacks?' },
      },
    },
  }, {
    canUseTool: async (_name, input) => {
      assert.equal(input.questions[0].multiSelect, true);
      return {
        behavior: 'allow',
        updatedInput: { answers: { 'Stacks?': 'Python (NumPy, SciPy), MATLAB' } },
      };
    },
  });
  assert.deepEqual(multiRes, { action: 'accept', content: { q1: ['1', '3'] } });

  // Free-form-only question (only q1_other exists)
  const freeOnlyRes = await handleAgyElicitationRequest({
    requestedSchema: {
      type: 'object',
      properties: {
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Target deadline?' },
      },
    },
  }, {
    canUseTool: async (_name, input) => {
      assert.equal(input.questions[0].question, 'Target deadline?');
      assert.deepEqual(input.questions[0].options, []);
      return {
        behavior: 'allow',
        updatedInput: { answers: { 'Target deadline?': 'Friday 18:00' } },
      };
    },
  });
  assert.deepEqual(freeOnlyRes, { action: 'accept', content: { q1_other: 'Friday 18:00' } });

  // User cancellation -> cancel
  const cancelRes = await handleAgyElicitationRequest(orderedParams, {
    canUseTool: async () => ({ behavior: 'deny', message: 'User cancelled the question' }),
  });
  assert.deepEqual(cancelRes, { action: 'cancel' });

  // Numeric/direct buildAgyElicitationContent fallback check
  const directContent = buildAgyElicitationContent(parsedOrder, { Q1: 'B', Q2: 'Y', Q3: 'X' });
  assert.deepEqual(directContent, { q1: '2', q2: '1', q10: '1' });
});

test('AgyAcpAdapter advertises elicitation, bridges update_steps -> TodoWrite and elicitation/create -> AskUserQuestion end-to-end', async () => {
  const tmp = makeTmpDir('agpool-elicit-e2e-');
  const poolFile = join(tmp, 'pool.json');
  const isoHome = join(tmp, 'iso-home');
  const fakeScript = join(tmp, 'fake-elicit-acp.mjs');
  const resultLog = join(tmp, 'elicit-result.json');
  const { spawn } = await import('node:child_process');

  writeFileSync(poolFile, JSON.stringify({ activeId: 'acct-a' }), 'utf8');
  writeFileSync(fakeScript, `
    import { readFileSync, writeFileSync } from 'node:fs';
    let buf = '';
    let promptId = null;
    let promptSession = null;
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    process.stdin.on('end', () => process.exit(0));
    process.stdin.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          writeFileSync(${JSON.stringify(resultLog)}, JSON.stringify({ initCaps: msg.params?.clientCapabilities || null }));
          send({ jsonrpc: '2.0', id: msg.id, result: { agentInfo: { version: 'mock-elicit-1' } } });
        } else if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'elicit-sess-1',
              models: { availableModels: ['gemini-4-carbon-high'], currentModelId: 'gemini-4-carbon-high' },
              modes: { currentModeId: 'default' },
            },
          });
        } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          promptId = msg.id;
          promptSession = msg.params.sessionId;
          // 1) Initial empty update_steps (should not emit broken empty TodoWrite), followed by populated update_steps
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: promptSession,
              update: { sessionUpdate: 'tool_call', toolCallId: 'call_step_1', name: 'update_steps', rawInput: { steps: [] }, status: 'in_progress' },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: promptSession,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'call_step_1',
                name: 'update_steps',
                rawInput: {
                  steps: [
                    { title: 'Analyze data', status: 'done' },
                    { title: 'Ask preference', status: 'in_progress' },
                    { title: 'Finish report', status: 'pending' },
                  ],
                },
                status: 'completed',
              },
            },
          });
          // 2) Server requests interactive user input via elicitation/create
          send({
            jsonrpc: '2.0',
            id: 9001,
            method: 'elicitation/create',
            params: {
              sessionId: promptSession,
              toolCallId: 'call_ask_1',
              mode: 'form',
              message: 'The agent has a question.',
              requestedSchema: {
                type: 'object',
                properties: {
                  q1: {
                    type: 'string',
                    title: 'Select solver?',
                    oneOf: [
                      { const: '1', title: 'Fast Heuristic' },
                      { const: '2', title: 'Exact MILP' },
                    ],
                  },
                  q1_other: {
                    type: 'string',
                    title: 'Other',
                    description: 'Optional free-form answer to: Select solver?',
                  },
                },
              },
            },
          });
        } else if (msg.id === 9001 && !msg.method) {
          const prev = JSON.parse((() => { try { return readFileSync(${JSON.stringify(resultLog)}, 'utf8'); } catch { return '{}'; } })());
          writeFileSync(${JSON.stringify(resultLog)}, JSON.stringify({ ...prev, elicitResult: msg.result }));
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: promptSession,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CHOICE=' + JSON.stringify(msg.result?.content || {}) } },
            },
          });
          send({
            jsonrpc: '2.0',
            id: promptId,
            result: { usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
          });
        }
      }
    });
  `, 'utf8');

  const spawnedChildren = [];
  const askCalls = [];
  const adapter = new AgyAcpAdapter({
    readActiveAccountId: () => readActivePoolAccountId(poolFile),
    isolatedHomeDir: isoHome,
    probeHotRelay: async () => ({ url: 'http://127.0.0.1:18090', active: true }),
    requestAutoSwitch: async () => ({ ok: true, action: 'none' }),
    findCli: () => process.execPath,
    spawnFn: (_exe, _args, spawnOpts) => {
      const ch = spawn(process.execPath, [fakeScript], spawnOpts);
      spawnedChildren.push(ch);
      return ch;
    },
  });

  try {
    const events = [];
    for await (const ev of adapter.runTurn({
      sessionKey: 'elicit-thread',
      cwd: tmp,
      prompt: 'run workflow and ask me',
      model: 'gemini-4-carbon-high',
      permissionMode: 'full-access',
      builtinMcpServers: false,
      skillsPluginPath: join(tmp, 'no-skills'),
      canUseTool: async (name, input) => {
        askCalls.push({ name, input });
        return {
          behavior: 'allow',
          updatedInput: {
            questions: input.questions,
            answers: { 'Select solver?': 'Exact MILP' },
          },
        };
      },
    })) {
      events.push(ev);
    }

    const recorded = JSON.parse(readFileSync(resultLog, 'utf8'));
    assert.deepEqual(recorded.initCaps?.elicitation, { form: {} });
    assert.deepEqual(recorded.elicitResult, { action: 'accept', content: { q1: '2' } });

    assert.equal(askCalls.length, 1);
    assert.equal(askCalls[0].name, 'AskUserQuestion');
    assert.equal(askCalls[0].input.questions[0].question, 'Select solver?');

    const todoUses = events.filter((e) => e.type === 'tool-use' && e.toolUse?.name === 'TodoWrite');
    assert.equal(todoUses.length, 1);
    assert.deepEqual(todoUses[0].toolUse.input.todos, [
      { content: 'Analyze data', status: 'completed' },
      { content: 'Ask preference', status: 'in_progress', activeForm: 'Ask preference' },
      { content: 'Finish report', status: 'pending' },
    ]);

    const txt = events.filter((e) => e.type === 'text-delta').map((e) => e.text).join('');
    assert.equal(txt, 'CHOICE={"q1":"2"}');
  } finally {
    await adapter.disposeAll().catch(() => {});
    await Promise.all(spawnedChildren.map((ch) => (
      ch.exitCode !== null || ch.signalCode !== null
        ? Promise.resolve()
        : new Promise((r) => { ch.once('exit', r); setTimeout(r, 1000); })
    )));
    unlinkJunction(join(isoHome, '.gemini', 'antigravity-cli'));
    rmSync(tmp, { recursive: true, force: true, maxRetries: 12, retryDelay: 50 });
  }
});
