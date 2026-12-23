/**
 * Account switching.
 *
 * T1 (preferred): write the credential blob, then nudge the language server
 *    to re-read it. Two nudges are tried in order: RegisterGdmUser first
 *    (cheap, in-memory), then Restart (soft restart, window stays open).
 * T2 (fallback): fully restart Antigravity.exe after writing the blob.
 *
 * T0 (native profiles) is not implemented: ListProfiles returns {} on
 * Antigravity 2.0 hub 2.34.0, so there is no multi-account layer to drive.
 *
 * Every path backs up the existing credential first and verifies the switch
 * by reading the new blob back — a switch that cannot be verified is reported
 * as failed rather than silently left in place.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  readCredential,
  writeCredential,
  backupCredential,
  buildCredentialPayload,
  readScope,
  summarizeCredential,
  resolveWritableTarget,
  isUnifiedSessionActive,
  defaultUserForTarget,
  DEFAULT_TARGET,
} from './cred.mjs';
import {
  decodeToken,
  emailFromToken,
  refreshAccessToken,
  BACKUP_DIR,
} from './pool.mjs';
import {
  getLiveEndpoint,
  getUserStatus,
  registerGdmUser,
  restartLanguageServer,
  checkHealth,
  invalidateEndpoint,
} from './ls.mjs';
import { captureSession, resumeSession, describeSnapshot, waitForIdle } from './session.mjs';

const IS_WIN = process.platform === 'win32';
const ANTIGRAVITY_EXE_DEFAULTS = IS_WIN
  ? [join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'Antigravity.exe')]
  : [];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Locate the Antigravity executable. */
export function findAntigravityExe() {
  if (!IS_WIN) return null;
  for (const p of ANTIGRAVITY_EXE_DEFAULTS) {
    if (p && existsSync(p)) return p;
  }
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "(Get-Process Antigravity -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Path)",
    ], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    const p = out.trim();
    return p && existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

/** Is Antigravity running? */
export function antigravityRunning() {
  if (!IS_WIN) {
    return execFileSync('sh', ['-lc', 'pgrep -f "language_server.*antigravity" >/dev/null 2>&1 && echo 1 || echo 0'], {
      encoding: 'utf8', timeout: 5000,
    }).trim() === '1';
  }
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "(Get-Process Antigravity -ErrorAction SilentlyContinue | Measure-Object).Count",
    ], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    return Number(out.trim()) > 0;
  } catch {
    return false;
  }
}

/**
 * Read the account currently configured for CLI / Antigravity.
 * By default prefers the live Antigravity language server and falls back to
 * Windows Credential Manager (`gemini:antigravity-unified` / `gemini:antigravity`);
 * when `preferCredential` is true (e.g. MathModel / agy CLI), reads Credential Manager first.
 */
export async function detectActiveAccount({ preferCredential = false } = {}) {
  if (preferCredential) {
    try {
      const rec = readCredential();
      if (rec.blob?.id_token_email) {
        return { ok: true, source: 'credentialBlob', email: rec.blob.id_token_email };
      }
    } catch { /* ignore */ }
  }
  const ep = await getLiveEndpoint({ force: true });
  if (ep) {
    const us = await getUserStatus(ep);
    if (us.ok && us.email) {
      return { ok: true, source: 'languageServer', email: us.email, name: us.name, plan: us.plan };
    }
  }
  if (!preferCredential) {
    try {
      const rec = readCredential();
      if (rec.blob?.id_token_email) {
        return { ok: true, source: 'credentialBlob', email: rec.blob.id_token_email };
      }
    } catch { /* ignore */ }
  }
  return { ok: false, email: null, source: null };
}

