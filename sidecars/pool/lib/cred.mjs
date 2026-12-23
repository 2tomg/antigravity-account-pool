/**
 * Windows Credential Manager I/O for Antigravity OAuth credentials.
 *
 * Antigravity 2.40.0+ / CLI 1.5.30+ (Unified Sign-In) stores credentials under
 * `gemini:antigravity-unified` (User: `antigravity-unified`) when
 * `~/.gemini/antigravity-unified-session` is active, while older builds use
 * `gemini:antigravity` (User: `antigravity`). Both use plain JSON blobs:
 *
 *   {
 *     "token": {
 *       "access_token": "ya29...",
 *       "token_type": "Bearer",
 *       "refresh_token": "1//...",
 *       "expiry": "2026-12-13T13:41:47.2441918+08:00",
 *       "expires_in": 3599
 *     },
 *     "auth_method": "consumer",
 *     "unified": true,
 *     "id_token_email": "user@gmail.com",
 *     "writer_id": "<40+ char base64url>"
 *   }
 *
 * Read and write go through a PowerShell helper that P/Invokes CredReadW /
 * CredWriteW. `CredEnumerate` is unreliable in this context (returns 1168
 * "no credentials" even though the entry is readable), so we never enumerate
 * — we address the target by name.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, renameSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = join(__dirname, '..', '..', '..', 'scripts');
const IS_WIN = process.platform === 'win32';
const POSIX_CRED_FILE = join(homedir(), '.gemini', 'jetski-standalone-oauth-token');

export const UNIFIED_TARGET = 'gemini:antigravity-unified';
export const UNIFIED_USER = 'antigravity-unified';
export const LEGACY_TARGET = 'gemini:antigravity';
export const LEGACY_USER = 'antigravity';
export const DEFAULT_TARGET = UNIFIED_TARGET;
export const DEFAULT_USER = UNIFIED_USER;
export const UNIFIED_SESSION_FLAG = join(homedir(), '.gemini', 'antigravity-unified-session');

const PS = 'powershell.exe';
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

function psFile(script, args, timeoutMs = 30000) {
  return execFileSync(PS, [...PS_ARGS, '-File', script, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function isUnifiedSessionActive() {
  return existsSync(UNIFIED_SESSION_FLAG);
}

export function defaultUserForTarget(target) {
  if (target === UNIFIED_TARGET) return UNIFIED_USER;
  if (target === LEGACY_TARGET) return LEGACY_USER;
  return UNIFIED_USER;
}

export function candidateTargets(explicitTarget = null) {
  if (explicitTarget) return [explicitTarget];
  return isUnifiedSessionActive()
    ? [UNIFIED_TARGET, LEGACY_TARGET]
    : [LEGACY_TARGET, UNIFIED_TARGET];
}

function readWindowsCredentialSingle(target) {
  const script = join(SCRIPTS, 'cred-read.ps1');
  if (!existsSync(script)) throw new Error(`missing helper: ${script}`);
  const out = psFile(script, ['-Target', target]);
  const rec = JSON.parse(out.trim());
  const parsed = parseJsonSafe(rec.blobUtf8);
  return {
    target: rec.target,
    type: rec.type,
    persist: rec.persist,
    userName: rec.userName,
    blobSize: rec.blobSize,
    blob: parsed,
    blobRaw: rec.blobUtf8,
    unified: rec.target === UNIFIED_TARGET || Boolean(parsed?.unified),
  };
}

/** Read the credential blob. Returns the parsed JSON plus metadata. */
export function readCredential(target = null) {
  if (!IS_WIN) {
    const file = (target && target !== UNIFIED_TARGET && target !== LEGACY_TARGET)
      ? target
      : POSIX_CRED_FILE;
    if (!existsSync(file)) {
      throw new Error(`credential file not found: ${file}`);
    }
    const raw = readFileSync(file, 'utf8');
    const parsed = parseJsonSafe(raw);
    return {
      target: file,
      type: 'file',
      persist: 2,
      userName: parsed?.unified ? UNIFIED_USER : LEGACY_USER,
      blobSize: Buffer.byteLength(raw, 'utf8'),
      blob: parsed,
      blobRaw: raw,
      unified: Boolean(parsed?.unified) || isUnifiedSessionActive(),
    };
  }

  let firstErr = null;
  for (const cand of candidateTargets(target)) {
    try {
      return readWindowsCredentialSingle(cand);
    } catch (e) {
      if (!firstErr) firstErr = e;
    }
  }
  throw firstErr || new Error('credential not found');
}

