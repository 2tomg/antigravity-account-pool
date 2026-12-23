import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  ThoughtSignatureCache,
  buildAnthropicModelList,
  buildPublicGeminiModelList,
  resolvePublicGeminiModelId,
  sanitizeGeminiSchema,
  translateAnthropicToV1Internal,
  translateAnthropicToGeminiPublic,
  createV1InternalToAnthropicStream,
  buildAnthropicNonStreamingResponse,
  estimateAnthropicInputTokens,
  formatAnthropicError,
  SENTINEL_THOUGHT_SIGNATURE,
} from '../lib/anthropic-bridge.mjs';
import {
  applyAllPatches,
  restoreOfficialBinaries,
  OFFICIAL_APP_UPDATE_YML,
} from '../lib/autopatch.mjs';
import { startRelay, stopRelay } from '../relay.mjs';
import {
  loadTokenUsage,
  saveTokenUsage,
  recordTokenUsage,
  summarizePoolTokenUsage,
} from '../lib/token-usage.mjs';

test('buildAnthropicModelList puts curated Gemini models first and excludes tab_* models', () => {
  const pool = {
    accounts: [
      {
        id: 'a1',
        disabled: false,
        quota: {
          modelCatalog: {
            enabled: [
              'tab_jump_flash_lite_preview',
              'claude-opus-5-5-high',
              'gemini-2.5-flash',
              'gemini-4-neon-xhigh',
              'gemini-4-hydrogen-high',
            ],
          },
        },
      },
      {
        id: 'a2',
        disabled: true,
        quota: { modelCatalog: { enabled: ['gemini-disabled-acct-only'] } },
      },
    ],
  };

  const list = buildAnthropicModelList(pool);
  const ids = list.data.map((m) => m.id);
  assert.equal(list.object, 'list');
  assert.ok(!ids.includes('tab_jump_flash_lite_preview'));
  assert.ok(!ids.includes('gemini-disabled-acct-only'));
  assert.deepEqual(ids, [
    'gemini-4-neon-xhigh',
    'gemini-4-hydrogen-high',
    'gemini-2.5-flash',
    'claude-opus-5-5-high',
  ]);
  assert.equal(list.first_id, 'gemini-4-neon-xhigh');
  assert.equal(list.last_id, 'claude-opus-5-5-high');
});

test('sanitizeGeminiSchema removes unsupported JSON Schema keywords and normalizes nullable unions', () => {
  const input = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string', minLength: 1, description: 'search pattern' },
      limit: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
      mode: { const: 'fast' },
      tags: { type: 'array' },
      cache_control: { type: 'ephemeral' },
    },
    required: ['query', 'missing_field'],
  };

  const clean = sanitizeGeminiSchema(input);
  assert.equal(clean.$schema, undefined);
  assert.equal(clean.additionalProperties, undefined);
  assert.equal(clean.properties.query.minLength, undefined);
  assert.equal(clean.properties.query.description, 'search pattern');
  assert.equal(clean.properties.limit.type, 'integer');
  assert.equal(clean.properties.limit.nullable, true);
  assert.deepEqual(clean.properties.mode, { type: 'string', enum: ['fast'] });
  assert.deepEqual(clean.properties.tags, { type: 'array', items: { type: 'string' } });
  assert.deepEqual(clean.required, ['query']);
});

