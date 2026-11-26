/**
 * Built-in HTTP CONNECT & SOCKS5 proxy transport for Antigravity Account Pool.
 *
 * Supports:
 *   - http://[user:pass@]host:port (HTTP CONNECT tunnel for TLS + full-URI HTTP)
 *   - https://[user:pass@]host:port (TLS proxy + HTTP CONNECT tunnel)
 *   - socks5:// / socks5h:// / socks://[user:pass@]host:port (RFC 1928 + RFC 1929)
 *   - null proxyUrl (direct Node https/http request)
 */

import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { gunzipSync, inflateSync, brotliDecompressSync } from 'node:zlib';
import net from 'node:net';
import tls from 'node:tls';

function parseProxyUrl(proxyUrl) {
  const u = new URL(String(proxyUrl));
  const proto = u.protocol.replace(/:$/, '').toLowerCase();
  const port = Number(u.port || (proto === 'https' ? 443 : (proto.startsWith('socks') ? 1080 : 8080)));
  return {
    raw: proxyUrl,
    proto,
    host: u.hostname,
    port,
    username: u.username ? decodeURIComponent(u.username) : '',
    password: u.password ? decodeURIComponent(u.password) : '',
  };
}

function readSocketBytes(socket, { untilFn, timeoutMs, label }) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onErr);
      socket.removeListener('close', onClose);
      socket.removeListener('end', onClose);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const done = (result, leftover) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (leftover?.length) socket.unshift(leftover);
      resolve(result);
    };

    const timer = setTimeout(() => {
      fail(new Error(`${label} timeout (${timeoutMs}ms)`));
    }, timeoutMs);

    function onErr(e) { fail(e); }
    function onClose() { fail(new Error(`${label} closed unexpectedly`)); }
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      try {
        const res = untilFn(buf);
        if (res && res.done) {
          done(res.value, res.rest || Buffer.alloc(0));
        }
      } catch (e) {
        fail(e);
      }
    }

    socket.on('data', onData);
    socket.on('error', onErr);
    socket.on('close', onClose);
    socket.on('end', onClose);
  });
}

function connectRawTcp({ host, port, useTls = false, servername = null, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = useTls
      ? tls.connect({ host, port, servername: servername || (net.isIP(host) ? undefined : host), ALPNProtocols: ['http/1.1'] })
      : net.connect({ host, port });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`proxy TCP connect timeout to ${host}:${port}`));
    }, timeoutMs);

    const onErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      reject(err);
    };

    const onReady = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeListener('error', onErr);
      resolve(sock);
    };

    sock.once('error', onErr);
    sock.once(useTls ? 'secureConnect' : 'connect', onReady);
  });
}

function wrapTlsOverSocket(socket, targetHost, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const tlsSock = tls.connect({
      socket,
      servername: net.isIP(targetHost) ? undefined : targetHost,
      ALPNProtocols: ['http/1.1'],
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      tlsSock.destroy();
      reject(new Error(`TLS handshake timeout for ${targetHost}`));
    }, timeoutMs);

    const onErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tlsSock.destroy();
      reject(err);
    };

    tlsSock.once('error', onErr);
    tlsSock.once('secureConnect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tlsSock.removeListener('error', onErr);
      resolve(tlsSock);
    });
  });
}

async function openHttpConnectTunnel({ proxy, targetHost, targetPort, timeoutMs }) {
  const sock = await connectRawTcp({
    host: proxy.host,
    port: proxy.port,
    useTls: proxy.proto === 'https',
    servername: proxy.host,
    timeoutMs,
  });

  try {
    const authority = net.isIPv6(targetHost) ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
    const lines = [
      `CONNECT ${authority} HTTP/1.1`,
      `Host: ${authority}`,
      'Proxy-Connection: keep-alive',
    ];
    if (proxy.username || proxy.password) {
      const cred = Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64');
      lines.push(`Proxy-Authorization: Basic ${cred}`);
    }
    lines.push('', '');

    const respPromise = readSocketBytes(sock, {
      timeoutMs,
      label: 'HTTP CONNECT',
      untilFn: (buf) => {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) {
          if (buf.length > 32768) throw new Error('HTTP CONNECT response header too large');
          return { done: false };
        }
        const head = buf.slice(0, idx).toString('latin1');
        const rest = buf.slice(idx + 4);
        const firstLine = head.split(/\r?\n/)[0] || '';
        const m = firstLine.match(/^HTTP\/\d\.\d\s+(\d{3})(?:\s+(.*))?$/i);
        const status = m ? Number(m[1]) : 0;
        if (status !== 200) {
          throw new Error(`HTTP CONNECT rejected: ${firstLine || 'invalid response'}`);
        }
        return { done: true, value: status, rest };
      },
    });

    sock.write(lines.join('\r\n'));
    await respPromise;
    return sock;
  } catch (err) {
    try { sock.destroy(); } catch { /* ignore */ }
    throw err;
  }
}

