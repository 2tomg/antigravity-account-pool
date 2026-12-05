/**
 * Unified Clash/Mihomo YAML + V2Ray subscription & URI parser.
 *
 * Normalizes every node into canonical Mihomo/Clash outbound configuration
 * objects so VLESS+REALITY+Vision, VMess, Trojan, Shadowsocks, Hysteria2,
 * TUIC, SOCKS5, and HTTP proxies execute uniformly through the internal core.
 */

import { createHash } from 'node:crypto';
import { fetchTextViaProxy } from './proxy-http.mjs';

const STRING_KEYS = new Set([
  'name', 'server', 'type', 'uuid', 'password', 'username', 'cipher', 'method',
  'sni', 'servername', 'flow', 'client-fingerprint', 'short-id', 'public-key',
  'obfs', 'obfs-password', 'path', 'host', 'grpc-service-name', 'token',
  'private-key', 'network', 'plugin', 'congestion-controller', 'udp-relay-mode',
  'ip',
]);

const INT_KEYS = new Set(['port', 'alterId', 'up', 'down', 'mtu']);

export function normalizeProxyType(raw) {
  const t = String(raw || '').trim().toLowerCase();
  if (t === 'shadowsocks') return 'ss';
  if (t === 'hy2') return 'hysteria2';
  if (t === 'socks') return 'socks5';
  return t;
}

/**
 * Deterministic 16-char node ID so importing the same server from Clash YAML
 * or V2Ray URI cleanly deduplicates and preserves per-account bindings.
 */
export function makeNodeId(config) {
  const type = normalizeProxyType(config?.type);
  const server = String(config?.server || '').trim().toLowerCase();
  const port = Number(config?.port || 0);
  const secret = String(config?.uuid || config?.password || config?.username || '');
  const transportPath = String(
    config?.['ws-opts']?.path
    || config?.['http-opts']?.path?.[0]
    || config?.['h2-opts']?.path
    || ''
  );
  const grpcService = String(config?.['grpc-opts']?.['grpc-service-name'] || '');
  const realityPub = String(config?.['reality-opts']?.['public-key'] || '');
  const seed = [type, server, port, secret, transportPath, grpcService, realityPub].join('|');
  return createHash('sha1').update(seed).digest('hex').slice(0, 16);
}

/** Parse standard subscription-userinfo header into byte/epoch numbers. */
export function parseSubscriptionUserInfo(headerVal) {
  if (!headerVal) return null;
  const out = { upload: null, download: null, total: null, expire: null };
  let hit = false;
  for (const part of String(headerVal).split(';')) {
    const m = part.trim().match(/^([a-zA-Z0-9_-]+)\s*=\s*(-?\d+)$/);
    if (!m) continue;
    const k = m[1].toLowerCase();
    const v = Number(m[2]);
    if (!Number.isFinite(v)) continue;
    if (k in out) {
      out[k] = v;
      hit = true;
    }
  }
  return hit ? out : null;
}

// ------------------------------------------------------------ Mini YAML parser

function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && line[i + 1] === "'") { i++; continue; }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && line[i - 1] === '\\') continue;
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function unquoteScalar(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return { value: s.slice(1, -1).replace(/''/g, "'"), quoted: true };
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    const inner = s.slice(1, -1);
    const decoded = inner.replace(/\\(.)/g, (_, c) => {
      if (c === 'n') return '\n';
      if (c === 't') return '\t';
      if (c === 'r') return '\r';
      if (c === '"' || c === '\\' || c === '/') return c;
      return c;
    });
    return { value: decoded, quoted: true };
  }
  return { value: s, quoted: false };
}

function coerceScalar(raw, keyHint = '') {
  const { value, quoted } = unquoteScalar(raw);
  const k = String(keyHint || '').toLowerCase();
  if (quoted || STRING_KEYS.has(k)) {
    return value;
  }
  if (value === 'true' || value === 'True' || value === 'TRUE') return true;
  if (value === 'false' || value === 'False' || value === 'FALSE') return false;
  if (value === 'null' || value === 'Null' || value === 'NULL' || value === '~') return null;
  if (/^-?\d+$/.test(value)) {
    const n = Number(value);
    if (Number.isSafeInteger(n) && (!k || INT_KEYS.has(k) || !/^0\d+/.test(value))) {
      return n;
    }
  }
  return value;
}