test('translateAnthropicToV1Internal handles system prompt, images, thinking signatures, tool_use and tool_result', () => {
  const cache = new ThoughtSignatureCache();
  cache.setTool('toolu_01', 'sig_real_abc123');

  const req = {
    model: 'gemini-4-neon-xhigh[1m]',
    max_tokens: 4096,
    system: [
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.224.f89; cc_entrypoint=sdk-cli;' },
      { type: 'text', text: "You are a Claude agent, built on Anthropic's Claude Agent SDK." },
      { type: 'text', text: "You are an interactive agent that helps users with software engineering tasks.\nIMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts.\nYou are helpful." },
    ],
    metadata: {
      user_id: '{"device_id":"abc","session_id":"sess-xyz-999"}',
    },
    output_config: {
      effort: 'high',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: { title: { type: 'string' } },
          required: ['title'],
          additionalProperties: false,
        },
      },
    },
    tools: [
      {
        name: 'read_file',
        description: 'Read a file',
        input_schema: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          type: 'object',
          additionalProperties: false,
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
      { type: 'web_search_20250305', name: 'web_search' },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Check this image' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Reading it now', cache_control: { type: 'ephemeral' } },
          { type: 'thinking', thinking: 'Need to call read_file', signature: 'sig_think_01' },
          { type: 'tool_use', id: 'toolu_01', name: 'read_file', input: { file_path: 'a.txt' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_01', content: 'file body' },
        ],
      },
    ],
  };

  const out = translateAnthropicToV1Internal(req, {
    projectId: 'proj-test-123',
    signatureCache: cache,
  });

  assert.equal(out.project, 'proj-test-123');
  assert.equal(out.model, 'gemini-4-neon-xhigh');
  assert.equal(out.userAgent, 'antigravity');
  assert.equal(out.requestType, 'agent');
  assert.equal(out.request.sessionId, 'sess-xyz-999');
  assert.equal(out.request.systemInstruction.role, 'user');
  const sysJoined = out.request.systemInstruction.parts.map((p) => p.text).join('\n');
  assert.match(sysJoined, /You are Antigravity/);
  assert.doesNotMatch(sysJoined, /x-anthropic-billing-header/);
  assert.doesNotMatch(sysJoined, /Claude Agent SDK/);
  assert.doesNotMatch(sysJoined, /interactive agent that helps/);
  assert.doesNotMatch(sysJoined, /Assist with authorized security testing/);
  assert.match(sysJoined, /You are helpful\./);
  assert.equal(out.request.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(out.request.generationConfig.responseSchema, {
    type: 'object',
    properties: { title: { type: 'string' } },
    required: ['title'],
  });
  assert.equal(out.request.contents.length, 3);
  assert.equal(out.request.contents[0].parts[1].inlineData.mimeType, 'image/png');
  // Thinking reordered first before text and tool_use in assistant message
  assert.equal(out.request.contents[1].parts[0].thought, true);
  assert.equal(out.request.contents[1].parts[1].text, 'Reading it now');
  assert.equal(out.request.contents[1].parts[2].functionCall.name, 'read_file');
  assert.equal(out.request.contents[1].parts[2].thoughtSignature, 'sig_real_abc123');
  assert.equal(out.request.contents[1].parts[1].cache_control, undefined);
  assert.equal(out.request.contents[2].parts[0].functionResponse.name, 'read_file');
  assert.deepEqual(out.request.contents[2].parts[0].functionResponse.response, { result: 'file body' });
  assert.equal(out.request.tools[0].functionDeclarations.length, 1);
  assert.equal(out.request.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined);
  assert.equal(out.request.generationConfig.thinkingConfig.includeThoughts, true);
  assert.equal(out.request.generationConfig.thinkingConfig.thinkingBudget, undefined);
});

test('translateAnthropicToV1Internal falls back to sentinel thoughtSignature when missing', () => {
  const req = {
    model: 'gemini-4-hydrogen-high',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_missing', name: 'ping', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_missing', content: 'pong' }] },
    ],
  };
  const out = translateAnthropicToV1Internal(req, { projectId: 'p1', sessionId: 's1' });
  assert.equal(out.request.contents[1].parts[0].thoughtSignature, SENTINEL_THOUGHT_SIGNATURE);
});

