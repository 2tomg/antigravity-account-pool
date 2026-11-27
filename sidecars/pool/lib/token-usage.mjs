/**
 * Per-account, per-model token usage accounting and passive stream tap.
 *
 * Storage: %LOCALAPPDATA%\AntigravityAccountPool\token-usage.json (version 2)
 * Stores permanent lifetime totals plus rolling 5-minute (24h) and 1-hour (31d)
 * time buckets so users can inspect 5h / 7d / 30d / all windows across restarts.
 */

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';

import { DATA_DIR } from './pool.mjs';

export function tokenUsageFileFor(dataDir = DATA_DIR) {
  return join(dataDir || DATA_DIR, 'token-usage.json');
}

export const TOKEN_USAGE_FILE = tokenUsageFileFor(DATA_DIR);

export const TOKEN_RANGES = ['5h', '7d', '30d', 'all'];
export const TOKEN_RANGE_MS = {
  '5h': 5 * 3600 * 1000,
  '7d': 7 * 86400 * 1000,
  '30d': 30 * 86400 * 1000,
  all: null,
};

const BUCKET_5M_MS = 5 * 60 * 1000;
const BUCKET_1H_MS = 60 * 60 * 1000;
const KEEP_5M_MS = 24 * 3600 * 1000;
const KEEP_1H_MS = 31 * 86400 * 1000;

const MAX_PARSE_BYTES = 2 * 1024 * 1024;
const TAIL_KEEP_BYTES = 64 * 1024;

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch { /* ignore */ }
}

