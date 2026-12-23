import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { accountHealth } from '../lib/health.mjs';
import { encodeToken, deriveHeadroom, refreshAccessToken, resolveOAuthClients } from '../lib/pool.mjs';
import { geminiHeadroom } from '../lib/ls.mjs';
import { startRelay, stopRelay } from '../relay.mjs';
import {
  UNIFIED_TARGET,
  UNIFIED_USER,
  LEGACY_TARGET,
  LEGACY_USER,
  defaultUserForTarget,
  buildCredentialPayload,
  summarizeCredential,
} from '../lib/cred.mjs';
import { isQuotaExhaustedError, readActivePoolAccountId } from '../../../mathmodel/agy-acp-adapter.mjs';

test('accountHealth does not mark expired 1h access_token as expired when hasRefresh=true', () => {
  const now = Date.now();
  const expired1hAgoSec = Math.floor((now - 3600 * 1000) / 1000);
  const fetched2hAgoIso = new Date(now - 2 * 3600 * 1000).toISOString();

  const acct = {
    id: 'acc-refresh',
    email: 'refresh@example.com',
    disabled: false,
    tokenMeta: {
      expiryTimestamp: expired1hAgoSec,
      hasRefresh: true,
      hasAccess: true,
    },
    quota: {
      fetchedAt: fetched2hAgoIso,
      headroomPct: 42,
      fiveHourPct: 90,
      weeklyPct: 42,
    },
  };

  const h = accountHealth(acct, { now });
  assert.equal(h.state, 'ready');
  assert.equal(h.needsReauth, false);
  assert.equal(h.severity, 0);
});

test('accountHealth marks expired only when refresh token is missing and still flags revoked grants', () => {
  const now = Date.now();
  const expiredSec = Math.floor((now - 1800 * 1000) / 1000);

  const noRefresh = {
    id: 'acc-no-refresh',
    email: 'norefresh@example.com',
    disabled: false,
    tokenMeta: {
      expiryTimestamp: expiredSec,
      hasRefresh: false,
      hasAccess: true,
    },
    quota: {
      fetchedAt: new Date(now - 3600 * 1000).toISOString(),
      headroomPct: 50,
    },
  };
  const h1 = accountHealth(noRefresh, { now });
  assert.equal(h1.state, 'expired');
  assert.equal(h1.needsReauth, true);
  assert.equal(h1.severity, 3);

  const revoked = {
    id: 'acc-revoked',
    email: 'revoked@example.com',
    disabled: false,
    tokenMeta: {
      expiryTimestamp: expiredSec,
      hasRefresh: true,
      hasAccess: true,
    },
    quota: {
      fetchedAt: new Date(now - 60000).toISOString(),
      needsReauth: true,
      error: 'refresh: invalid_grant',
      headroomPct: 50,
    },
  };
  const h2 = accountHealth(revoked, { now });
  assert.equal(h2.state, 'revoked');
  assert.equal(h2.needsReauth, true);
  assert.equal(h2.severity, 3);
});