test('createV1InternalToAnthropicStream translates SSE thinking, signature, text, tool_use, and usage', async () => {
  const upstream = new PassThrough();
  const written = [];
  let ended = false;
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    write(chunk) { written.push(String(chunk)); },
    end() { ended = true; this.writableEnded = true; },
  };

  const cache = new ThoughtSignatureCache();
  let recordedUsage = null;
  let endInfo = null;

  createV1InternalToAnthropicStream({
    res: fakeRes,
    upstreamStream: upstream,
    model: 'gemini-4-neon-high',
    sessionId: 'sess-stream-1',
    signatureCache: cache,
    onUsage: (u) => { recordedUsage = u; },
    onEnd: (e) => { endInfo = e; },
  });

  const chunks = [
    {
      response: {
        responseId: 'resp_1',
        modelVersion: 'gemini-4-neon-high',
        candidates: [{ content: { parts: [{ thought: true, text: 'Let me think', thoughtSignature: 'sig_stream_99' }] } }],
        usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 20, candidatesTokenCount: 0, thoughtsTokenCount: 10 },
      },
    },
    {
      response: {
        candidates: [{
          content: {
            parts: [
              { text: 'Answer: ' },
              { functionCall: { id: 'fc_1', name: 'Read', args: { path: 'README.md' } }, thoughtSignature: 'sig_fc_77' },
            ],
          },
          finishReason: 'STOP',
        }],
        usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 20, candidatesTokenCount: 35, thoughtsTokenCount: 10, totalTokenCount: 165 },
      },
    },
  ];

  for (const c of chunks) {
    upstream.write(`data: ${JSON.stringify(c)}\n\n`);
  }
  upstream.end();

  await new Promise((r) => setTimeout(r, 30));

  assert.equal(ended, true);
  const sseText = written.join('');
  assert.match(sseText, /event: message_start/);
  assert.match(sseText, /"type":"thinking_delta","thinking":"Let me think"/);
  assert.match(sseText, /"type":"signature_delta","signature":"sig_stream_99"/);
  assert.match(sseText, /"type":"text_delta","text":"Answer: "/);
  assert.match(sseText, /"type":"tool_use","id":"fc_1","name":"Read"/);
  assert.match(sseText, /\\"file_path\\":\\"README\.md\\"/);
  assert.match(sseText, /"stop_reason":"tool_use"/);
  assert.match(sseText, /"output_tokens":45/);
  assert.match(sseText, /event: message_stop/);

  assert.equal(cache.getTool('fc_1'), 'sig_fc_77');
  assert.equal(recordedUsage?.usage?.totalTokens, 165);
  assert.equal(endInfo?.usage?.thoughtTokens, 10);
});

test('buildAnthropicNonStreamingResponse & count_tokens & formatAnthropicError', () => {
  const built = buildAnthropicNonStreamingResponse({
    response: {
      responseId: 'r_sync',
      modelVersion: 'gemini-2.5-flash',
      candidates: [{
        content: { parts: [{ text: 'OK_TEST' }] },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 4, thoughtsTokenCount: 0, totalTokenCount: 54 },
    },
  }, { model: 'gemini-2.5-flash' });

  assert.equal(built.message.content[0].text, 'OK_TEST');
  assert.equal(built.message.stop_reason, 'end_turn');
  assert.equal(built.message.usage.input_tokens, 50);
  assert.equal(built.message.usage.output_tokens, 4);

  const tokEst = estimateAnthropicInputTokens({
    system: 'Be concise.',
    messages: [{ role: 'user', content: 'Hello world' }],
  });
  assert.ok(tokEst > 5);

  const errObj = formatAnthropicError(429, 'pool busy');
  assert.equal(errObj.type, 'error');
  assert.equal(errObj.error.type, 'rate_limit_error');
});

test('streaming message_delta emits cumulative input/cache usage and respects telemetryModel alias override', async () => {
  const upstream = new PassThrough();
  const written = [];
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    write(chunk) { written.push(String(chunk)); },
    end() { this.writableEnded = true; },
  };

  const progressModels = [];
  let recordedUsage = null;
  let endInfo = null;

  createV1InternalToAnthropicStream({
    res: fakeRes,
    upstreamStream: upstream,
    model: 'gemini-4-neon',
    telemetryModel: 'gemini-4-neon-high',
    onProgress: (p) => { progressModels.push(p.model); },
    onUsage: (u) => { recordedUsage = u; },
    onEnd: (e) => { endInfo = e; },
  });

  upstream.write(`data: ${JSON.stringify({
    response: {
      responseId: 'resp_delta',
      modelVersion: 'gemini-4-neon-high',
      candidates: [{ content: { parts: [{ text: 'First chunk ' }] } }],
    },
  })}\n\n`);
  upstream.write(`data: ${JSON.stringify({
    response: {
      candidates: [{ content: { parts: [{ text: 'final.' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 250, cachedContentTokenCount: 100, candidatesTokenCount: 12, thoughtsTokenCount: 5, totalTokenCount: 267 },
    },
  })}\n\n`);
  upstream.end();

  await new Promise((r) => setTimeout(r, 30));

  const sseText = written.join('');
  assert.match(sseText, /"event":\s*null|"model":"gemini-4-neon"/);
  const deltaMatch = sseText.match(/event: message_delta\ndata: ([^\n]+)\n/);
  assert.ok(deltaMatch, 'message_delta event missing');
  const deltaJson = JSON.parse(deltaMatch[1]);
  assert.equal(deltaJson.usage.input_tokens, 150);
  assert.equal(deltaJson.usage.output_tokens, 17);
  assert.equal(deltaJson.usage.cache_read_input_tokens, 100);
  assert.equal(deltaJson.usage.cache_creation_input_tokens, 0);

  assert.equal(progressModels[0], 'gemini-4-neon-high');
  assert.equal(recordedUsage?.model, 'gemini-4-neon-high');
  assert.equal(endInfo?.model, 'gemini-4-neon-high');
});