function toNonNegInt(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

export function normalizeTokenRange(raw) {
  const k = String(raw || '').trim().toLowerCase();
  return k === '5h' || k === '7d' || k === '30d' || k === 'all' ? k : 'all';
}

function zeroCounters() {
  return {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
  };
}

function normalizeCounters(raw) {
  const c = {
    requests: toNonNegInt(raw?.requests),
    inputTokens: toNonNegInt(raw?.inputTokens),
    outputTokens: toNonNegInt(raw?.outputTokens),
    thoughtTokens: toNonNegInt(raw?.thoughtTokens),
    cachedTokens: toNonNegInt(raw?.cachedTokens),
    totalTokens: toNonNegInt(raw?.totalTokens),
  };
  const floorTotal = c.inputTokens + c.outputTokens + c.thoughtTokens;
  if (c.totalTokens < floorTotal) c.totalTokens = floorTotal;
  return c;
}

function addTuple(targetMap, bucketKey, modelId, tuple) {
  const k = String(bucketKey);
  const req = toNonNegInt(tuple?.[0]);
  const inp = toNonNegInt(tuple?.[1]);
  const out = toNonNegInt(tuple?.[2]);
  const thk = toNonNegInt(tuple?.[3]);
  const cac = toNonNegInt(tuple?.[4]);
  const tot = Math.max(toNonNegInt(tuple?.[5]), inp + out + thk);
  if (req <= 0 && inp <= 0 && out <= 0 && thk <= 0 && cac <= 0 && tot <= 0) return;

  if (!targetMap[k] || typeof targetMap[k] !== 'object') targetMap[k] = {};
  const prev = targetMap[k][modelId];
  if (prev) {
    prev[0] += req;
    prev[1] += inp;
    prev[2] += out;
    prev[3] += thk;
    prev[4] += cac;
    prev[5] = Math.max(prev[5] + tot, prev[1] + prev[2] + prev[3]);
  } else {
    targetMap[k][modelId] = [req, inp, out, thk, cac, tot];
  }
}

function addCountersIntoBucket(acct, tsMs, modelId, c, nowMs = Date.now()) {
  if (!acct.buckets5m || typeof acct.buckets5m !== 'object') acct.buckets5m = {};
  if (!acct.buckets1h || typeof acct.buckets1h !== 'object') acct.buckets1h = {};

  const min5m = Math.floor((nowMs - KEEP_5M_MS) / BUCKET_5M_MS) * BUCKET_5M_MS;
  const min1h = Math.floor((nowMs - KEEP_1H_MS) / BUCKET_1H_MS) * BUCKET_1H_MS;
  const tuple = [
    toNonNegInt(c?.requests ?? 1),
    toNonNegInt(c?.inputTokens),
    toNonNegInt(c?.outputTokens),
    toNonNegInt(c?.thoughtTokens),
    toNonNegInt(c?.cachedTokens),
    toNonNegInt(c?.totalTokens),
  ];

  if (tsMs >= min5m) {
    const bKey = Math.floor(tsMs / BUCKET_5M_MS) * BUCKET_5M_MS;
    addTuple(acct.buckets5m, bKey, modelId, tuple);
  } else if (tsMs >= min1h) {
    const bKey = Math.floor(tsMs / BUCKET_1H_MS) * BUCKET_1H_MS;
    addTuple(acct.buckets1h, bKey, modelId, tuple);
  }
}

function rollupAccountBuckets(acct, nowMs = Date.now()) {
  if (!acct.buckets5m || typeof acct.buckets5m !== 'object') acct.buckets5m = {};
  if (!acct.buckets1h || typeof acct.buckets1h !== 'object') acct.buckets1h = {};

  const min5m = Math.floor((nowMs - KEEP_5M_MS) / BUCKET_5M_MS) * BUCKET_5M_MS;
  const min1h = Math.floor((nowMs - KEEP_1H_MS) / BUCKET_1H_MS) * BUCKET_1H_MS;

  for (const [k, modelsMap] of Object.entries(acct.buckets5m)) {
    const t = Number(k);
    if (!Number.isFinite(t) || t < min5m) {
      if (Number.isFinite(t) && t >= min1h && modelsMap && typeof modelsMap === 'object') {
        const hourKey = Math.floor(t / BUCKET_1H_MS) * BUCKET_1H_MS;
        for (const [mKey, tup] of Object.entries(modelsMap)) {
          if (Array.isArray(tup)) addTuple(acct.buckets1h, hourKey, normalizeModelId(mKey), tup);
        }
      }
      delete acct.buckets5m[k];
    }
  }

  for (const k of Object.keys(acct.buckets1h)) {
    const t = Number(k);
    if (!Number.isFinite(t) || t < min1h) {
      delete acct.buckets1h[k];
    }
  }
}

export function emptyTokenUsage() {
  return {
    version: 2,
    updatedAt: null,
    accounts: {},
  };
}

export function loadTokenUsage(dataDir = DATA_DIR, { nowMs = Date.now() } = {}) {
  const file = tokenUsageFileFor(dataDir);
  if (!existsSync(file)) return emptyTokenUsage();

  let raw = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
      break;
    } catch {
      raw = null;
      if (attempt < 2) sleepSync(20);
    }
  }

  if (!raw || typeof raw !== 'object' || !raw.accounts || typeof raw.accounts !== 'object') {
    return emptyTokenUsage();
  }

  const out = {
    version: 2,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    accounts: {},
  };

  for (const [accId, entry] of Object.entries(raw.accounts)) {
    if (!accId || !entry || typeof entry !== 'object') continue;
    const models = {};
    const totals = zeroCounters();
    const rawModels = entry.models && typeof entry.models === 'object' ? entry.models : {};

    for (const [mKey, mVal] of Object.entries(rawModels)) {
      if (!mVal || typeof mVal !== 'object') continue;
      const normName = normalizeModelId(mKey);
      const norm = normalizeCounters(mVal);
      const prev = models[normName];
      if (prev) {
        prev.requests += norm.requests;
        prev.inputTokens += norm.inputTokens;
        prev.outputTokens += norm.outputTokens;
        prev.thoughtTokens += norm.thoughtTokens;
        prev.cachedTokens += norm.cachedTokens;
        prev.totalTokens += norm.totalTokens;
        if (typeof mVal.lastUsedAt === 'string' && (!prev.lastUsedAt || mVal.lastUsedAt > prev.lastUsedAt)) {
          prev.lastUsedAt = mVal.lastUsedAt;
        }
      } else {
        models[normName] = {
          ...norm,
          lastUsedAt: typeof mVal.lastUsedAt === 'string' ? mVal.lastUsedAt : null,
        };
      }
      totals.requests += norm.requests;
      totals.inputTokens += norm.inputTokens;
      totals.outputTokens += norm.outputTokens;
      totals.thoughtTokens += norm.thoughtTokens;
      totals.cachedTokens += norm.cachedTokens;
      totals.totalTokens += norm.totalTokens;
    }

    const fallbackTotals = Object.keys(models).length ? totals : normalizeCounters(entry.totals);
    const acct = {
      email: typeof entry.email === 'string' ? entry.email : null,
      updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
      totals: fallbackTotals,
      models,
      buckets5m: {},
      buckets1h: {},
    };

    const hasBuckets = (entry.buckets5m && typeof entry.buckets5m === 'object')
      || (entry.buckets1h && typeof entry.buckets1h === 'object');

    if (hasBuckets) {
      for (const [k, mMap] of Object.entries(entry.buckets5m || {})) {
        const t = Number(k);
        if (!Number.isFinite(t) || t <= 0 || !mMap || typeof mMap !== 'object') continue;
        const bKey = Math.floor(t / BUCKET_5M_MS) * BUCKET_5M_MS;
        for (const [mKey, tup] of Object.entries(mMap)) {
          if (Array.isArray(tup)) addTuple(acct.buckets5m, bKey, normalizeModelId(mKey), tup);
        }
      }
      for (const [k, mMap] of Object.entries(entry.buckets1h || {})) {
        const t = Number(k);
        if (!Number.isFinite(t) || t <= 0 || !mMap || typeof mMap !== 'object') continue;
        const bKey = Math.floor(t / BUCKET_1H_MS) * BUCKET_1H_MS;
        for (const [mKey, tup] of Object.entries(mMap)) {
          if (Array.isArray(tup)) addTuple(acct.buckets1h, bKey, normalizeModelId(mKey), tup);
        }
      }
    } else {
      // Seamless v1 -> v2 migration: preserve existing counts into time buckets
      for (const [modelId, m] of Object.entries(models)) {
        const tsParsed = Date.parse(m.lastUsedAt || entry.updatedAt || raw.updatedAt || '');
        const tsMs = Number.isFinite(tsParsed) ? tsParsed : nowMs;
        addCountersIntoBucket(acct, tsMs, modelId, m, nowMs);
      }
    }

    rollupAccountBuckets(acct, nowMs);
    out.accounts[accId] = acct;
  }

  return out;
}

