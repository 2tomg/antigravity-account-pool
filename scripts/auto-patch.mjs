#!/usr/bin/env node
/**
 * Antigravity Account Pool — auto-update & post-update auto-patch CLI.
 *
 * Modes:
 *   --resolve-cloud-code-url Print active chained frontend proxy URL (if chaining into relay) or relay URL
 *   --status                 Inspect update config & patch integrity (JSON)
 *   --enable-update     Restore official app-update.yml URL
 *   --stage             Stage verified app.asar & language_server patches without locking/killing
 *   --apply             Apply patches in-place (falls back to staging if Antigravity holds locks)
 *   --apply-on-launch   Promote staged patches (or auto-repatch if enabled) while Antigravity is closed
 *   --restore           Restore official unmodified app.asar & language_server binaries from backup
 *   --swap-and-relaunch Close Antigravity, wait for unlock, promote staged patches, relaunch via launch.ps1
 */

import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  rawFs,
  cleanChildEnv,
  resolveAntigravityPaths,
  getPatchStatus,
  ensureAutoUpdateEnabled,
  applyAllPatches,
  restoreOfficialBinaries,
  isAntigravityRunning,
  detectChainedLocalProxy,
  readConfiguredRelayPort,
} from '../sidecars/pool/lib/autopatch.mjs';

const { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } = rawFs;

const rawArgs = process.argv.slice(2);
function argValue(flag, fallback = null) {
  const idx = rawArgs.indexOf(flag);
  return idx >= 0 && rawArgs[idx + 1] && !rawArgs[idx + 1].startsWith('--')
    ? rawArgs[idx + 1]
    : fallback;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = dirname(__dirname);
const LOCAL_DATA = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
const DATA_DIR = argValue('--data-dir') || process.env.ANTIGRAVITY_POOL_DATA_DIR || join(LOCAL_DATA, 'AntigravityAccountPool');
const INSTALL_DIR = argValue('--install-dir') || null;
const LOG_DIR = join(DATA_DIR, 'logs');
const LOG_FILE = join(LOG_DIR, 'autopatch.log');

function logLine(msg) {
  const line = `${new Date().toISOString()} [auto-patch] ${msg}`;
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    appendFileSync(LOG_FILE, `${line}\n`, 'utf8');
  } catch { /* ignore */ }
  console.log(line);
}

function quoteWinArg(arg) {
  const s = String(arg ?? '');
  if (s.length === 0) return '""';
  if (!/[\s"&|<>^()]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function spawnDetachedSelfViaWmi(forwardArgs = []) {
  const nodeBin = process.execPath;
  const scriptFile = fileURLToPath(import.meta.url);
  const cmdLine = [nodeBin, scriptFile, ...forwardArgs, '--detached-worker'].map(quoteWinArg).join(' ');
  const psScript = [
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly;',
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:AG_DETACHED_CMD; ProcessStartupInformation = $si };',
    'if ($r.ReturnValue -ne 0) { exit ([int]$r.ReturnValue) };',
    'Write-Output ("PID=" + $r.ProcessId)',
  ].join(' ');
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      {
        env: { ...cleanChildEnv(), AG_DETACHED_CMD: cmdLine },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000,
      },
    );
    const m = String(out || '').match(/PID=(\d+)/);
    return { ok: true, pid: m ? Number(m[1]) : null };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function canOpenWritable(filePath) {
  if (!existsSync(filePath)) return true;
  try {
    const fd = openSync(filePath, 'r+');
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

function killTargetImages() {
  // Never pass /T to taskkill here: killing Antigravity's process tree would
  // terminate helper scripts or terminals launched from inside Antigravity.
  for (const img of ['Antigravity.exe', 'language_server.exe']) {
    try {
      execFileSync('taskkill', ['/IM', img, '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 4000,
      });
    } catch { /* not running */ }
  }
}

function closeAntigravityProcesses() {
  if (process.platform !== 'win32') return;
  logLine('closing Antigravity.exe and language_server.exe');
  try {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Get-Process Antigravity -ErrorAction SilentlyContinue | ForEach-Object { $_.CloseMainWindow() | Out-Null }',
      ],
      { windowsHide: true, timeout: 4000 },
    );
  } catch { /* ignore */ }

  const deadlineClose = Date.now() + 2000;
  while (Date.now() < deadlineClose && isAntigravityRunning()) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }

  killTargetImages();
  logLine('close signal sent to Antigravity processes');
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(10, ms));
}

