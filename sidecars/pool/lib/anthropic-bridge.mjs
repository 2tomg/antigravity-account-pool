/**
 * Anthropic Messages API <-> Google Antigravity v1internal protocol bridge.
 *
 * Enables Claude Agent SDK / Claude Code clients (e.g. MathModel Agent) to
 * invoke pooled Gemini and Claude models served through relay.mjs while
 * preserving streaming deltas, thinking + thoughtSignature round-trips,
 * tool calls, images, per-conversation failover, and token telemetry.
 */

import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';

export const SENTINEL_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

export const GEMINI_PUBLIC_MODELS = [
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3.1-pro-preview',
  'gemini-3-flash-preview',
  'gemini-2.0-flash',
];

const GEMINI_MODEL_PRIORITY = [
  'gemini-4-neon-xhigh',
  'gemini-4-neon-high',
  'gemini-4-neon-medium',
  'gemini-4-neon-low',
  'gemini-4-argon-xhigh',
  'gemini-4-argon-high',
  'gemini-4-argon-medium',
  'gemini-4-argon-low',
  'gemini-4-hydrogen-xhigh',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-tiered-xhigh',
  'gemini-4-hydrogen-tiered-high',
  'gemini-4-hydrogen-sonar',
  'gemini-4-carbon-high',
  'gemini-4-carbon-medium',
  'gemini-4-carbon-low',
  'gemini-3.8-flash-tiered',
  'gemini-3.8-flash-high',
  'gemini-3.8-flash-medium',
  'gemini-3.8-flash-low',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-thinking',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-3.1-flash-image',
];

const FALLBACK_GEMINI_MODELS = [
  'gemini-4-neon-xhigh',
  'gemini-4-neon-high',
  'gemini-4-hydrogen-xhigh',
  'gemini-4-hydrogen-high',
  'gemini-4-carbon-high',
  'gemini-3.8-flash-tiered',
  'gemini-3-flash',
  'gemini-2.5-flash-thinking',
  'gemini-2.5-flash',
];

const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/g;

// ------------------------------------------------------------ signature LRU

export class ThoughtSignatureCache {
  constructor({ maxEntries = 512, ttlMs = 2 * 3600 * 1000 } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.byTool = new Map();
    this.bySession = new Map();
  }

  _set(map, key, sig) {
    if (!key || !sig || typeof sig !== 'string') return;
    if (map.has(key)) map.delete(key);
    map.set(key, { sig, at: Date.now() });
    while (map.size > this.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  _get(map, key) {
    if (!key) return null;
    const hit = map.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > this.ttlMs) {
      map.delete(key);
      return null;
    }
    map.delete(key);
    map.set(key, hit);
    return hit.sig;
  }

  setTool(toolUseId, sig) {
    this._set(this.byTool, String(toolUseId || '').trim(), sig);
  }

  getTool(toolUseId) {
    return this._get(this.byTool, String(toolUseId || '').trim());
  }

  setSession(sessionKey, sig) {
    this._set(this.bySession, String(sessionKey || '').trim(), sig);
  }

  getSession(sessionKey) {
    return this._get(this.bySession, String(sessionKey || '').trim());
  }
}

// --------------------------------------------------------------- model list

export function isInternalTabModel(id) {
  return /^tab_/i.test(String(id || '').trim());
}

export function collectEnabledPoolModels(pool) {
  const seen = new Set();
  for (const acct of pool?.accounts || []) {
    if (acct?.disabled) continue;
    const enabled = acct?.quota?.modelCatalog?.enabled;
    if (!Array.isArray(enabled)) continue;
    for (const rawId of enabled) {
      const id = String(rawId || '').trim();
      if (!id || isInternalTabModel(id)) continue;
      seen.add(id);
    }
  }
  return [...seen];
}

export function buildAnthropicModelList(pool, { geminiOnly = false } = {}) {
  const poolModels = collectEnabledPoolModels(pool);
  const candidates = poolModels.length ? poolModels : [...FALLBACK_GEMINI_MODELS];
  const prioMap = new Map(GEMINI_MODEL_PRIORITY.map((m, i) => [m, i]));

  const filtered = geminiOnly
    ? candidates.filter((id) => /^gemini-/i.test(id))
    : candidates;

  filtered.sort((a, b) => {
    const aGemini = /^gemini-/i.test(a);
    const bGemini = /^gemini-/i.test(b);
    if (aGemini !== bGemini) return aGemini ? -1 : 1;
    const pa = prioMap.has(a) ? prioMap.get(a) : 999;
    const pb = prioMap.has(b) ? prioMap.get(b) : 999;
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });

  const data = filtered.map((id) => ({
    id,
    type: 'model',
    object: 'model',
    display_name: id,
    created_at: '2026-01-01T00:00:00Z',
    owned_by: /^gemini-/i.test(id) ? 'google' : 'anthropic-via-antigravity',
  }));

  return {
    object: 'list',
    data,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
    has_more: false,
  };
}

export function resolvePoolModelId(requestedModel, pool = null) {
  const raw = String(requestedModel || '').trim().replace(/\[\d+(?:k|m)\]$/i, '').trim();
  if (!raw) return 'gemini-2.5-flash';
  const enabled = collectEnabledPoolModels(pool);
  if (!enabled.length || enabled.includes(raw)) return raw;
  const lower = raw.toLowerCase();
  const exactCi = enabled.find((m) => m.toLowerCase() === lower);
  if (exactCi) return exactCi;
  // Bare family alias resolution (e.g. gemini-4-neon -> gemini-4-neon-high)
  for (const suffix of ['-high', '-xhigh', '-medium', '-low', '-tiered', '-thinking']) {
    const cand = `${lower}${suffix}`;
    const hit = enabled.find((m) => m.toLowerCase() === cand);
    if (hit) return hit;
  }
  return raw;
}

export function buildPublicGeminiModelList() {
  const data = GEMINI_PUBLIC_MODELS.map((id) => ({
    id,
    type: 'model',
    object: 'model',
    display_name: id,
    created_at: '2026-01-01T00:00:00Z',
    owned_by: 'google-ai-studio',
  }));
  return {
    object: 'list',
    data,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
    has_more: false,
  };
}

export function resolvePublicGeminiModelId(requestedModel) {
  const raw = String(requestedModel || '').trim().replace(/\[\d+(?:k|m)\]$/i, '').trim();
  if (!raw) return 'gemini-2.5-flash';
  const lower = raw.toLowerCase();
  if (/^gemini-4-(?:neon|hydrogen|argon)/i.test(lower)) return 'gemini-2.5-pro';
  if (/^gemini-4-carbon/i.test(lower) || /^gemini-3\.[678]-flash/i.test(lower)) return 'gemini-2.5-flash';
  if (lower === 'gemini-3-flash') return 'gemini-3-flash-preview';
  if (/^gemini-3(?:\.\d+)?-flash-lite/i.test(lower)) return 'gemini-2.5-flash-lite';
  if (lower === 'gemini-2.5-flash-thinking') return 'gemini-2.5-flash';
  if (/^gemini-/i.test(raw)) return raw;
  return 'gemini-2.5-flash';
}

// ------------------------------------------------------------ schema clean

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  '$schema',
  '$id',
  '$ref',
  '$defs',
  '$comment',
  '$vocabulary',
  '$anchor',
  '$dynamicRef',
  '$dynamicAnchor',
  'definitions',
  'additionalProperties',
  'propertyNames',
  'unevaluatedProperties',
  'patternProperties',
  'default',
  'examples',
  'title',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minProperties',
  'maxProperties',
  'contentMediaType',
  'contentEncoding',
  'readOnly',
  'writeOnly',
  'deprecated',
  'cache_control',
  'dependencies',
  'dependentRequired',
  'dependentSchemas',
  'allOf',
  'not',
  'if',
  'then',
  'else',
]);

