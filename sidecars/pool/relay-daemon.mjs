#!/usr/bin/env node
/**
 * Standalone relay daemon.
 *
 * The plugin sidecar starts a relay too, but that one dies with Antigravity —
 * which deadlocks the launch flow: Antigravity needs CLOUD_CODE_URL to point at
 * a live relay, and the relay only exists while Antigravity is running.
 *
 * This entry point breaks the cycle. launch.bat starts it detached, then
 * launches Antigravity against it. The daemon outlives Antigravity restarts,
 * so switching remains hot across them.
 *
 * Refuses to start if something is already listening, so a double-launch is
 * harmless.
 *
 *   node relay-daemon.mjs [--port 18090] [--upstream URL]
 */

import { startRelay, stopRelay, relayStatus, RELAY_BUILD_ID } from './relay.mjs';
import { DATA_DIR } from './lib/pool.mjs';
import {
  loadProxyStore, findCoreBinary, syncProxyCore,
} from './lib/proxy-manager.mjs';
import { getPatchStatus, applyAllPatches, isAntigravityRunning } from './lib/autopatch.mjs';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const PORT = Number(arg('port', '18090'));
const APP_PROXY_PORT = Number(arg('app-proxy-port', '24088'));
const UPSTREAM = arg('upstream', 'https://daily-cloudcode-pa.googleapis.com');
const CHECK_STALE = args.includes('--check-stale');
const MARKER_FILE = join(DATA_DIR, 'relay.json');

mkdirSync(DATA_DIR, { recursive: true });

/** Publish the port, buildId, and app proxy URL so launchers and panel agree. */
function writeMarker(info) {
  try {
    writeFileSync(MARKER_FILE, JSON.stringify({
      url: info.url,
      host: '127.0.0.1',
      port: info.port,
      appProxyPort: info.appProxyPort ?? null,
      appProxyUrl: info.appProxyUrl ?? null,
      buildId: RELAY_BUILD_ID,
      upstream: UPSTREAM,
      mode: 'standalone',
      pid: process.pid,
      writtenAt: new Date().toISOString(),
      note: 'Standalone relay daemon. launch.bat starts this before Antigravity so hot switching works across restarts.',
    }, null, 2), 'utf8');
  } catch { /* best effort */ }
}

function readSavedMarkerPid() {
  try {
    if (!existsSync(MARKER_FILE)) return null;
    const j = JSON.parse(readFileSync(MARKER_FILE, 'utf8'));
    const pid = Number(j?.pid || 0);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function probeHealth(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/__pool/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!r.ok) return null;
    return await r.json().catch(() => null);
  } catch {
    return null;
  }
}

async function stopStaleRelay(port, healthJson = null) {
  console.log(`stopping stale relay on port ${port} (running build=${healthJson?.buildId ?? 'legacy'}, current=${RELAY_BUILD_ID})`);
  try {
    await fetch(`http://127.0.0.1:${port}/__pool/shutdown`, {
      method: 'POST',
      signal: AbortSignal.timeout(1500),
    });
  } catch { /* legacy daemon lacks /__pool/shutdown */ }

  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (!(await probeHealth(port))) return true;
  }

  const stalePid = Number(healthJson?.pid || 0) || readSavedMarkerPid();
  if (stalePid && stalePid !== process.pid) {
    try {
      process.kill(stalePid);
    } catch { /* ignore */ }
  }

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (!(await probeHealth(port))) return true;
  }
  return false;
}

async function ensureMihomoReady() {
  try {
    const store = loadProxyStore(DATA_DIR);
    if (!store?.proxies?.length) return;
    const core = findCoreBinary(store, DATA_DIR);
    if (!core.found) return;
    await syncProxyCore(store, {
      dataDir: DATA_DIR,
      log: (m) => console.log(`[mihomo] ${m}`),
    });
  } catch (e) {
    console.error(`[mihomo] sync skipped: ${e?.message || e}`);
  }
}