function splitTopLevelFlow(text, sep = ',') {
  const parts = [];
  let cur = '';
  let depthCurly = 0;
  let depthSquare = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) {
      cur += ch;
      if (inSingle && text[i + 1] === "'") {
        cur += text[++i];
        continue;
      }
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      cur += ch;
      if (inDouble && text[i - 1] === '\\') continue;
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === '{') depthCurly++;
      else if (ch === '}' && depthCurly > 0) depthCurly--;
      else if (ch === '[') depthSquare++;
      else if (ch === ']' && depthSquare > 0) depthSquare--;
      else if (ch === sep && depthCurly === 0 && depthSquare === 0) {
        if (cur.trim()) parts.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function findUnquotedColon(str) {
  let inSingle = false;
  let inDouble = false;
  let depthCurly = 0;
  let depthSquare = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && str[i + 1] === "'") { i++; continue; }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && str[i - 1] === '\\') continue;
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === '{') depthCurly++;
      else if (ch === '}' && depthCurly > 0) depthCurly--;
      else if (ch === '[') depthSquare++;
      else if (ch === ']' && depthSquare > 0) depthSquare--;
      else if (ch === ':' && depthCurly === 0 && depthSquare === 0) {
        if (i + 1 === str.length || /\s|[{["']/.test(str[i + 1])) return i;
      }
    }
  }
  return -1;
}

function parseFlowValue(raw, keyHint = '') {
  const s = raw.trim();
  if (!s) return '';
  if (s.startsWith('{') && s.endsWith('}')) {
    const inner = s.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const pair of splitTopLevelFlow(inner, ',')) {
      const cIdx = findUnquotedColon(pair);
      if (cIdx < 0) continue;
      const rawKey = pair.slice(0, cIdx).trim();
      const rawVal = pair.slice(cIdx + 1).trim();
      const { value: key } = unquoteScalar(rawKey);
      obj[key] = parseFlowValue(rawVal, key);
    }
    return obj;
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevelFlow(inner, ',').map((item) => parseFlowValue(item, keyHint));
  }
  return coerceScalar(s, keyHint);
}

function balanceDelta(str) {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && str[i + 1] === "'") { i++; continue; }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && str[i - 1] === '\\') continue;
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === '{') delta++;
      else if (ch === '}') delta--;
    }
  }
  return delta;
}

function parseBlockSection(lines, startIdx, baseIndent) {
  // Determine whether this block is a list (- ...) or a map (key: val)
  let firstIdx = startIdx;
  while (firstIdx < lines.length && lines[firstIdx].trimmed === '') firstIdx++;
  if (firstIdx >= lines.length || lines[firstIdx].indent < baseIndent) {
    return { value: {}, nextIdx: firstIdx };
  }

  const isArray = lines[firstIdx].trimmed.startsWith('-');
  if (isArray) {
    const arr = [];
    let i = firstIdx;
    const itemIndent = lines[firstIdx].indent;
    while (i < lines.length) {
      const ln = lines[i];
      if (!ln.trimmed) { i++; continue; }
      if (ln.indent < itemIndent) break;
      if (ln.indent > itemIndent || !ln.trimmed.startsWith('-')) break;

      const rest = ln.trimmed.slice(1).trim();
      if (!rest) {
        const sub = parseBlockSection(lines, i + 1, itemIndent + 1);
        arr.push(sub.value);
        i = sub.nextIdx;
        continue;
      }

      if (rest.startsWith('{')) {
        let joined = rest;
        let bal = balanceDelta(joined);
        while (bal > 0 && i + 1 < lines.length) {
          i++;
          joined += ' ' + lines[i].trimmed;
          bal = balanceDelta(joined);
        }
        arr.push(parseFlowValue(joined));
        i++;
        continue;
      }

      const cIdx = findUnquotedColon(rest);
      if (cIdx >= 0) {
        // Inline first key on "- key: val" followed by sibling keys at indent = ln.indent + 2
        const obj = {};
        const { value: key } = unquoteScalar(rest.slice(0, cIdx).trim());
        const valRaw = rest.slice(cIdx + 1).trim();
        const itemBodyIndent = ln.indent + 2;
        if (valRaw) {
          obj[key] = parseFlowValue(valRaw, key);
          i++;
        } else {
          const sub = parseBlockSection(lines, i + 1, ln.indent + 2);
          obj[key] = sub.value;
          i = sub.nextIdx;
        }
        // Read remaining keys at indent >= itemBodyIndent before next "-" item
        while (i < lines.length) {
          const subLn = lines[i];
          if (!subLn.trimmed) { i++; continue; }
          if (subLn.indent < ln.indent) break;
          if (subLn.indent === ln.indent && subLn.trimmed.startsWith('-')) break;
          if (subLn.indent < itemBodyIndent) break;
          const scIdx = findUnquotedColon(subLn.trimmed);
          if (scIdx < 0) { i++; continue; }
          const { value: skey } = unquoteScalar(subLn.trimmed.slice(0, scIdx).trim());
          const svalRaw = subLn.trimmed.slice(scIdx + 1).trim();
          if (svalRaw) {
            obj[skey] = parseFlowValue(svalRaw, skey);
            i++;
          } else {
            const sub = parseBlockSection(lines, i + 1, subLn.indent + 1);
            obj[skey] = sub.value;
            i = sub.nextIdx;
          }
        }
        arr.push(obj);
        continue;
      }

      arr.push(parseFlowValue(rest));
      i++;
    }
    return { value: arr, nextIdx: i };
  }

  const obj = {};
  let i = firstIdx;
  const mapIndent = lines[firstIdx].indent;
  while (i < lines.length) {
    const ln = lines[i];
    if (!ln.trimmed) { i++; continue; }
    if (ln.indent < mapIndent) break;
    if (ln.indent > mapIndent) { i++; continue; }
    if (ln.trimmed.startsWith('-')) break;

    const cIdx = findUnquotedColon(ln.trimmed);
    if (cIdx < 0) { i++; continue; }
    const { value: key } = unquoteScalar(ln.trimmed.slice(0, cIdx).trim());
    const valRaw = ln.trimmed.slice(cIdx + 1).trim();
    if (valRaw) {
      obj[key] = parseFlowValue(valRaw, key);
      i++;
    } else {
      const sub = parseBlockSection(lines, i + 1, ln.indent + 1);
      obj[key] = sub.value;
      i = sub.nextIdx;
    }
  }
  return { value: obj, nextIdx: i };
}