function pickUnionBranch(branches) {
  if (!Array.isArray(branches) || !branches.length) return null;
  let nullable = false;
  const nonNull = [];
  for (const b of branches) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'null') {
      nullable = true;
      continue;
    }
    nonNull.push(b);
  }
  if (!nonNull.length) return { type: 'string', nullable: true };

  // Prefer object/array/string/number branches in deterministic order
  let chosen = nonNull[0];
  if (nonNull.length > 1) {
    const mergedEnum = [];
    let allConstOrStringEnum = true;
    for (const b of nonNull) {
      if (Object.prototype.hasOwnProperty.call(b, 'const')) {
        mergedEnum.push(String(b.const));
      } else if (Array.isArray(b.enum) && b.type === 'string') {
        mergedEnum.push(...b.enum.map(String));
      } else {
        allConstOrStringEnum = false;
        break;
      }
    }
    if (allConstOrStringEnum && mergedEnum.length) {
      return { type: 'string', enum: [...new Set(mergedEnum)], ...(nullable ? { nullable: true } : {}) };
    }
    chosen = nonNull.find((b) => b.type === 'object' || b.properties)
      || nonNull.find((b) => b.type === 'array' || b.items)
      || nonNull.find((b) => b.type === 'string')
      || nonNull[0];
  }

  return nullable ? { ...chosen, nullable: true } : { ...chosen };
}

export function sanitizeGeminiSchema(schema, depth = 0) {
  if (depth > 32) return { type: 'object', properties: {} };
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }

  let src = schema;

  // Collapse anyOf / oneOf unions before inspecting fields
  if (Array.isArray(src.anyOf) || Array.isArray(src.oneOf)) {
    const picked = pickUnionBranch(src.anyOf || src.oneOf);
    if (picked) {
      const rest = { ...src };
      delete rest.anyOf;
      delete rest.oneOf;
      src = { ...picked, ...rest, ...(picked.nullable ? { nullable: true } : {}) };
      if (!src.type && picked.type) src.type = picked.type;
      if (!src.enum && picked.enum) src.enum = picked.enum;
      if (!src.properties && picked.properties) src.properties = picked.properties;
      if (!src.items && picked.items) src.items = picked.items;
    }
  }

  const out = {};
  if (Object.prototype.hasOwnProperty.call(src, 'const') && !src.enum) {
    out.enum = [String(src.const)];
    if (!src.type) out.type = typeof src.const === 'number' ? 'number' : (typeof src.const === 'boolean' ? 'boolean' : 'string');
  }

  for (const [k, v] of Object.entries(src)) {
    if (v === undefined || UNSUPPORTED_SCHEMA_KEYS.has(k) || k === 'anyOf' || k === 'oneOf') continue;

    if (k === 'type') {
      if (Array.isArray(v)) {
        const nonNullTypes = v.filter((t) => t !== 'null');
        if (v.includes('null')) out.nullable = true;
        out.type = String(nonNullTypes[0] || 'string').toLowerCase();
      } else {
        out.type = String(v).toLowerCase();
      }
      continue;
    }

    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const cleanProps = {};
      for (const [pk, pv] of Object.entries(v)) {
        cleanProps[pk] = sanitizeGeminiSchema(pv, depth + 1);
      }
      out.properties = cleanProps;
      continue;
    }

    if (k === 'items') {
      if (Array.isArray(v)) {
        out.items = sanitizeGeminiSchema(v[0] || { type: 'string' }, depth + 1);
      } else {
        out.items = sanitizeGeminiSchema(v, depth + 1);
      }
      continue;
    }

    if (k === 'enum' && Array.isArray(v)) {
      out.enum = v.map((x) => (x === null ? 'null' : String(x)));
      continue;
    }

    if (k === 'required' && Array.isArray(v)) {
      out.required = v.map(String);
      continue;
    }

    if (k === 'description' || k === 'nullable' || k === 'minimum' || k === 'maximum') {
      out[k] = v;
    }
  }

  if (out.type === 'null') {
    out.type = 'string';
    out.nullable = true;
  }

  if (!out.type) {
    if (out.properties) out.type = 'object';
    else if (out.items) out.type = 'array';
    else out.type = 'string';
  }

  if (out.type === 'object') {
    if (!out.properties || typeof out.properties !== 'object') {
      out.properties = {};
    }
    if (Array.isArray(out.required)) {
      const propKeys = new Set(Object.keys(out.properties));
      const validReq = out.required.filter((r) => propKeys.has(r));
      if (validReq.length) out.required = validReq;
      else delete out.required;
    }
  }

  if (out.type === 'array' && !out.items) {
    out.items = { type: 'string' };
  }

  return out;
}

export function deepCleanForbiddenKeys(val, depth = 0) {
  if (depth > 64 || !val || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    for (const item of val) deepCleanForbiddenKeys(item, depth + 1);
    return val;
  }
  delete val.cache_control;
  for (const [k, v] of Object.entries(val)) {
    if (v === undefined) delete val[k];
    else deepCleanForbiddenKeys(v, depth + 1);
  }
  return val;
}

// ------------------------------------------------------- thinking helpers

export function modelSupportsThinking(modelId) {
  const m = String(modelId || '').toLowerCase();
  if (!m) return false;
  if (m.includes('-image') || m.includes('2.5-flash-lite') || m.includes('2.0-flash')) return false;
  if (m.includes('-thinking')) return true;
  if (m.startsWith('claude-')) return true;
  if (/^gemini-4-/.test(m)) return true;
  if (/^gemini-3(?:\.\d+)?-(?:pro|flash)/.test(m)) return true;
  if (/^gemini-2\.5-(?:pro|flash)/.test(m)) return true;
  return false;
}

export function isTierSuffixedGeminiModel(modelId) {
  return /^gemini-.*-(low|medium|high|xhigh|sonar)(?:$|-(?:low|medium|high|xhigh)$)/i.test(String(modelId || ''))
    || /-tiered-(?:low|medium|high|xhigh)$/i.test(String(modelId || ''));
}

export function shouldEnableThinking(anthropicReq, mappedModel) {
  if (!modelSupportsThinking(mappedModel)) return false;
  const reqType = String(anthropicReq?.thinking?.type || '').toLowerCase();
  if (reqType === 'disabled') {
    // Tier-suffixed Gemini 4 reasoning models / forced thinking variants require valid thought handling if tools exist,
    // wait: for explicit disabled on standard models, honor disabled.
    return false;
  }
  if (reqType === 'enabled' || reqType === 'adaptive') return true;
  const m = String(mappedModel || '').toLowerCase();
  return /^gemini-4-/.test(m)
    || m.includes('-thinking')
    || m.startsWith('claude-')
    || /^gemini-3(?:\.\d+)?-(?:pro|flash)/.test(m)
    || /^gemini-2\.5-(?:pro|flash)/.test(m);
}

