/**
 * Quota history: ring buffer of samples per account, used for burnout prediction
 * and sparklines in the panel.
 */

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { DATA_DIR } from './pool.mjs';

export const HISTORY_FILE = join(DATA_DIR, 'history.json');

const MIN_INTERVAL_MS = 5 * 60 * 1000;
const MAX_SAMPLES = 288;

function emptyHistory() {
  return { version: 1, accounts: {} };
}

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch { /* ignore */ }
}

export function loadHistory() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  if (!existsSync(HISTORY_FILE)) return emptyHistory();
  try {
    const h = JSON.parse(readFileSync(HISTORY_FILE, 'utf8'));
    if (!h.accounts || typeof h.accounts !== 'object') return emptyHistory();
    return { version: 1, ...h };
  } catch {
    return emptyHistory();
  }
}

export function saveHistory(history) {
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  const tmp = `${HISTORY_FILE}.${suffix}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(history), 'utf8');
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        renameSync(tmp, HISTORY_FILE);
        return;
      } catch (e) {
        if ((e?.code === 'EPERM' || e?.code === 'EBUSY' || e?.code === 'EACCES') && attempt < 3) {
          sleepSync(15 * (attempt + 1));
          continue;
        }
        throw e;
      }
    }
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export function recordSamples(pool, history, { minIntervalMs = MIN_INTERVAL_MS, force = false } = {}) {
  const now = Date.now();
  let written = 0;

  for (const acct of pool.accounts) {
    if (acct.disabled) continue;
    const q = acct.quota;
    if (!q || q.headroomPct === null || q.headroomPct === undefined) continue;
    if (q.network) continue;

    const entry = history.accounts[acct.id] || { email: acct.email, samples: [] };
    entry.email = acct.email;

    const last = entry.samples[entry.samples.length - 1];
    if (!force && last && now - last.t < minIntervalMs) continue;

    entry.samples.push({
      t: now,
      five: q.fiveHourPct ?? null,
      week: q.weeklyPct ?? null,
      head: q.headroomPct,
    });
    if (entry.samples.length > MAX_SAMPLES) {
      entry.samples.splice(0, entry.samples.length - MAX_SAMPLES);
    }
    history.accounts[acct.id] = entry;
    written++;
  }

  const live = new Set(pool.accounts.map((a) => a.id));
  for (const id of Object.keys(history.accounts)) {
    if (!live.has(id)) delete history.accounts[id];
  }
  if (history.availability) {
    for (const id of Object.keys(history.availability)) {
      if (!live.has(id)) delete history.availability[id];
    }
  }

  return written;
}

export function purgeAccountHistory(history, accountId) {
  if (!history || !accountId) return false;
  let changed = false;
  if (history.accounts && accountId in history.accounts) {
    delete history.accounts[accountId];
    changed = true;
  }
  if (history.availability && accountId in history.availability) {
    delete history.availability[accountId];
    changed = true;
  }
  return changed;
}

export function predictExhaustion(samples, thresholdPct = 8, { windowMs = 6 * 3600 * 1000 } = {}) {
  if (!Array.isArray(samples) || samples.length < 2) return null;

  const now = Date.now();
  const recent = samples.filter((s) => now - s.t <= windowMs && s.head !== null);
  if (recent.length < 2) return null;

  const first = recent[0];
  const last = recent[recent.length - 1];
  const hours = (last.t - first.t) / 3600000;
  if (hours <= 0.05) return null;

  const drop = first.head - last.head;
  if (drop <= 1) return null;

  const dropPerHour = drop / hours;
  const remaining = last.head - thresholdPct;
  if (remaining <= 0) {
    return { exhaustedAt: new Date(now).toISOString(), minutesLeft: 0, dropPerHour, basis: recent.length };
  }
  const hoursLeft = remaining / dropPerHour;
  if (hoursLeft > 168) return null;

  return {
    exhaustedAt: new Date(now + hoursLeft * 3600000).toISOString(),
    minutesLeft: Math.round(hoursLeft * 60),
    dropPerHour: Number(dropPerHour.toFixed(2)),
    basis: recent.length,
  };
}

export function sparkline(accountId, history, points = 24) {
  const entry = history.accounts[accountId];
  if (!entry?.samples?.length) return [];
  const tail = entry.samples.slice(-points);
  return tail.map((s) => ({ t: s.t, v: s.head }));
}

export function accountTrend(accountId, history, thresholdPct = 8) {
  const entry = history.accounts[accountId];
  if (!entry?.samples?.length) {
    return { samples: 0, prediction: null, spark: [] };
  }
  return {
    samples: entry.samples.length,
    prediction: predictExhaustion(entry.samples, thresholdPct),
    spark: sparkline(accountId, history),
  };
}