function encodeSocksAddress(host) {
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map((n) => Number(n) & 0xff);
    return Buffer.from([0x01, ...parts]);
  }
  const domainBuf = Buffer.from(host, 'utf8');
  if (domainBuf.length > 255) throw new Error(`SOCKS5 hostname too long: ${host}`);
  return Buffer.concat([Buffer.from([0x03, domainBuf.length]), domainBuf]);
}

async function openSocks5Tunnel({ proxy, targetHost, targetPort, timeoutMs }) {
  const sock = await connectRawTcp({
    host: proxy.host,
    port: proxy.port,
    useTls: false,
    timeoutMs,
  });

  try {
    const hasAuth = Boolean(proxy.username || proxy.password);
    const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    const methodPromise = readSocketBytes(sock, {
      timeoutMs,
      label: 'SOCKS5 greeting',
      untilFn: (buf) => {
        if (buf.length < 2) return { done: false };
        if (buf[0] !== 0x05) throw new Error(`SOCKS5 invalid version: ${buf[0]}`);
        return { done: true, value: buf[1], rest: buf.slice(2) };
      },
    });
    sock.write(greeting);
    const method = await methodPromise;

    if (method === 0x02) {
      if (!hasAuth) throw new Error('SOCKS5 proxy requires authentication');
      const uBuf = Buffer.from(proxy.username, 'utf8');
      const pBuf = Buffer.from(proxy.password, 'utf8');
      if (uBuf.length > 255 || pBuf.length > 255) throw new Error('SOCKS5 credentials too long');
      const authReq = Buffer.concat([
        Buffer.from([0x01, uBuf.length]),
        uBuf,
        Buffer.from([pBuf.length]),
        pBuf,
      ]);
      const authPromise = readSocketBytes(sock, {
        timeoutMs,
        label: 'SOCKS5 auth',
        untilFn: (buf) => {
          if (buf.length < 2) return { done: false };
          if (buf[1] !== 0x00) throw new Error(`SOCKS5 auth failed (status ${buf[1]})`);
          return { done: true, value: true, rest: buf.slice(2) };
        },
      });
      sock.write(authReq);
      await authPromise;
    } else if (method !== 0x00) {
      throw new Error(`SOCKS5 unsupported auth method: ${method}`);
    }

    const addrBytes = encodeSocksAddress(targetHost);
    const portBuf = Buffer.allocUnsafe(2);
    portBuf.writeUInt16BE(targetPort & 0xffff, 0);
    const connectReq = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBytes, portBuf]);

    const connectPromise = readSocketBytes(sock, {
      timeoutMs,
      label: 'SOCKS5 connect',
      untilFn: (buf) => {
        if (buf.length < 4) return { done: false };
        if (buf[0] !== 0x05) throw new Error(`SOCKS5 reply invalid version: ${buf[0]}`);
        if (buf[1] !== 0x00) throw new Error(`SOCKS5 connect failed (code 0x${buf[1].toString(16)})`);
        const atyp = buf[3];
        let need = 4;
        if (atyp === 0x01) need += 4 + 2;
        else if (atyp === 0x04) need += 16 + 2;
        else if (atyp === 0x03) {
          if (buf.length < 5) return { done: false };
          need += 1 + buf[4] + 2;
        } else {
          throw new Error(`SOCKS5 unknown ATYP ${atyp}`);
        }
        if (buf.length < need) return { done: false };
        return { done: true, value: true, rest: buf.slice(need) };
      },
    });
    sock.write(connectReq);
    await connectPromise;
    return sock;
  } catch (err) {
    try { sock.destroy(); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Establish a tunneled socket to targetHost:targetPort via http/https/socks5 proxyUrl.
 * When isHttps is true, completes the TLS handshake on the tunnel and returns a TLSSocket.
 */
export async function openProxySocket({
  proxyUrl,
  targetHost,
  targetPort,
  isHttps = true,
  timeoutMs = 15000,
}) {
  const proxy = parseProxyUrl(proxyUrl);
  let rawSock;
  if (proxy.proto === 'http' || proxy.proto === 'https') {
    rawSock = await openHttpConnectTunnel({ proxy, targetHost, targetPort, timeoutMs });
  } else if (proxy.proto === 'socks5' || proxy.proto === 'socks5h' || proxy.proto === 'socks') {
    rawSock = await openSocks5Tunnel({ proxy, targetHost, targetPort, timeoutMs });
  } else {
    throw new Error(`Unsupported proxy protocol: ${proxy.proto}`);
  }

  if (!isHttps) return rawSock;
  try {
    return await wrapTlsOverSocket(rawSock, targetHost, timeoutMs);
  } catch (err) {
    try { rawSock.destroy(); } catch { /* ignore */ }
    throw err;
  }
}

function normalizeBody(body) {
  if (body === null || body === undefined) return null;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  return Buffer.from(String(body), 'utf8');
}

function hasHeader(headers, nameLower) {
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === nameLower) return true;
  }
  return false;
}