export function resolveWritableTarget({ target = null, userName = null } = {}) {
  if (!IS_WIN) {
    const resolvedTarget = (target && target !== UNIFIED_TARGET && target !== LEGACY_TARGET)
      ? target
      : POSIX_CRED_FILE;
    return {
      target: resolvedTarget,
      userName: userName || (isUnifiedSessionActive() ? UNIFIED_USER : LEGACY_USER),
      unified: isUnifiedSessionActive(),
    };
  }
  if (target) {
    return {
      target,
      userName: userName || defaultUserForTarget(target),
      unified: target === UNIFIED_TARGET || isUnifiedSessionActive(),
    };
  }
  if (isUnifiedSessionActive()) {
    return { target: UNIFIED_TARGET, userName: userName || UNIFIED_USER, unified: true };
  }
  for (const cand of [LEGACY_TARGET, UNIFIED_TARGET]) {
    try {
      const rec = readWindowsCredentialSingle(cand);
      return {
        target: rec.target,
        userName: userName || rec.userName || defaultUserForTarget(rec.target),
        unified: Boolean(rec.unified),
      };
    } catch { /* probe next slot */ }
  }
  return { target: DEFAULT_TARGET, userName: userName || DEFAULT_USER, unified: true };
}

/**
 * Overwrite the credential blob.
 *
 * `payload` is either an object (serialised to compact JSON) or a raw string.
 * The caller is responsible for supplying the full shape — this function does
 * not merge, because a partial write would corrupt the entry.
 */