export function saveTokenUsage(store, dataDir = DATA_DIR) {
  const dir = dataDir || DATA_DIR;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = tokenUsageFileFor(dir);
  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  const tmp = `${file}.${suffix}.tmp`;
  const payload = JSON.stringify(store || emptyTokenUsage(), null, 2);
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        renameSync(tmp, file);
        return store;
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

export function normalizeModelId(raw) {
  const s = String(raw ?? '').trim().replace(/^models\//i, '').trim();
  return s || 'unknown';
}

export function normalizeUsageMetadata(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const inputTokens = toNonNegInt(
    meta.promptTokenCount ?? meta.prompt_token_count ?? meta.inputTokenCount ?? meta.input_tokens
  );
  const outputTokens = toNonNegInt(
    meta.candidatesTokenCount ?? meta.candidates_token_count ?? meta.outputTokenCount ?? meta.output_tokens
  );
  const thoughtTokens = toNonNegInt(
    meta.thoughtsTokenCount ?? meta.thoughts_token_count
  );
  const cachedTokens = toNonNegInt(
    meta.cachedContentTokenCount ?? meta.cached_content_token_count
  );
  const rawTotal = toNonNegInt(
    meta.totalTokenCount ?? meta.total_token_count
  );
  const totalTokens = Math.max(rawTotal, inputTokens + outputTokens + thoughtTokens);

  if (inputTokens <= 0 && outputTokens <= 0 && thoughtTokens <= 0 && cachedTokens <= 0 && totalTokens <= 0) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    thoughtTokens,
    cachedTokens,
    totalTokens,
  };
}

export function mergeUsageMetadata(prev, next) {
  if (!next) return prev ?? null;
  if (!prev) {
    const totalTokens = Math.max(
      toNonNegInt(next.totalTokens),
      toNonNegInt(next.inputTokens) + toNonNegInt(next.outputTokens) + toNonNegInt(next.thoughtTokens)
    );
    return {
      inputTokens: toNonNegInt(next.inputTokens),
      outputTokens: toNonNegInt(next.outputTokens),
      thoughtTokens: toNonNegInt(next.thoughtTokens),
      cachedTokens: toNonNegInt(next.cachedTokens),
      totalTokens,
    };
  }
  const inputTokens = Math.max(toNonNegInt(prev.inputTokens), toNonNegInt(next.inputTokens));
  const outputTokens = Math.max(toNonNegInt(prev.outputTokens), toNonNegInt(next.outputTokens));
  const thoughtTokens = Math.max(toNonNegInt(prev.thoughtTokens), toNonNegInt(next.thoughtTokens));
  const cachedTokens = Math.max(toNonNegInt(prev.cachedTokens), toNonNegInt(next.cachedTokens));
  const rawTotal = Math.max(toNonNegInt(prev.totalTokens), toNonNegInt(next.totalTokens));
  const totalTokens = Math.max(rawTotal, inputTokens + outputTokens + thoughtTokens);
  return {
    inputTokens,
    outputTokens,
    thoughtTokens,
    cachedTokens,
    totalTokens,
  };
}

export function extractUsageFromPayloadObject(obj) {
  if (!obj || typeof obj !== 'object') return { usage: null, modelVersion: null };
  if (Array.isArray(obj)) {
    let bestUsage = null;
    let modelVersion = null;
    for (const item of obj) {
      const sub = extractUsageFromPayloadObject(item);
      if (sub.usage) bestUsage = mergeUsageMetadata(bestUsage, sub.usage);
      if (sub.modelVersion) modelVersion = sub.modelVersion;
    }
    return { usage: bestUsage, modelVersion };
  }
  const meta = obj?.response?.usageMetadata ?? obj?.usageMetadata ?? null;
  const mvRaw = obj?.response?.modelVersion ?? obj?.modelVersion ?? null;
  const modelVersion = typeof mvRaw === 'string' && mvRaw.trim() ? mvRaw.trim() : null;
  return {
    usage: normalizeUsageMetadata(meta),
    modelVersion,
  };
}

export function extractUsageByRegex(text) {
  const src = String(text || '');
  if (!src) return { usage: null, modelVersion: null };

  let bestUsage = null;
  const usageRe = /"usageMetadata"\s*:\s*\{([^{}]*)\}/g;
  let m;
  while ((m = usageRe.exec(src)) !== null) {
    const inner = m[1];
    const obj = {};
    const fieldRe = /"(promptTokenCount|prompt_token_count|inputTokenCount|input_tokens|candidatesTokenCount|candidates_token_count|outputTokenCount|output_tokens|thoughtsTokenCount|thoughts_token_count|cachedContentTokenCount|cached_content_token_count|totalTokenCount|total_token_count)"\s*:\s*(\d+)/g;
    let fm;
    while ((fm = fieldRe.exec(inner)) !== null) {
      obj[fm[1]] = Number(fm[2]);
    }
    const norm = normalizeUsageMetadata(obj);
    if (norm) bestUsage = mergeUsageMetadata(bestUsage, norm);
  }

  let modelVersion = null;
  const mvRe = /"modelVersion"\s*:\s*"([^"]+)"/g;
  let mvMatch;
  while ((mvMatch = mvRe.exec(src)) !== null) {
    if (mvMatch[1]) modelVersion = mvMatch[1].trim();
  }

  return { usage: bestUsage, modelVersion };
}