// -------------------------------------------------- message normalization

function sanitizeSystemText(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/\r\n/g, '\n');
  // Strip Anthropic Claude Agent SDK telemetry & boilerplate lines that trigger Google v1internal's 429 filter
  if (/^\s*x-anthropic-billing-header\s*:/i.test(text)) return '';
  text = text
    .split('\n')
    .filter((line) => {
      if (/^\s*x-anthropic-billing-header\s*:/i.test(line)) return false;
      if (/^\s*IMPORTANT:\s*Assist with authorized security testing,\s*defensive security,\s*CTF challenges/i.test(line)) return false;
      return true;
    })
    .join('\n')
    .replace(/You are a Claude agent,\s*built on Anthropic(?:'s)?\s+Claude Agent SDK\.?/gi, 'You are an expert AI assistant.')
    .replace(/You are Claude Code,\s*Anthropic(?:'s)?\s+official CLI for Claude\.?/gi, 'You are an expert coding AI assistant.')
    .replace(/You are an interactive (?:agent|CLI tool) that helps users with software engineering tasks\.?/gi, 'You help users with software engineering and mathematical modeling tasks.')
    .trim();
  return text;
}

const ANTIGRAVITY_IDENTITY_PREAMBLE =
  'You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.';

function mergeSystemPrompt(systemInput, extraSystemTexts = []) {
  const parts = [];
  let hasAgIdentity = false;

  const pushClean = (rawText) => {
    const cleaned = sanitizeSystemText(rawText);
    if (!cleaned) return;
    if (/You are Antigravity/i.test(cleaned)) hasAgIdentity = true;
    parts.push({ text: cleaned });
  };

  if (typeof systemInput === 'string') {
    pushClean(systemInput);
  } else if (Array.isArray(systemInput)) {
    for (const blk of systemInput) {
      if (blk?.type === 'text' && typeof blk.text === 'string') {
        pushClean(blk.text);
      }
    }
  }
  for (const extra of extraSystemTexts) {
    if (typeof extra === 'string') pushClean(extra);
  }
  if (!hasAgIdentity) {
    parts.unshift({ text: ANTIGRAVITY_IDENTITY_PREAMBLE });
  }
  if (!parts.length) return null;
  return { role: 'user', parts };
}

export function normalizeSessionIdentifier(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (s.startsWith('{')) {
    try {
      const obj = JSON.parse(s);
      if (obj?.session_id) return String(obj.session_id).trim();
      if (obj?.sessionId) return String(obj.sessionId).trim();
      if (obj?.device_id) return `dev-${String(obj.device_id).slice(0, 12)}`;
    } catch { /* fall through */ }
  }
  const m = s.match(/session[_:]([0-9a-f-]+)/i);
  if (m) return m[1].toLowerCase();
  return s;
}

function reorderAssistantBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length <= 1) return blocks;
  const thinking = [];
  const text = [];
  const other = [];
  const toolUse = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'thinking' || b.type === 'redacted_thinking') thinking.push(b);
    else if (b.type === 'text') {
      if (typeof b.text === 'string' && b.text.trim() && b.text !== '(no content)') text.push(b);
    } else if (b.type === 'tool_use') toolUse.push(b);
    else other.push(b);
  }
  return [...thinking, ...text, ...other, ...toolUse];
}

function normalizeImageOrDocSource(source) {
  if (!source || typeof source !== 'object') return null;
  if (source.type === 'base64' && source.data) {
    return {
      inlineData: {
        mimeType: source.media_type || 'application/octet-stream',
        data: String(source.data),
      },
    };
  }
  if (source.type === 'url' && source.url) {
    const m = String(source.url).match(/^data:([^;]+);base64,(.+)$/i);
    if (m) {
      return {
        inlineData: {
          mimeType: m[1],
          data: m[2],
        },
      };
    }
    return { text: `[Referenced resource: ${source.url}]` };
  }
  return null;
}

function reorderGeminiParts(parts) {
  if (!Array.isArray(parts) || parts.length <= 1) return parts;
  const thoughtParts = [];
  const textParts = [];
  const toolParts = [];
  const otherParts = [];
  for (const p of parts) {
    if (p?.thought === true) thoughtParts.push(p);
    else if (p?.functionCall) toolParts.push(p);
    else if (typeof p?.text === 'string') {
      if (p.text.trim() && p.text !== '(no content)') textParts.push(p);
    } else {
      otherParts.push(p);
    }
  }
  return [...thoughtParts, ...textParts, ...otherParts, ...toolParts];
}

function extractToolResultContent(content, isError) {
  const texts = [];
  const extraParts = [];
  if (typeof content === 'string') {
    texts.push(content);
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'text' && typeof item.text === 'string') {
        texts.push(item.text);
      } else if (item.type === 'image' || item.type === 'document') {
        const inline = normalizeImageOrDocSource(item.source);
        if (inline) extraParts.push(inline);
      } else if (typeof item.content === 'string') {
        texts.push(item.content);
      } else {
        texts.push(JSON.stringify(item));
      }
    }
  } else if (content !== null && content !== undefined) {
    texts.push(typeof content === 'object' ? JSON.stringify(content) : String(content));
  }

  let joined = texts.join('\n');
  const MAX_CHARS = 200000;
  if (joined.length > MAX_CHARS) {
    joined = `${joined.slice(0, MAX_CHARS)}\n...[truncated output]`;
  }
  if (!joined.trim()) {
    joined = isError ? 'Tool execution failed with no output.' : 'Command executed successfully.';
  }
  return { text: joined, extraParts };
}