test('abortStream cleanly triggers onEnd exactly once on client cancel', async () => {
  const upstream = new PassThrough();
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    write() {},
    end() { this.writableEnded = true; },
  };

  let endCount = 0;
  const abortStream = createV1InternalToAnthropicStream({
    res: fakeRes,
    upstreamStream: upstream,
    model: 'gemini-2.5-flash',
    onEnd: () => { endCount++; },
  });

  upstream.write(`data: ${JSON.stringify({
    response: { candidates: [{ content: { parts: [{ text: 'partial' }] } }] },
  })}\n\n`);
  await new Promise((r) => setTimeout(r, 20));

  abortStream();
  abortStream();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(endCount, 1);
  assert.equal(fakeRes.writableEnded, true);
});

test('shared token-usage store aggregates Antigravity and MathModel turns across reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-pool-tok-'));
  try {
    const relayStore = loadTokenUsage(dir);
    recordTokenUsage(relayStore, {
      accountId: 'acc_1',
      email: 'user@example.com',
      model: 'gemini-4-neon-high',
      usage: { inputTokens: 1000, outputTokens: 200, thoughtTokens: 50, cachedTokens: 400, totalTokens: 1250 },
    });
    recordTokenUsage(relayStore, {
      accountId: 'acc_1',
      email: 'user@example.com',
      model: 'gemini-4-neon-high',
      usage: { inputTokens: 500, outputTokens: 100, thoughtTokens: 0, cachedTokens: 0, totalTokens: 600 },
    });
    saveTokenUsage(relayStore, dir);

    const sidecarStore = loadTokenUsage(dir);
    const summary = summarizePoolTokenUsage(sidecarStore, { range: 'all' });
    assert.equal(summary.requests, 2);
    assert.equal(summary.inputTokens, 1500);
    assert.equal(summary.outputTokens, 300);
    assert.equal(summary.thoughtTokens, 50);
    assert.equal(summary.cachedTokens, 400);
    assert.equal(summary.totalTokens, 1850);
    assert.equal(summary.byModel[0].model, 'gemini-4-neon-high');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildPublicGeminiModelList & resolvePublicGeminiModelId expose public Gemini models and map aliases', () => {
  const list = buildPublicGeminiModelList();
  assert.equal(list.object, 'list');
  const ids = list.data.map((m) => m.id);
  assert.ok(ids.includes('gemini-2.5-pro'));
  assert.ok(ids.includes('gemini-2.5-flash'));
  assert.ok(!ids.includes('gemini-4-neon-high'));
  assert.equal(list.data[0].owned_by, 'google-ai-studio');

  assert.equal(resolvePublicGeminiModelId('gemini-4-neon-high[512k]'), 'gemini-2.5-pro');
  assert.equal(resolvePublicGeminiModelId('gemini-4-argon-high'), 'gemini-2.5-pro');
  assert.equal(resolvePublicGeminiModelId('gemini-4-carbon-high'), 'gemini-2.5-flash');
  assert.equal(resolvePublicGeminiModelId('gemini-3.8-flash-high'), 'gemini-2.5-flash');
  assert.equal(resolvePublicGeminiModelId('gemini-3.7-flash'), 'gemini-2.5-flash');
  assert.equal(resolvePublicGeminiModelId('gemini-3.6-flash'), 'gemini-2.5-flash');
  assert.equal(resolvePublicGeminiModelId('gemini-3-flash'), 'gemini-3-flash-preview');
  assert.equal(resolvePublicGeminiModelId('gemini-2.5-flash'), 'gemini-2.5-flash');
});