export function attachUsageTap(stream, { path = '', headers = {}, requestModel = null, onUsage } = {}) {
  if (!stream || typeof stream.on !== 'function' || typeof onUsage !== 'function') return;

  try {
    const contentType = String(headers?.['content-type'] || '');
    const isSse = /text\/event-stream/i.test(contentType) || /[?&]alt=sse(?:&|$)/i.test(String(path || ''));
    const enc = String(headers?.['content-encoding'] || '').toLowerCase();

    let decomp = null;
    if (enc.includes('gzip')) decomp = createGunzip();
    else if (enc.includes('deflate')) decomp = createInflate();
    else if (enc.includes('br')) decomp = createBrotliDecompress();

    if (decomp) decomp.on('error', () => { /* ignore tap decompression error */ });

    const decoder = new StringDecoder('utf8');
    let lineBuf = '';
    let lineOversized = false;
    let jsonBuf = '';
    let jsonOversized = false;
    let bestUsage = null;
    let observedModelVersion = null;
    let finalized = false;

    const processSseLine = (rawLine, oversized) => {
      if (!rawLine) return;
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith(':')) return;

      let payloadText = trimmed;
      if (payloadText.startsWith('data:')) {
        payloadText = payloadText.slice(5).trim();
      }
      if (!payloadText || payloadText === '[DONE]') return;
      if (!payloadText.includes('usageMetadata') && !payloadText.includes('modelVersion')) return;

      if (!oversized) {
        try {
          const parsed = JSON.parse(payloadText);
          const { usage, modelVersion } = extractUsageFromPayloadObject(parsed);
          if (modelVersion) observedModelVersion = modelVersion;
          if (usage) bestUsage = mergeUsageMetadata(bestUsage, usage);
          return;
        } catch { /* fall through to regex extraction */ }
      }
      const { usage, modelVersion } = extractUsageByRegex(payloadText);
      if (modelVersion) observedModelVersion = modelVersion;
      if (usage) bestUsage = mergeUsageMetadata(bestUsage, usage);
    };

    const feedText = (str) => {
      if (!str) return;
      if (isSse) {
        let start = 0;
        while (true) {
          const nl = str.indexOf('\n', start);
          if (nl < 0) break;
          const part = str.slice(start, nl);
          const fullLine = lineBuf + part;
          const wasOver = lineOversized;
          lineBuf = '';
          lineOversized = false;
          processSseLine(fullLine, wasOver);
          start = nl + 1;
        }
        const rem = str.slice(start);
        if (rem) {
          lineBuf += rem;
          if (lineBuf.length > MAX_PARSE_BYTES) {
            lineOversized = true;
            lineBuf = lineBuf.slice(-TAIL_KEEP_BYTES);
          }
        }
      } else {
        jsonBuf += str;
        if (jsonBuf.length > MAX_PARSE_BYTES) {
          jsonOversized = true;
          jsonBuf = jsonBuf.slice(-TAIL_KEEP_BYTES);
        }
      }
    };

    const finalize = () => {
      if (finalized) return;
      finalized = true;
      try {
        const tail = decoder.end();
        if (tail) feedText(tail);

        if (isSse) {
          if (lineBuf) {
            processSseLine(lineBuf, lineOversized);
            lineBuf = '';
          }
        } else if (jsonBuf) {
          const rawBody = jsonBuf.trim();
          jsonBuf = '';
          if (rawBody && (rawBody.includes('usageMetadata') || rawBody.includes('modelVersion'))) {
            let extracted = null;
            if (!jsonOversized) {
              try {
                const parsed = JSON.parse(rawBody);
                extracted = extractUsageFromPayloadObject(parsed);
              } catch { /* fall back to regex */ }
            }
            if (!extracted || (!extracted.usage && !extracted.modelVersion)) {
              extracted = extractUsageByRegex(rawBody);
            }
            if (extracted.modelVersion) observedModelVersion = extracted.modelVersion;
            if (extracted.usage) bestUsage = mergeUsageMetadata(bestUsage, extracted.usage);
          }
        }

        if (bestUsage) {
          const reqModelStr = typeof requestModel === 'string' ? requestModel.trim() : '';
          const resolvedModel = normalizeModelId(reqModelStr || observedModelVersion || 'unknown');
          onUsage({ model: resolvedModel, usage: bestUsage });
        }
      } catch { /* never let tap errors surface */ }
    };

    if (decomp) {
      let decompEnded = false;
      const endDecomp = () => {
        if (decompEnded) return;
        decompEnded = true;
        try { decomp.end(); } catch { finalize(); }
      };
      decomp.on('data', (chunk) => {
        try {
          if (chunk && chunk.length) feedText(decoder.write(chunk));
        } catch { /* ignore */ }
      });
      decomp.once('end', finalize);
      decomp.once('close', finalize);

      stream.on('data', (chunk) => {
        try {
          if (!decompEnded && chunk && chunk.length) decomp.write(chunk);
        } catch { /* ignore */ }
      });
      stream.once('end', endDecomp);
      stream.once('close', endDecomp);
    } else {
      stream.on('data', (chunk) => {
        try {
          if (chunk && chunk.length) feedText(decoder.write(chunk));
        } catch { /* ignore */ }
      });
      stream.once('end', finalize);
      stream.once('close', finalize);
    }
  } catch { /* never interfere with stream piping */ }
}