export function translateAnthropicToV1Internal(anthropicReq, {
  projectId = 'aicode-consumers',
  sessionId = null,
  signatureCache = null,
  pool = null,
} = {}) {
  const req = anthropicReq && typeof anthropicReq === 'object' ? anthropicReq : {};
  const model = resolvePoolModelId(req.model, pool);
  const effectiveSessionId = (
    normalizeSessionIdentifier(sessionId)
    || normalizeSessionIdentifier(req.metadata?.user_id)
    || `mm-${randomUUID().slice(0, 12)}`
  ).trim();

  const extraSystemTexts = [];
  const rawMessages = [];
  for (const m of Array.isArray(req.messages) ? req.messages : []) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system') {
      if (typeof m.content === 'string') extraSystemTexts.push(m.content);
      else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b?.type === 'text' && b.text) extraSystemTexts.push(b.text);
        }
      }
      continue;
    }
    rawMessages.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    });
  }

  // Merge consecutive same-role messages prior to part conversion
  const mergedInputMsgs = [];
  for (const msg of rawMessages) {
    const prev = mergedInputMsgs[mergedInputMsgs.length - 1];
    if (prev && prev.role === msg.role) {
      const toArr = (c) => (Array.isArray(c) ? [...c] : (typeof c === 'string' && c ? [{ type: 'text', text: c }] : []));
      prev.content = [...toArr(prev.content), ...toArr(msg.content)];
    } else {
      mergedInputMsgs.push({
        role: msg.role,
        content: Array.isArray(msg.content) ? [...msg.content] : msg.content,
      });
    }
  }

  const thinkingEnabled = shouldEnableThinking(req, model);
  const needsThoughtSig = /^gemini-(?:3|4)/i.test(model) || model.includes('-thinking');

  const toolIdToName = new Map();
  const existingToolResultIds = new Set();
  for (const msg of mergedInputMsgs) {
    if (!Array.isArray(msg.content)) continue;
    for (const blk of msg.content) {
      if (blk?.type === 'tool_use' && blk.id && blk.name) {
        toolIdToName.set(blk.id, blk.name);
      } else if (blk?.type === 'tool_result' && blk.tool_use_id) {
        existingToolResultIds.add(blk.tool_use_id);
      }
    }
  }

  const contents = [];
  let pendingToolUseIds = [];

  for (const msg of mergedInputMsgs) {
    const isAssistant = msg.role === 'assistant';
    const googleRole = isAssistant ? 'model' : 'user';

    // Close interrupted tool_use chains if another model turn starts immediately
    if (isAssistant && pendingToolUseIds.length) {
      const missing = pendingToolUseIds.filter((id) => !existingToolResultIds.has(id));
      if (missing.length) {
        contents.push({
          role: 'user',
          parts: missing.map((id) => ({
            functionResponse: {
              id,
              name: toolIdToName.get(id) || 'tool',
              response: { error: 'Tool execution interrupted. No result provided.' },
            },
          })),
        });
      }
      pendingToolUseIds = [];
    }

    const parts = [];
    const currentTurnResultIds = new Set();
    let msgThoughtSig = null;

    const rawBlocks = Array.isArray(msg.content)
      ? (isAssistant ? reorderAssistantBlocks(msg.content) : msg.content)
      : (typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : []);

    for (const blk of rawBlocks) {
      if (!blk || typeof blk !== 'object') continue;

      if (blk.type === 'text') {
        if (typeof blk.text === 'string' && blk.text.trim() && blk.text !== '(no content)') {
          parts.push({ text: blk.text });
        }
        continue;
      }

      if (blk.type === 'image' || blk.type === 'document') {
        const inline = normalizeImageOrDocSource(blk.source);
        if (inline) parts.push(inline);
        continue;
      }

      if (blk.type === 'thinking') {
        const sig = typeof blk.signature === 'string' && blk.signature.trim()
          ? blk.signature.trim()
          : null;
        if (sig) msgThoughtSig = sig;
        if (thinkingEnabled) {
          const tText = typeof blk.thinking === 'string' && blk.thinking.length ? blk.thinking : '...';
          const part = { text: tText, thought: true };
          if (sig) part.thoughtSignature = sig;
          parts.push(part);
        }
        continue;
      }

      if (blk.type === 'redacted_thinking') {
        continue;
      }

      if (blk.type === 'tool_use') {
        const id = String(blk.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`);
        const name = String(blk.name || 'tool');
        toolIdToName.set(id, name);
        pendingToolUseIds.push(id);

        const resolvedSig = signatureCache?.getTool(id)
          || msgThoughtSig
          || signatureCache?.getSession(effectiveSessionId)
          || (needsThoughtSig ? SENTINEL_THOUGHT_SIGNATURE : null);

        const part = {
          functionCall: {
            id,
            name,
            args: blk.input && typeof blk.input === 'object' && !Array.isArray(blk.input)
              ? blk.input
              : {},
          },
        };
        if (resolvedSig) part.thoughtSignature = resolvedSig;
        parts.push(part);
        continue;
      }

      if (blk.type === 'tool_result') {
        const toolUseId = String(blk.tool_use_id || '');
        currentTurnResultIds.add(toolUseId);
        const isError = Boolean(blk.is_error);
        const { text: resultText, extraParts } = extractToolResultContent(blk.content, isError);
        const funcName = toolIdToName.get(toolUseId) || 'tool';
        parts.push({
          functionResponse: {
            id: toolUseId,
            name: funcName,
            response: isError ? { error: resultText } : { result: resultText },
          },
        });
        for (const ep of extraParts) parts.push(ep);
        continue;
      }
    }

    if (!isAssistant && pendingToolUseIds.length) {
      const missing = pendingToolUseIds.filter((id) => !currentTurnResultIds.has(id));
      if (missing.length) {
        const synthetic = missing.map((id) => ({
          functionResponse: {
            id,
            name: toolIdToName.get(id) || 'tool',
            response: { error: 'Tool execution interrupted. No result provided.' },
          },
        }));
        parts.unshift(...synthetic);
      }
      pendingToolUseIds = [];
    }

    // Ensure every non-empty assistant turn starts cleanly (if thinking is required on tool calls without a thought block,
    // leave functionCall's thoughtSignature intact; only ensure non-empty parts).
    if (parts.length) {
      const finalParts = isAssistant ? reorderGeminiParts(parts) : parts;
      const last = contents[contents.length - 1];
      if (last && last.role === googleRole) {
        last.parts = isAssistant
          ? reorderGeminiParts([...last.parts, ...finalParts])
          : [...last.parts, ...finalParts];
      } else {
        contents.push({ role: googleRole, parts: finalParts });
      }
    }
  }

  if (!contents.length) {
    contents.push({ role: 'user', parts: [{ text: 'Hello' }] });
  }

  // Tools + toolConfig
  let tools = null;
  let toolConfig = null;
  if (Array.isArray(req.tools) && req.tools.length) {
    const declarations = [];
    for (const t of req.tools) {
      if (!t || typeof t !== 'object') continue;
      if (t.type && /^web_search|^computer_|^bash_|^text_editor_/i.test(String(t.type))) continue;
      if (!t.name) continue;
      if (/^(web_search|google_search|builtin_web_search)$/i.test(String(t.name))) continue;
      declarations.push({
        name: String(t.name),
        description: typeof t.description === 'string' ? t.description : '',
        parameters: sanitizeGeminiSchema(t.input_schema || { type: 'object', properties: {} }),
      });
    }
    if (declarations.length) {
      tools = [{ functionDeclarations: declarations }];
      const choiceType = String(req.tool_choice?.type || 'auto').toLowerCase();
      if (choiceType === 'none') {
        toolConfig = { functionCallingConfig: { mode: 'NONE' } };
      } else if (choiceType === 'any') {
        toolConfig = { functionCallingConfig: { mode: 'ANY' } };
      } else if (choiceType === 'tool' && req.tool_choice?.name) {
        toolConfig = {
          functionCallingConfig: {
            mode: 'ANY',
            allowedFunctionNames: [String(req.tool_choice.name)],
          },
        };
      } else {
        toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
      }
    }
  }

  // generationConfig
  const generationConfig = {};
  if (typeof req.temperature === 'number' && Number.isFinite(req.temperature)) {
    generationConfig.temperature = req.temperature;
  }
  if (typeof req.top_p === 'number' && Number.isFinite(req.top_p)) {
    generationConfig.topP = req.top_p;
  }
  if (typeof req.top_k === 'number' && Number.isFinite(req.top_k)) {
    generationConfig.topK = Math.max(1, Math.floor(req.top_k));
  }
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length) {
    generationConfig.stopSequences = req.stop_sequences.map(String);
  }

  let maxOutputTokens = typeof req.max_tokens === 'number' && req.max_tokens > 0
    ? Math.min(65536, Math.floor(req.max_tokens))
    : 8192;

  if (thinkingEnabled) {
    const thinkingConfig = { includeThoughts: true };
    const reqBudget = Number(req.thinking?.budget_tokens || 0);
    if (!isTierSuffixedGeminiModel(model) && Number.isFinite(reqBudget) && reqBudget > 0) {
      const cappedBudget = Math.min(32768, Math.floor(reqBudget));
      thinkingConfig.thinkingBudget = cappedBudget;
      if (maxOutputTokens <= cappedBudget) {
        maxOutputTokens = Math.min(65536, cappedBudget + 8192);
      }
    }
    generationConfig.thinkingConfig = thinkingConfig;
  }
  generationConfig.maxOutputTokens = maxOutputTokens;

  if (req.output_config?.format?.type === 'json_schema' && req.output_config.format.schema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = sanitizeGeminiSchema(req.output_config.format.schema);
  }

  const systemInstruction = mergeSystemPrompt(req.system, extraSystemTexts);
  const safetySettings = [
    { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'OFF' },
    { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'OFF' },
    { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'OFF' },
    { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'OFF' },
  ];

  const innerRequest = {
    contents,
    safetySettings,
    generationConfig,
    sessionId: effectiveSessionId,
  };
  if (systemInstruction) innerRequest.systemInstruction = systemInstruction;
  if (tools) innerRequest.tools = tools;
  if (toolConfig) innerRequest.toolConfig = toolConfig;

  const shortSess = effectiveSessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'sess';
  const payload = {
    project: projectId || 'aicode-consumers',
    requestId: `agent/antigravity/${shortSess}/${contents.length}`,
    request: innerRequest,
    model,
    userAgent: 'antigravity',
    requestType: 'agent',
  };

  return deepCleanForbiddenKeys(payload);
}

function sanitizePublicSystemText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*x-anthropic-billing-header\s*:/i.test(line))
    .join('\n')
    .trim();
}

function mergePublicSystemInstruction(systemInput, extraSystemTexts = []) {
  const parts = [];
  const pushClean = (rawText) => {
    const cleaned = sanitizePublicSystemText(rawText);
    if (cleaned) parts.push({ text: cleaned });
  };
  if (typeof systemInput === 'string') {
    pushClean(systemInput);
  } else if (Array.isArray(systemInput)) {
    for (const blk of systemInput) {
      if (blk?.type === 'text' && typeof blk.text === 'string') pushClean(blk.text);
    }
  }
  for (const extra of extraSystemTexts) {
    if (typeof extra === 'string') pushClean(extra);
  }
  return parts.length ? { parts } : null;
}

export function translateAnthropicToGeminiPublic(anthropicReq, {
  sessionId = null,
  signatureCache = null,
} = {}) {
  const req = anthropicReq && typeof anthropicReq === 'object' ? anthropicReq : {};
  const model = resolvePublicGeminiModelId(req.model);
  const effectiveSessionId = (
    normalizeSessionIdentifier(sessionId)
    || normalizeSessionIdentifier(req.metadata?.user_id)
    || ''
  ).trim() || null;

  const extraSystemTexts = [];
  const rawMessages = [];
  for (const m of Array.isArray(req.messages) ? req.messages : []) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system') {
      if (typeof m.content === 'string') extraSystemTexts.push(m.content);
      else if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b?.type === 'text' && b.text) extraSystemTexts.push(b.text);
        }
      }
      continue;
    }
    rawMessages.push({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
    });
  }

  const mergedInputMsgs = [];
  for (const msg of rawMessages) {
    const prev = mergedInputMsgs[mergedInputMsgs.length - 1];
    if (prev && prev.role === msg.role) {
      const toArr = (c) => (Array.isArray(c) ? [...c] : (typeof c === 'string' && c ? [{ type: 'text', text: c }] : []));
      prev.content = [...toArr(prev.content), ...toArr(msg.content)];
    } else {
      mergedInputMsgs.push({
        role: msg.role,
        content: Array.isArray(msg.content) ? [...msg.content] : msg.content,
      });
    }
  }

  const thinkingEnabled = shouldEnableThinking(req, model);
  const needsGemini3Sig = /^gemini-3/i.test(model);

  const toolIdToName = new Map();
  const existingToolResultIds = new Set();
  for (const msg of mergedInputMsgs) {
    if (!Array.isArray(msg.content)) continue;
    for (const blk of msg.content) {
      if (blk?.type === 'tool_use' && blk.id && blk.name) {
        toolIdToName.set(blk.id, blk.name);
      } else if (blk?.type === 'tool_result' && blk.tool_use_id) {
        existingToolResultIds.add(blk.tool_use_id);
      }
    }
  }

  const contents = [];
  let pendingToolUseIds = [];

  for (const msg of mergedInputMsgs) {
    const isAssistant = msg.role === 'assistant';
    const googleRole = isAssistant ? 'model' : 'user';

    if (isAssistant && pendingToolUseIds.length) {
      const missing = pendingToolUseIds.filter((id) => !existingToolResultIds.has(id));
      if (missing.length) {
        contents.push({
          role: 'user',
          parts: missing.map((id) => ({
            functionResponse: {
              name: toolIdToName.get(id) || 'tool',
              response: { error: 'Tool execution interrupted. No result provided.' },
            },
          })),
        });
      }
      pendingToolUseIds = [];
    }

    const parts = [];
    const currentTurnResultIds = new Set();
    let msgThoughtSig = null;

    const rawBlocks = Array.isArray(msg.content)
      ? (isAssistant ? reorderAssistantBlocks(msg.content) : msg.content)
      : (typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : []);

    for (const blk of rawBlocks) {
      if (!blk || typeof blk !== 'object') continue;

      if (blk.type === 'text') {
        if (typeof blk.text === 'string' && blk.text.trim() && blk.text !== '(no content)') {
          parts.push({ text: blk.text });
        }
        continue;
      }

      if (blk.type === 'image' || blk.type === 'document') {
        const inline = normalizeImageOrDocSource(blk.source);
        if (inline) parts.push(inline);
        continue;
      }

      if (blk.type === 'thinking') {
        const sig = typeof blk.signature === 'string' && blk.signature.trim()
          ? blk.signature.trim()
          : null;
        if (sig && sig !== SENTINEL_THOUGHT_SIGNATURE) msgThoughtSig = sig;
        if (thinkingEnabled) {
          const tText = typeof blk.thinking === 'string' && blk.thinking.length ? blk.thinking : '...';
          const part = { text: tText, thought: true };
          if (sig && sig !== SENTINEL_THOUGHT_SIGNATURE) part.thoughtSignature = sig;
          parts.push(part);
        }
        continue;
      }

      if (blk.type === 'redacted_thinking') continue;

      if (blk.type === 'tool_use') {
        const id = String(blk.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`);
        const name = String(blk.name || 'tool');
        toolIdToName.set(id, name);
        pendingToolUseIds.push(id);

        const realSig = signatureCache?.getTool(id)
          || msgThoughtSig
          || (effectiveSessionId ? signatureCache?.getSession(effectiveSessionId) : null);
        const resolvedSig = (realSig && realSig !== SENTINEL_THOUGHT_SIGNATURE)
          ? realSig
          : (needsGemini3Sig ? SENTINEL_THOUGHT_SIGNATURE : null);

        const part = {
          functionCall: {
            name,
            args: blk.input && typeof blk.input === 'object' && !Array.isArray(blk.input)
              ? blk.input
              : {},
          },
        };
        if (resolvedSig) part.thoughtSignature = resolvedSig;
        parts.push(part);
        continue;
      }

      if (blk.type === 'tool_result') {
        const toolUseId = String(blk.tool_use_id || '');
        currentTurnResultIds.add(toolUseId);
        const isError = Boolean(blk.is_error);
        const { text: resultText, extraParts } = extractToolResultContent(blk.content, isError);
        const funcName = toolIdToName.get(toolUseId) || 'tool';
        parts.push({
          functionResponse: {
            name: funcName,
            response: isError ? { error: resultText } : { result: resultText },
          },
        });
        for (const ep of extraParts) parts.push(ep);
      }
    }

    if (!isAssistant && pendingToolUseIds.length) {
      const missing = pendingToolUseIds.filter((id) => !currentTurnResultIds.has(id));
      if (missing.length) {
        const synthetic = missing.map((id) => ({
          functionResponse: {
            name: toolIdToName.get(id) || 'tool',
            response: { error: 'Tool execution interrupted. No result provided.' },
          },
        }));
        parts.unshift(...synthetic);
      }
      pendingToolUseIds = [];
    }

    if (parts.length) {
      const finalParts = isAssistant ? reorderGeminiParts(parts) : parts;
      const last = contents[contents.length - 1];
      if (last && last.role === googleRole) {
        last.parts = isAssistant
          ? reorderGeminiParts([...last.parts, ...finalParts])
          : [...last.parts, ...finalParts];
      } else {
        contents.push({ role: googleRole, parts: finalParts });
      }
    }
  }

  if (!contents.length) {
    contents.push({ role: 'user', parts: [{ text: 'Hello' }] });
  }

  let tools = null;
  let toolConfig = null;
  if (Array.isArray(req.tools) && req.tools.length) {
    const declarations = [];
    for (const t of req.tools) {
      if (!t || typeof t !== 'object') continue;
      if (t.type && /^web_search|^computer_|^bash_|^text_editor_/i.test(String(t.type))) continue;
      if (!t.name) continue;
      if (/^(web_search|google_search|builtin_web_search)$/i.test(String(t.name))) continue;
      declarations.push({
        name: String(t.name),
        description: typeof t.description === 'string' ? t.description : '',
        parameters: sanitizeGeminiSchema(t.input_schema || { type: 'object', properties: {} }),
      });
    }
    if (declarations.length) {
      tools = [{ functionDeclarations: declarations }];
      const choiceType = String(req.tool_choice?.type || 'auto').toLowerCase();
      if (choiceType === 'none') {
        toolConfig = { functionCallingConfig: { mode: 'NONE' } };
      } else if (choiceType === 'any') {
        toolConfig = { functionCallingConfig: { mode: 'ANY' } };
      } else if (choiceType === 'tool' && req.tool_choice?.name) {
        toolConfig = {
          functionCallingConfig: {
            mode: 'ANY',
            allowedFunctionNames: [String(req.tool_choice.name)],
          },
        };
      } else {
        toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
      }
    }
  }

  const generationConfig = {};
  if (typeof req.temperature === 'number' && Number.isFinite(req.temperature)) {
    generationConfig.temperature = req.temperature;
  }
  if (typeof req.top_p === 'number' && Number.isFinite(req.top_p)) {
    generationConfig.topP = req.top_p;
  }
  if (typeof req.top_k === 'number' && Number.isFinite(req.top_k)) {
    generationConfig.topK = Math.max(1, Math.floor(req.top_k));
  }
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length) {
    generationConfig.stopSequences = req.stop_sequences.map(String);
  }

  let maxOutputTokens = typeof req.max_tokens === 'number' && req.max_tokens > 0
    ? Math.min(65536, Math.floor(req.max_tokens))
    : 8192;

  if (thinkingEnabled) {
    const thinkingConfig = { includeThoughts: true };
    const reqBudget = Number(req.thinking?.budget_tokens || 0);
    if (Number.isFinite(reqBudget) && reqBudget > 0) {
      const cappedBudget = Math.min(32768, Math.floor(reqBudget));
      thinkingConfig.thinkingBudget = cappedBudget;
      if (maxOutputTokens <= cappedBudget) {
        maxOutputTokens = Math.min(65536, cappedBudget + 8192);
      }
    }
    generationConfig.thinkingConfig = thinkingConfig;
  }
  generationConfig.maxOutputTokens = maxOutputTokens;

  if (req.output_config?.format?.type === 'json_schema' && req.output_config.format.schema) {
    generationConfig.responseMimeType = 'application/json';
    generationConfig.responseSchema = sanitizeGeminiSchema(req.output_config.format.schema);
  }

  const systemInstruction = mergePublicSystemInstruction(req.system, extraSystemTexts);
  const payload = {
    contents,
    generationConfig,
  };
  if (systemInstruction) payload.systemInstruction = systemInstruction;
  if (tools) payload.tools = tools;
  if (toolConfig) payload.toolConfig = toolConfig;

  return deepCleanForbiddenKeys(payload);
}

