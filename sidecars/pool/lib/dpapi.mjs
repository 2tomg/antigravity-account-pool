/**
 * High-performance secret protection wrapper with in-memory LRU cache:
 *   - On Windows: DPAPI (CurrentUser scope) with single-process PowerShell batching.
 *   - On Linux/macOS (or cross-platform `aes256gcm:` payloads): Node native AES-256-GCM
 *     keyed by a 0600 `.master.key` file inside DATA_DIR.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const IS_WIN = process.platform === 'win32';
const GCM_PREFIX = 'aes256gcm:';
const MAX_CACHE_SIZE = 512;
const PS_EXE = 'powershell.exe';
const PS_FLAGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
const DEFAULT_TIMEOUT_MS = 25000;

export function resolveDataDir() {
  if (process.env.ANTIGRAVITY_POOL_DATA_DIR) {
    return process.env.ANTIGRAVITY_POOL_DATA_DIR;
  }
  if (IS_WIN) {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'AntigravityAccountPool');
  }
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(xdgData, 'AntigravityAccountPool');
}

function masterKeyPath() {
  return join(resolveDataDir(), '.master.key');
}

let cachedMasterKey = null;

function ensureMasterKey() {
  const kp = masterKeyPath();
  if (cachedMasterKey && existsSync(kp)) return cachedMasterKey;
  const dir = resolveDataDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(kp)) {
    const raw = readFileSync(kp, 'utf8').trim();
    const buf = Buffer.from(raw, 'base64');
    if (buf.length !== 32) {
      throw new Error(`Invalid master key length at ${kp}`);
    }
    cachedMasterKey = buf;
    return cachedMasterKey;
  }
  const key = randomBytes(32);
  writeFileSync(kp, key.toString('base64') + '\n', { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(kp, 0o600); } catch { /* ignore on win32 */ }
  cachedMasterKey = key;
  return cachedMasterKey;
}

function gcmEncrypt(plain) {
  const key = ensureMasterKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plain ?? ''), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${GCM_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ct.toString('base64')}`;
}

function gcmDecrypt(payload) {
  const body = payload.slice(GCM_PREFIX.length);
  const parts = body.split(':');
  if (parts.length !== 3) throw new Error('Malformed aes256gcm payload');
  const [ivB64, tagB64, ctB64] = parts;
  const key = ensureMasterKey();
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(ctB64, 'base64')),
    decipher.final(),
  ]);
  return plain.toString('utf8');
}

function useGcmForProtect() {
  return !IS_WIN || process.env.ANTIGRAVITY_POOL_FORCE_GCM === '1';
}

/** cipherB64 -> plaintext UTF-8 string */
const decryptCache = new Map();
const stats = {
  hits: 0,
  misses: 0,
  protectBatches: 0,
  unprotectBatches: 0,
};

function cacheGet(cipherB64) {
  if (!cipherB64 || !decryptCache.has(cipherB64)) return null;
  const val = decryptCache.get(cipherB64);
  // Refresh LRU order
  decryptCache.delete(cipherB64);
  decryptCache.set(cipherB64, val);
  stats.hits++;
  return val;
}

function cacheSet(cipherB64, plain) {
  if (!cipherB64 || typeof plain !== 'string') return;
  if (decryptCache.has(cipherB64)) {
    decryptCache.delete(cipherB64);
  } else if (decryptCache.size >= MAX_CACHE_SIZE) {
    const oldest = decryptCache.keys().next().value;
    if (oldest !== undefined) decryptCache.delete(oldest);
  }
  decryptCache.set(cipherB64, plain);
}

export function clearDpapiCache() {
  decryptCache.clear();
  stats.hits = 0;
  stats.misses = 0;
  stats.protectBatches = 0;
  stats.unprotectBatches = 0;
}

export function getDpapiCacheStats() {
  return {
    size: decryptCache.size,
    maxSize: MAX_CACHE_SIZE,
    hits: stats.hits,
    misses: stats.misses,
    protectBatches: stats.protectBatches,
    unprotectBatches: stats.unprotectBatches,
  };
}

/**
 * Line-oriented PowerShell runner.
 * Input lines are ASCII base64 strings; output lines are "OK:<b64>" or "ERR:<b64>".
 * Using base64 per line avoids PS 5.1 codepage/JSON-array-unwrapping pitfalls.
 */
function runPsBatch(mode, lines, timeoutMs = DEFAULT_TIMEOUT_MS) {
  if (!lines.length) return Promise.resolve([]);
  const op = mode === 'protect' ? 'Protect' : 'Unprotect';
  const script = [
    'Add-Type -AssemblyName System.Security;',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser;',
    'while (($line = [Console]::In.ReadLine()) -ne $null) {',
    '  if ($line.Length -eq 0) { Write-Output "ERR:ZW1wdHk="; continue }',
    '  try {',
    '    $inBytes = [Convert]::FromBase64String($line);',
    `    $outBytes = [System.Security.Cryptography.ProtectedData]::${op}($inBytes, $null, $scope);`,
    '    Write-Output ("OK:" + [Convert]::ToBase64String($outBytes));',
    '  } catch {',
    '    $msgBytes = [System.Text.Encoding]::UTF8.GetBytes($_.Exception.Message);',
    '    Write-Output ("ERR:" + [Convert]::ToBase64String($msgBytes));',
    '  }',
    '}',
  ].join(' ');

  return new Promise((resolve, reject) => {
    const child = spawn(PS_EXE, [...PS_FLAGS, '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`dpapi ${mode} batch timeout after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const outLines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
      if (code !== 0 && outLines.length < lines.length) {
        reject(new Error(`dpapi ${mode} failed (exit ${code}): ${stderr.trim() || 'unknown error'}`));
        return;
      }
      const parsed = lines.map((_, idx) => {
        const raw = outLines[idx];
        if (!raw) return { ok: false, error: 'missing output line' };
        if (raw.startsWith('OK:')) {
          return { ok: true, b64: raw.slice(3) };
        }
        if (raw.startsWith('ERR:')) {
          let msg = 'dpapi error';
          try { msg = Buffer.from(raw.slice(4), 'base64').toString('utf8'); } catch { /* ignore */ }
          return { ok: false, error: msg };
        }
        return { ok: false, error: `unexpected output: ${raw.slice(0, 60)}` };
      });
      resolve(parsed);
    });

    child.stdin.write(lines.join('\n') + '\n', 'utf8');
    child.stdin.end();
  });
}