export function recordTokenUsage(store, {
  accountId,
  email = null,
  model,
  usage,
  at = new Date().toISOString(),
  nowMs = Date.now(),
}) {
  if (!store || typeof store !== 'object' || !accountId) return null;
  const norm = mergeUsageMetadata(null, usage);
  if (!norm) return null;
  store.version = 2;
  if (!store.accounts || typeof store.accounts !== 'object') store.accounts = {};

  const parsedAt = Date.parse(at);
  const tsMs = Number.isFinite(parsedAt) ? parsedAt : nowMs;
  const isoAt = new Date(tsMs).toISOString();
  const refNow = Math.max(nowMs, tsMs);

  const normModel = normalizeModelId(model);
  const acct = store.accounts[accountId] || {
    email: email || null,
    updatedAt: isoAt,
    totals: zeroCounters(),
    models: {},
    buckets5m: {},
    buckets1h: {},
  };
  if (email) acct.email = email;
  if (!acct.updatedAt || isoAt > acct.updatedAt) acct.updatedAt = isoAt;
  if (!acct.totals || typeof acct.totals !== 'object') acct.totals = zeroCounters();
  if (!acct.models || typeof acct.models !== 'object') acct.models = {};
  if (!acct.buckets5m || typeof acct.buckets5m !== 'object') acct.buckets5m = {};
  if (!acct.buckets1h || typeof acct.buckets1h !== 'object') acct.buckets1h = {};

  const m = acct.models[normModel] || { ...zeroCounters(), lastUsedAt: isoAt };
  m.requests += 1;
  m.inputTokens += norm.inputTokens;
  m.outputTokens += norm.outputTokens;
  m.thoughtTokens += norm.thoughtTokens;
  m.cachedTokens += norm.cachedTokens;
  m.totalTokens += norm.totalTokens;
  if (!m.lastUsedAt || isoAt > m.lastUsedAt) m.lastUsedAt = isoAt;
  acct.models[normModel] = m;

  acct.totals.requests += 1;
  acct.totals.inputTokens += norm.inputTokens;
  acct.totals.outputTokens += norm.outputTokens;
  acct.totals.thoughtTokens += norm.thoughtTokens;
  acct.totals.cachedTokens += norm.cachedTokens;
  acct.totals.totalTokens += norm.totalTokens;

  addCountersIntoBucket(acct, tsMs, normModel, { requests: 1, ...norm }, refNow);
  rollupAccountBuckets(acct, refNow);

  store.accounts[accountId] = acct;
  if (!store.updatedAt || isoAt > store.updatedAt) store.updatedAt = isoAt;
  return acct;
}