function swapAndRelaunch({ relaunch = true } = {}) {
  const paths = resolveAntigravityPaths(INSTALL_DIR);
  if (!existsSync(paths.asarPath) || !existsSync(paths.lsPath)) {
    throw new Error(`Antigravity binaries not found under ${paths.installDir}`);
  }

  logLine(`swap-and-relaunch starting (installDir=${paths.installDir}, pid=${process.pid})`);

  // Pre-stage verified artifacts while Antigravity may still hold file locks
  const staged = applyAllPatches({
    dataDir: DATA_DIR,
    installDir: paths.installDir,
    stageOnly: true,
    ensureUpdate: true,
    log: logLine,
  });
  if (!staged.ok) {
    throw new Error(`Pre-staging failed: ${staged.error}`);
  }

  closeAntigravityProcesses();

  const waitStart = Date.now();
  const deadline = waitStart + 18000;
  let retriedKill = false;
  let unlocked = false;
  while (Date.now() < deadline) {
    if (
      !isAntigravityRunning()
      && canOpenWritable(paths.asarPath)
      && canOpenWritable(paths.lsPath)
    ) {
      unlocked = true;
      break;
    }
    if (!retriedKill && Date.now() - waitStart >= 5000) {
      retriedKill = true;
      logLine('binaries still locked after 5s; retrying taskkill without /T');
      killTargetImages();
    }
    sleepSync(250);
  }
  logLine(`unlock wait finished (unlocked=${unlocked}, elapsedMs=${Date.now() - waitStart})`);

  const applied = applyAllPatches({
    dataDir: DATA_DIR,
    installDir: paths.installDir,
    stageOnly: false,
    ensureUpdate: true,
    log: logLine,
  });

  if (!applied.ok || applied.locked || applied.patchStatus?.needsRepatch) {
    throw new Error(
      `Failed to finish unlocked swap (locked=${applied.locked}, needsRepatch=${applied.patchStatus?.needsRepatch}, err=${applied.error})`,
    );
  }

  logLine(`swap complete (version=${applied.version}, asar=${applied.asar?.status}, ls=${applied.ls?.status})`);

  if (relaunch) {
    const launchPs1 = join(PLUGIN_ROOT, 'launch.ps1');
    const launchBat = join(PLUGIN_ROOT, 'launch.bat');
    sleepSync(600);
    let launched = false;
    if (existsSync(launchPs1)) {
      try {
        const out = execFileSync(
          'powershell.exe',
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launchPs1, '-Restart', '-SkipAutoPatch'],
          {
            env: cleanChildEnv(),
            encoding: 'utf8',
            windowsHide: true,
            timeout: 30000,
          },
        );
        const summaryLine = String(out || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-3)
          .join(' | ');
        logLine(`relaunched Antigravity via ${launchPs1} (${summaryLine || 'ok'})`);
        launched = true;
      } catch (err) {
        const msg = err?.stderr || err?.stdout || err?.message || String(err);
        logLine(`launch.ps1 relaunch failed (${String(msg).trim()}); falling back to launch.bat`);
      }
    }
    if (!launched && existsSync(launchBat)) {
      const child = spawn('cmd.exe', ['/c', launchBat], {
        detached: true,
        env: { ...cleanChildEnv(), POOL_NO_GUARD: '1', POOL_NO_PAUSE: '1' },
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      logLine(`relaunched Antigravity via ${launchBat} (pid=${child.pid})`);
      launched = true;
    }
    if (!launched) {
      logLine('WARNING: neither launch.ps1 nor launch.bat succeeded for relaunch');
    }
  }

  return applied;
}

function applyOnLaunch({ dataDir = DATA_DIR, installDir = INSTALL_DIR } = {}) {
  let settings = {};
  try {
    const poolFile = join(dataDir, 'pool.json');
    if (existsSync(poolFile)) {
      const parsed = JSON.parse(readFileSync(poolFile, 'utf8'));
      if (parsed?.settings && typeof parsed.settings === 'object') {
        settings = parsed.settings;
      }
    }
  } catch { /* ignore */ }

  if (settings.complianceMode === 'compliant') {
    logLine('apply-on-launch skipped (complianceMode=compliant)');
    return { ok: true, skipped: 'compliant-mode' };
  }

  const paths = resolveAntigravityPaths(installDir);
  if (!existsSync(paths.asarPath) || !existsSync(paths.lsPath)) {
    return { ok: true, skipped: 'not-installed', installDir: paths.installDir };
  }

  const hasStaged = existsSync(paths.asarStagedPath) || existsSync(paths.lsStagedPath);
  if (!hasStaged) {
    if (settings.autoPatchOnUpdate === false) {
      logLine('apply-on-launch skipped (autoPatchOnUpdate=false and no staged files)');
      return { ok: true, skipped: 'auto-patch-disabled' };
    }
    const st = getPatchStatus({ dataDir, installDir: paths.installDir, force: false });
    if (!st.installed || !st.needsRepatch) {
      return { ok: true, skipped: 'already-patched', patchStatus: st };
    }
  }

  const requireIdleProcess = !installDir;
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const procIdle = !requireIdleProcess || !isAntigravityRunning();
    if (procIdle && canOpenWritable(paths.asarPath) && canOpenWritable(paths.lsPath)) {
      break;
    }
    sleepSync(200);
  }

  logLine(`apply-on-launch applying patches (hasStaged=${hasStaged}, installDir=${paths.installDir})`);
  return applyAllPatches({
    dataDir,
    installDir: paths.installDir,
    stageOnly: false,
    ensureUpdate: true,
    log: logLine,
  });
}