function normalizeClashObject(raw, warnings) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const type = normalizeProxyType(raw.type);
  const server = String(raw.server || '').trim();
  const port = Number(raw.port || 0);
  if (!type || !server || !Number.isInteger(port) || port <= 0 || port > 65535) {
    if (raw.name) warnings.push(`跳过无效 Clash 节点: ${raw.name}`);
    return null;
  }
  if (type === 'direct' || type === 'reject' || type === 'dns') return null;

  const cfg = { ...raw, type, server, port };
  cfg.name = String(raw.name || `${server}:${port}`).trim();

  // Keep string fields guaranteed to be strings
  for (const sk of ['uuid', 'password', 'username', 'cipher', 'sni', 'servername', 'flow', 'client-fingerprint', 'network', 'obfs', 'obfs-password']) {
    if (cfg[sk] !== undefined && cfg[sk] !== null) cfg[sk] = String(cfg[sk]);
  }
  if (cfg['reality-opts'] && typeof cfg['reality-opts'] === 'object') {
    const ro = { ...cfg['reality-opts'] };
    if (ro['public-key'] !== undefined && ro['public-key'] !== null) ro['public-key'] = String(ro['public-key']);
    if (ro['short-id'] !== undefined && ro['short-id'] !== null) ro['short-id'] = String(ro['short-id']);
    cfg['reality-opts'] = ro;
  }
  if (cfg['ws-opts']?.path !== undefined) {
    cfg['ws-opts'] = { ...cfg['ws-opts'], path: String(cfg['ws-opts'].path) };
  }
  if (cfg['grpc-opts']?.['grpc-service-name'] !== undefined) {
    cfg['grpc-opts'] = { ...cfg['grpc-opts'], 'grpc-service-name': String(cfg['grpc-opts']['grpc-service-name']) };
  }

  return {
    id: makeNodeId(cfg),
    name: cfg.name,
    type: cfg.type,
    server: cfg.server,
    port: cfg.port,
    config: cfg,
    sourceFormat: 'clash',
  };
}

export function parseClashYamlProxies(yamlText) {
  const text = String(yamlText || '').replace(/^\uFEFF/, '').trim();
  const warnings = [];
  const errors = [];
  if (!text) return { ok: false, format: 'clash', nodes: [], warnings, errors: ['输入为空'] };

  // Fast JSON path
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.proxies) ? parsed.proxies : []);
      const nodes = list.map((x) => normalizeClashObject(x, warnings)).filter(Boolean);
      return { ok: nodes.length > 0, format: 'clash', nodes, warnings, errors };
    } catch { /* fall through to YAML */ }
  }

  const rawLines = text.split(/\r?\n/);
  const lines = rawLines.map((raw) => {
    const noComment = stripYamlComment(raw);
    const trimmed = noComment.trim();
    const indent = noComment.length - noComment.trimStart().length;
    return { raw, trimmed, indent };
  });

  // Locate `proxies:` section if present; else treat entire snippet as a sequence if it starts with `-`
  let proxiesStart = -1;
  let proxiesKeyIndent = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].trimmed.match(/^['"]?proxies['"]?\s*:\s*(.*)$/);
    if (m) {
      proxiesKeyIndent = lines[i].indent;
      const inline = m[1].trim();
      if (inline === '[]') return { ok: false, format: 'clash', nodes: [], warnings, errors: ['proxies 列表为空'] };
      if (inline.startsWith('[')) {
        const parsed = parseFlowValue(inline);
        const nodes = Array.isArray(parsed) ? parsed.map((x) => normalizeClashObject(x, warnings)).filter(Boolean) : [];
        return { ok: nodes.length > 0, format: 'clash', nodes, warnings, errors };
      }
      proxiesStart = i + 1;
      break;
    }
  }

  if (proxiesStart < 0) {
    const firstNonEmpty = lines.findIndex((l) => l.trimmed);
    if (firstNonEmpty >= 0 && lines[firstNonEmpty].trimmed.startsWith('-')) {
      proxiesStart = firstNonEmpty;
      proxiesKeyIndent = -1;
    } else {
      return { ok: false, format: 'clash', nodes: [], warnings, errors: ['未找到 Clash proxies 节点列表'] };
    }
  }

  // Gather lines belonging to the proxies sequence (stop when hitting another top-level key)
  const seqLines = [];
  for (let i = proxiesStart; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln.trimmed) {
      seqLines.push(ln);
      continue;
    }
    if (proxiesKeyIndent >= 0 && ln.indent <= proxiesKeyIndent && !ln.trimmed.startsWith('-')) {
      break;
    }
    seqLines.push(ln);
  }

  const parsedSeq = parseBlockSection(seqLines, 0, 0).value;
  const list = Array.isArray(parsedSeq) ? parsedSeq : [];
  const nodes = list.map((x) => normalizeClashObject(x, warnings)).filter(Boolean);

  if (!nodes.length && !errors.length) {
    errors.push('未解析到有效 Clash 代理节点');
  }

  return { ok: nodes.length > 0, format: 'clash', nodes, warnings, errors };
}

