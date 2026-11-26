#!/usr/bin/env node
/**
 * Lifecycle hook entry point.
 *
 * Antigravity runs this with the hook payload on stdin and expects a JSON
 * object on stdout. This script forwards the event to the sidecar and prints
 * whatever decision it returns.
 *
 * Design rules:
 *   - Never block the agent: on any error, print {} and exit 0.
 *   - Hard 10s ceiling: the sidecar may be mid-switch, and a stalled hook
 *     would freeze the conversation.
 *   - Never echo the payload; it can contain user prompts.
 *
 * Usage (as configured in hooks.json):
 *   node guard.mjs PreInvocation
 *   node guard.mjs Stop
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const EVENT = process.argv[2] || 'unknown';
const TIMEOUT_MS = 10000;

function resolveRuntimeFile() {
  if (process.env.ANTIGRAVITY_POOL_DATA_DIR) {
    return join(process.env.ANTIGRAVITY_POOL_DATA_DIR, 'runtime.json');
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'AntigravityAccountPool', 'runtime.json');
  }
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(xdgData, 'AntigravityAccountPool', 'runtime.json');
}

const RUNTIME_FILE = resolveRuntimeFile();

function out(obj) {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
}

/** Read all of stdin with a safety cap. */
function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(buf);
    };
    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => {
        buf += c;
        if (buf.length > 512 * 1024) {
          // Hook payloads are small; anything huge is not ours to process.
          finish();
        }
      });
      process.stdin.on('end', finish);
      process.stdin.on('error', finish);
      // If nothing is piped in, do not hang.
      setTimeout(finish, 1500).unref?.();
    } catch {
      finish();
    }
  });
}

function readRuntime() {
  if (!existsSync(RUNTIME_FILE)) return null;
  try {
    return JSON.parse(readFileSync(RUNTIME_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function main() {
  const runtime = readRuntime();
  if (!runtime?.port) {
    // Sidecar not up yet (first launch, or it crashed): stay out of the way.
    return out({});
  }

  const payloadRaw = await readStdin();
  let payload = {};
  if (payloadRaw.trim()) {
    try {
      payload = JSON.parse(payloadRaw);
    } catch {
      payload = {};
    }
  }

  // PreInvocation has no error field; Stop carries `error` and a reason.
  // `lastUserInput` is what the sidecar replays to resume an interrupted turn.
  const body = {
    event: EVENT,
    error: typeof payload.error === 'string' ? payload.error : '',
    terminationReason: payload.terminationReason ?? null,
    conversationId: payload.conversationId ?? null,
    modelName: payload.modelName ?? null,
    lastUserInput: typeof payload.lastUserInput === 'string' ? payload.lastUserInput : null,
  };

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (runtime.token) headers['x-sidecar-token'] = runtime.token;
    const res = await fetch(`http://127.0.0.1:${runtime.port}/api/hook`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    if (!res.ok) return out({});
    const text = await res.text();
    try {
      const decision = JSON.parse(text);
      // Only forward keys the hook contract understands.
      const out2 = {};
      if (Array.isArray(decision.injectSteps)) out2.injectSteps = decision.injectSteps;
      if (typeof decision.decision === 'string') out2.decision = decision.decision;
      if (typeof decision.reason === 'string') out2.reason = decision.reason;
      if (typeof decision.terminationBehavior === 'string') {
        out2.terminationBehavior = decision.terminationBehavior;
      }
      return out(out2);
    } catch {
      return out({});
    }
  } catch {
    return out({});
  } finally {
    clearTimeout(timer);
  }
}

main().catch(() => out({}));