// -------------------------------------------------- usage & arg helpers

function normalizeToolCallArgs(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
    ? { ...rawArgs }
    : {};
  const lname = String(name || '');
  if (lname === 'EnterPlanMode') {
    return {};
  }
  if (lname.toLowerCase() === 'read' && args.path !== undefined && args.file_path === undefined) {
    args.file_path = args.path;
    delete args.path;
  }
  return args;
}

export function extractV1Usage(obj) {
  const meta = obj?.response?.usageMetadata || obj?.usageMetadata || null;
  if (!meta || typeof meta !== 'object') return null;
  const prompt = Math.max(0, Math.floor(Number(meta.promptTokenCount || 0)));
  const out = Math.max(0, Math.floor(Number(meta.candidatesTokenCount || 0)));
  const thought = Math.max(0, Math.floor(Number(meta.thoughtsTokenCount || 0)));
  const cached = Math.max(0, Math.floor(Number(meta.cachedContentTokenCount || 0)));
  const total = Math.max(
    Math.floor(Number(meta.totalTokenCount || 0)),
    prompt + out + thought
  );
  if (prompt === 0 && out === 0 && thought === 0 && cached === 0 && total === 0) return null;
  return {
    inputTokens: prompt,
    outputTokens: out,
    thoughtTokens: thought,
    cachedTokens: cached,
    totalTokens: total,
  };
}