test('loadPool preserves autoSwitch and re-enables externalQuotaPoll even in compliant mode', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agpool-loadpool-'));
  const prevDataDir = process.env.ANTIGRAVITY_POOL_DATA_DIR;
  try {
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(join(tmpDir, 'pool.json'), JSON.stringify({
      version: 2,
      activeId: 'a1',
      settings: {
        complianceMode: 'compliant',
        autoSwitch: true,
        thresholdPct: 5,
        externalQuotaPoll: false,
      },
      accounts: [],
    }), 'utf8');

    process.env.ANTIGRAVITY_POOL_DATA_DIR = tmpDir;
    const mod = await import(`../lib/pool.mjs?isolated=${Date.now()}`);
    const pool = mod.loadPool();
    assert.equal(pool.settings.complianceMode, 'compliant');
    assert.equal(pool.settings.autoSwitch, true);
    assert.equal(pool.settings.thresholdPct, 5);
    assert.equal(pool.settings.externalQuotaPoll, true);
  } finally {
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_POOL_DATA_DIR;
    else process.env.ANTIGRAVITY_POOL_DATA_DIR = prevDataDir;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readActivePoolAccountId and isQuotaExhaustedError detect pool state and quota faults', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'agpool-activeid-'));
  try {
    const p = join(tmpDir, 'pool.json');
    assert.equal(readActivePoolAccountId(p), null);
    writeFileSync(p, JSON.stringify({ activeId: 'acct-123' }), 'utf8');
    assert.equal(readActivePoolAccountId(p), 'acct-123');
    writeFileSync(p, '{bad-json', 'utf8');
    assert.equal(readActivePoolAccountId(p), null);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  assert.equal(isQuotaExhaustedError(new Error('RESOURCE_EXHAUSTED: no quota remaining')), true);
  assert.equal(isQuotaExhaustedError('HTTP 429 rate_limit exceeded'), true);
  assert.equal(isQuotaExhaustedError('ENOENT: file not found'), false);
});

test('relay hot-switch swaps Authorization and rewrites project seamlessly while preserving conversation', async () => {
  const tmpDataDir = mkdtempSync(join(tmpdir(), 'agpool-hotsw-'));
  const prevForceGcm = process.env.ANTIGRAVITY_POOL_FORCE_GCM;
  const prevDataDir = process.env.ANTIGRAVITY_POOL_DATA_DIR;
  process.env.ANTIGRAVITY_POOL_FORCE_GCM = '1';
  process.env.ANTIGRAVITY_POOL_DATA_DIR = tmpDataDir;

  const seenRequests = [];
  const mockUpstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    seenRequests.push({
      url: req.url,
      auth: req.headers.authorization || null,
      project: body.project || null,
      sessionId: body.request?.sessionId || null,
    });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({
      response: {
        candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 },
      },
    })}\n\n`);
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  const upstreamUrl = `http://127.0.0.1:${mockUpstream.address().port}`;
  const futureExp = Math.floor(Date.now() / 1000) + 3600;

  try {
    const tokA = {
      access_token: 'tok-account-A',
      refresh_token: 'ref-A',
      expiry_timestamp: futureExp,
      project_id: 'proj-A',
    };
    const tokB = {
      access_token: 'tok-account-B',
      refresh_token: 'ref-B',
      expiry_timestamp: futureExp,
      project_id: 'proj-B',
    };

    const started = await startRelay({
      port: 0,
      appProxyPort: 0,
      upstream: upstreamUrl,
      dataDir: tmpDataDir,
      pool: {
        version: 2,
        activeId: 'accA',
        settings: { complianceMode: 'legacy', multiConversationMode: 'isolate' },
        conversationBindings: {},
        accounts: [
          {
            id: 'accA',
            email: 'a@example.com',
            disabled: false,
            tokenCipher: encodeToken(tokA),
            tokenMeta: { expiryTimestamp: futureExp, hasRefresh: true, projectId: 'proj-A' },
            quota: { headroomPct: 95 },
          },
          {
            id: 'accB',
            email: 'b@example.com',
            disabled: false,
            tokenCipher: encodeToken(tokB),
            tokenMeta: { expiryTimestamp: futureExp, hasRefresh: true, projectId: 'proj-B' },
            quota: { headroomPct: 80 },
          },
        ],
      },
    });

    const base = started.url;
    assert.equal(started.complianceMode, 'legacy');

    const turn1 = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer client-placeholder' },
      body: JSON.stringify({
        project: 'proj-A',
        model: 'gemini-4-neon-high',
        request: { sessionId: 'conv-inherit-1', contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      }),
    });
    assert.equal(turn1.status, 200);
    await turn1.text();

    const sw = await fetch(`${base}/__pool/active`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'accB' }),
    });
    assert.equal(sw.status, 200);

    const turn2 = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer client-placeholder' },
      body: JSON.stringify({
        project: 'proj-A',
        model: 'gemini-4-neon-high',
        request: { sessionId: 'conv-inherit-1', contents: [{ role: 'user', parts: [{ text: 'follow up' }] }] },
      }),
    });
    assert.equal(turn2.status, 200);
    await turn2.text();

    assert.equal(seenRequests.length, 2);
    assert.equal(seenRequests[0].auth, 'Bearer tok-account-A');
    assert.equal(seenRequests[0].project, 'proj-A');
    assert.equal(seenRequests[0].sessionId, 'conv-inherit-1');
    assert.equal(seenRequests[1].auth, 'Bearer tok-account-B');
    assert.equal(seenRequests[1].project, 'proj-B');
    assert.equal(seenRequests[1].sessionId, 'conv-inherit-1');
  } finally {
    await stopRelay().catch(() => {});
    mockUpstream.close();
    if (prevForceGcm === undefined) delete process.env.ANTIGRAVITY_POOL_FORCE_GCM;
    else process.env.ANTIGRAVITY_POOL_FORCE_GCM = prevForceGcm;
    if (prevDataDir === undefined) delete process.env.ANTIGRAVITY_POOL_DATA_DIR;
    else process.env.ANTIGRAVITY_POOL_DATA_DIR = prevDataDir;
    rmSync(tmpDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 });
  }
});