/**
 * Unprotect an array of encrypted payloads (`aes256gcm:` or Windows DPAPI base64).
 * Returns [{ ok, value, error }] aligned 1:1 with `ciphers`.
 */
export async function dpapiUnprotectBatch(ciphers) {
  if (!Array.isArray(ciphers) || !ciphers.length) return [];

  const results = new Array(ciphers.length);
  const pendingByCipher = new Map(); // cipher -> indices[]
  const uniqueMisses = [];

  for (let i = 0; i < ciphers.length; i++) {
    const c = ciphers[i];
    if (typeof c !== 'string' || !c) {
      results[i] = { ok: false, value: null, error: 'empty cipher' };
      continue;
    }
    const hit = cacheGet(c);
    if (hit !== null) {
      results[i] = { ok: true, value: hit, error: null, cached: true };
      continue;
    }
    stats.misses++;
    if (c.startsWith(GCM_PREFIX)) {
      try {
        const plain = gcmDecrypt(c);
        cacheSet(c, plain);
        results[i] = { ok: true, value: plain, error: null, cached: false };
      } catch (e) {
        results[i] = { ok: false, value: null, error: String(e?.message || e) };
      }
      continue;
    }
    if (!IS_WIN) {
      results[i] = { ok: false, value: null, error: 'Windows DPAPI ciphertext cannot be decrypted on POSIX; re-sync via deploy-ssh.ps1' };
      continue;
    }
    let list = pendingByCipher.get(c);
    if (!list) {
      list = [];
      pendingByCipher.set(c, list);
      uniqueMisses.push(c);
    }
    list.push(i);
  }

  if (!uniqueMisses.length) return results;

  stats.unprotectBatches++;
  try {
    const batchOut = await runPsBatch('unprotect', uniqueMisses);
    for (let u = 0; u < uniqueMisses.length; u++) {
      const cipher = uniqueMisses[u];
      const item = batchOut[u];
      const idxs = pendingByCipher.get(cipher);
      if (item?.ok) {
        const plain = Buffer.from(item.b64, 'base64').toString('utf8');
        cacheSet(cipher, plain);
        for (const idx of idxs) {
          results[idx] = { ok: true, value: plain, error: null, cached: false };
        }
      } else {
        const err = item?.error || 'unprotect failed';
        for (const idx of idxs) {
          results[idx] = { ok: false, value: null, error: err };
        }
      }
    }
  } catch (e) {
    const err = String(e?.message || e);
    for (const [, idxs] of pendingByCipher) {
      for (const idx of idxs) {
        results[idx] = { ok: false, value: null, error: err };
      }
    }
  }

  return results;
}

/**
 * Protect an array of UTF-8 plaintext strings asynchronously.
 * Returns [{ ok, value (cipher), error }] aligned 1:1 with `plains`.
 */