/** Ensure the account's access token is fresh before writing it out. */
async function freshToken(account, log, proxyUrl = null) {
  const token = decodeToken(account);
  if (!token?.refresh_token) throw new Error('account has no refresh_token');

  const now = Math.floor(Date.now() / 1000);
  const exp = Number(token.expiry_timestamp || 0);
  // 600 s (10 min) safety margin so written credentials always stay warm.
  if (token.access_token && exp && exp - now > 600) {
    return { token, refreshed: false };
  }

  log(`refreshing access token for ${account.email}`);
  const ref = await refreshAccessToken(token.refresh_token, token.oauth_client_key, { proxyUrl });
  if (!ref.ok) throw new Error(`refresh failed: ${ref.error}`);
  return {
    token: {
      ...token,
      access_token: ref.access_token,
      expires_in: ref.expires_in,
      expiry_timestamp: now + (ref.expires_in ?? 3599),
      id_token: ref.id_token ?? token.id_token,
    },
    refreshed: true,
  };
}

/**
 * Perform a switch.
 *
 * options.level: 'auto' (default) | 'soft-or-cred' | 'cred-only' | 'hot' | 'soft' | 'restart'
 * options.keepBackup: keep the backup file after success (default true)
 * options.skipBusyLs: in 'soft-or-cred', keep IDE turn undisturbed when LS is busy
 * options.allowCredOnlyFallback: succeed as 'cred-only' after readback if soft reload fails
 *
 * Returns a structured result; never throws for expected failure modes.
 */