async function main() {
  if (CHECK_STALE) {
    const h = await probeHealth(PORT);
    if (h && h.buildId !== RELAY_BUILD_ID) {
      await stopStaleRelay(PORT, h);
    } else if (h) {
      await ensureMihomoReady();
    }
    process.exit(0);
  }

  for (const probe of [PORT, PORT + 1, PORT + 2, PORT + 3]) {
    const j = await probeHealth(probe);
    if (!j) continue;
    if (j.buildId === RELAY_BUILD_ID) {
      await ensureMihomoReady();
      console.log(`relay already running on ${probe} (build=${j.buildId}, active=${j.active ?? 'none'})`);
      try {
        writeFileSync(MARKER_FILE, JSON.stringify({
          url: `http://127.0.0.1:${probe}`,
          host: '127.0.0.1',
          port: probe,
          appProxyPort: j.appProxyPort ?? APP_PROXY_PORT,
          appProxyUrl: j.appProxyUrl ?? (j.appProxyPort ? `http://127.0.0.1:${j.appProxyPort}` : null),
          buildId: j.buildId,
          upstream: UPSTREAM,
          mode: 'standalone',
          pid: j.pid || readSavedMarkerPid() || null,
          writtenAt: new Date().toISOString(),
          note: 'Standalone relay daemon. launch.bat starts this before Antigravity so hot switching works across restarts.',
        }, null, 2), 'utf8');
      } catch { /* ignore */ }
      process.exit(0);
    }
    await stopStaleRelay(probe, j);
    break;
  }

  await ensureMihomoReady();

  let info = await startRelay({ port: PORT, appProxyPort: APP_PROXY_PORT, upstream: UPSTREAM });
  writeMarker(info);
  console.log(`relay daemon ready on ${info.url} (appProxy=${info.appProxyUrl || 'none'}, build=${RELAY_BUILD_ID}, pid ${process.pid})`);

  let restarting = false;
  let lastMihomoCheck = 0;
  let lastAutopatchCheck = 0;
  const watchdog = setInterval(async () => {
    if (Date.now() - lastMihomoCheck > 30000) {
      lastMihomoCheck = Date.now();
      ensureMihomoReady().catch(() => {});
    }
    if (process.platform === 'win32' && Date.now() - lastAutopatchCheck > 15000) {
      lastAutopatchCheck = Date.now();
      try {
        const ps = getPatchStatus({ dataDir: DATA_DIR });
        if (ps.installed && (ps.needsRepatch || ps.staged) && !isAntigravityRunning()) {
          const res = applyAllPatches({
            dataDir: DATA_DIR,
            stageOnly: false,
            ensureUpdate: true,
            log: (m) => console.log(`[autopatch] ${m}`),
          });
          if (res.ok) {
            console.log(`[autopatch] unlocked swap complete (v${res.version}, asar=${res.asar?.status}, ls=${res.ls?.status})`);
          }
        }
      } catch (e) {
        console.error(`[autopatch] daemon check error: ${e?.message || e}`);
      }
    }
    if (restarting) return;
    if (relayStatus().listening) return;
    restarting = true;
    console.error('relay stopped listening; restarting in place');
    try {
      await stopRelay().catch(() => {});
      const ports = [info.port, info.port + 1, info.port + 2, info.port + 3];
      let next = null;
      for (const p of ports) {
        try {
          next = await startRelay({ port: p, appProxyPort: APP_PROXY_PORT, upstream: UPSTREAM });
          break;
        } catch (e) {
          console.error(`restart on ${p} failed: ${e?.message || e}`);
        }
      }
      if (next) {
        info = next;
        writeMarker(next);
        console.error(`relay recovered on ${next.url}`);
      } else {
        console.error('relay could not be restarted; will retry');
      }
    } finally {
      restarting = false;
    }
  }, 5000);
  watchdog.unref?.();

  process.on('SIGTERM', () => {
    console.log('SIGTERM');
    stopRelay().catch(() => {}).finally(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    console.log('SIGINT');
    stopRelay().catch(() => {}).finally(() => process.exit(0));
  });

  // An unhandled error inside a request handler must not take the relay down
  // with it: log and keep serving.
  process.on('uncaughtException', (e) => {
    console.error(`uncaught (relay keeps running): ${e?.stack || e}`);
  });
  process.on('unhandledRejection', (e) => {
    console.error(`unhandled rejection (relay keeps running): ${e?.stack || e}`);
  });
}

main().catch((e) => {
  console.error(`relay daemon failed: ${e?.message || e}`);
  process.exit(1);
});