export function resetTokenUsage(store, { accountId = null } = {}) {
  if (!store || typeof store !== 'object') return false;
  store.version = 2;
  if (!store.accounts || typeof store.accounts !== 'object') store.accounts = {};
  if (accountId) {
    delete store.accounts[accountId];
  } else {
    store.accounts = {};
  }
  store.updatedAt = new Date().toISOString();
  return true;
}

export function publicAccountTokenUsage(store, accountId, { range = 'all', nowMs = Date.now() } = {}) {
  const r = normalizeTokenRange(range);
  const entry = accountId ? store?.accounts?.[accountId] : null;
  if (!entry) {
    return {
      range: r,
      ...zeroCounters(),
      updatedAt: null,
      models: [],
    };
  }

  if (r === 'all') {
    const totals = normalizeCounters(entry.totals);
    const models = Object.entries(entry.models || {}).map(([model, m]) => ({
      model,
      ...normalizeCounters(m),
      lastUsedAt: m?.lastUsedAt ?? null,
    }));
    models.sort((a, b) => {
      if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
      return String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || ''));
    });
    return {
      range: 'all',
      ...totals,
      updatedAt: entry.updatedAt ?? null,
      models,
    };
  }

  const spanWindowMs = TOKEN_RANGE_MS[r];
  const cutoff = nowMs - spanWindowMs;
  const totals = zeroCounters();
  const modelMap = new Map();
  let maxBucketEnd = 0;

  const consumeBuckets = (bucketObj, spanMs) => {
    if (!bucketObj || typeof bucketObj !== 'object') return;
    for (const [k, mMap] of Object.entries(bucketObj)) {
      const t = Number(k);
      if (!Number.isFinite(t) || t > nowMs || t + spanMs <= cutoff) continue;
      if (!mMap || typeof mMap !== 'object') continue;
      const bEnd = Math.min(nowMs, t + spanMs);
      if (bEnd > maxBucketEnd) maxBucketEnd = bEnd;
      for (const [mKey, tup] of Object.entries(mMap)) {
        if (!Array.isArray(tup)) continue;
        const model = normalizeModelId(mKey);
        const req = toNonNegInt(tup[0]);
        const inp = toNonNegInt(tup[1]);
        const out = toNonNegInt(tup[2]);
        const thk = toNonNegInt(tup[3]);
        const cac = toNonNegInt(tup[4]);
        const tot = Math.max(toNonNegInt(tup[5]), inp + out + thk);
        if (req <= 0 && inp <= 0 && out <= 0 && thk <= 0 && cac <= 0 && tot <= 0) continue;

        let cur = modelMap.get(model);
        if (!cur) {
          cur = { model, ...zeroCounters(), lastUsedAt: null, _maxEnd: 0 };
          modelMap.set(model, cur);
        }
        cur.requests += req;
        cur.inputTokens += inp;
        cur.outputTokens += out;
        cur.thoughtTokens += thk;
        cur.cachedTokens += cac;
        cur.totalTokens += tot;
        if (bEnd > cur._maxEnd) cur._maxEnd = bEnd;

        totals.requests += req;
        totals.inputTokens += inp;
        totals.outputTokens += out;
        totals.thoughtTokens += thk;
        totals.cachedTokens += cac;
        totals.totalTokens += tot;
      }
    }
  };

  consumeBuckets(entry.buckets5m, BUCKET_5M_MS);
  consumeBuckets(entry.buckets1h, BUCKET_1H_MS);

  const models = [...modelMap.values()].map((cur) => {
    const exactIso = entry.models?.[cur.model]?.lastUsedAt ?? null;
    const exactMs = exactIso ? Date.parse(exactIso) : NaN;
    const useExact = Number.isFinite(exactMs) && exactMs > cutoff && exactMs <= nowMs;
    return {
      model: cur.model,
      requests: cur.requests,
      inputTokens: cur.inputTokens,
      outputTokens: cur.outputTokens,
      thoughtTokens: cur.thoughtTokens,
      cachedTokens: cur.cachedTokens,
      totalTokens: cur.totalTokens,
      lastUsedAt: useExact ? exactIso : (cur._maxEnd ? new Date(cur._maxEnd).toISOString() : null),
    };
  });

  models.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || ''));
  });

  const entryUpdMs = entry.updatedAt ? Date.parse(entry.updatedAt) : NaN;
  const windowUpdatedAt = (Number.isFinite(entryUpdMs) && entryUpdMs > cutoff && entryUpdMs <= nowMs)
    ? entry.updatedAt
    : (maxBucketEnd ? new Date(maxBucketEnd).toISOString() : null);

  return {
    range: r,
    ...totals,
    updatedAt: windowUpdatedAt,
    models,
  };
}

