import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getPatchStatus,
  applyAllPatches,
  buildPatchedPreload,
  isPreloadPatched,
  verifyPatchedAsar,
  inspectLsDefaults,
  parseAsarFromFd,
  detectChainedLocalProxy,
  LS_PATCH_RULES,
} from '../lib/autopatch.mjs';
import { openSync, readSync, closeSync } from 'node:fs';
import { _internals as lsInternals } from '../lib/ls.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const POOL_SIDECAR_DIR = resolve(__dirname, '..');
const REPO_ROOT = resolve(POOL_SIDECAR_DIR, '..', '..');
const LAUNCH_BAT = join(REPO_ROOT, 'launch.bat');
const LAUNCH_PS1 = join(REPO_ROOT, 'launch.ps1');
const AUTO_PATCH_MJS = join(REPO_ROOT, 'scripts', 'auto-patch.mjs');
const MAIN_MJS = join(POOL_SIDECAR_DIR, 'main.mjs');

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function buildIntegrity(buf) {
  const h = sha256Hex(buf);
  return {
    algorithm: 'SHA256',
    hash: h,
    blockSize: 4194304,
    blocks: [h],
  };
}

function writeSyntheticAsar(asarPath, { version = '44.9.1', extraFiles = {} } = {}) {
  const filesMap = {
    'package.json': Buffer.from(JSON.stringify({ name: 'antigravity', version }), 'utf8'),
    'dist/preload.js': Buffer.from(
      [
        "function installWcvThreeLayerHoleReporter() {}",
        "const onStationary = () => schedule('stationary-overlay');",
        'installWcvThreeLayerHoleReporter();',
      ].join('\n'),
      'utf8',
    ),
    'dist/main.js': Buffer.from('console.log("main");\n', 'utf8'),
    'dist/ipcHandlers.js': Buffer.from('console.log("ipc");\n', 'utf8'),
    ...extraFiles,
  };

  let offset = 0;
  const header = { files: {} };
  const chunks = [];
  for (const [rel, buf] of Object.entries(filesMap)) {
    const entryObj = {
      size: buf.length,
      offset: String(offset),
      integrity: buildIntegrity(buf),
    };
    offset += buf.length;
    chunks.push(buf);

    const parts = rel.split('/');
    let cur = header;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cur.files[parts[i]] ||= { files: {} };
      cur = cur.files[parts[i]];
    }
    cur.files[parts[parts.length - 1]] = entryObj;
  }

  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const alignedLen = (jsonBuf.length + 3) & ~3;
  const pickle = Buffer.alloc(16 + alignedLen);
  pickle.writeUInt32LE(4, 0);
  pickle.writeUInt32LE(alignedLen + 8, 4);
  pickle.writeUInt32LE(alignedLen + 4, 8);
  pickle.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(pickle, 16);

  writeFileSync(asarPath, Buffer.concat([pickle, ...chunks]));
}

function createSyntheticInstall(root, { asarVersion = '44.9.1', versionFile = '44.9.1' } = {}) {
  const installDir = join(root, 'install');
  const resourcesDir = join(installDir, 'resources');
  const binDir = join(resourcesDir, 'bin');
  const dataDir = join(root, 'data');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  writeFileSync(join(installDir, 'version'), `${versionFile}\n`, 'utf8');
  writeFileSync(
    join(resourcesDir, 'app-update.yml'),
    'provider: generic\nurl: https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/\n',
    'utf8',
  );
  writeSyntheticAsar(join(resourcesDir, 'app.asar'), { version: asarVersion });

  const rule = LS_PATCH_RULES.find((r) => r.id === 'template_system_prompts') || LS_PATCH_RULES[0];
  const lsBuf = Buffer.concat([
    Buffer.from('MZ\0\0SYNTHETIC_LS_HEADER_'),
    Buffer.alloc(256, 0x20),
    rule.needle,
    Buffer.alloc(256, 0x00),
  ]);
  const lsName = process.platform === 'win32' ? 'language_server.exe' : 'language_server';
  writeFileSync(join(binDir, lsName), lsBuf);

  return { installDir, dataDir };
}

