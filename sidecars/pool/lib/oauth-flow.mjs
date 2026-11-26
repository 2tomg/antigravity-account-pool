/**
 * OAuth authorization flow for adding accounts.
 *
 * Google's installed-app clients require a loopback redirect and PKCE, so the
 * flow is:
 *
 *   1. bind a local HTTP listener on 127.0.0.1:<ephemeral>
 *   2. open the consent URL in the user's real browser (not a webview — Google
 *      blocks embedded browsers for this client type)
 *   3. receive `?code=...` on the loopback callback
 *   4. exchange code + verifier for an id/access/refresh token set
 *   5. resolve the email and Cloud Code project, then hand the bundle back
 *
 * The listener is torn down on success, failure, cancel, or timeout.
 *
 * Note on redirect ports: Google's desktop clients accept any 127.0.0.1 port,
 * which is why an ephemeral one works. If that ever stops being true, pin
 * LOOPBACK_PORT below to a fixed value and register it.
 */

import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';

import {
  getOAuthClient, OAUTH_SCOPES, exchangeAuthCode, fetchUserInfo, fetchProjectId,
} from './pool.mjs';

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const FLOW_TIMEOUT_MS = 5 * 60 * 1000;

/** Base64url without padding, as PKCE requires. */
function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makePkce() {
  const verifier = b64url(randomBytes(64));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/**
 * Open a URL in the default browser.
 *
 * Windows goes through PowerShell's Start-Process, NOT `cmd /c start`. cmd
 * treats `&` as a command separator, so an OAuth URL like
 * `...?client_id=X&response_type=code&scope=...` gets truncated at the first
 * `&` — the browser then opens a URL missing every parameter after client_id,
 * and Google answers "Required parameter is missing: response_type". That bug
 * is invisible from the caller's side, so it is worth the extra fork.
 */
export function openInBrowser(url) {
  const platform = process.platform;
  try {
    if (platform === 'win32') {
      // Single-quoted PowerShell literal: `&` and `?` are inert inside it.
      // Any single quote in the URL would break the literal, so escape it.
      const escaped = String(url).replace(/'/g, "''");
      execFile('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
        '-Command', `Start-Process '${escaped}'`,
      ], { windowsHide: true }, () => {});
      return { ok: true };
    }
    if (platform === 'darwin') {
      execFile('open', [url], () => {});
      return { ok: true };
    }
    if (platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      return { ok: false, headless: true, error: '当前处于无图形环境（SSH/Headless），请复制授权链接在本地浏览器打开' };
    }
    execFile('xdg-open', [url], () => {});
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/**
 * Active flows, keyed by state. Only one runs at a time in practice, but the
 * map keeps a re-opened panel from clobbering an in-progress authorization.
 */
const flows = new Map();

/**
 * Start an authorization.
 *
 * Returns { ok, flowId, authUrl, expiresAt }. The caller (panel) shows the URL
 * as a fallback and polls getFlow(flowId) for progress.
 */
export async function startFlow({
  clientKey = 'antigravity_enterprise',
  loginHint = null,
  openBrowser = true,
  proxyUrl = null,
} = {}) {
  const client = getOAuthClient(clientKey);
  if (!client?.client_id || !client?.client_secret) {
    return {
      ok: false,
      error: `OAuth client unavailable for ${clientKey}: ensure Antigravity is installed or configure oauth-clients.json / env vars`,
    };
  }

  const { verifier, challenge } = makePkce();
  const state = b64url(randomBytes(24));

  const server = createServer();
  const listener = await new Promise((resolve, reject) => {
    server.once('error', reject);
    // Port 0 lets the OS pick a free port; Google accepts any loopback port
    // for installed-app clients.
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  }).catch((e) => ({ error: String(e?.message || e) }));

  if (listener.error) {
    return { ok: false, error: `cannot bind loopback listener: ${listener.error}` };
  }

  const redirectUri = `http://127.0.0.1:${listener.port}`;
  const flowId = state;

  const flow = {
    id: flowId,
    clientKey,
    proxyUrl: proxyUrl || null,
    redirectUri,
    verifier,
    state,
    createdAt: Date.now(),
    expiresAt: Date.now() + FLOW_TIMEOUT_MS,
    status: 'pending',    // pending | exchanging | done | error | cancelled | expired
    error: null,
    email: null,
    account: null,
    server,
    // Resolves when the callback lands; used by the panel's poll loop.
    done: null,
  };

  let settle;
  flow.done = new Promise((r) => { settle = r; });
  flow._settle = settle;

  const authUrl = buildAuthUrl({ client, redirectUri, challenge, state, loginHint });
  flow.authUrl = authUrl;

  server.on('request', (req, res) => {
    handleCallback({ flow, req, res }).catch((e) => {
      flow.status = 'error';
      flow.error = String(e?.message || e);
      try {
        res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' });
        res.end(resultPage('授权失败', flow.error, false));
      } catch { /* socket may be gone */ }
      finishFlow(flow);
    });
  });

  // Safety net: never leave a listener bound forever.
  flow.timer = setTimeout(() => {
    if (flow.status === 'pending') {
      flow.status = 'expired';
      flow.error = '授权超时（5 分钟）';
      finishFlow(flow);
    }
  }, FLOW_TIMEOUT_MS);
  flow.timer.unref?.();

  flows.set(flowId, flow);

  if (openBrowser) {
    const opened = openInBrowser(authUrl);
    if (!opened.ok) flow.browserError = opened.error;
  }

  return {
    ok: true,
    flowId,
    authUrl,
    redirectUri,
    expiresAt: new Date(flow.expiresAt).toISOString(),
    clientKey,
  };
}

function buildAuthUrl({ client, redirectUri, challenge, state, loginHint }) {
  const p = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: OAUTH_SCOPES,
    access_type: 'offline',
    // `consent` forces a refresh token even when the account authorized before;
    // without it a re-add silently returns no refresh_token.
    prompt: 'consent',
    include_granted_scopes: 'true',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
  });
  if (loginHint) p.set('login_hint', loginHint);
  return `${AUTH_ENDPOINT}?${p.toString()}`;
}

async function handleCallback({ flow, req, res }) {
  const url = new URL(req.url, flow.redirectUri);
  const params = url.searchParams;

  // Browsers request /favicon.ico alongside the navigation; ignore anything
  // that is not the callback so it cannot settle the flow prematurely.
  if (url.pathname !== '/' && url.pathname !== '') {
    res.writeHead(404); res.end('not found');
    return;
  }

  const err = params.get('error');
  if (err) {
    flow.status = 'error';
    flow.error = params.get('error_description') || err;
    respondAndFinish(flow, res, '授权被拒绝', flow.error, false);
    return;
  }

  const code = params.get('code');
  const state = params.get('state');
  if (!code) {
    // Likely the favicon or a stray request; do not settle.
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('waiting for authorization code');
    return;
  }
  if (state !== flow.state) {
    flow.status = 'error';
    flow.error = 'state 不匹配，可能是伪造的回调';
    respondAndFinish(flow, res, '授权失败', flow.error, false);
    return;
  }

  flow.status = 'exchanging';

  const ex = await exchangeAuthCode({
    code,
    codeVerifier: flow.verifier,
    redirectUri: flow.redirectUri,
    clientKey: flow.clientKey,
    proxyUrl: flow.proxyUrl,
  });
  if (!ex.ok) {
    flow.status = 'error';
    flow.error = `换取 token 失败：${ex.error || 'unknown'}`;
    respondAndFinish(flow, res, '授权失败', flow.error, false);
    return;
  }

  if (!ex.refresh_token) {
    flow.status = 'error';
    flow.error = 'Google 未返回 refresh_token（可能该账号已授权过；请先在账号权限页撤销后重试）';
    respondAndFinish(flow, res, '授权失败', flow.error, false);
    return;
  }

  const info = await fetchUserInfo(ex.access_token, { proxyUrl: flow.proxyUrl });
  const email = info.email ?? null;
  if (!email) {
    flow.status = 'error';
    flow.error = '无法读取账号邮箱';
    respondAndFinish(flow, res, '授权失败', flow.error, false);
    return;
  }

  const proj = await fetchProjectId(ex.access_token, { proxyUrl: flow.proxyUrl }).catch(() => ({ ok: false }));

  flow.email = email;
  flow.account = {
    email,
    name: info.name ?? null,
    picture: info.picture ?? null,
    tier: proj.tier ?? null,
    token: {
      access_token: ex.access_token,
      refresh_token: ex.refresh_token,
      id_token: ex.id_token ?? null,
      token_type: ex.token_type ?? 'Bearer',
      expires_in: ex.expires_in ?? 3599,
      expiry_timestamp: Math.floor(Date.now() / 1000) + (ex.expires_in ?? 3599),
      project_id: proj.projectId || 'aicode-consumers',
      oauth_client_key: flow.clientKey,
      email,
      is_gcp_tos: false,
    },
    scope: ex.scope ?? null,
  };
  flow.status = 'done';

  respondAndFinish(flow, res, '授权成功', `已添加 ${email}，可以关闭此页面回到 Antigravity。`, true);
}

function respondAndFinish(flow, res, title, message, success) {
  try {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(resultPage(title, message, success));
  } catch { /* socket gone */ }
  finishFlow(flow);
}

/** Close the listener and resolve the flow's promise exactly once. */
function finishFlow(flow) {
  if (flow._finished) return;
  flow._finished = true;
  if (flow.timer) clearTimeout(flow.timer);
  try { flow.server.close(); } catch { /* already closed */ }
  try { flow._settle?.(publicFlow(flow)); } catch { /* no waiter */ }
}

/** Browser-facing page shown after the callback. */
function resultPage(title, message, success) {
  const accent = success ? '#3ecf74' : '#ec5d55';
  const icon = success
    ? '<path d="M5 12.5l4.5 4.5L19 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'
    : '<path d="M7 7l10 10M17 7L7 17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>';
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: dark light; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #17171a; color: #e7e7ea;
    font: 15px/1.6 -apple-system, "Segoe UI", "Google Sans", Roboto, sans-serif;
  }
  .card {
    max-width: 420px; padding: 40px 36px; border-radius: 18px;
    background: #1e1e22; text-align: center;
  }
  .mark { color: ${accent}; margin-bottom: 18px; }
  h1 { margin: 0 0 10px; font-size: 19px; font-weight: 600; }
  p { margin: 0; color: rgba(231,231,234,0.66); font-size: 13.5px; word-break: break-word; }
  .hint { margin-top: 22px; font-size: 12px; color: rgba(231,231,234,0.4); }
</style></head>
<body><div class="card">
  <div class="mark"><svg viewBox="0 0 24 24" width="46" height="46">${icon}</svg></div>
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>
  <div class="hint">可以关闭此标签页</div>
</div></body></html>`;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** Progress snapshot for the panel's poll loop. */
export function publicFlow(flow) {
  if (!flow) return null;
  return {
    id: flow.id,
    status: flow.status,
    error: flow.error,
    email: flow.email,
    account: flow.account,
    authUrl: flow.authUrl,
    redirectUri: flow.redirectUri,
    clientKey: flow.clientKey,
    createdAt: new Date(flow.createdAt).toISOString(),
    expiresAt: new Date(flow.expiresAt).toISOString(),
    browserError: flow.browserError ?? null,
  };
}

export function getFlow(flowId) {
  return publicFlow(flows.get(flowId));
}

/** All flows still relevant to the panel, newest first. */
export function listFlows() {
  const now = Date.now();
  const out = [];
  for (const [id, f] of flows) {
    // Forget flows that finished a while ago and nobody consumed.
    if (f.status !== 'pending' && f.status !== 'exchanging' && now - f.createdAt > 10 * 60 * 1000) {
      flows.delete(id);
      continue;
    }
    out.push(publicFlow(f));
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Abandon a pending flow and free its port. */
export function cancelFlow(flowId) {
  const f = flows.get(flowId);
  if (!f) return { ok: false, error: 'flow not found' };
  if (f.status === 'done') return { ok: false, error: 'already completed' };
  f.status = 'cancelled';
  f.error = '用户取消';
  finishFlow(f);
  return { ok: true };
}

/** Drop a flow from the map once the panel has consumed the result. */
export function forgetFlow(flowId) {
  const f = flows.get(flowId);
  if (!f) return;
  if (f.status === 'pending' || f.status === 'exchanging') {
    f.status = 'cancelled';
    finishFlow(f);
  }
  flows.delete(flowId);
}