/**
 * Send an HTTP(S) request directly or through proxyUrl, returning a streaming handle
 * matching relay.mjs proxyOnce(): Promise<{ status, headers, stream, error? }>.
 */
export async function requestViaProxy({
  url,
  method = 'GET',
  headers = {},
  body = null,
  proxyUrl = null,
  timeoutMs = 180000,
}) {
  const target = url instanceof URL ? url : new URL(String(url));
  const isHttps = target.protocol === 'https:';
  const targetPort = Number(target.port || (isHttps ? 443 : 80));
  const bodyBuf = normalizeBody(body);

  const reqHeaders = { ...headers };
  if (!hasHeader(reqHeaders, 'host')) {
    reqHeaders.Host = target.host;
  }
  if (bodyBuf?.length && !hasHeader(reqHeaders, 'content-length')) {
    reqHeaders['content-length'] = String(bodyBuf.length);
  }

  // Direct request path (zero proxy overhead)
  if (!proxyUrl) {
    return new Promise((resolve) => {
      const doer = isHttps ? httpsRequest : httpRequest;
      const upReq = doer({
        method,
        hostname: target.hostname,
        port: targetPort,
        path: target.pathname + target.search,
        headers: reqHeaders,
      }, (upRes) => {
        resolve({ status: upRes.statusCode || 0, headers: upRes.headers, stream: upRes });
      });
      upReq.on('error', (e) => {
        resolve({ status: 0, error: String(e?.message || e), headers: {}, stream: null });
      });
      upReq.setTimeout(timeoutMs, () => {
        upReq.destroy(new Error(`upstream timeout (${timeoutMs}ms)`));
      });
      if (bodyBuf?.length) upReq.write(bodyBuf);
      upReq.end();
    });
  }

  // Plain HTTP over HTTP proxy can use direct full-URI forwarding if proxy has no TLS wrapper
  const parsedProxy = parseProxyUrl(proxyUrl);
  if (!isHttps && parsedProxy.proto === 'http') {
    const proxyHeaders = { ...reqHeaders };
    if (parsedProxy.username || parsedProxy.password) {
      const cred = Buffer.from(`${parsedProxy.username}:${parsedProxy.password}`).toString('base64');
      proxyHeaders['proxy-authorization'] = `Basic ${cred}`;
    }
    return new Promise((resolve) => {
      const upReq = httpRequest({
        method,
        hostname: parsedProxy.host,
        port: parsedProxy.port,
        path: target.toString(),
        headers: proxyHeaders,
      }, (upRes) => {
        resolve({ status: upRes.statusCode || 0, headers: upRes.headers, stream: upRes });
      });
      upReq.on('error', (e) => {
        resolve({ status: 0, error: String(e?.message || e), headers: {}, stream: null });
      });
      upReq.setTimeout(timeoutMs, () => {
        upReq.destroy(new Error(`proxy request timeout (${timeoutMs}ms)`));
      });
      if (bodyBuf?.length) upReq.write(bodyBuf);
      upReq.end();
    });
  }

  // Tunneled HTTPS/HTTP over pre-connected proxy/TLS socket
  let sock;
  try {
    sock = await openProxySocket({
      proxyUrl,
      targetHost: target.hostname,
      targetPort,
      isHttps,
      timeoutMs: Math.min(timeoutMs, 20000),
    });
  } catch (e) {
    return { status: 0, error: String(e?.message || e), headers: {}, stream: null };
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (resObj) => {
      if (settled) return;
      settled = true;
      resolve(resObj);
    };

    // Guard against unhandled 'error' events between wrapTlsOverSocket resolve and httpRequest attach
    const preAttachErr = (e) => {
      try { sock.destroy(); } catch { /* ignore */ }
      finish({ status: 0, error: String(e?.message || e), headers: {}, stream: null });
    };
    sock.once('error', preAttachErr);

    const tunnelAgent = new HttpAgent({ keepAlive: false, maxSockets: 1 });
    tunnelAgent.createConnection = () => sock;

    const upReq = httpRequest({
      method,
      hostname: target.hostname,
      port: targetPort,
      defaultPort: isHttps ? 443 : 80,
      path: target.pathname + target.search,
      headers: reqHeaders,
      agent: tunnelAgent,
    }, (upRes) => {
      sock.removeListener('error', preAttachErr);
      finish({ status: upRes.statusCode || 0, headers: upRes.headers, stream: upRes });
    });

    upReq.once('socket', (s) => {
      if (s === sock) sock.removeListener('error', preAttachErr);
    });
    upReq.on('error', (e) => {
      sock.removeListener('error', preAttachErr);
      try { sock.destroy(); } catch { /* ignore */ }
      finish({ status: 0, error: String(e?.message || e), headers: {}, stream: null });
    });
    upReq.setTimeout(timeoutMs, () => {
      upReq.destroy(new Error(`proxied upstream timeout (${timeoutMs}ms)`));
    });

    if (bodyBuf?.length) upReq.write(bodyBuf);
    upReq.end();
  });
}