export async function switchAccount(account, options = {}, log = () => {}) {
  const level = options.level || 'auto';
  const result = {
    email: account?.email ?? null,
    requestedLevel: level,
    usedLevel: null,
    steps: [],
    ok: false,
    error: null,
    backupPath: null,
    verification: null,
    session: null,        // continuity snapshot + resume outcome
    refreshedToken: null,
    tokenExpiryTimestamp: null,
  };

  if (!account) {
    result.error = 'no account supplied';
    return result;
  }

  const step = (name, ok, detail) => {
    result.steps.push({ name, ok, detail: detail ?? null, at: new Date().toISOString() });
    log(`${ok ? 'ok' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  };

  // ---- 0. preflight: capture current state + back up the blob
  let token;
  try {
    const fresh = await freshToken(account, log, options.proxyUrl ?? null);
    token = fresh.token;
    result.refreshedToken = fresh.refreshed ? token : null;
    result.tokenExpiryTimestamp = token.expiry_timestamp ?? null;
    step('token', true, `access token ready (expires ${new Date((token.expiry_timestamp || 0) * 1000).toISOString()})`);
  } catch (e) {
    step('token', false, e.message);
    result.error = e.message;
    return result;
  }

  // Capture the conversation BEFORE anything is disturbed (skipped for cred-only).
  let snapshot = null;
  if (options.captureSession !== false && level !== 'cred-only') {
    try {
      snapshot = await captureSession({
        preferredCascadeId: options.cascadeId ?? null,
        lastUserInput: options.resumeMessage ?? null,
      }, log);
      result.session = describeSnapshot(snapshot);
      step('session.capture', Boolean(snapshot.ok),
        snapshot.ok
          ? `${String(snapshot.cascadeId).slice(0, 8)} (${snapshot.source}, busy=${snapshot.busy}, `
            + `prompt=${snapshot.messageText ? `${snapshot.messageText.length}ch/${snapshot.messageSource}` : 'none'})`
          : snapshot.error);
    } catch (e) {
      step('session.capture', false, e.message);
    }
  }

  const before = await detectActiveAccount({ preferCredential: level === 'cred-only' });
  log(`current account before switch: ${before.email ?? 'unknown'} (${before.source ?? 'n/a'})`);

  // ---- 0b. let the current turn finish if we can afford to wait
  const idleWaitMs = options.idleWaitMs ?? 0;
  if (idleWaitMs > 0 && level !== 'cred-only') {
    const idle = await waitForIdle({ maxWaitMs: idleWaitMs }, log);
    step('session.idle', idle.idle,
      idle.idle ? 'nothing running'
        : `still busy after ${Math.round(idleWaitMs / 1000)}s: ${idle.stillBusy.map((x) => x.slice(0, 8)).join(',')}`);
    result.waitedForIdle = idle;
    // Not idle is not fatal: the resume path covers it.
  }

  try {
    result.backupPath = backupCredential(BACKUP_DIR);
    step('backup', true, result.backupPath);
  } catch (e) {
    step('backup', false, e.message);
    result.error = `cannot back up credential: ${e.message}`;
    return result;
  }

  let previousRec = null;
  try {
    previousRec = readCredential();
  } catch { /* first-ever switch */ }
  const previousBlob = previousRec?.blob ?? null;
  const writeTarget = isUnifiedSessionActive()
    ? resolveWritableTarget()
    : resolveWritableTarget({
        target: previousRec?.target ?? null,
        userName: previousRec?.userName ?? null,
      });

  // ---- 1. write the new blob
  const payload = buildCredentialPayload(token, {
    email: account.email,
    writerId: previousBlob?.writer_id ?? null,
    authMethod: previousBlob?.auth_method || 'consumer',
    unified: writeTarget.unified,
  });

  try {
    const w = writeCredential(payload, {
      target: writeTarget.target,
      userName: writeTarget.userName,
    });
    if (!w.ok) throw new Error(w.output);
    step('write', true, `${w.output}`);
  } catch (e) {
    step('write', false, e.message);
    result.error = `credential write failed: ${e.message}`;
    return result;
  }

  // Read back immediately: catches a malformed write before we disturb the app.
  try {
    const rec = readCredential(writeTarget.target);
    const summary = summarizeCredential(rec);
    if (summary.email !== account.email) {
      throw new Error(`readback email mismatch: ${summary.email} != ${account.email}`);
    }
    step('readback', true, `${summary.email} len=${summary.blobSize}`);
  } catch (e) {
    step('readback', false, e.message);
    result.error = `credential readback failed: ${e.message}`;
    return result;
  }

  // ---- 2. try to make the running app pick it up
  //
  // Measured on hub 2.34.0 / LS 2.34.0: RegisterGdmUser is accepted but does
  // NOT re-read the credential — the in-memory identity keeps reporting the
  // old account. The `Restart` RPC does work: the language server comes back
  // on a new port having loaded the new blob, without touching the window.
  // So `soft` is the default first rung; `hot` is kept only as an opt-in for
  // future builds where it might start working.
  const levels = level === 'auto' ? (IS_WIN ? ['soft', 'restart'] : ['soft']) : [level];

  for (const lvl of levels) {
    if (lvl === 'cred-only') {
      result.usedLevel = 'cred-only';
      result.verification = {
        ok: true,
        email: account.email,
        detail: 'credential written and verified',
      };
      result.ok = true;
      step('cred-only', true, 'credential blob active for agy CLI / next launch');
      break;
    }

    if (lvl === 'soft-or-cred') {
      const ep = await getLiveEndpoint({ force: true });
      if (!ep) {
        result.usedLevel = 'cred-only';
        result.verification = {
          ok: true,
          email: account.email,
          detail: 'no live language server; credential written and verified',
        };
        result.ok = true;
        step('soft-or-cred', true, 'no live language server; credential ready for agy CLI / next launch');
        break;
      }

      if (options.skipBusyLs === true) {
        try {
          const idle = await waitForIdle({ maxWaitMs: 0 }, log);
          if (!idle.idle) {
            result.usedLevel = 'cred-only';
            result.verification = {
              ok: true,
              email: account.email,
              detail: 'language server busy; credential updated without interrupting IDE',
            };
            result.ok = true;
            step('soft-or-cred', true, 'language server busy; credential updated without interrupting IDE');
            break;
          }
        } catch { /* proceed to soft restart check */ }
      }

      const oldPort = ep.httpPort;
      const r = await restartLanguageServer(ep);
      step('soft.restart', r.ok, r.ok ? 'accepted' : `http ${r.status}`);
      if (r.ok) {
        const verified = await verifySwitch(account.email, 30000, { ignorePort: oldPort });
        step('soft.verify', verified.ok, verified.detail);
        if (verified.ok) {
          result.usedLevel = 'soft';
          result.verification = verified;
          result.ok = true;
          break;
        }
      }

      if (options.allowCredOnlyFallback === true) {
        result.usedLevel = 'cred-only';
        result.verification = {
          ok: true,
          email: account.email,
          detail: 'soft language server reload skipped/unconfirmed; credential written for agy CLI',
        };
        result.ok = true;
        step('soft-or-cred.fallback', true, 'credential verified for agy CLI');
        break;
      }
      continue;
    }

    if (lvl === 'hot') {
      const ep = await getLiveEndpoint({ force: true });
      if (!ep) {
        step('hot', false, 'no live language server');
        continue;
      }
      const r = await registerGdmUser(ep);
      step('hot.registerGdmUser', r.ok, r.ok ? 'accepted' : `http ${r.status}`);
      if (!r.ok) continue;

      const verified = await verifySwitch(account.email, 8000);
      step('hot.verify', verified.ok, verified.detail);
      if (verified.ok) {
        result.usedLevel = 'hot';
        result.verification = verified;
        result.ok = true;
        break;
      }
      continue;
    }

    if (lvl === 'soft') {
      const ep = await getLiveEndpoint({ force: true });
      if (!ep) {
        step('soft', false, 'no live language server');
        if (level === 'auto' && !antigravityRunning()) {
          result.usedLevel = 'cred-only';
          result.verification = {
            ok: true,
            email: account.email,
            detail: 'Antigravity not running; credential written and verified',
          };
          result.ok = true;
          step('cred-only', true, 'Antigravity not running; credential written without launching IDE');
          break;
        }
        continue;
      }
      const oldPort = ep.httpPort;
      const r = await restartLanguageServer(ep);
      step('soft.restart', r.ok, r.ok ? 'accepted' : `http ${r.status}`);
      if (!r.ok) continue;

      const verified = await verifySwitch(account.email, 30000, { ignorePort: oldPort });
      step('soft.verify', verified.ok, verified.detail);
      if (verified.ok) {
        result.usedLevel = 'soft';
        result.verification = verified;
        result.ok = true;
        break;
      }
      continue;
    }

    if (lvl === 'restart') {
      const exe = findAntigravityExe();
      if (!exe) {
        step('restart', false, 'Antigravity.exe not found');
        continue;
      }
      try {
        execFileSync('taskkill', ['/IM', 'Antigravity.exe', '/F'], {
          encoding: 'utf8', timeout: 20000, windowsHide: true,
        });
        step('restart.kill', true, 'terminated');
      } catch (e) {
        // Already gone is fine.
        step('restart.kill', true, `already stopped (${String(e.message).slice(0, 80)})`);
      }

      await sleep(2500);
      invalidateEndpoint();

      // Re-write after the app is down: the app may flush its own copy of the
      // old credential on shutdown.
      try {
        writeCredential(payload, {
          target: writeTarget.target,
          userName: writeTarget.userName,
        });
        step('restart.rewrite', true, 'credential re-applied after shutdown');
      } catch (e) {
        step('restart.rewrite', false, e.message);
      }

      try {
        const launchArgs = [];
        const appProxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
        if (/^http:\/\/127\.0\.0\.1:\d+/i.test(appProxy)) {
          launchArgs.push(`--proxy-server=${appProxy}`, '--proxy-bypass-list=localhost;127.0.0.1;[::1]');
        }
        const child = spawn(exe, launchArgs, {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
        child.unref();
        step('restart.launch', true, exe);
      } catch (e) {
        step('restart.launch', false, e.message);
        result.error = `relaunch failed: ${e.message}`;
        break;
      }

      const verified = await verifySwitch(account.email, 60000);
      step('restart.verify', verified.ok, verified.detail);
      if (verified.ok) {
        result.usedLevel = 'restart';
        result.verification = verified;
        result.ok = true;
        break;
      }
      result.error = 'switch not confirmed after restart';
      break;
    }
  }

  if (!result.ok && !result.error) {
    result.error = 'all switch levels failed';
  }

  // ---- 3. resume whatever was running
  //
  // The restart levels kill the agent loop that owns the in-flight turn. Post
  // the turn back into the same cascade so the task continues instead of
  // stopping dead. `hot` leaves the loop alive, so nothing to do there.
  //
  // A failed resume must not fail the switch: the account did change, and the
  // user can still hit "continue". Report it separately.
  if (result.ok && snapshot?.ok && result.usedLevel !== 'hot' && result.usedLevel !== 'cred-only' && options.resumeSession !== false) {
    try {
      const resume = await resumeSession(snapshot, {
        messageText: options.resumeMessage ?? null,
        continueExecution: true,
      }, log);
      step('session.resume', resume.ok, resume.ok
        ? `re-sent ${resume.sentText.length} chars into ${String(snapshot.cascadeId).slice(0, 8)}`
        : resume.error);
      result.session = describeSnapshot(snapshot);
      result.resume = resume;
    } catch (e) {
      step('session.resume', false, e.message);
      result.session = describeSnapshot(snapshot);
    }
  }

  return result;
}

/**
 * Wait for the language server to report the target email.
 * Resolves as soon as it matches; gives up after timeoutMs.
 */
export async function verifySwitch(expectedEmail, timeoutMs = 15000, { ignorePort = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  const target = String(expectedEmail).toLowerCase();
  let last = null;

  while (Date.now() < deadline) {
    invalidateEndpoint();
    const ep = await getLiveEndpoint({ force: true });
    if (ep) {
      if (ignorePort && ep.httpPort === ignorePort) {
        last = `old language server still on :${ep.httpPort}`;
      } else {
        const us = await getUserStatus(ep);
        if (us.ok && us.email) {
          last = us.email;
          if (String(us.email).toLowerCase() === target) {
            return { ok: true, email: us.email, port: ep.httpPort, detail: `language server reports ${us.email} on :${ep.httpPort}` };
          }
        } else {
          last = us.error || 'GetUserStatus failed';
        }
      }
    } else {
      last = 'waiting for language server';
    }
    await sleep(1200);
  }

  return { ok: false, email: null, detail: `timeout after ${timeoutMs}ms; last=${last}` };
}

/** Restore a previously written credential backup. */
export function restoreBackup(backupPath) {
  if (!backupPath || !existsSync(backupPath)) {
    return { ok: false, error: 'backup file missing' };
  }
  const rec = JSON.parse(readFileSync(backupPath, 'utf8'));
  const target = rec.target || DEFAULT_TARGET;
  const w = writeCredential(rec.blob, {
    target,
    userName: rec.userName || defaultUserForTarget(target),
    persist: rec.persist ?? 2,
  });
  return { ok: w.ok, output: w.output };
}

/** Diagnostics for the panel's "switch backend" readout. */
export function describeBackend() {
  let cred = null;
  try {
    cred = summarizeCredential(readCredential());
  } catch (e) {
    cred = { readable: false, error: e.message };
  }
  return {
    strategy: 'T1 (credential write + language server reload), T2 (full restart)',
    t0Available: false,
    t0Note: 'ListProfiles returns {} on hub 2.34.0 — no native multi-account layer',
    exe: findAntigravityExe(),
    running: antigravityRunning(),
    scope: readScope(),
    credential: cred,
    backupDir: BACKUP_DIR,
  };
}

export const _internals = { freshToken, sleep, ANTIGRAVITY_EXE_DEFAULTS, emailFromToken, checkHealth };
