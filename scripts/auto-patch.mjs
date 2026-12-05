#!/usr/bin/env node
/**
 * Antigravity Account Pool — auto-update & post-update auto-patch CLI.
 *
 * Modes:
 *   --status            Inspect update config & patch integrity (JSON)
 *   --enable-update     Restore official app-update.yml URL
 *   --stage             Stage verified app.asar & language_server patches without locking/killing
 *   --apply             Apply patches in-place (falls back to staging if Antigravity holds locks)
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
  isAntigravityRunning,
} from '../sidecars/pool/lib/autopatch.mjs';

const { appendFileSync, closeSync, existsSync, mkdirSync, openSync } = rawFs;

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = dirname(__dirname);
const LOCAL_DATA = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
const DATA_DIR = process.env.ANTIGRAVITY_POOL_DATA_DIR || join(LOCAL_DATA, 'AntigravityAccountPool');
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

function closeAntigravityProcesses() {
  if (process.platform !== 'win32') return;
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

  for (const img of ['Antigravity.exe', 'language_server.exe']) {
    try {
      execFileSync('taskkill', ['/IM', img, '/F', '/T'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 4000,
      });
    } catch { /* not running */ }
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(10, ms));
}

function swapAndRelaunch({ relaunch = true } = {}) {
  const paths = resolveAntigravityPaths();
  if (!existsSync(paths.asarPath) || !existsSync(paths.lsPath)) {
    throw new Error(`Antigravity binaries not found under ${paths.installDir}`);
  }

  logLine(`swap-and-relaunch starting (installDir=${paths.installDir})`);

  // Pre-stage verified artifacts while Antigravity may still hold file locks
  const staged = applyAllPatches({
    dataDir: DATA_DIR,
    stageOnly: true,
    ensureUpdate: true,
    log: logLine,
  });
  if (!staged.ok) {
    throw new Error(`Pre-staging failed: ${staged.error}`);
  }

  closeAntigravityProcesses();

  const deadline = Date.now() + 18000;
  while (Date.now() < deadline) {
    if (
      !isAntigravityRunning()
      && canOpenWritable(paths.asarPath)
      && canOpenWritable(paths.lsPath)
    ) {
      break;
    }
    sleepSync(250);
  }

  const applied = applyAllPatches({
    dataDir: DATA_DIR,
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
    if (existsSync(launchPs1)) {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launchPs1],
        {
          detached: true,
          env: cleanChildEnv(),
          stdio: 'ignore',
          windowsHide: true,
        },
      );
      child.unref();
      logLine(`relaunched Antigravity via ${launchPs1} (pid=${child.pid})`);
    } else if (existsSync(launchBat)) {
      const child = spawn('cmd.exe', ['/c', launchBat], {
        detached: true,
        env: cleanChildEnv(),
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      logLine(`relaunched Antigravity via ${launchBat} (pid=${child.pid})`);
    }
  }

  return applied;
}

const argv = new Set(process.argv.slice(2));
const noRelaunch = argv.has('--no-relaunch');

try {
  if (argv.has('--enable-update')) {
    const upd = ensureAutoUpdateEnabled();
    const st = getPatchStatus({ dataDir: DATA_DIR, force: true });
    console.log(JSON.stringify({ ok: upd.ok, update: upd, patchStatus: st }, null, 2));
    process.exit(upd.ok ? 0 : 1);
  } else if (argv.has('--stage')) {
    const res = applyAllPatches({ dataDir: DATA_DIR, stageOnly: true, ensureUpdate: true, log: logLine });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } else if (argv.has('--apply')) {
    const res = applyAllPatches({ dataDir: DATA_DIR, stageOnly: false, ensureUpdate: true, log: logLine });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  } else if (argv.has('--swap-and-relaunch')) {
    const res = swapAndRelaunch({ relaunch: !noRelaunch });
    console.log(JSON.stringify(res, null, 2));
    process.exit(0);
  } else {
    const st = getPatchStatus({ dataDir: DATA_DIR, force: argv.has('--status') });
    console.log(JSON.stringify(st, null, 2));
    process.exit(st.ok ? 0 : 1);
  }
} catch (err) {
  logLine(`ERROR: ${err?.stack || err}`);
  console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
  process.exit(1);
}