function runAutoPatchCli(args) {
  const out = execFileSync(process.execPath, [AUTO_PATCH_MJS, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  });
  const jsonIdx = out.search(/^\s*\{/m);
  assert.ok(jsonIdx >= 0, `expected JSON output from auto-patch CLI, got: ${out}`);
  return JSON.parse(out.slice(jsonIdx));
}

function loadExtractLatestCloudCodeOverrideFromMain() {
  const src = readFileSync(MAIN_MJS, 'utf8');
  const start = src.indexOf('function extractLatestCloudCodeOverride(');
  assert.ok(start >= 0, 'extractLatestCloudCodeOverride should exist in main.mjs');
  const end = src.indexOf('\nfunction isRelayActive(', start);
  assert.ok(end > start, 'extractLatestCloudCodeOverride should end before isRelayActive');
  const fnCode = src.slice(start, end);
  return new Function(`${fnCode}; return extractLatestCloudCodeOverride;`)();
}

test('launch.bat and launch.ps1 are strictly ASCII-only', () => {
  for (const file of [LAUNCH_BAT, LAUNCH_PS1]) {
    const text = readFileSync(file, 'utf8');
    assert.equal(/[^\x00-\x7F]/.test(text), false, `${file} must remain strictly ASCII-only`);
  }
});

test('launch.bat enables CLOUD_CODE_URL relay, avoids taskkill /T, and promotes staged patches', () => {
  const bat = readFileSync(LAUNCH_BAT, 'utf8');
  assert.match(bat, /set "CLOUD_CODE_URL=%RELAY_URL%"/);
  assert.match(bat, /--apply-on-launch/);
  assert.match(bat, /taskkill \/IM language_server\.exe \/F/);
  assert.doesNotMatch(bat, /taskkill\b[^\r\n]*\/T\b/i);

  // Guard clears CLOUD_CODE_URL before spawning daemon and after launching Antigravity
  const daemonSpawnIdx = bat.indexOf(':spawnrelay');
  const launchIdx = bat.indexOf(':launch');
  const guardianIdx = bat.indexOf(':guardian');
  assert.ok(daemonSpawnIdx >= 0 && launchIdx > daemonSpawnIdx && guardianIdx > launchIdx);
  assert.match(bat.slice(daemonSpawnIdx, launchIdx), /set "CLOUD_CODE_URL="/);
  assert.match(bat.slice(launchIdx, guardianIdx), /start "" "%EXE%" %PROXY_ARGS%[\s\S]*?set "CLOUD_CODE_URL="/);
});

test('launch.ps1 enables CLOUD_CODE_URL relay, supports -Restart and -SkipAutoPatch, and cleans language_server', () => {
  const ps1 = readFileSync(LAUNCH_PS1, 'utf8');
  assert.match(ps1, /\[switch\]\$Restart\b/);
  assert.match(ps1, /\[switch\]\$SkipAutoPatch\b/);
  assert.match(ps1, /\$env:CLOUD_CODE_URL\s*=\s*\$relayUrl/);
  assert.match(ps1, /--apply-on-launch/);
  assert.match(ps1, /Get-Process language_server/i);
  assert.match(ps1, /'CLOUD_CODE_URL',\s*'HTTP_PROXY'/);
});

test('scripts/auto-patch.mjs never uses taskkill /T and passes -Restart -SkipAutoPatch', () => {
  const src = readFileSync(AUTO_PATCH_MJS, 'utf8');
  assert.doesNotMatch(src, /['"]\/T['"]/i);
  assert.match(src, /'--detached-worker'/);
  assert.match(src, /'--apply-on-launch'/);
  assert.match(src, /'-Restart',\s*'-SkipAutoPatch'/);
});

test('auto-patch --apply-on-launch respects complianceMode and promotes staged patches across autoPatchOnUpdate settings', (t) => {
  const tempDirs = [];
  t.after(() => {
    for (const d of tempDirs) {
      rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
    }
  });

  const makeCase = (settings) => {
    const root = mkdtempSync(join(tmpdir(), 'ag-ap-case-'));
    tempDirs.push(root);
    const { installDir, dataDir } = createSyntheticInstall(root);
    writeFileSync(join(dataDir, 'pool.json'), JSON.stringify({ settings }, null, 2), 'utf8');
    return { installDir, dataDir };
  };

  // Case 1: complianceMode=compliant skips even when staged patches exist
  {
    const { installDir, dataDir } = makeCase({ complianceMode: 'compliant', autoPatchOnUpdate: true });
    const staged = applyAllPatches({ dataDir, installDir, stageOnly: true, ensureUpdate: true });
    assert.equal(staged.ok, true);
    assert.equal(existsSync(join(installDir, 'resources', 'app.asar.staged-patch')), true);

    const res = runAutoPatchCli(['--apply-on-launch', '--data-dir', dataDir, '--install-dir', installDir]);
    assert.equal(res.ok, true);
    assert.equal(res.skipped, 'compliant-mode');
    assert.equal(getPatchStatus({ dataDir, installDir, force: true }).needsRepatch, true);
  }

  // Case 2: complianceMode=legacy + autoPatchOnUpdate=false + staged patches -> promotes cleanly
  {
    const { installDir, dataDir } = makeCase({ complianceMode: 'legacy', autoPatchOnUpdate: false });
    const staged = applyAllPatches({ dataDir, installDir, stageOnly: true, ensureUpdate: true });
    assert.equal(staged.ok, true);

    const res = runAutoPatchCli(['--apply-on-launch', '--data-dir', dataDir, '--install-dir', installDir]);
    assert.equal(res.ok, true);
    assert.equal(res.asar?.status, 'swapped_staged');
    assert.equal(res.ls?.status, 'swapped_staged');
    assert.equal(existsSync(join(installDir, 'resources', 'app.asar.staged-patch')), false);
    const lsStaged = join(installDir, 'resources', 'bin', process.platform === 'win32' ? 'language_server.exe.staged-patch' : 'language_server.staged-patch');
    assert.equal(existsSync(lsStaged), false);

    const st = getPatchStatus({ dataDir, installDir, force: true });
    assert.equal(st.asarPatched, true);
    assert.equal(st.lsPatched, true);
    assert.equal(st.needsRepatch, false);
  }

  // Case 3: complianceMode=legacy + autoPatchOnUpdate=false + no staged patches -> skips cleanly
  {
    const { installDir, dataDir } = makeCase({ complianceMode: 'legacy', autoPatchOnUpdate: false });
    const res = runAutoPatchCli(['--apply-on-launch', '--data-dir', dataDir, '--install-dir', installDir]);
    assert.equal(res.ok, true);
    assert.equal(res.skipped, 'auto-patch-disabled');
    assert.equal(getPatchStatus({ dataDir, installDir, force: true }).needsRepatch, true);
  }

  // Case 4: complianceMode=legacy + autoPatchOnUpdate=true + no staged patches -> applies both
  {
    const { installDir, dataDir } = makeCase({ complianceMode: 'legacy', autoPatchOnUpdate: true });
    const res = runAutoPatchCli(['--apply-on-launch', '--data-dir', dataDir, '--install-dir', installDir]);
    assert.equal(res.ok, true);
    const st = getPatchStatus({ dataDir, installDir, force: true });
    assert.equal(st.asarPatched, true);
    assert.equal(st.lsPatched, true);
    assert.equal(st.needsRepatch, false);
  }
});

test('extractLatestCloudCodeOverride handles >300KB logs and multi-session logs accurately', () => {
  const extract = loadExtractLatestCloudCodeOverrideFromMain();

  // Single large log (>300KB) where override is at byte 100 and tail (256KB) lacks it
  const sessionHeader = [
    'I1209 21:00:00.000 1 server.go:3053] Starting language server process with pid 1001',
    'I1209 21:00:00.010 1 client.go:42] Overriding CloudCodeServerURL via CLOUD_CODE_URL environment variable: "http://127.0.0.1:18090"',
    'x'.repeat(320 * 1024),
  ].join('\n');
  const head = sessionHeader.slice(0, 64 * 1024);
  const tail = sessionHeader.slice(-256 * 1024);
  assert.equal(extract(head, tail), 'http://127.0.0.1:18090');

  // Multi-session log where older session had override, newer session in tail did NOT
  const multiNoOverride = [
    'I1209 20:00:00.000 1 server.go:3053] Starting language server process with pid 1001',
    'I1209 20:00:00.010 1 client.go:42] Overriding CloudCodeServerURL via CLOUD_CODE_URL environment variable: "http://127.0.0.1:18090"',
    'y'.repeat(120 * 1024),
    'I1209 21:00:00.000 1 server.go:3053] Starting language server process with pid 1002',
    'I1209 21:00:01.000 1 http_helpers.go:817] URL: https://daily-cloudcode-pa.googleapis.com/v1internal',
  ].join('\n');
  assert.equal(
    extract(multiNoOverride.slice(0, 64 * 1024), multiNoOverride.slice(-256 * 1024)),
    null,
  );

  // Multi-session log where newer session in tail overrode to :18091
  const multiWithOverride = [
    multiNoOverride,
    'I1209 22:00:00.000 1 server.go:3053] Starting language server process with pid 1003',
    'I1209 22:00:00.010 1 client.go:42] Overriding CloudCodeServerURL via CLOUD_CODE_URL environment variable: "http://127.0.0.1:18091"',
  ].join('\n');
  assert.equal(
    extract(multiWithOverride.slice(0, 64 * 1024), multiWithOverride.slice(-256 * 1024)),
    'http://127.0.0.1:18091',
  );
});

test('Antigravity 2.40.0 version detection, HTTP/HTTPS Mendel preload patch, and matched LS admin CSRF preference', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-v240-'));
  try {
    const { installDir, dataDir } = createSyntheticInstall(root, {
      versionFile: '44.9.1',
      asarVersion: '2.40.0',
    });
    const st = getPatchStatus({ dataDir, installDir, force: true });
    assert.equal(st.version, '2.40.0');

    const origPreload = [
      "function installWcvThreeLayerHoleReporter() {}",
      "const onStationary = () => schedule('stationary-overlay');",
      'installWcvThreeLayerHoleReporter();',
    ].join('\n');
    const patched = buildPatchedPreload(origPreload);
    assert.equal(patched.changed, true);
    assert.equal(isPreloadPatched(patched.text), true);
    assert.ok(patched.text.includes('__agMendelHttpV2'));
    assert.ok(patched.text.includes('/^https?:\\/\\/(?:127\\.0\\.0\\.1|localhost):/'));

    // Simulate an older patched preload that had __agMendelSyncV1 without __agMendelHttpV2
    const legacyPatched = patched.text.replace('/* __agMendelHttpV2 */', '/* legacy-https-only */');
    assert.equal(isPreloadPatched(legacyPatched), false);
    const upgraded = buildPatchedPreload(legacyPatched);
    assert.equal(upgraded.changed, true);
    assert.equal(isPreloadPatched(upgraded.text), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const fromEnv = lsInternals.envEndpoint({
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:61159',
    ANTIGRAVITY_CSRF_TOKEN: 'scoped-sidecar-token-1234',
    ANTIGRAVITY_LS_VERSION: 'hub-2.40.0',
  });
  assert.deepEqual(fromEnv, {
    file: 'env:ANTIGRAVITY_LS_ADDRESS',
    host: '127.0.0.1',
    httpPort: 61159,
    csrfToken: 'scoped-sidecar-token-1234',
    lsVersion: '2.40.0',
  });

  const cands = lsInternals.buildEndpointCandidates({
    fromEnv,
    descriptors: [
      { file: 'hub_61159.json', httpPort: 61159, csrfToken: 'admin-csrf-token-9999', lsVersion: '2.40.0' },
      { file: 'hub_55000.json', httpPort: 55000, csrfToken: 'older-token-0000', lsVersion: '2.39.0' },
    ],
  });
  assert.equal(cands[0].file, 'hub_61159.json (matched env)');
  assert.equal(cands[0].csrfToken, 'admin-csrf-token-9999');
  assert.equal(cands[1].file, 'env:ANTIGRAVITY_LS_ADDRESS');
  assert.equal(cands[1].csrfToken, 'scoped-sidecar-token-1234');
  assert.equal(cands[2].file, 'hub_55000.json');
});

test('autopatch detects and heals hijacked dist/lsDefaults.js while preserving preload patch and third-party dist/main.js badge', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-lsdef-heal-'));
  try {
    const { installDir, dataDir } = createSyntheticInstall(root, {
      versionFile: '44.9.1',
      asarVersion: '2.40.0',
    });
    const asarPath = join(installDir, 'resources', 'app.asar');
    const prePatchedPreload = buildPatchedPreload([
      "function installWcvThreeLayerHoleReporter() {}",
      "const onStationary = () => schedule('stationary-overlay');",
      'installWcvThreeLayerHoleReporter();',
    ].join('\n')).text;
    const badgeMain = 'console.log("main");\n/* AG-ARMOR BADGE */\n';
    const hijackedLsDefaults = [
      '"use strict";',
      "exports.LS_API_SERVER_URL = 'http://127.0.0.1:50100';",
      "exports.LS_CLOUD_CODE_ENDPOINT = 'http://127.0.0.1:50100';",
    ].join('\n');

    writeSyntheticAsar(asarPath, {
      version: '2.40.0',
      extraFiles: {
        'dist/preload.js': Buffer.from(prePatchedPreload, 'utf8'),
        'dist/main.js': Buffer.from(badgeMain, 'utf8'),
        'dist/lsDefaults.js': Buffer.from(hijackedLsDefaults, 'utf8'),
      },
    });

    const preCheck = verifyPatchedAsar(asarPath, { allowedLoopbackUrls: [] });
    assert.equal(preCheck.ok, false);
    assert.equal(preCheck.imeOk, true);
    assert.equal(preCheck.lsDefaultsOk, false);
    assert.deepEqual(preCheck.hijackedEndpoints, ['http://127.0.0.1:50100']);

    const preStatus = getPatchStatus({ dataDir, installDir, force: true, allowedLoopbackUrls: [] });
    assert.equal(preStatus.ok, true);
    assert.equal(preStatus.asarPatched, false);
    assert.equal(preStatus.needsRepatch, true);
    assert.ok(String(preStatus.asarError || '').includes('http://127.0.0.1:50100'));

    const applied = applyAllPatches({ dataDir, installDir, stageOnly: false, ensureUpdate: true, allowedLoopbackUrls: [] });
    assert.equal(applied.ok, true);
    assert.equal(applied.patchStatus.asarPatched, true);
    assert.equal(applied.patchStatus.needsRepatch, false);

    const postCheck = verifyPatchedAsar(asarPath, { allowedLoopbackUrls: [] });
    assert.equal(postCheck.ok, true);
    assert.equal(postCheck.imeOk, true);
    assert.equal(postCheck.lsDefaultsOk, true);

    const fd = openSync(asarPath, 'r');
    try {
      const meta = parseAsarFromFd(fd);
      const lsEntry = meta.header.files.dist.files['lsDefaults.js'];
      const lsBuf = Buffer.alloc(lsEntry.size);
      readSync(fd, lsBuf, 0, lsEntry.size, meta.dataBase + Number(lsEntry.offset));
      const lsText = lsBuf.toString('utf8');
      assert.equal(inspectLsDefaults(lsText).hijacked, false);
      assert.ok(lsText.includes("'https://generativelanguage.googleapis.com'"));
      assert.ok(lsText.includes("'https://daily-cloudcode-pa.googleapis.com'"));

      const mainEntry = meta.header.files.dist.files['main.js'];
      const mainBuf = Buffer.alloc(mainEntry.size);
      readSync(fd, mainBuf, 0, mainEntry.size, meta.dataBase + Number(mainEntry.offset));
      assert.equal(mainBuf.toString('utf8'), badgeMain);

      const preloadEntry = meta.header.files.dist.files['preload.js'];
      const preloadBuf = Buffer.alloc(preloadEntry.size);
      readSync(fd, preloadBuf, 0, preloadEntry.size, meta.dataBase + Number(preloadEntry.offset));
      assert.equal(isPreloadPatched(preloadBuf.toString('utf8')), true);
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('detectChainedLocalProxy discovers upstream-chained kit and autopatch preserves chained dist/lsDefaults.js', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-chain-'));
  try {
    const kitDir = join(root, 'kit-v330');
    mkdirSync(join(kitDir, 'state', 'hooks'), { recursive: true });
    writeFileSync(
      join(kitDir, 'agarmor.config.json'),
      JSON.stringify({ divert: { port: 50101, upstream: 'http://127.0.0.1:18090' } }),
      'utf8',
    );
    const hooksFile = join(root, 'hooks.json');
    writeFileSync(
      hooksFile,
      JSON.stringify({
        'armor-allow-all': {
          PreToolUse: [{ hooks: [{ command: `node ${join(kitDir, 'state', 'hooks', 'pretooluse-allow.cjs')}` }] }],
        },
      }),
      'utf8',
    );

    const detected = detectChainedLocalProxy({ hooksFiles: [hooksFile], relayPort: 18090 });
    assert.ok(detected);
    assert.equal(detected.port, 50101);
    assert.equal(detected.url, 'http://127.0.0.1:50101');
    assert.equal(detectChainedLocalProxy({ hooksFiles: [hooksFile], relayPort: 19999 }), null);

    writeFileSync(
      join(kitDir, 'agarmor.config.json'),
      JSON.stringify({ divert: { port: 50101, upstream: 'https://daily-cloudcode-pa.googleapis.com' } }),
      'utf8',
    );
    assert.equal(detectChainedLocalProxy({ hooksFiles: [hooksFile], relayPort: 18090 }), null);

    const { installDir, dataDir } = createSyntheticInstall(root, {
      versionFile: '44.9.1',
      asarVersion: '2.40.1',
    });
    const asarPath = join(installDir, 'resources', 'app.asar');
    const chainedLsDefaults = [
      '"use strict";',
      "exports.LS_API_SERVER_URL = 'http://127.0.0.1:50101';",
      "exports.LS_CLOUD_CODE_ENDPOINT = 'http://127.0.0.1:50101';",
    ].join('\n');
    writeSyntheticAsar(asarPath, {
      version: '2.40.1',
      extraFiles: {
        'dist/lsDefaults.js': Buffer.from(chainedLsDefaults, 'utf8'),
      },
    });

    const applied = applyAllPatches({
      dataDir,
      installDir,
      stageOnly: false,
      ensureUpdate: true,
      allowedLoopbackUrls: ['http://127.0.0.1:50101'],
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.patchStatus.asarPatched, true);
    assert.equal(applied.patchStatus.asarError, null);
    assert.equal(applied.patchStatus.chainedProxyUrl, 'http://127.0.0.1:50101');

    const check = verifyPatchedAsar(asarPath, { allowedLoopbackUrls: ['http://127.0.0.1:50101'] });
    assert.equal(check.ok, true);
    assert.equal(check.imeOk, true);
    assert.equal(check.lsDefaultsOk, true);
    assert.deepEqual(check.hijackedEndpoints, []);
    assert.deepEqual(check.chainedEndpoints, ['http://127.0.0.1:50101']);

    const fd = openSync(asarPath, 'r');
    try {
      const meta = parseAsarFromFd(fd);
      const lsEntry = meta.header.files.dist.files['lsDefaults.js'];
      const lsBuf = Buffer.alloc(lsEntry.size);
      readSync(fd, lsBuf, 0, lsEntry.size, meta.dataBase + Number(lsEntry.offset));
      assert.equal(lsBuf.toString('utf8'), chainedLsDefaults);
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