async function resolveEffectiveCloudCodeUrl({ relayPort = null, dataDir = DATA_DIR, timeoutMs = 1500 } = {}) {
  const effectivePort = Number(relayPort || readConfiguredRelayPort(dataDir)) || 18090;
  const fallbackUrl = `http://127.0.0.1:${effectivePort}`;
  const chained = detectChainedLocalProxy({ relayPort: effectivePort, dataDir });
  if (!chained) return fallbackUrl;
  const probeUrl = `http://127.0.0.1:${chained.port}${chained.alivePath || '/__agarmor_alive'}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(probeUrl, { signal: ac.signal });
    if (res.ok) return chained.url;
  } catch { /* fall back to direct relay URL */ } finally {
    clearTimeout(timer);
  }
  return fallbackUrl;
}

const argv = new Set(rawArgs);
const noRelaunch = argv.has('--no-relaunch');

try {
  if (argv.has('--resolve-cloud-code-url')) {
    const url = await resolveEffectiveCloudCodeUrl({
      relayPort: argValue('--relay-port'),
      dataDir: DATA_DIR,
    });
    console.log(url);
    process.exit(0);
  } else if (argv.has('--enable-update')) {
    const upd = ensureAutoUpdateEnabled(resolveAntigravityPaths(INSTALL_DIR));
    const st = getPatchStatus({ dataDir: DATA_DIR, installDir: INSTALL_DIR, force: true });
    console.log(JSON.stringify({ ok: upd.ok, update: upd, patchStatus: st }, null, 2));
    process.exit(upd.ok ? 0 : 1);
  } else if (argv.has('--stage')) {
    const res = applyAllPatches({
      dataDir: DATA_DIR,
      installDir: INSTALL_DIR,
      stageOnly: true,
      ensureUpdate: true,
      log: logLine,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } else if (argv.has('--apply')) {
    const res = applyAllPatches({
      dataDir: DATA_DIR,
      installDir: INSTALL_DIR,
      stageOnly: false,
      ensureUpdate: true,
      log: logLine,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } else if (argv.has('--apply-on-launch')) {
    const res = applyOnLaunch({ dataDir: DATA_DIR, installDir: INSTALL_DIR });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } else if (argv.has('--restore')) {
    const res = restoreOfficialBinaries({
      dataDir: DATA_DIR,
      installDir: INSTALL_DIR,
      log: logLine,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } else if (argv.has('--swap-and-relaunch')) {
    if (process.platform === 'win32' && !argv.has('--detached-worker') && !argv.has('--in-place')) {
      const wmi = spawnDetachedSelfViaWmi(rawArgs);
      if (wmi.ok) {
        logLine(`handed off swap-and-relaunch to detached WMI worker (pid=${wmi.pid})`);
        console.log(JSON.stringify({ ok: true, handedOff: true, pid: wmi.pid }, null, 2));
        process.exit(0);
      }
      logLine(`WMI detached handoff failed (${wmi.error}); continuing in-place`);
    }
    const res = swapAndRelaunch({ relaunch: !noRelaunch });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  } else {
    const st = getPatchStatus({ dataDir: DATA_DIR, installDir: INSTALL_DIR, force: argv.has('--status') });
    console.log(JSON.stringify(st, null, 2));
    process.exit(st.ok ? 0 : 1);
  }
} catch (err) {
  logLine(`ERROR: ${err?.stack || err}`);
  console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
  process.exit(1);
}