export function writeCredential(payload, {
  target = null,
  userName = null,
  persist = 2,
} = {}) {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const resolved = resolveWritableTarget({ target, userName });
  if (!IS_WIN) {
    const dir = dirname(resolved.target);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${resolved.target}.${process.pid}.tmp`;
    writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, resolved.target);
    try { chmodSync(resolved.target, 0o600); } catch { /* ignore */ }
    return {
      ok: true,
      target: resolved.target,
      userName: resolved.userName,
      output: `OK file ${resolved.target} (${Buffer.byteLength(json, 'utf8')} bytes)`,
    };
  }

  const script = join(SCRIPTS, 'cred-write.ps1');
  if (!existsSync(script)) throw new Error(`missing helper: ${script}`);
  const out = psFile(script, [
    '-Target', resolved.target,
    '-UserName', resolved.userName,
    '-Persist', String(persist),
    '-BlobJson', json,
  ], 30000);
  return {
    ok: /^OK\b/.test(out.trim()),
    target: resolved.target,
    userName: resolved.userName,
    output: out.trim(),
  };
}

/** Delete the credential (used by rollback paths only). */
export function deleteCredential(target = null) {
  if (!IS_WIN) {
    const file = (target && target !== UNIFIED_TARGET && target !== LEGACY_TARGET)
      ? target
      : POSIX_CRED_FILE;
    if (existsSync(file)) unlinkSync(file);
    return { ok: true, output: `OK removed ${file}` };
  }
  const script = join(SCRIPTS, 'cred-delete.ps1');
  if (!existsSync(script)) throw new Error(`missing helper: ${script}`);
  const targets = candidateTargets(target);
  const outputs = [];
  for (const t of targets) {
    const out = psFile(script, ['-Target', t]);
    outputs.push(out.trim());
    if (target) return { ok: /^OK\b/.test(out.trim()), output: out.trim() };
  }
  return { ok: outputs.every((o) => /^OK\b/.test(o)), output: outputs.join('; ') };
}

/** Back up the current blob to a timestamped file before mutating it. */
export function backupCredential(dir, target = null) {
  const rec = readCredential(target);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const resolvedTarget = rec.target || UNIFIED_TARGET;
  const path = join(dir, `cred-${resolvedTarget.replace(/[^a-z0-9]+/gi, '_')}-${ts}.json`);
  writeFileSync(path, JSON.stringify({
    capturedAt: new Date().toISOString(),
    target: resolvedTarget,
    type: rec.type,
    persist: rec.persist,
    userName: rec.userName,
    unified: Boolean(rec.unified),
    blob: rec.blobRaw,
  }, null, 2), 'utf8');
  return path;
}

// --------------------------------------------------------- scope file

const SCOPE_FILE = IS_WIN
  ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity', 'credential-user-scope')
  : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'antigravity', 'credential-user-scope');

export function readScope() {
  if (!existsSync(SCOPE_FILE)) return { exists: false, path: SCOPE_FILE, value: null };
  return { exists: true, path: SCOPE_FILE, value: readFileSync(SCOPE_FILE, 'utf8').trim() };
}

// ------------------------------------------------------ payload building

/**
 * Build the exact JSON shape Antigravity writes, from a pool account token.
 *
 * `expiry` is an RFC3339 string with a local offset, matching what the app
 * stores. `writer_id` is preserved from the previous blob when available so
 * the server does not treat the write as a different device.
 */
export function buildCredentialPayload(token, {
  email,
  writerId = null,
  authMethod = 'consumer',
  unified = null,
} = {}) {
  const expiresIn = Number(token.expires_in ?? 3599);
  let expiry;
  if (token.expiry && typeof token.expiry === 'string') {
    expiry = token.expiry;
  } else {
    const base = token.expiry_timestamp
      ? Number(token.expiry_timestamp) * 1000
      : Date.now() + expiresIn * 1000;
    expiry = toLocalRfc3339(new Date(base));
  }

  const isUnified = unified === null ? isUnifiedSessionActive() : Boolean(unified);
  const payload = {
    token: {
      access_token: token.access_token,
      token_type: token.token_type || 'Bearer',
      refresh_token: token.refresh_token,
      expiry,
      expires_in: expiresIn,
    },
    auth_method: authMethod,
  };
  if (isUnified) payload.unified = true;
  const mail = email || token.email || null;
  if (mail) payload.id_token_email = mail;
  if (writerId) payload.writer_id = writerId;
  return payload;
}

/** RFC3339 with a numeric local offset, e.g. 2026-11-24T19:32:39.68+08:00 */
export function toLocalRfc3339(d) {
  const pad = (n, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `.${pad(d.getMilliseconds(), 3)}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

export function maskToken(s) {
  if (typeof s !== 'string') return null;
  if (s.length <= 12) return `<len=${s.length}>`;
  return `${s.slice(0, 4)}...${s.slice(-4)} (len=${s.length})`;
}

/** Safe summary of a credential blob for logs and the UI. */
export function summarizeCredential(rec) {
  if (!rec?.blob) {
    return { readable: false, blobSize: rec?.blobSize ?? null, rawHead: String(rec?.blobRaw ?? '').slice(0, 80) };
  }
  const b = rec.blob;
  return {
    readable: true,
    target: rec.target,
    userName: rec.userName,
    persist: rec.persist,
    blobSize: rec.blobSize,
    unified: Boolean(b.unified || rec.target === UNIFIED_TARGET),
    email: b.id_token_email ?? null,
    authMethod: b.auth_method ?? null,
    writerId: b.writer_id ? maskToken(b.writer_id) : null,
    accessToken: maskToken(b.token?.access_token),
    refreshToken: maskToken(b.token?.refresh_token),
    tokenType: b.token?.token_type ?? null,
    expiry: b.token?.expiry ?? null,
    expiresIn: b.token?.expires_in ?? null,
  };
}

export const _internals = { SCOPE_FILE, UNIFIED_SESSION_FLAG, POSIX_CRED_FILE, psFile, candidateTargets };