export async function dpapiProtectBatch(plains) {
  if (!Array.isArray(plains) || !plains.length) return [];

  if (useGcmForProtect()) {
    stats.protectBatches++;
    return plains.map((p) => {
      try {
        const plainStr = String(p ?? '');
        const cipher = gcmEncrypt(plainStr);
        cacheSet(cipher, plainStr);
        return { ok: true, value: cipher, error: null };
      } catch (e) {
        return { ok: false, value: null, error: String(e?.message || e) };
      }
    });
  }

  const encodedInputs = plains.map((p) => Buffer.from(String(p ?? ''), 'utf8').toString('base64'));
  stats.protectBatches++;

  try {
    const batchOut = await runPsBatch('protect', encodedInputs);
    return batchOut.map((item, idx) => {
      if (item?.ok) {
        const plainStr = String(plains[idx] ?? '');
        cacheSet(item.b64, plainStr);
        return { ok: true, value: item.b64, error: null };
      }
      return { ok: false, value: null, error: item?.error || 'protect failed' };
    });
  } catch (e) {
    const err = String(e?.message || e);
    return plains.map(() => ({ ok: false, value: null, error: err }));
  }
}

export async function dpapiProtectAsync(plain) {
  const res = await dpapiProtectBatch([plain]);
  if (!res[0]?.ok) throw new Error(res[0]?.error || 'dpapi protect failed');
  return res[0].value;
}

export async function dpapiUnprotectAsync(cipherB64) {
  const res = await dpapiUnprotectBatch([cipherB64]);
  if (!res[0]?.ok) throw new Error(res[0]?.error || 'dpapi unprotect failed');
  return res[0].value;
}

/** Synchronous protect (populates decryptCache). */
export function dpapiProtectSync(plain) {
  const plainStr = String(plain ?? '');
  if (useGcmForProtect()) {
    const cipher = gcmEncrypt(plainStr);
    cacheSet(cipher, plainStr);
    return cipher;
  }
  const b64 = Buffer.from(plainStr, 'utf8').toString('base64');
  const script = [
    'Add-Type -AssemblyName System.Security;',
    '$b=[Convert]::FromBase64String($env:PLAIN_B64);',
    '$p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Convert]::ToBase64String($p)',
  ].join(' ');
  const out = execFileSync(PS_EXE, [...PS_FLAGS, '-Command', script], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    env: { ...process.env, PLAIN_B64: b64 },
  });
  const cipher = out.trim();
  cacheSet(cipher, plainStr);
  return cipher;
}

/** Synchronous unprotect with in-memory cache lookup first. */
export function dpapiUnprotectSync(cipherB64) {
  const hit = cacheGet(cipherB64);
  if (hit !== null) return hit;

  stats.misses++;
  if (typeof cipherB64 === 'string' && cipherB64.startsWith(GCM_PREFIX)) {
    const plain = gcmDecrypt(cipherB64);
    cacheSet(cipherB64, plain);
    return plain;
  }
  if (!IS_WIN) {
    throw new Error('Windows DPAPI ciphertext cannot be decrypted on POSIX; re-sync via deploy-ssh.ps1');
  }
  const script = [
    'Add-Type -AssemblyName System.Security;',
    '$b=[Convert]::FromBase64String($env:CIPHER_B64);',
    '$p=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Convert]::ToBase64String($p)',
  ].join(' ');
  const out = execFileSync(PS_EXE, [...PS_FLAGS, '-Command', script], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    env: { ...process.env, CIPHER_B64: cipherB64 },
  });
  const plain = Buffer.from(out.trim(), 'base64').toString('utf8');
  cacheSet(cipherB64, plain);
  return plain;
}

/** Pre-warm decryptCache for all accounts in a single PowerShell call. */
export async function warmTokenCache(accounts = []) {
  const started = performance.now();
  const ciphers = [];
  for (const a of accounts) {
    if (a?.tokenCipher) ciphers.push(a.tokenCipher);
  }
  if (!ciphers.length) {
    return { total: 0, cached: 0, warmed: 0, failed: 0, ms: 0 };
  }

  let cached = 0;
  const toWarm = [];
  for (const c of ciphers) {
    if (decryptCache.has(c)) cached++;
    else toWarm.push(c);
  }

  let warmed = 0;
  let failed = 0;
  if (toWarm.length) {
    const res = await dpapiUnprotectBatch(toWarm);
    for (const r of res) {
      if (r.ok) warmed++;
      else failed++;
    }
  }

  return {
    total: ciphers.length,
    cached,
    warmed,
    failed,
    ms: Math.round(performance.now() - started),
  };
}

/** Non-sensitive metadata derived from a token object (stored plaintext alongside tokenCipher). */
export function extractTokenMeta(token) {
  if (!token || typeof token !== 'object') return null;
  const exp = Number(token.expiry_timestamp || 0);
  return {
    expiryTimestamp: Number.isFinite(exp) && exp > 0 ? exp : null,
    clientKey: token.oauth_client_key || 'antigravity_enterprise',
    projectId: token.project_id || 'aicode-consumers',
    hasRefresh: Boolean(token.refresh_token),
    hasAccess: Boolean(token.access_token),
  };
}