// ------------------------------------------------------------ V2Ray URI parser

function tryDecodeBase64Utf8(input) {
  const cleaned = String(input || '').trim().replace(/\s+/g, '');
  if (!cleaned) return null;
  let std = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  while (std.length % 4 !== 0) std += '=';
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(std)) return null;
  try {
    return Buffer.from(std, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

function splitUrlHostPort(hostPort) {
  const s = String(hostPort || '').trim();
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end < 0) return { host: '', port: 0 };
    const host = s.slice(1, end);
    const portStr = s.slice(end + 1).replace(/^:/, '');
    return { host, port: Number(portStr) };
  }
  const idx = s.lastIndexOf(':');
  if (idx < 0) return { host: s, port: 0 };
  return { host: s.slice(0, idx), port: Number(s.slice(idx + 1)) };
}

function parseAuthorityUri(uri) {
  const schemeEnd = uri.indexOf('://');
  const scheme = uri.slice(0, schemeEnd).toLowerCase();
  let rest = uri.slice(schemeEnd + 3);
  let fragment = '';
  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) {
    fragment = decodeURIComponentSafe(rest.slice(hashIdx + 1));
    rest = rest.slice(0, hashIdx);
  }
  let queryStr = '';
  const qIdx = rest.indexOf('?');
  if (qIdx >= 0) {
    queryStr = rest.slice(qIdx + 1);
    rest = rest.slice(0, qIdx);
  }
  const slashIdx = rest.indexOf('/');
  const path = slashIdx >= 0 ? rest.slice(slashIdx) : '';
  const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;

  const atIdx = authority.lastIndexOf('@');
  const userInfo = atIdx >= 0 ? authority.slice(0, atIdx) : '';
  const hostPort = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  const { host, port } = splitUrlHostPort(hostPort);
  const params = new URLSearchParams(queryStr);

  return { scheme, userInfo, host, port, path, params, name: fragment };
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(String(s || '').replace(/\+/g, '%20'));
  } catch {
    return String(s || '');
  }
}

function applyTransportOpts(cfg, { netType, host, path, serviceName, headerType, mode = '', extra = '' }) {
  const net = String(netType || 'tcp').toLowerCase();
  cfg.network = net === 'httpupgrade' ? 'ws' : (net === 'splithttp' ? 'xhttp' : net);
  if (net === 'ws' || net === 'httpupgrade') {
    const wsOpts = { path: path || '/' };
    if (host) wsOpts.headers = { Host: host };
    if (net === 'httpupgrade') wsOpts['v2ray-http-upgrade'] = true;
    cfg['ws-opts'] = wsOpts;
  } else if (net === 'grpc') {
    const svc = serviceName || path || '';
    if (svc) cfg['grpc-opts'] = { 'grpc-service-name': svc };
  } else if (net === 'h2') {
    const h2 = {};
    if (path) h2.path = path;
    if (host) h2.host = String(host).split(',').map((s) => s.trim()).filter(Boolean);
    if (Object.keys(h2).length) cfg['h2-opts'] = h2;
  } else if (net === 'http' || (net === 'tcp' && headerType === 'http')) {
    cfg.network = 'http';
    const ho = {};
    if (path) ho.path = String(path).split(',').map((s) => s.trim()).filter(Boolean);
    if (host) ho.headers = { Host: String(host).split(',').map((s) => s.trim()).filter(Boolean) };
    if (Object.keys(ho).length) cfg['http-opts'] = ho;
  } else if (net === 'xhttp' || net === 'splithttp') {
    const xo = { path: path || '/' };
    if (host) xo.host = host;
    if (mode) xo.mode = mode;
    if (extra) {
      try {
        const ex = JSON.parse(extra);
        if (ex && typeof ex === 'object' && !Array.isArray(ex)) {
          if (ex.noGRPCHeader !== undefined) xo['no-grpc-header'] = Boolean(ex.noGRPCHeader);
          if (ex.xPaddingBytes) xo['x-padding-bytes'] = String(ex.xPaddingBytes);
          if (ex.scMaxEachPostBytes) xo['sc-max-each-post-bytes'] = ex.scMaxEachPostBytes;
          if (ex.headers && typeof ex.headers === 'object' && !Array.isArray(ex.headers)) xo.headers = ex.headers;
          if (ex.reuseSettings && typeof ex.reuseSettings === 'object') xo['reuse-settings'] = ex.reuseSettings;
          if (ex.downloadSettings && typeof ex.downloadSettings === 'object') xo['download-settings'] = ex.downloadSettings;
        }
      } catch { /* ignore malformed extra JSON */ }
    }
    cfg['xhttp-opts'] = xo;
  }
}