function readStreamWithLimit(stream, timeoutMs, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stream.destroy();
      reject(new Error(`response body timeout (${timeoutMs}ms)`));
    }, timeoutMs);

    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stream.destroy();
        reject(new Error('response body too large'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    stream.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
  });
}

function decompressBody(buf, encodingHeader) {
  const enc = String(encodingHeader || '').toLowerCase();
  if (!buf?.length) return Buffer.alloc(0);
  if (enc.includes('gzip') || (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b)) {
    return gunzipSync(buf);
  }
  if (enc.includes('br')) return brotliDecompressSync(buf);
  if (enc.includes('deflate')) return inflateSync(buf);
  return buf;
}

/**
 * Fetch text + headers, either direct (native fetch) or tunneled through proxyUrl.
 */
export async function fetchTextViaProxy(url, opts = {}, { timeoutMs = 15000, proxyUrl = null } = {}) {
  if (!proxyUrl) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...opts, signal: ac.signal });
      const text = await res.text();
      const headers = {};
      res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
      return { ok: res.ok, status: res.status, text, headers, error: null };
    } catch (e) {
      return { ok: false, status: 0, text: '', headers: {}, error: String(e?.message || e) };
    } finally {
      clearTimeout(timer);
    }
  }

  // Handle redirects (up to 3 hops) when fetching via proxy
  let currentUrl = String(url);
  for (let hop = 0; hop < 4; hop++) {
    const r = await requestViaProxy({
      url: currentUrl,
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body || null,
      proxyUrl,
      timeoutMs,
    });
    if (r.status === 0 || !r.stream) {
      return { ok: false, status: 0, text: '', headers: {}, error: r.error || 'network unreachable' };
    }
    if (r.status >= 300 && r.status < 400 && r.headers?.location && hop < 3) {
      r.stream.resume();
      currentUrl = new URL(r.headers.location, currentUrl).toString();
      continue;
    }
    try {
      const rawBuf = await readStreamWithLimit(r.stream, timeoutMs);
      const decoded = decompressBody(rawBuf, r.headers?.['content-encoding']);
      const text = decoded.toString('utf8');
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        text,
        headers: r.headers || {},
        error: r.status >= 200 && r.status < 300 ? null : `HTTP ${r.status}`,
      };
    } catch (e) {
      return { ok: false, status: r.status || 0, text: '', headers: r.headers || {}, error: String(e?.message || e) };
    }
  }
  return { ok: false, status: 0, text: '', headers: {}, error: 'too many redirects' };
}

/**
 * Fetch JSON either direct or through proxyUrl, matching pool.mjs httpJson return format.
 */
export async function fetchJsonViaProxy(url, opts = {}, { timeoutMs = 12000, proxyUrl = null } = {}) {
  const r = await fetchTextViaProxy(url, opts, { timeoutMs, proxyUrl });
  if (r.status === 0) {
    return { ok: false, status: 0, data: null, error: r.error || 'network unreachable' };
  }
  let data;
  try {
    data = JSON.parse(r.text);
  } catch {
    data = String(r.text || '').slice(0, 1000);
  }
  return { ok: r.ok, status: r.status, data, error: r.error };
}