test('translateAnthropicToGeminiPublic emits clean v1beta GenerateContentRequest without internal wrapper or tool id', () => {
  const cache = new ThoughtSignatureCache();
  cache.setTool('toolu_cached', 'real_sig_abc');

  const req = {
    model: 'gemini-2.5-pro[512k]',
    max_tokens: 2048,
    system: [
      { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1;' },
      { type: 'text', text: 'Solve mathematically.' },
    ],
    tools: [
      {
        name: 'run_calc',
        description: 'Run calculation',
        input_schema: {
          type: 'object',
          additionalProperties: false,
          properties: { expr: { type: 'string' } },
          required: ['expr'],
        },
      },
    ],
    messages: [
      { role: 'user', content: 'Compute 2+2' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Using run_calc', signature: 'real_sig_abc' },
          { type: 'tool_use', id: 'toolu_cached', name: 'run_calc', input: { expr: '2+2' } },
          { type: 'tool_use', id: 'toolu_uncached', name: 'run_calc', input: { expr: '3+3' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_cached', content: '4' },
          { type: 'tool_result', tool_use_id: 'toolu_uncached', content: '6' },
        ],
      },
    ],
  };

  const out = translateAnthropicToGeminiPublic(req, { signatureCache: cache });
  assert.equal(out.project, undefined);
  assert.equal(out.requestId, undefined);
  assert.equal(out.userAgent, undefined);
  assert.equal(out.requestType, undefined);
  assert.equal(out.safetySettings, undefined);
  assert.deepEqual(out.systemInstruction, { parts: [{ text: 'Solve mathematically.' }] });

  const modelParts = out.contents[1].parts;
  assert.equal(modelParts[0].thought, true);
  assert.equal(modelParts[1].functionCall.id, undefined);
  assert.deepEqual(modelParts[1].functionCall, { name: 'run_calc', args: { expr: '2+2' } });
  assert.equal(modelParts[1].thoughtSignature, 'real_sig_abc');
  // Uncached gemini-2.5-pro tool call inherits turn thoughtSignature (not sentinel)
  assert.equal(modelParts[2].functionCall.id, undefined);

  const userParts = out.contents[2].parts;
  assert.equal(userParts[0].functionResponse.id, undefined);
  assert.deepEqual(userParts[0].functionResponse, { name: 'run_calc', response: { result: '4' } });

  // No-thinking / uncached tool call on gemini-2.5-flash must not inject sentinel signature
  const out2 = translateAnthropicToGeminiPublic({
    model: 'gemini-2.5-flash',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'ping', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'pong' }] },
    ],
  });
  assert.equal(out2.contents[1].parts[0].thoughtSignature, undefined);
});