export function toAnthropicUsage(u) {
  if (!u) {
    return {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    };
  }
  const cacheRead = Math.min(u.inputTokens || 0, u.cachedTokens || 0);
  const nonCachedIn = Math.max(0, (u.inputTokens || 0) - cacheRead);
  return {
    input_tokens: nonCachedIn,
    output_tokens: Math.max(0, (u.outputTokens || 0) + (u.thoughtTokens || 0)),
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: 0,
  };
}

function estimateTextTokens(text) {
  if (!text) return 0;
  const cjk = (text.match(CJK_RE) || []).length;
  const other = text.length - cjk;
  return Math.max(1, Math.round(cjk * 0.65 + other * 0.25));
}

function mapFinishReason(finishReason, usedTool) {
  if (usedTool) return 'tool_use';
  if (finishReason === 'MAX_TOKENS') return 'max_tokens';
  if (finishReason === 'STOP_SEQUENCE') return 'stop_sequence';
  return 'end_turn';
}

// -------------------------------------------------- non-streaming response

export function buildAnthropicNonStreamingResponse(v1Json, {
  model = 'gemini-2.5-flash',
  sessionId = null,
  signatureCache = null,
} = {}) {
  const resp = v1Json?.response ?? v1Json ?? {};
  const cand = resp?.candidates?.[0] ?? {};
  const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
  const usage = extractV1Usage(v1Json);
  const msgId = resp?.responseId ? `msg_${resp.responseId}` : `msg_${randomUUID().replace(/-/g, '')}`;
  const outModel = resp?.modelVersion || model;

  const content = [];
  let usedTool = false;

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const rawSig = part.thoughtSignature || part.thought_signature || null;
    if (rawSig && sessionId) signatureCache?.setSession(sessionId, rawSig);

    if (part.functionCall) {
      usedTool = true;
      const fc = part.functionCall;
      const toolId = String(fc.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`);
      if (rawSig) signatureCache?.setTool(toolId, rawSig);
      content.push({
        type: 'tool_use',
        id: toolId,
        name: String(fc.name || 'tool'),
        input: normalizeToolCallArgs(fc.name, fc.args),
      });
      continue;
    }

    if (part.thought === true && typeof part.text === 'string') {
      if (!part.text && !rawSig) continue;
      const prev = content[content.length - 1];
      if (prev && prev.type === 'thinking') {
        prev.thinking += part.text;
        if (rawSig) prev.signature = rawSig;
      } else {
        content.push({
          type: 'thinking',
          thinking: part.text,
          ...(rawSig ? { signature: rawSig } : {}),
        });
      }
      continue;
    }

    if (typeof part.text === 'string' && part.text.length) {
      const prev = content[content.length - 1];
      if (prev && prev.type === 'text') {
        prev.text += part.text;
      } else {
        content.push({ type: 'text', text: part.text });
      }
      continue;
    }

    if (part.inlineData?.data) {
      const md = `![image](data:${part.inlineData.mimeType || 'image/png'};base64,${part.inlineData.data})`;
      const prev = content[content.length - 1];
      if (prev && prev.type === 'text') prev.text += md;
      else content.push({ type: 'text', text: md });
    }
  }

  return {
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: outModel,
      content,
      stop_reason: mapFinishReason(cand?.finishReason, usedTool),
      stop_sequence: null,
      usage: toAnthropicUsage(usage),
    },
    usage,
    model: outModel,
  };
}

// -------------------------------------------------- streaming SSE bridge

export function createV1InternalToAnthropicStream({
  res,
  upstreamStream,
  headers = {},
  model = 'gemini-2.5-flash',
  telemetryModel = null,
  sessionId = null,
  signatureCache = null,
  onUsage = null,
  onProgress = null,
  onEnd = null,
}) {
  let blockType = null; // 'thinking' | 'text' | null
  let blockIndex = 0;
  let pendingSignature = null;
  let messageStartSent = false;
  let finalized = false;
  let usedTool = false;
  let lastFinishReason = null;
  let bestUsage = null;
  let resolvedModel = model;
  let estOutTokens = 0;
  let estThoughtTokens = 0;
  let estGenTokens = 0;

  const msgId = `msg_${randomUUID().replace(/-/g, '')}`;
  const resolveMetricModel = () => telemetryModel || resolvedModel || model;

  const writeSse = (event, payload) => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch { /* socket closed */ }
  };

  const ensureMessageStart = (rawJson = null) => {
    if (messageStartSent) return;
    messageStartSent = true;
    if (rawJson) {
      const u = extractV1Usage(rawJson);
      if (u) bestUsage = mergeV1Usage(bestUsage, u);
      const mv = rawJson?.response?.modelVersion || rawJson?.modelVersion;
      if (mv && !resolvedModel) resolvedModel = mv;
    }
    const startUsage = toAnthropicUsage(bestUsage);
    startUsage.output_tokens = 0;
    writeSse('message_start', {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: resolvedModel || model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: startUsage,
      },
    });
  };

  const closeOpenBlock = () => {
    if (!blockType) return;
    if (blockType === 'thinking' && pendingSignature) {
      writeSse('content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'signature_delta', signature: pendingSignature },
      });
      pendingSignature = null;
    }
    writeSse('content_block_stop', {
      type: 'content_block_stop',
      index: blockIndex,
    });
    blockIndex += 1;
    blockType = null;
  };

  const pingTimer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    if (!messageStartSent) ensureMessageStart(null);
    writeSse('ping', { type: 'ping' });
  }, 15000);
  pingTimer.unref?.();

  const processChunkJson = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    ensureMessageStart(obj);

    const u = extractV1Usage(obj);
    if (u) bestUsage = mergeV1Usage(bestUsage, u);

    const resp = obj.response ?? obj;
    const cand = resp?.candidates?.[0];
    if (!cand) return;
    if (cand.finishReason) lastFinishReason = cand.finishReason;

    const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
    let chunkOutEst = 0;
    let chunkThoughtEst = 0;

    for (const part of parts) {
      if (!part || typeof part !== 'object') continue;
      const rawSig = part.thoughtSignature || part.thought_signature || null;
      if (rawSig && sessionId) signatureCache?.setSession(sessionId, rawSig);

      if (part.functionCall) {
        closeOpenBlock();
        const fc = part.functionCall;
        const toolId = String(fc.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`);
        const toolName = String(fc.name || 'tool');
        const toolArgs = normalizeToolCallArgs(toolName, fc.args);
        if (rawSig) signatureCache?.setTool(toolId, rawSig);
        usedTool = true;

        const argsJson = JSON.stringify(toolArgs);
        chunkOutEst += estimateTextTokens(toolName + argsJson);

        writeSse('content_block_start', {
          type: 'content_block_start',
          index: blockIndex,
          content_block: {
            type: 'tool_use',
            id: toolId,
            name: toolName,
            input: {},
          },
        });
        writeSse('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: {
            type: 'input_json_delta',
            partial_json: argsJson,
          },
        });
        writeSse('content_block_stop', {
          type: 'content_block_stop',
          index: blockIndex,
        });
        blockIndex += 1;
        continue;
      }

      if (part.thought === true) {
        if (rawSig) pendingSignature = rawSig;
        const txt = typeof part.text === 'string' ? part.text : '';
        if (blockType !== 'thinking') {
          closeOpenBlock();
          blockType = 'thinking';
          writeSse('content_block_start', {
            type: 'content_block_start',
            index: blockIndex,
            content_block: { type: 'thinking', thinking: '' },
          });
        }
        if (txt) {
          chunkThoughtEst += estimateTextTokens(txt);
          writeSse('content_block_delta', {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'thinking_delta', thinking: txt },
          });
        }
        continue;
      }

      if (typeof part.text === 'string') {
        if (part.text.length > 0) {
          if (blockType !== 'text') {
            closeOpenBlock();
            blockType = 'text';
            writeSse('content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: { type: 'text', text: '' },
            });
          }
          chunkOutEst += estimateTextTokens(part.text);
          writeSse('content_block_delta', {
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'text_delta', text: part.text },
          });
        }
        continue;
      }

      if (part.inlineData?.data) {
        const md = `![image](data:${part.inlineData.mimeType || 'image/png'};base64,${part.inlineData.data})`;
        if (blockType !== 'text') {
          closeOpenBlock();
          blockType = 'text';
          writeSse('content_block_start', {
            type: 'content_block_start',
            index: blockIndex,
            content_block: { type: 'text', text: '' },
          });
        }
        chunkOutEst += estimateTextTokens(md);
        writeSse('content_block_delta', {
          type: 'content_block_delta',
          index: blockIndex,
          delta: { type: 'text_delta', text: md },
        });
      }
    }

    const totalDelta = chunkOutEst + chunkThoughtEst;
    if (totalDelta > 0 && typeof onProgress === 'function') {
      estOutTokens += chunkOutEst;
      estThoughtTokens += chunkThoughtEst;
      estGenTokens += totalDelta;
      try {
        onProgress({
          model: resolveMetricModel(),
          deltaTokens: totalDelta,
          deltaOutputTokens: chunkOutEst,
          deltaThoughtTokens: chunkThoughtEst,
          totalGenTokens: estGenTokens,
          hasFinishReason: Boolean(cand.finishReason),
          at: Date.now(),
        });
      } catch { /* ignore */ }
    }
  };

  let lineBuf = '';
  const decoder = new StringDecoder('utf8');

  const processLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) return;
    const payload = line.startsWith('data:') ? line.slice(5).trim() : line;
    if (!payload || payload === '[DONE]') return;
    try {
      const parsed = JSON.parse(payload);
      processChunkJson(parsed);
    } catch { /* ignore partial/non-JSON comment lines */ }
  };

  const feedText = (str) => {
    if (!str) return;
    let start = 0;
    while (true) {
      const nl = str.indexOf('\n', start);
      if (nl < 0) break;
      processLine(lineBuf + str.slice(start, nl));
      lineBuf = '';
      start = nl + 1;
    }
    const rem = str.slice(start);
    if (rem) lineBuf += rem;
  };

  const finalize = () => {
    if (finalized) return;
    finalized = true;
    clearInterval(pingTimer);
    try {
      const tail = decoder.end();
      if (tail) feedText(tail);
      if (lineBuf) {
        processLine(lineBuf);
        lineBuf = '';
      }

      ensureMessageStart(null);
      closeOpenBlock();

      const stopReason = mapFinishReason(lastFinishReason, usedTool);
      const finalAnthropicUsage = toAnthropicUsage(bestUsage);
      if (!bestUsage && estGenTokens > 0) {
        finalAnthropicUsage.output_tokens = estGenTokens;
      }

      writeSse('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: {
          input_tokens: finalAnthropicUsage.input_tokens,
          output_tokens: finalAnthropicUsage.output_tokens,
          cache_read_input_tokens: finalAnthropicUsage.cache_read_input_tokens,
          cache_creation_input_tokens: finalAnthropicUsage.cache_creation_input_tokens,
        },
      });
      writeSse('message_stop', { type: 'message_stop' });

      const metricModel = resolveMetricModel();
      if (bestUsage && typeof onUsage === 'function') {
        try { onUsage({ model: metricModel, usage: bestUsage }); } catch { /* ignore */ }
      }
      if (typeof onEnd === 'function') {
        try {
          onEnd({
            model: metricModel,
            usage: bestUsage,
            estGenTokens,
            estOutTokens,
            estThoughtTokens,
            endedAt: Date.now(),
          });
        } catch { /* ignore */ }
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  };

  const enc = String(headers?.['content-encoding'] || '').toLowerCase();
  let decomp = null;
  if (enc.includes('gzip')) decomp = createGunzip();
  else if (enc.includes('deflate')) decomp = createInflate();
  else if (enc.includes('br')) decomp = createBrotliDecompress();

  if (decomp) {
    let decompEnded = false;
    const endDecomp = () => {
      if (decompEnded) return;
      decompEnded = true;
      try { decomp.end(); } catch { finalize(); }
    };
    decomp.on('data', (c) => { if (c?.length) feedText(decoder.write(c)); });
    decomp.once('end', finalize);
    decomp.once('close', finalize);
    decomp.once('error', finalize);
    upstreamStream.on('data', (c) => { if (!decompEnded && c?.length) decomp.write(c); });
    upstreamStream.once('end', endDecomp);
    upstreamStream.once('close', endDecomp);
    upstreamStream.once('error', finalize);
  } else {
    upstreamStream.on('data', (c) => { if (c?.length) feedText(decoder.write(c)); });
    upstreamStream.once('end', finalize);
    upstreamStream.once('close', finalize);
    upstreamStream.once('error', finalize);
  }

  return () => {
    clearInterval(pingTimer);
    try { upstreamStream?.destroy(); } catch { /* ignore */ }
    try { decomp?.destroy(); } catch { /* ignore */ }
    if (!finalized) finalize();
  };
}