function parseVlessUri(line) {
  const u = parseAuthorityUri(line);
  const uuid = decodeURIComponentSafe(u.userInfo);
  if (!uuid || !u.host || !u.port) return null;

  const security = (u.params.get('security') || 'none').toLowerCase();
  const flow = u.params.get('flow') || '';
  const encryption = (u.params.get('encryption') || '').trim();
  const sni = u.params.get('sni') || u.params.get('peer') || '';
  const fp = u.params.get('fp') || '';
  const pbk = (u.params.get('pbk') || '').trim().replace(/ /g, '+');
  const sid = u.params.get('sid') || '';
  const alpnRaw = u.params.get('alpn') || '';
  const allowInsecure = ['1', 'true'].includes(String(u.params.get('allowInsecure') || u.params.get('insecure') || '').toLowerCase());
  const type = (u.params.get('type') || 'tcp').toLowerCase();
  const host = u.params.get('host') || '';
  const path = u.params.get('path') || '';
  const serviceName = u.params.get('serviceName') || '';
  const headerType = u.params.get('headerType') || '';
  const mode = (u.params.get('mode') || '').trim();
  const extra = (u.params.get('extra') || '').trim();

  const cfg = {
    name: (u.name || `${u.host}:${u.port}`).trim(),
    type: 'vless',
    server: u.host,
    port: u.port,
    uuid,
    network: type,
    tls: security === 'tls' || security === 'reality' || security === 'xtls',
  };
  if (flow) cfg.flow = flow;
  if (encryption && encryption.toLowerCase() !== 'none') cfg.encryption = encryption;
  if (sni) cfg.servername = sni;
  if (fp) cfg['client-fingerprint'] = fp;
  if (allowInsecure) cfg['skip-cert-verify'] = true;
  if (alpnRaw) cfg.alpn = alpnRaw.split(',').map((s) => s.trim()).filter(Boolean);
  if (security === 'reality' && pbk) {
    cfg['reality-opts'] = { 'public-key': pbk, 'support-x25519mlkem768': true };
    if (sid) cfg['reality-opts']['short-id'] = String(sid);
    if (!cfg['client-fingerprint']) cfg['client-fingerprint'] = 'chrome';
  }
  applyTransportOpts(cfg, { netType: type, host, path, serviceName, headerType, mode, extra });
  return cfg;
}

function parseVmessUri(line) {
  const rawBody = line.slice('vmess://'.length).trim();
  const decoded = tryDecodeBase64Utf8(rawBody);
  if (decoded && decoded.trim().startsWith('{')) {
    const j = JSON.parse(decoded);
    const server = String(j.add || j.server || '').trim();
    const port = Number(j.port || 0);
    const uuid = String(j.id || '').trim();
    if (!server || !port || !uuid) return null;

    const netType = String(j.net || 'tcp').toLowerCase();
    const tlsOn = j.tls === 'tls' || j.tls === true || j.tls === '1';
    const sni = String(j.sni || (tlsOn && j.host && netType !== 'ws' ? j.host : '') || '').trim();
    const cfg = {
      name: String(j.ps || `${server}:${port}`).trim(),
      type: 'vmess',
      server,
      port,
      uuid,
      alterId: Number(j.aid || 0),
      cipher: String(j.scy || 'auto'),
      udp: true,
      tls: tlsOn,
    };
    if (sni) cfg.servername = sni;
    if (j.fp) cfg['client-fingerprint'] = String(j.fp);
    if (j.alpn) cfg.alpn = String(j.alpn).split(',').map((s) => s.trim()).filter(Boolean);
    if (['1', 'true'].includes(String(j.allowInsecure || '').toLowerCase())) {
      cfg['skip-cert-verify'] = true;
    }
    applyTransportOpts(cfg, {
      netType,
      host: j.host ? String(j.host) : '',
      path: j.path ? String(j.path) : '',
      serviceName: j.path ? String(j.path) : '',
      headerType: j.type ? String(j.type) : '',
    });
    return cfg;
  }

  // Fallback URI-style vmess://uuid@host:port?...#name
  const u = parseAuthorityUri(line);
  const uuid = decodeURIComponentSafe(u.userInfo);
  if (!uuid || !u.host || !u.port) return null;
  const security = (u.params.get('security') || u.params.get('tls') || '').toLowerCase();
  const cfg = {
    name: (u.name || `${u.host}:${u.port}`).trim(),
    type: 'vmess',
    server: u.host,
    port: u.port,
    uuid,
    alterId: Number(u.params.get('alterId') || 0),
    cipher: u.params.get('cipher') || 'auto',
    tls: security === 'tls' || security === '1' || security === 'true',
  };
  if (u.params.get('sni')) cfg.servername = u.params.get('sni');
  if (u.params.get('fp')) cfg['client-fingerprint'] = u.params.get('fp');
  applyTransportOpts(cfg, {
    netType: u.params.get('type') || 'tcp',
    host: u.params.get('host') || '',
    path: u.params.get('path') || '',
    serviceName: u.params.get('serviceName') || '',
  });
  return cfg;
}

