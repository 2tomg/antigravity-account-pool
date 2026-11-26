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

import { startRelay, stopRelay, relayStatus } from './relay.mjs';
import { DATA_DIR } from './lib/pool.mjs';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
function arg(name, fallback) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const PORT = Number(arg('port', '18090'));
const UPSTREAM = arg('upstream', 'https://daily-cloudcode-pa.googleapis.com');

mkdirSync(DATA_DIR, { recursive: true });

/** Publish the port so the launcher and the panel agree. */
function writeMarker(port, url) {
  try {
    writeFileSync(join(DATA_DIR, 'relay.json'), JSON.stringify({
      url,
      host: '127.0.0.1',
      port,
      upstream: UPSTREAM,
      mode: 'standalone',
      pid: process.pid,
      writtenAt: new Date().toISOString(),
      note: 'Standalone relay daemon. launch.bat starts this before Antigravity so hot switching works across restarts.',
    }, null, 2), 'utf8');
  } catch { /* best effort */ }
}

async function main() {
  // If a relay is already listening, report and exit cleanly rather than
  // fighting for the port. The launcher treats "already up" as success.
  for (const probe of [PORT, PORT + 1, PORT + 2, PORT + 3]) {
    try {
      const r = await fetch(`http://127.0.0.1:${probe}/__pool/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (r.ok) {
        const j = await r.json();
        console.log(`relay already running on ${probe} (active=${j.active ?? 'none'})`);
        writeMarker(probe, `http://127.0.0.1:${probe}`);
        process.exit(0);
      }
    } catch { /* not there */ }
  }

  let info = await startRelay({ port: PORT, upstream: UPSTREAM });
  writeMarker(info.port, info.url);
  console.log(`relay daemon ready on ${info.url} (pid ${process.pid})`);

  /**
   * Keep the relay alive.
   *
   * Antigravity is launched with CLOUD_CODE_URL pointing here, so if this
   * process dies the client cannot reach Google at all — it shows
   * "There was an unexpected issue setting up your account" and refuses to
   * work. A dead relay must therefore be an event we recover from in-process,
   * not something that ends the daemon.
   */
  let restarting = false;
  const watchdog = setInterval(async () => {
    if (restarting) return;
    if (relayStatus().listening) return;
    restarting = true;
    console.error('relay stopped listening; restarting in place');
    try {
      await stopRelay().catch(() => {});
      // Try the original port first so the published CLOUD_CODE_URL stays valid.
      const ports = [info.port, info.port + 1, info.port + 2, info.port + 3];
      let next = null;
      for (const p of ports) {
        try {
          next = await startRelay({ port: p, upstream: UPSTREAM });
          break;
        } catch (e) {
          console.error(`restart on ${p} failed: ${e?.message || e}`);
        }
      }
      if (next) {
        info = next;
        writeMarker(next.port, next.url);
        console.error(`relay recovered on ${next.url}`);
      } else {
        console.error('relay could not be restarted; will retry');
      }
    } finally {
      restarting = false;
    }
  }, 5000);
  watchdog.unref?.();

  process.on('SIGTERM', () => { console.log('SIGTERM'); process.exit(0); });
  process.on('SIGINT', () => { console.log('SIGINT'); process.exit(0); });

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