function mergeV1Usage(prev, next) {
  if (!next) return prev;
  if (!prev) return { ...next };
  const inputTokens = Math.max(prev.inputTokens || 0, next.inputTokens || 0);
  const outputTokens = Math.max(prev.outputTokens || 0, next.outputTokens || 0);
  const thoughtTokens = Math.max(prev.thoughtTokens || 0, next.thoughtTokens || 0);
  const cachedTokens = Math.max(prev.cachedTokens || 0, next.cachedTokens || 0);
  return {
    inputTokens,
    outputTokens,
    thoughtTokens,
    cachedTokens,
    totalTokens: Math.max(prev.totalTokens || 0, next.totalTokens || 0, inputTokens + outputTokens + thoughtTokens),
  };
}

// -------------------------------------------------- count_tokens & errors

export function estimateAnthropicInputTokens(body) {
  if (!body || typeof body !== 'object') return 0;
  let total = 0;

  if (typeof body.system === 'string') {
    total += estimateTextTokens(body.system);
  } else if (Array.isArray(body.system)) {
    for (const b of body.system) {
      if (typeof b?.text === 'string') total += estimateTextTokens(b.text);
    }
  }

  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (!m) continue;
    total += 4;
    if (typeof m.content === 'string') {
      total += estimateTextTokens(m.content);
    } else if (Array.isArray(m.content)) {
      for (const blk of m.content) {
        if (!blk || typeof blk !== 'object') continue;
        if (blk.type === 'text' && typeof blk.text === 'string') {
          total += estimateTextTokens(blk.text);
        } else if (blk.type === 'thinking' && typeof blk.thinking === 'string') {
          total += estimateTextTokens(blk.thinking);
        } else if (blk.type === 'tool_use') {
          total += estimateTextTokens(String(blk.name || '') + JSON.stringify(blk.input || {}));
        } else if (blk.type === 'tool_result') {
          const { text } = extractToolResultContent(blk.content, Boolean(blk.is_error));
          total += estimateTextTokens(text);
        } else if (blk.type === 'image' || blk.type === 'document') {
          total += 1600;
        }
      }
    }
  }

  if (Array.isArray(body.tools) && body.tools.length) {
    total += estimateTextTokens(JSON.stringify(body.tools));
  }

  return Math.max(1, total);
}

export function formatAnthropicError(status, message, type = null) {
  const errType = type || (
    status === 400 ? 'invalid_request_error'
      : status === 401 ? 'authentication_error'
      : status === 403 ? 'permission_error'
      : status === 404 ? 'not_found_error'
      : status === 429 ? 'rate_limit_error'
      : status === 529 ? 'overloaded_error'
      : 'api_error'
  );
  return {
    type: 'error',
    error: {
      type: errType,
      message: String(message || 'upstream request failed'),
    },
  };
}