function parseTrojanUri(line) {
  const u = parseAuthorityUri(line);
  const password = decodeURIComponentSafe(u.userInfo);
  if (!password || !u.host || !u.port) return null;

  const cfg = {
    name: (u.name || `${u.host}:${u.port}`).trim(),
    type: 'trojan',
    server: u.host,
    port: u.port,
    password,
    udp: true,
  };
  const sni = u.params.get('sni') || u.params.get('peer') || '';
  if (sni) cfg.sni = sni;
  const fp = u.params.get('fp') || '';
  if (fp) cfg['client-fingerprint'] = fp;
  const alpn = u.params.get('alpn') || '';
  if (alpn) cfg.alpn = alpn.split(',').map((s) => s.trim()).filter(Boolean);
  if (['1', 'true'].includes(String(u.params.get('allowInsecure') || u.params.get('insecure') || '').toLowerCase())) {
    cfg['skip-cert-verify'] = true;
  }
  const type = (u.params.get('type') || 'tcp').toLowerCase();
  applyTransportOpts(cfg, {
    netType: type,
    host: u.params.get('host') || '',
    path: u.params.get('path') || '',
    serviceName: u.params.get('serviceName') || '',
  });
  return cfg;
}

function parseSsUri(line) {
  let rest = line.slice('ss://'.length);
  let name = '';
  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) {
    name = decodeURIComponentSafe(rest.slice(hashIdx + 1)).trim();
    rest = rest.slice(0, hashIdx);
  }
  let queryStr = '';
  const qIdx = rest.indexOf('?');
  if (qIdx >= 0) {
    queryStr = rest.slice(qIdx + 1);
    rest = rest.slice(0, qIdx);
  }
  rest = rest.replace(/\/$/, '');

  let cipher = '';
  let password = '';
  let server = '';
  let port = 0;

  const atIdx = rest.lastIndexOf('@');
  if (atIdx >= 0) {
    const userPart = rest.slice(0, atIdx);
    const hp = splitUrlHostPort(rest.slice(atIdx + 1));
    server = hp.host;
    port = hp.port;
    const dec = userPart.includes(':') ? decodeURIComponentSafe(userPart) : (tryDecodeBase64Utf8(userPart) || userPart);
    const colon = dec.indexOf(':');
    if (colon >= 0) {
      cipher = dec.slice(0, colon);
      password = dec.slice(colon + 1);
    }
  } else {
    const dec = tryDecodeBase64Utf8(rest);
    if (dec) {
      const idx = dec.lastIndexOf('@');
      if (idx >= 0) {
        const creds = dec.slice(0, idx);
        const hp = splitUrlHostPort(dec.slice(idx + 1));
        server = hp.host;
        port = hp.port;
        const colon = creds.indexOf(':');
        if (colon >= 0) {
          cipher = creds.slice(0, colon);
          password = creds.slice(colon + 1);
        }
      }
    }
  }

  if (!cipher || !server || !port) return null;
  const cfg = {
    name: name || `${server}:${port}`,
    type: 'ss',
    server,
    port,
    cipher,
    password,
    udp: true,
  };

  if (queryStr) {
    const params = new URLSearchParams(queryStr);
    const pluginRaw = params.get('plugin');
    if (pluginRaw) {
      const segs = pluginRaw.split(';').filter(Boolean);
      const pluginName = segs[0];
      if (pluginName) {
        cfg.plugin = pluginName.includes('obfs') ? 'obfs' : pluginName;
        const opts = {};
        for (const s of segs.slice(1)) {
          const eq = s.indexOf('=');
          if (eq >= 0) {
            const k = s.slice(0, eq).trim();
            const v = s.slice(eq + 1).trim();
            if (k === 'obfs') opts.mode = v;
            else if (k === 'obfs-host') opts.host = v;
            else opts[k] = v;
          }
        }
        if (Object.keys(opts).length) cfg['plugin-opts'] = opts;
      }
    }
  }
  return cfg;
}

function parseHysteria2Uri(line) {
  const u = parseAuthorityUri(line);
  const password = decodeURIComponentSafe(u.userInfo);
  if (!password || !u.host || !u.port) return null;
  const cfg = {
    name: (u.name || `${u.host}:${u.port}`).trim(),
    type: 'hysteria2',
    server: u.host,
    port: u.port,
    password,
  };
  const sni = u.params.get('sni') || u.params.get('peer') || '';
  if (sni) cfg.sni = sni;
  const obfs = u.params.get('obfs') || '';
  if (obfs && obfs !== 'none') cfg.obfs = obfs;
  const obfsPass = u.params.get('obfs-password') || '';
  if (obfsPass) cfg['obfs-password'] = obfsPass;
  if (['1', 'true'].includes(String(u.params.get('insecure') || u.params.get('allowInsecure') || '').toLowerCase())) {
    cfg['skip-cert-verify'] = true;
  }
  const alpn = u.params.get('alpn') || '';
  if (alpn) cfg.alpn = alpn.split(',').map((s) => s.trim()).filter(Boolean);
  return cfg;
}