test('cred.mjs supports Unified Sign-In (gemini:antigravity-unified) and legacy fallback shapes', () => {
  assert.equal(UNIFIED_TARGET, 'gemini:antigravity-unified');
  assert.equal(UNIFIED_USER, 'antigravity-unified');
  assert.equal(LEGACY_TARGET, 'gemini:antigravity');
  assert.equal(LEGACY_USER, 'antigravity');
  assert.equal(defaultUserForTarget(UNIFIED_TARGET), UNIFIED_USER);
  assert.equal(defaultUserForTarget(LEGACY_TARGET), LEGACY_USER);

  const unifiedPayload = buildCredentialPayload(
    { access_token: 'ya29.unified-access-1234', refresh_token: '1//unified-refresh-5678', expires_in: 3599 },
    { email: 'u@example.com', writerId: 'writer-id-abcdef-123456', unified: true },
  );
  assert.equal(unifiedPayload.unified, true);
  assert.equal(unifiedPayload.id_token_email, 'u@example.com');
  assert.equal(unifiedPayload.auth_method, 'consumer');

  const legacyPayload = buildCredentialPayload(
    { access_token: 'ya29.legacy-access-1234', refresh_token: '1//legacy-refresh-5678', expires_in: 3599 },
    { email: 'u@example.com', unified: false },
  );
  assert.equal('unified' in legacyPayload, false);

  const unifiedSummary = summarizeCredential({
    target: UNIFIED_TARGET,
    userName: UNIFIED_USER,
    persist: 2,
    blobSize: 320,
    blob: unifiedPayload,
  });
  assert.equal(unifiedSummary.readable, true);
  assert.equal(unifiedSummary.target, UNIFIED_TARGET);
  assert.equal(unifiedSummary.unified, true);
  assert.equal(unifiedSummary.email, 'u@example.com');

  const legacySummary = summarizeCredential({
    target: LEGACY_TARGET,
    userName: LEGACY_USER,
    persist: 2,
    blobSize: 300,
    blob: legacyPayload,
  });
  assert.equal(legacySummary.unified, false);
});

test('deriveHeadroom and geminiHeadroom compute model-fallback headroom from All Models per-model Gemini buckets', () => {
  const buckets = [
    { group: 'All Models', bucketId: 'gemini-4-neon-high', remainingFraction: 1, pct: 100 },
    { group: 'All Models', bucketId: 'gemini-4-carbon-high', remainingFraction: 0.72, pct: 72 },
    { group: 'All Models', bucketId: 'claude-opus-5-5-high', remainingFraction: 0.1, pct: 10 },
  ];

  const poolHeadroom = deriveHeadroom(buckets);
  assert.equal(poolHeadroom.headroom, 0.72);
  assert.equal(poolHeadroom.headroomPct, 72);
  assert.equal(poolHeadroom.binding, 'model-fallback');
  assert.equal(poolHeadroom.complete, false);

  const lsHeadroom = geminiHeadroom(buckets, []);
  assert.equal(lsHeadroom.headroom, 0.72);
  assert.equal(lsHeadroom.headroomPct, 72);
  assert.equal(lsHeadroom.binding, 'model-fallback');
  assert.equal(lsHeadroom.complete, false);

  const health = accountHealth({
    id: 'acc-pro-models',
    email: 'pro@example.com',
    disabled: false,
    tokenMeta: { expiryTimestamp: Math.floor(Date.now() / 1000) + 3600, hasRefresh: true },
    quota: { fetchedAt: new Date().toISOString(), buckets, ...poolHeadroom },
  });
  assert.equal(health.state, 'ready');
  assert.equal(health.label, '可用');
  assert.equal(health.detail, '受限：模型级');
});

test('refreshAccessToken retries alternate OAuth clients on unauthorized_client and stops on invalid_grant', async () => {
  const clients = resolveOAuthClients();
  assert.ok(clients.antigravity_enterprise?.client_id);
  assert.ok(clients.antigravity_gcp?.client_id);

  let attempts = 0;
  const fallbackHttp = async (_url, opts) => {
    attempts++;
    const params = new URLSearchParams(opts.body);
    if (params.get('client_id') === clients.antigravity_enterprise.client_id) {
      return { ok: false, status: 401, data: { error: 'unauthorized_client' } };
    }
    return { ok: true, status: 200, data: { access_token: 'ya29.ok', expires_in: 3599 } };
  };

  const okRes = await refreshAccessToken('1//fake-rt', 'antigravity_enterprise', { _httpJson: fallbackHttp });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.access_token, 'ya29.ok');
  assert.equal(okRes.clientKey, 'antigravity_gcp');
  assert.equal(attempts, 2);

  let deadAttempts = 0;
  const deadHttp = async () => {
    deadAttempts++;
    return { ok: false, status: 400, data: { error: 'invalid_grant' } };
  };

  const deadRes = await refreshAccessToken('1//dead-rt', 'antigravity_enterprise', { _httpJson: deadHttp });
  assert.equal(deadRes.ok, false);
  assert.equal(deadRes.tokenDead, true);
  assert.equal(deadRes.needsReauth, true);
  assert.equal(deadAttempts, 1);
});