export function publicAccountTokenUsageByRange(store, accountId, { nowMs = Date.now() } = {}) {
  const out = {};
  for (const r of TOKEN_RANGES) {
    out[r] = publicAccountTokenUsage(store, accountId, { range: r, nowMs });
  }
  return out;
}

export function summarizePoolTokenUsage(store, { range = 'all', nowMs = Date.now() } = {}) {
  const r = normalizeTokenRange(range);
  const totals = zeroCounters();
  const byModelMap = new Map();
  let accountCount = 0;

  for (const accId of Object.keys(store?.accounts || {})) {
    const u = publicAccountTokenUsage(store, accId, { range: r, nowMs });
    if (u.requests > 0 || u.totalTokens > 0) accountCount++;
    totals.requests += u.requests;
    totals.inputTokens += u.inputTokens;
    totals.outputTokens += u.outputTokens;
    totals.thoughtTokens += u.thoughtTokens;
    totals.cachedTokens += u.cachedTokens;
    totals.totalTokens += u.totalTokens;

    for (const m of u.models) {
      const cur = byModelMap.get(m.model) || { model: m.model, ...zeroCounters(), lastUsedAt: null };
      cur.requests += m.requests;
      cur.inputTokens += m.inputTokens;
      cur.outputTokens += m.outputTokens;
      cur.thoughtTokens += m.thoughtTokens;
      cur.cachedTokens += m.cachedTokens;
      cur.totalTokens += m.totalTokens;
      if (m.lastUsedAt && (!cur.lastUsedAt || m.lastUsedAt > cur.lastUsedAt)) {
        cur.lastUsedAt = m.lastUsedAt;
      }
      byModelMap.set(m.model, cur);
    }
  }

  const byModel = [...byModelMap.values()].sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || ''));
  });

  return {
    range: r,
    ...totals,
    accountCount,
    modelCount: byModel.length,
    updatedAt: store?.updatedAt ?? null,
    byModel,
  };
}

export function summarizePoolTokenUsageByRange(store, { nowMs = Date.now() } = {}) {
  const out = {};
  for (const r of TOKEN_RANGES) {
    out[r] = summarizePoolTokenUsage(store, { range: r, nowMs });
  }
  return out;
}