function parseTuicUri(line) {
  const u = parseAuthorityUri(line);
  const colon = u.userInfo.indexOf(':');
  const uuid = decodeURIComponentSafe(colon >= 0 ? u.userInfo.slice(0, colon) : u.userInfo);
  const password = colon >= 0 ? decodeURIComponentSafe(u.userInfo.slice(colon + 1)) : '';
  if (!uuid || !u.host || !u.port) return null;
  const cfg = {
    name: (u.name || `${u.host}:${u.port}`).trim(),
    type: 'tuic',
    server: u.host,
    port: u.port,
    uuid,
  };
  if (password) cfg.password = password;
  const sni = u.params.get('sni') || '';
  if (sni) cfg.sni = sni;
  const alpn = u.params.get('alpn') || '';
  if (alpn) cfg.alpn = alpn.split(',').map((s) => s.trim()).filter(Boolean);
  const cc = u.params.get('congestion_control') || u.params.get('congestion-controller') || '';
  if (cc) cfg['congestion-controller'] = cc;
  const urm = u.params.get('udp_relay_mode') || u.params.get('udp-relay-mode') || '';
  if (urm) cfg['udp-relay-mode'] = urm;
  if (['1', 'true'].includes(String(u.params.get('allow_insecure') || u.params.get('insecure') || '').toLowerCase())) {
    cfg['skip-cert-verify'] = true;
  }
  return cfg;
}

function parseStandardProxyUri(line) {
  const u = parseAuthorityUri(line);
  if (!u.host || !u.port) return null;
  const type = u.scheme === 'http' || u.scheme === 'https' ? 'http' : 'socks5';
  let username = '';
  let password = '';
  if (u.userInfo) {
    const rawUser = u.userInfo.includes(':') ? u.userInfo : (tryDecodeBase64Utf8(u.userInfo) || u.userInfo);
    const c = rawUser.indexOf(':');
    if (c >= 0) {
      username = decodeURIComponentSafe(rawUser.slice(0, c));
      password = decodeURIComponentSafe(rawUser.slice(c + 1));
    } else {
      username = decodeURIComponentSafe(rawUser);
    }
  }
  const cfg = {
    name: (u.name || `${type.toUpperCase()} ${u.host}:${u.port}`).trim(),
    type,
    server: u.host,
    port: u.port,
    udp: true,
  };
  if (username) cfg.username = username;
  if (password) cfg.password = password;
  if (u.scheme === 'https' || u.params.get('tls') === '1' || u.params.get('tls') === 'true') {
    cfg.tls = true;
  }
  return cfg;
}

