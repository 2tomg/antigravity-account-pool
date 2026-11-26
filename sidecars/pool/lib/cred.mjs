/**
 * Windows Credential Manager I/O for the `gemini:antigravity` entry.
 *
 * Verified shape (Antigravity 2.0 hub 2.34.0, plain JSON — NOT an opaque
 * DPAPI blob):
 *
 *   {
 *     "token": {
 *       "access_token": "ya29...",
 *       "token_type": "Bearer",
 *       "refresh_token": "1//...",
 *       "expiry": "2026-11-24T19:32:39.6812533+08:00",
 *       "expires_in": 3599
 *     },
 *     "auth_method": "consumer",
 *     "id_token_email": "user@gmail.com",
 *     "writer_id": "<40 char base64url>"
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

export const DEFAULT_TARGET = 'gemini:antigravity';
export const DEFAULT_USER = 'antigravity';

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

/** Read the credential blob. Returns the parsed JSON plus metadata. */
export function readCredential(target = DEFAULT_TARGET) {
  if (!IS_WIN) {
    if (!existsSync(POSIX_CRED_FILE)) {
      throw new Error(`credential file not found: ${POSIX_CRED_FILE}`);
    }
    const raw = readFileSync(POSIX_CRED_FILE, 'utf8');
    return {
      target: POSIX_CRED_FILE,
      type: 'file',
      persist: 2,
      userName: DEFAULT_USER,
      blobSize: Buffer.byteLength(raw, 'utf8'),
      blob: parseJsonSafe(raw),
      blobRaw: raw,
    };
  }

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
  };
}

/**
 * Overwrite the credential blob.
 *
 * `payload` is either an object (serialised to compact JSON) or a raw string.
 * The caller is responsible for supplying the full shape — this function does
 * not merge, because a partial write would corrupt the entry.
 */
export function writeCredential(payload, {
  target = DEFAULT_TARGET,
  userName = DEFAULT_USER,
  persist = 2,
} = {}) {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  if (!IS_WIN) {
    const dir = dirname(POSIX_CRED_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${POSIX_CRED_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, POSIX_CRED_FILE);
    try { chmodSync(POSIX_CRED_FILE, 0o600); } catch { /* ignore */ }
    return { ok: true, output: `OK file ${POSIX_CRED_FILE} (${Buffer.byteLength(json, 'utf8')} bytes)` };
  }

  const script = join(SCRIPTS, 'cred-write.ps1');
  if (!existsSync(script)) throw new Error(`missing helper: ${script}`);
  const out = psFile(script, [
    '-Target', target,
    '-UserName', userName,
    '-Persist', String(persist),
    '-BlobJson', json,
  ], 30000);
  return { ok: /^OK\b/.test(out.trim()), output: out.trim() };
}

/** Delete the credential (used by rollback paths only). */
export function deleteCredential(target = DEFAULT_TARGET) {
  if (!IS_WIN) {
    if (existsSync(POSIX_CRED_FILE)) unlinkSync(POSIX_CRED_FILE);
    return { ok: true, output: `OK removed ${POSIX_CRED_FILE}` };
  }
  const script = join(SCRIPTS, 'cred-delete.ps1');
  if (!existsSync(script)) throw new Error(`missing helper: ${script}`);
  const out = psFile(script, ['-Target', target]);
  return { ok: /^OK\b/.test(out.trim()), output: out.trim() };
}

/** Back up the current blob to a timestamped file before mutating it. */
export function backupCredential(dir, target = DEFAULT_TARGET) {
  const rec = readCredential(target);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const path = join(dir, `cred-${target.replace(/[^a-z0-9]+/gi, '_')}-${ts}.json`);
  writeFileSync(path, JSON.stringify({
    capturedAt: new Date().toISOString(),
    target,
    type: rec.type,
    persist: rec.persist,
    userName: rec.userName,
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

export const _internals = { SCOPE_FILE, psFile };