test('buildAnthropicNonStreamingResponse & createV1InternalToAnthropicStream handle bare v1beta payloads', async () => {
  const bareSync = buildAnthropicNonStreamingResponse({
    responseId: 'v1beta_1',
    modelVersion: 'gemini-2.5-flash',
    candidates: [{ content: { parts: [{ text: 'BARE_OK' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, totalTokenCount: 15 },
  }, { model: 'gemini-2.5-flash' });
  assert.equal(bareSync.message.content[0].text, 'BARE_OK');
  assert.equal(bareSync.usage.totalTokens, 15);

  const upstream = new PassThrough();
  const written = [];
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    write(c) { written.push(String(c)); },
    end() { this.writableEnded = true; },
  };
  let streamUsage = null;
  createV1InternalToAnthropicStream({
    res: fakeRes,
    upstreamStream: upstream,
    model: 'gemini-2.5-flash',
    onUsage: (u) => { streamUsage = u; },
  });
  upstream.write(`data: ${JSON.stringify({
    modelVersion: 'gemini-2.5-flash',
    candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
  })}\n\n`);
  upstream.end();
  await new Promise((r) => setTimeout(r, 25));
  assert.match(written.join(''), /"text":"hello"/);
  assert.equal(streamUsage?.usage?.totalTokens, 12);
});

test('compliant relay routes /v1/messages to official Gemini API and passes through /v1internal untouched', async () => {
  const tmpDataDir = mkdtempSync(join(tmpdir(), 'ag-compliant-relay-'));
  const v1InternalSeen = [];
  const geminiApiSeen = [];

  const mockV1Internal = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    v1InternalSeen.push({
      url: req.url,
      auth: req.headers.authorization || null,
      ua: req.headers['user-agent'] || null,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'PASSTHROUGH_OK' }] }, finishReason: 'STOP' }] } }));
  });

  const mockGeminiApi = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    geminiApiSeen.push({
      url: req.url,
      xGoogApiKey: req.headers['x-goog-api-key'] || null,
      ua: req.headers['user-agent'] || null,
      body: JSON.parse(bodyText || '{}'),
    });
    if (req.url.includes('streamGenerateContent')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        modelVersion: 'gemini-2.5-flash',
        candidates: [{ content: { parts: [{ text: 'STREAM_OK' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
      })}\n\n`);
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      responseId: 'g_sync_1',
      modelVersion: 'gemini-2.5-flash',
      candidates: [{ content: { parts: [{ text: 'OFFICIAL_OK' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 10, totalTokenCount: 40 },
    }));
  });

  await new Promise((r) => mockV1Internal.listen(0, '127.0.0.1', r));
  await new Promise((r) => mockGeminiApi.listen(0, '127.0.0.1', r));

  const mockUpstreamUrl = `http://127.0.0.1:${mockV1Internal.address().port}`;
  const mockGeminiUrl = `http://127.0.0.1:${mockGeminiApi.address().port}`;

  try {
    const started = await startRelay({
      port: 0,
      appProxyPort: 0,
      upstream: mockUpstreamUrl,
      geminiApiBase: mockGeminiUrl,
      dataDir: tmpDataDir,
      pool: {
        version: 2,
        activeId: 'acc_pooled',
        settings: { complianceMode: 'compliant', geminiApiKey: '' },
        conversationBindings: {},
        accounts: [{ id: 'acc_pooled', email: 'pooled@example.com', disabled: false, tokenCipher: 'should_never_decrypt' }],
      },
    });

    const base = started.url;

    const health = await (await fetch(`${base}/__pool/health`)).json();
    assert.equal(health.complianceMode, 'compliant');
    assert.equal(health.rawOAuthProxyDisabled, true);

    const models = await (await fetch(`${base}/v1/models`)).json();
    assert.ok(models.data.some((m) => m.id === 'gemini-2.5-pro'));

    // Without AIza key -> 403 and zero calls to upstream/mockGeminiApi
    const noKeyRes = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'ag-pool-local' },
      body: JSON.stringify({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(noKeyRes.status, 403);
    assert.equal(v1InternalSeen.length, 0);
    assert.equal(geminiApiSeen.length, 0);

    // With AIza key -> routes to mockGeminiApi /v1beta with x-goog-api-key and neutral UA
    const okRes = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'AIzaTestKey0123456789012345' },
      body: JSON.stringify({ model: 'gemini-4-carbon-high[512k]', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.content[0].text, 'OFFICIAL_OK');
    assert.equal(geminiApiSeen.length, 1);
    assert.equal(geminiApiSeen[0].url, '/v1beta/models/gemini-2.5-flash:generateContent');
    assert.equal(geminiApiSeen[0].xGoogApiKey, 'AIzaTestKey0123456789012345');
    assert.doesNotMatch(String(geminiApiSeen[0].ua || ''), /antigravity\/hub/i);

    // Streaming with AIza key
    const streamRes = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'AIzaTestKey0123456789012345' },
      body: JSON.stringify({ model: 'gemini-2.5-flash', stream: true, messages: [{ role: 'user', content: 'stream' }] }),
    });
    assert.equal(streamRes.status, 200);
    const streamBody = await streamRes.text();
    assert.match(streamBody, /STREAM_OK/);

    // Verify token usage recorded to isolated tmpDataDir
    const tokSummary = summarizePoolTokenUsage(loadTokenUsage(tmpDataDir), { range: 'all' });
    assert.equal(tokSummary.totalTokens, 65);

    // Legacy /v1internal:* request passes through with caller's exact Authorization (zero token swap)
    const ptRes = await fetch(`${base}/v1internal:generateContent`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer caller-own-unmodified-token',
        'user-agent': 'Antigravity/Official-Test',
      },
      body: JSON.stringify({ model: 'gemini-2.5-flash', request: { contents: [{ role: 'user', parts: [{ text: 'test' }] }] } }),
    });
    assert.equal(ptRes.status, 200);
    assert.equal(v1InternalSeen.length, 1);
    assert.equal(v1InternalSeen[0].auth, 'Bearer caller-own-unmodified-token');
    assert.equal(v1InternalSeen[0].ua, 'Antigravity/Official-Test');
  } finally {
    await stopRelay().catch(() => {});
    mockV1Internal.close();
    mockGeminiApi.close();
    rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

function buildMinimalAsar(filesMap) {
  const header = { files: {} };
  const chunks = [];
  let offset = 0;
  for (const [relPath, buf] of Object.entries(filesMap)) {
    const parts = relPath.split('/');
    let cur = header.files;
    for (let i = 0; i < parts.length - 1; i++) {
      cur[parts[i]] = cur[parts[i]] || { files: {} };
      cur = cur[parts[i]].files;
    }
    const h = createHash('sha256').update(buf).digest('hex');
    cur[parts[parts.length - 1]] = {
      offset: String(offset),
      size: buf.length,
      integrity: { algorithm: 'SHA256', hash: h, blockSize: 4194304, blocks: [h] },
    };
    chunks.push(buf);
    offset += buf.length;
  }
  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const alignedLen = (jsonBuf.length + 3) & ~3;
  const pickle = Buffer.alloc(16 + alignedLen);
  pickle.writeUInt32LE(4, 0);
  pickle.writeUInt32LE(alignedLen + 8, 4);
  pickle.writeUInt32LE(alignedLen + 4, 8);
  pickle.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(pickle, 16);
  return Buffer.concat([pickle, ...chunks]);
}

test('restoreOfficialBinaries restores original app.asar & language_server from backups', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-restore-test-'));
  try {
    const installDir = join(root, 'install');
    const dataDir = join(root, 'data');
    const resDir = join(installDir, 'resources');
    const binDir = join(resDir, 'bin');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    writeFileSync(join(installDir, 'version'), '1.2.3\n', 'utf8');
    writeFileSync(join(resDir, 'app-update.yml'), 'provider: generic\nurl: http://127.0.0.1:9999/\n', 'utf8');

    const origAsar = buildMinimalAsar({
      'package.json': Buffer.from('{"version":"1.2.3"}', 'utf8'),
      'dist/preload.js': Buffer.from('function installWcvThreeLayerHoleReporter(){}\ninstallWcvThreeLayerHoleReporter();\n', 'utf8'),
      'dist/main.js': Buffer.from('console.log("main");\n', 'utf8'),
      'dist/ipcHandlers.js': Buffer.from('console.log("ipc");\n', 'utf8'),
    });
    const origLs = Buffer.from('header__template__system_prompts____footer', 'utf8');

    const lsName = process.platform === 'win32' ? 'language_server.exe' : 'language_server';
    const asarPath = join(resDir, 'app.asar');
    const lsPath = join(binDir, lsName);
    writeFileSync(asarPath, origAsar);
    writeFileSync(lsPath, origLs);

    const patched = applyAllPatches({ dataDir, installDir, stageOnly: false, ensureUpdate: true });
    assert.equal(patched.ok, true);
    assert.equal(patched.patchStatus.asarPatched, true);
    assert.equal(patched.patchStatus.lsPatched, true);
    assert.equal(existsSync(`${asarPath}.bak-v1.2.3`), true);
    assert.equal(existsSync(`${lsPath}.bak-v1.2.3`), true);

    const restored = restoreOfficialBinaries({ dataDir, installDir });
    assert.equal(restored.ok, true);
    assert.equal(restored.patchStatus.asarPatched, false);
    assert.equal(restored.patchStatus.lsPatched, false);
    assert.equal(Buffer.compare(readFileSync(asarPath), origAsar), 0);
    assert.equal(Buffer.compare(readFileSync(lsPath), origLs), 0);
    assert.equal(readFileSync(join(resDir, 'app-update.yml'), 'utf8'), OFFICIAL_APP_UPDATE_YML);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('mathmodel antigravity-mcp.mjs responds to stdio JSON-RPC initialize, tools/list, and antigravity_status', async () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const mcpPath = join(dirname(dirname(dirname(testDir))), 'mathmodel', 'antigravity-mcp.mjs');
  const child = spawn(process.execPath, [mcpPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const replies = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) replies.push(JSON.parse(line));
    }
  });

  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'antigravity_status', arguments: {} } });

  for (let i = 0; i < 40 && replies.length < 3; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  child.stdin.end();
  await new Promise((r) => child.once('close', r));

  assert.equal(replies.length, 3);
  const byId = new Map(replies.map((r) => [r.id, r]));
  assert.equal(byId.get(1).result.serverInfo.name, 'antigravity-cli');
  const toolNames = byId.get(2).result.tools.map((t) => t.name);
  assert.deepEqual(toolNames, ['antigravity_status', 'antigravity_models', 'antigravity_subagent']);
  const statusPayload = JSON.parse(byId.get(3).result.content[0].text);
  assert.equal(statusPayload.complianceMode, 'compliant');
  assert.equal(statusPayload.acpCommand, 'agy acp');
});