function parseSingleUri(line) {
  const lower = line.toLowerCase();
  if (lower.startsWith('vless://')) return parseVlessUri(line);
  if (lower.startsWith('vmess://')) return parseVmessUri(line);
  if (lower.startsWith('trojan://')) return parseTrojanUri(line);
  if (lower.startsWith('ss://')) return parseSsUri(line);
  if (lower.startsWith('hysteria2://') || lower.startsWith('hy2://')) return parseHysteria2Uri(line);
  if (lower.startsWith('tuic://')) return parseTuicUri(line);
  if (/^(socks5|socks5h|socks|http|https):\/\//i.test(line)) return parseStandardProxyUri(line);
  return null;
}

const URI_LINE_RE = /^(vless|vmess|trojan|ss|hysteria2|hy2|tuic|socks5|socks5h|socks|http|https):\/\//i;

export function parseV2RayText(rawText) {
  const raw = String(rawText || '').replace(/^\uFEFF/, '').trim();
  const warnings = [];
  const errors = [];
  if (!raw) return { ok: false, format: 'v2ray', nodes: [], warnings, errors: ['输入为空'] };

  let text = raw;
  const initialLines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hasRawUris = initialLines.some((l) => URI_LINE_RE.test(l));
  if (!hasRawUris) {
    const decoded = tryDecodeBase64Utf8(raw);
    if (decoded && /:\/\/|^proxies\s*:/m.test(decoded)) {
      text = decoded;
    }
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('//'));
  const nodes = [];
  for (const line of lines) {
    if (!URI_LINE_RE.test(line)) {
      warnings.push(`跳过未识别行: ${line.slice(0, 40)}`);
      continue;
    }
    try {
      const cfg = parseSingleUri(line);
      if (!cfg) {
        warnings.push(`节点字段不完整，已跳过: ${line.slice(0, 48)}`);
        continue;
      }
      nodes.push({
        id: makeNodeId(cfg),
        name: cfg.name,
        type: cfg.type,
        server: cfg.server,
        port: cfg.port,
        config: cfg,
        sourceFormat: 'v2ray',
      });
    } catch (e) {
      warnings.push(`解析失败 (${line.slice(0, 24)}): ${e?.message || e}`);
    }
  }

  if (!nodes.length) {
    errors.push('未解析到有效 V2Ray / URI 代理节点');
  }
  return { ok: nodes.length > 0, format: 'v2ray', nodes, warnings, errors };
}

/**
 * Auto-detect & parse Clash YAML/JSON or V2Ray Base64/URI text into normalized nodes.
 */
export function parseProxyText(rawText, { formatHint = 'auto' } = {}) {
  const raw = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!raw) {
    return { ok: false, format: 'unknown', nodes: [], warnings: [], errors: ['输入内容为空'] };
  }

  if (formatHint === 'v2ray') {
    return parseV2RayText(raw);
  }
  if (formatHint === 'clash') {
    return parseClashYamlProxies(raw);
  }

  // Check if base64 payload decodes to Clash YAML or V2Ray URIs
  const looksLikeYaml = /(^|\n)\s*['"]?proxies['"]?\s*:/m.test(raw)
    || /(^|\n)\s*-\s*\{[^}]*type\s*:/m.test(raw)
    || ((raw.startsWith('{') || raw.startsWith('[')) && /"proxies"|"server"/i.test(raw));

  if (looksLikeYaml) {
    const clashRes = parseClashYamlProxies(raw);
    if (clashRes.ok) return clashRes;
    const v2Res = parseV2RayText(raw);
    if (v2Res.ok) return v2Res;
    return clashRes;
  }

  const hasRawUris = raw.split(/\r?\n/).some((l) => URI_LINE_RE.test(l.trim()));
  if (hasRawUris) {
    return parseV2RayText(raw);
  }

  const decoded = tryDecodeBase64Utf8(raw);
  if (decoded) {
    if (/(^|\n)\s*['"]?proxies['"]?\s*:/m.test(decoded)) {
      const clashDecoded = parseClashYamlProxies(decoded);
      if (clashDecoded.ok) return clashDecoded;
    }
    const v2Decoded = parseV2RayText(decoded);
    if (v2Decoded.ok) return v2Decoded;
  }

  const fallbackClash = parseClashYamlProxies(raw);
  if (fallbackClash.ok) return fallbackClash;
  return parseV2RayText(raw);
}

function extractSubscriptionName(headers, url) {
  const title = headers?.['profile-title'];
  if (title) {
    const s = String(title).trim();
    if (s.toLowerCase().startsWith('base64:')) {
      const dec = tryDecodeBase64Utf8(s.slice(7));
      if (dec?.trim()) return dec.trim();
    } else if (s) {
      return s;
    }
  }
  const cd = headers?.['content-disposition'];
  if (cd) {
    const mStar = String(cd).match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
    if (mStar) return decodeURIComponentSafe(mStar[1]).replace(/\.(ya?ml|txt)$/i, '').trim();
    const mPlain = String(cd).match(/filename\s*=\s*"?([^";]+)"?/i);
    if (mPlain) return decodeURIComponentSafe(mPlain[1]).replace(/\.(ya?ml|txt)$/i, '').trim();
  }
  try {
    return new URL(url).hostname;
  } catch {
    return '自定义订阅';
  }
}

/**
 * Fetch and parse a Clash or V2Ray subscription URL.
 * When formatHint is 'auto', requests Clash first and retries with v2rayN UA if empty.
 */
export async function fetchSubscription(url, {
  formatHint = 'auto',
  timeoutMs = 15000,
  proxyUrl = null,
} = {}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(String(url || '').trim());
  } catch {
    return { ok: false, error: '订阅链接格式无效', nodes: [], warnings: [], errors: ['订阅链接格式无效'] };
  }
  if (!/^https?:$/i.test(parsedUrl.protocol)) {
    return { ok: false, error: '仅支持 http:// 或 https:// 订阅链接', nodes: [], warnings: [], errors: ['不支持的协议'] };
  }

  const uaOrder = formatHint === 'v2ray'
    ? [['v2rayN/6.40', 'v2ray']]
    : formatHint === 'clash'
      ? [['clash-verge/v2.0.0', 'clash']]
      : [['clash-verge/v2.0.0', 'auto'], ['v2rayN/6.40', 'v2ray']];

  let lastErr = null;
  let lastWarnings = [];
  for (const [ua, hint] of uaOrder) {
    const res = await fetchTextViaProxy(parsedUrl.toString(), {
      headers: {
        'User-Agent': ua,
        Accept: '*/*',
      },
    }, { timeoutMs, proxyUrl });

    if (!res.ok || !res.text) {
      lastErr = res.error || `HTTP ${res.status || 0}`;
      continue;
    }

    const parsed = parseProxyText(res.text, { formatHint: hint });
    lastWarnings = parsed.warnings || [];
    if (parsed.ok) {
      return {
        ok: true,
        url: parsedUrl.toString(),
        format: parsed.format,
        name: extractSubscriptionName(res.headers, parsedUrl.toString()),
        userInfo: parseSubscriptionUserInfo(res.headers?.['subscription-userinfo']),
        nodes: parsed.nodes,
        warnings: parsed.warnings,
        errors: [],
      };
    }
    lastErr = parsed.errors?.[0] || '未解析到有效节点';
  }

  return {
    ok: false,
    url: parsedUrl.toString(),
    format: formatHint,
    name: parsedUrl.hostname,
    userInfo: null,
    nodes: [],
    warnings: lastWarnings,
    errors: [lastErr || '订阅拉取失败'],
    error: lastErr || '订阅拉取失败',
  };
}
