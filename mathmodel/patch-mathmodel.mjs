#!/usr/bin/env node
/**
 * Idempotent ASAR patcher for @mathmodel/desktop.
 *
 * Preserves all unpacked entries and block SHA-256 integrity hashes.
 * Never overwrites existing resources/app.asar.orig.bak.
 *
 *   node mathmodel/patch-mathmodel.mjs --install
 *   node mathmodel/patch-mathmodel.mjs --restore
 *   node mathmodel/patch-mathmodel.mjs --status
 */

import {
  existsSync, readFileSync, writeFileSync, copyFileSync, renameSync,
  openSync, readSync, writeSync, closeSync, statSync, mkdirSync, unlinkSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MARKER_MAIN = '/* ag-pool-mathmodel-v1 */';
const MARKER_HTML = '<!-- ag-pool-mathmodel-v1 -->';
const DEFAULT_GEMINI_CONTEXT_TOKENS = 512000;
const MARKER_GEMINI_CTX_START = '/* ag-pool-gemini-ctx-v1:start */';
const MARKER_GEMINI_CTX_END = '/* ag-pool-gemini-ctx-v1:end */';
const MARKER_GEMINI_CTX_BEGIN = '/* ag-pool-gemini-ctx-v1:begin */';
const MARKER_GEMINI_CTX_BODY = '/* ag-pool-gemini-ctx-v1:body */';
const MARKER_GEMINI_CTX_REND_END = '/* ag-pool-gemini-ctx-v1:end */';
const MARKER_ACP_START = '/* ag-pool-acp-v1:start */';
const MARKER_ACP_END = '/* ag-pool-acp-v1:end */';
const MARKER_BUILTIN_MCP_START = '/* ag-pool-builtin-mcp-v1:start */';
const MARKER_BUILTIN_MCP_END = '/* ag-pool-builtin-mcp-v1:end */';
const MAIN_XM_RE = /(function\s+[A-Za-z_$][\w$]*\(([A-Za-z_$][\w$]*)\)\{)(const\s+[A-Za-z_$][\w$]*=[A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*=\2\[[^\]]+\]\(\/\\\[\\d\+m\\\]\$\/i,''\);)/;
const MAIN_GW_ADAPTER_RE = /(class\s+Gw\{[\s\S]{0,1400}?\[[^\]]+\]\(([A-Za-z_$][\w$]*)\)\{const\s+[A-Za-z_$][\w$]*=[A-Za-z_$][\w$]*;)(return\s+(this\[[^\]]+\])\[[^\]]+\]\(\2\?\.\[[^\]]+\]\?\?[^;]+\);\})/;
const MAIN_SET_BUILTIN_MCP_RE = /(['"]setCodexBuiltinMcp['"]\(([A-Za-z_$][\w$]*)\)\{const\s+[A-Za-z_$][\w$]*=[A-Za-z_$][\w$]*;)([A-Za-z_$][\w$]*\[[^\]]+\]=\2;\})/;
const REND_YT_RE = /(function\s+[A-Za-z_$][\w$]*\(([A-Za-z_$][\w$]*)\)\{)(if\(!\2\)return;const\s+[A-Za-z_$][\w$]*=\2\.split\("\/"\)\.pop\(\)\|\|\2;for\(const\s+[A-Za-z_$][\w$]*\s+of\s+new Set\(\[\2,[A-Za-z_$][\w$]*\(\2\),[A-Za-z_$][\w$]*,[A-Za-z_$][\w$]*\([A-Za-z_$][\w$]*\)\]\)\)\{const\s+([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\([A-Za-z_$][\w$]*\);if\(\4\)return\s+\4\})(\})/;
const BLOCK_SIZE = 4 * 1024 * 1024;

export function defaultMathModelResourcesDir() {
  const localApp = process.env.LOCALAPPDATA || join(process.env.USERPROFILE || '', 'AppData', 'Local');
  return join(localApp, 'Programs', '@mathmodeldesktop', 'resources');
}

function parseAsar(asarPath) {
  const fd = openSync(asarPath, 'r');
  try {
    const hdrBuf = Buffer.alloc(16);
    readSync(fd, hdrBuf, 0, 16, 0);
    const pickleTotal = hdrBuf.readUInt32LE(4);
    const jsonLen = hdrBuf.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonLen);
    readSync(fd, jsonBuf, 0, jsonLen, 16);
    const header = JSON.parse(jsonBuf.toString('utf8'));
    const dataOffset = 8 + pickleTotal;
    const headerSha256 = createHash('sha256').update(jsonBuf).digest('hex');
    return { header, dataOffset, headerSha256, jsonLen };
  } finally {
    closeSync(fd);
  }
}

const EXE_INTEGRITY_PREFIX = '{"file":"resources\\\\app.asar","alg":"SHA256","value":"';

function findExeAsarIntegrityEntry(exePath) {
  if (!existsSync(exePath)) return null;
  const buf = readFileSync(exePath);
  const idx = buf.indexOf(EXE_INTEGRITY_PREFIX, 0, 'latin1');
  if (idx < 0) return null;
  const valOffset = idx + EXE_INTEGRITY_PREFIX.length;
  const hexVal = buf.subarray(valOffset, valOffset + 64).toString('latin1');
  const suffix = buf.subarray(valOffset + 64, valOffset + 66).toString('latin1');
  if (!/^[0-9a-f]{64}$/.test(hexVal) || suffix !== '"}') {
    return null;
  }
  return { offset: valOffset, hash: hexVal };
}

export function syncMathModelExeAsarHash(mathModelDir, newHeaderSha256) {
  if (!/^[0-9a-f]{64}$/.test(String(newHeaderSha256 || ''))) {
    throw new Error(`Invalid header SHA256: ${newHeaderSha256}`);
  }
  const exePath = join(mathModelDir, 'mathmodel.exe');
  const entry = findExeAsarIntegrityEntry(exePath);
  if (!entry) {
    return { ok: true, found: false, updated: false, exePath };
  }
  if (entry.hash === newHeaderSha256) {
    return { ok: true, found: true, updated: false, exePath, hash: entry.hash, offset: entry.offset };
  }
  const exeBak = join(mathModelDir, 'mathmodel.exe.agpool.bak');
  let backupCreated = false;
  if (!existsSync(exeBak)) {
    copyFileSync(exePath, exeBak);
    backupCreated = true;
  }
  const fd = openSync(exePath, 'r+');
  try {
    const patchBuf = Buffer.from(newHeaderSha256, 'ascii');
    writeSync(fd, patchBuf, 0, 64, entry.offset);
  } finally {
    closeSync(fd);
  }
  const verified = findExeAsarIntegrityEntry(exePath);
  if (!verified || verified.hash !== newHeaderSha256) {
    throw new Error('Failed to verify updated ASAR integrity hash inside mathmodel.exe');
  }
  return {
    ok: true,
    found: true,
    updated: true,
    exePath,
    backupCreated,
    offset: entry.offset,
    prevHash: entry.hash,
    nextHash: verified.hash,
  };
}

function readAsarFile(fd, dataOffset, entry) {
  const size = Number(entry.size || 0);
  const offset = Number(entry.offset || 0);
  const buf = Buffer.allocUnsafe(size);
  let pos = 0;
  while (pos < size) {
    const n = readSync(fd, buf, pos, size - pos, dataOffset + offset + pos);
    if (n <= 0) break;
    pos += n;
  }
  return buf;
}

function computeIntegrity(buf) {
  const fullHash = createHash('sha256').update(buf).digest('hex');
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(fullHash);
  } else {
    for (let off = 0; off < buf.length; off += BLOCK_SIZE) {
      const slice = buf.subarray(off, Math.min(buf.length, off + BLOCK_SIZE));
      blocks.push(createHash('sha256').update(slice).digest('hex'));
    }
  }
  return {
    algorithm: 'SHA256',
    hash: fullHash,
    blockSize: BLOCK_SIZE,
    blocks,
  };
}

function ensureDirNode(root, parts) {
  let cur = root;
  for (const part of parts) {
    if (!cur.files) cur.files = {};
    if (!cur.files[part]) cur.files[part] = { files: {} };
    cur = cur.files[part];
  }
  return cur;
}

function deleteEntry(root, relPath) {
  const parts = relPath.split('/').filter(Boolean);
  if (!parts.length) return false;
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur?.files?.[parts[i]];
    if (!cur) return false;
  }
  const leaf = parts[parts.length - 1];
  if (cur?.files && Object.prototype.hasOwnProperty.call(cur.files, leaf)) {
    delete cur.files[leaf];
    return true;
  }
  return false;
}

function getEntry(root, relPath) {
  let cur = root;
  for (const p of relPath.split('/').filter(Boolean)) {
    cur = cur?.files?.[p];
    if (!cur) return null;
  }
  return cur;
}

function setPackedFile(root, relPath, buf) {
  const parts = relPath.split('/').filter(Boolean);
  const name = parts.pop();
  const parent = ensureDirNode(root, parts);
  parent.files[name] = {
    size: buf.length,
    offset: '0',
    integrity: computeIntegrity(buf),
    _buf: buf,
  };
}

function rebuildAsar(asarPath, transformFn) {
  const fd = openSync(asarPath, 'r');
  let newHeader;
  const packedChunks = [];
  let runningOffset = 0;

  try {
    const hdrBuf = Buffer.alloc(16);
    readSync(fd, hdrBuf, 0, 16, 0);
    const pickleTotal = hdrBuf.readUInt32LE(4);
    const jsonLen = hdrBuf.readUInt32LE(12);
    const jsonBuf = Buffer.alloc(jsonLen);
    readSync(fd, jsonBuf, 0, jsonLen, 16);
    const origHeader = JSON.parse(jsonBuf.toString('utf8'));
    const dataOffset = 8 + pickleTotal;

    const getOrigText = (relPath) => {
      const ent = getEntry(origHeader, relPath);
      if (!ent || ent.unpacked) return null;
      return readAsarFile(fd, dataOffset, ent).toString('utf8');
    };

    newHeader = JSON.parse(JSON.stringify(origHeader));
    const result = transformFn(newHeader, { getOrigText });

    function finalizeNode(node) {
      if (node.files) {
        const nextFiles = {};
        for (const k of Object.keys(node.files)) {
          nextFiles[k] = finalizeNode(node.files[k]);
        }
        return { files: nextFiles };
      }
      if (node.unpacked) {
        return {
          size: node.size,
          unpacked: true,
          ...(node.integrity ? { integrity: node.integrity } : {}),
        };
      }
      let buf;
      if (node._buf) {
        buf = node._buf;
      } else {
        buf = readAsarFile(fd, dataOffset, node);
      }
      const entry = {
        size: buf.length,
        offset: String(runningOffset),
        integrity: node.integrity || computeIntegrity(buf),
      };
      if (node._buf) entry.integrity = computeIntegrity(buf);
      packedChunks.push(buf);
      runningOffset += buf.length;
      return entry;
    }

    const cleanHeader = finalizeNode(newHeader);
    const outJsonBuf = Buffer.from(JSON.stringify(cleanHeader), 'utf8');
    const headerSha256 = createHash('sha256').update(outJsonBuf).digest('hex');
    const padLen = (4 - (outJsonBuf.length % 4)) % 4;
    const headerPayloadSize = 4 + outJsonBuf.length + padLen;
    const outPickleTotal = headerPayloadSize + 4;

    const headerPrefix = Buffer.alloc(16);
    headerPrefix.writeUInt32LE(4, 0);
    headerPrefix.writeUInt32LE(outPickleTotal, 4);
    headerPrefix.writeUInt32LE(headerPayloadSize, 8);
    headerPrefix.writeUInt32LE(outJsonBuf.length, 12);

    const tmpPath = `${asarPath}.tmp.${process.pid}`;
    const outBuf = Buffer.concat([
      headerPrefix,
      outJsonBuf,
      Buffer.alloc(padLen, 0),
      ...packedChunks,
    ]);
    writeFileSync(tmpPath, outBuf);

    // Verify tmp ASAR parses and expected entries match hashes before swap
    const check = parseAsar(tmpPath);
    if (!check?.header?.files?.out?.files?.main?.files?.['index.js'] || check.headerSha256 !== headerSha256) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      throw new Error('rebuilt ASAR header verification failed');
    }

    closeSync(fd);
    renameSync(tmpPath, asarPath);
    return { ...result, packedBytes: runningOffset, asarBytes: outBuf.length, headerSha256 };
  } catch (err) {
    try { closeSync(fd); } catch { /* ignore */ }
    throw err;
  }
}

function normalizeGeminiContextTokens(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_GEMINI_CONTEXT_TOKENS;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 100000 || n > 1048576) {
    throw new Error(`Invalid --gemini-context value (expected 100000..1048576): ${value}`);
  }
  return Math.round(n);
}

function stripMainPatch(src) {
  return String(src || '')
    .replace(/\/\* ag-pool-mathmodel-v\d+ \*\/\s*import\s+['"]\.\/account-pool-bootstrap\.mjs['"];?\r?\n?/g, '')
    .replace(/\/\* ag-pool-gemini-ctx-v\d+:start \*\/[\s\S]*?\/\* ag-pool-gemini-ctx-v\d+:end \*\//g, '')
    .replace(/\/\* ag-pool-acp-v\d+:start \*\/[\s\S]*?\/\* ag-pool-acp-v\d+:end \*\//g, '')
    .replace(/\/\* ag-pool-builtin-mcp-v\d+:start \*\/[\s\S]*?\/\* ag-pool-builtin-mcp-v\d+:end \*\//g, '');
}

function patchMainGeminiContext(src) {
  if (!MAIN_XM_RE.test(src)) {
    throw new Error('Failed to locate MathModel main-process xm(model) function for Gemini context hook');
  }
  return src.replace(
    MAIN_XM_RE,
    (_, head, argName, bodyStart) => `${head}${MARKER_GEMINI_CTX_START}const __agCtx=globalThis.__agPoolResolveGeminiContext?.(${argName});if(__agCtx)return __agCtx;${MARKER_GEMINI_CTX_END}${bodyStart}`
  );
}

function patchMainAcpAdapter(src) {
  const matches = [...src.matchAll(new RegExp(MAIN_GW_ADAPTER_RE.source, 'g'))];
  if (matches.length !== 1) {
    throw new Error(`Expected exactly 1 Gw.adapterFor match in MathModel main bundle (found ${matches.length})`);
  }
  return src.replace(
    MAIN_GW_ADAPTER_RE,
    (_, head, argName, returnStmt, registryExpr) => `${head}${MARKER_ACP_START}const __agA=globalThis.__agPoolResolveAdapter?.(${registryExpr},${argName},this);if(__agA)return __agA;${MARKER_ACP_END}${returnStmt}`
  );
}

function patchMainBuiltinMcp(src) {
  const matches = [...src.matchAll(new RegExp(MAIN_SET_BUILTIN_MCP_RE.source, 'g'))];
  if (matches.length !== 1) {
    throw new Error(`Expected exactly 1 setCodexBuiltinMcp match in MathModel main bundle (found ${matches.length})`);
  }
  return src.replace(
    MAIN_SET_BUILTIN_MCP_RE,
    (_, head, argName, tail) => `${head}${MARKER_BUILTIN_MCP_START}globalThis.__agPoolSetBuiltinMcp?.(${argName});${MARKER_BUILTIN_MCP_END}${tail}`
  );
}

function stripRendererPatch(src) {
  return String(src || '').replace(
    /\/\* ag-pool-gemini-ctx-v\d+:begin \*\/[\s\S]*?\/\* ag-pool-gemini-ctx-v\d+:body \*\/([\s\S]*?)\}\)\(\);[\s\S]*?\/\* ag-pool-gemini-ctx-v\d+:end \*\//g,
    (_, origBody) => origBody
  );
}

function patchRendererGeminiContext(src, contextTokens = DEFAULT_GEMINI_CONTEXT_TOKENS) {
  const ctx = normalizeGeminiContextTokens(contextTokens);
  if (!REND_YT_RE.test(src)) return { text: src, patched: false };
  const next = src.replace(
    REND_YT_RE,
    (_, head, argName, origBody, _varMatch, _fnLookup, tailBrace) =>
      `${head}${MARKER_GEMINI_CTX_BEGIN}const __agR=(()=>{${MARKER_GEMINI_CTX_BODY}${origBody}})();if(!${argName})return __agR;const __agB=(String(${argName}).replace(/\\[\\d+m\\]$/i,"").split("/").pop()||"").split(":").pop()||"";if(/^gemini(?:-|$)/i.test(__agB)&&!/(?:^|[-_])(?:embedding|tts)(?:[-_]|$)/i.test(__agB)&&!/\\[1m\\]$/i.test(String(${argName}))){const __agC=${ctx};return __agR?{...__agR,contextWindow:__agC}:{name:String(${argName}),brand:"google",contextWindow:__agC,maxOutput:65536};}return __agR;${MARKER_GEMINI_CTX_REND_END}${tailBrace}`
  );
  return { text: next, patched: true };
}

function listRendererIndexEntries(header) {
  const assets = header?.files?.out?.files?.renderer?.files?.assets?.files || {};
  return Object.keys(assets)
    .filter((name) => /^index-.*\.js$/.test(name))
    .map((name) => `out/renderer/assets/${name}`);
}

function stripHtmlPatch(html) {
  return String(html || '')
    .replace(/\s*<!-- ag-pool-mathmodel-v\d+ -->\s*<script src="\.\/account-pool-inject\.js" defer><\/script>/g, '');
}

export function getMathModelPatchStatus({ resourcesDir = defaultMathModelResourcesDir() } = {}) {
  const asarPath = join(resourcesDir, 'app.asar');
  const origBak = join(resourcesDir, 'app.asar.orig.bak');
  if (!existsSync(asarPath)) {
    return { ok: false, installed: false, error: `app.asar not found: ${asarPath}` };
  }
  const fd = openSync(asarPath, 'r');
  try {
    const { header, dataOffset, headerSha256 } = parseAsar(asarPath);
    const pkgEnt = getEntry(header, 'package.json');
    const pkg = pkgEnt ? JSON.parse(readAsarFile(fd, dataOffset, pkgEnt).toString('utf8')) : {};
    const mainEnt = getEntry(header, 'out/main/index.js');
    const mainTxt = mainEnt ? readAsarFile(fd, dataOffset, mainEnt).toString('utf8') : '';
    const htmlEnt = getEntry(header, 'out/renderer/index.html');
    const htmlTxt = htmlEnt ? readAsarFile(fd, dataOffset, htmlEnt).toString('utf8') : '';
    const hasBootstrap = Boolean(getEntry(header, 'out/main/account-pool-bootstrap.mjs'));
    const hasAgyAcpAdapter = Boolean(getEntry(header, 'out/main/agy-acp-adapter.mjs'));
    const hasInjectJs = Boolean(getEntry(header, 'out/renderer/account-pool-inject.js'));
    const mainHooked = mainTxt.includes(MARKER_MAIN);
    const htmlHooked = htmlTxt.includes(MARKER_HTML);
    const mainGeminiCtxHooked = mainTxt.includes(MARKER_GEMINI_CTX_START) && mainTxt.includes(MARKER_GEMINI_CTX_END);
    const mainAcpHooked = mainTxt.includes(MARKER_ACP_START) && mainTxt.includes(MARKER_ACP_END);
    const mainBuiltinMcpHooked = mainTxt.includes(MARKER_BUILTIN_MCP_START) && mainTxt.includes(MARKER_BUILTIN_MCP_END);

    let rendererGeminiCtxHooked = false;
    let rendererGeminiCtxFile = null;
    for (const rel of listRendererIndexEntries(header)) {
      const ent = getEntry(header, rel);
      if (!ent || ent.unpacked) continue;
      const txt = readAsarFile(fd, dataOffset, ent).toString('utf8');
      if (txt.includes(MARKER_GEMINI_CTX_BEGIN) && txt.includes(MARKER_GEMINI_CTX_REND_END)) {
        rendererGeminiCtxHooked = true;
        rendererGeminiCtxFile = rel;
        break;
      }
    }

    const exeIntegrity = findExeAsarIntegrityEntry(join(dirname(resourcesDir), 'mathmodel.exe'));

    return {
      ok: true,
      installed: true,
      version: pkg.version || null,
      asarPath,
      origBakExists: existsSync(origBak),
      hasBootstrap,
      hasAgyAcpAdapter,
      hasInjectJs,
      mainHooked,
      htmlHooked,
      mainGeminiCtxHooked,
      mainAcpHooked,
      mainBuiltinMcpHooked,
      rendererGeminiCtxHooked,
      rendererGeminiCtxFile,
      patched: hasBootstrap && hasAgyAcpAdapter && hasInjectJs && mainHooked && htmlHooked && mainGeminiCtxHooked && mainAcpHooked && mainBuiltinMcpHooked && rendererGeminiCtxHooked,
      asarHeaderSha256: headerSha256,
      exeHeaderSha256: exeIntegrity?.hash ?? null,
      exeHashMatchesAsar: Boolean(exeIntegrity && exeIntegrity.hash === headerSha256),
    };
  } finally {
    closeSync(fd);
  }
}

export function installMathModelPatch({
  resourcesDir = defaultMathModelResourcesDir(),
  geminiContextTokens = DEFAULT_GEMINI_CONTEXT_TOKENS,
} = {}) {
  const ctxTokens = normalizeGeminiContextTokens(geminiContextTokens);
  const asarPath = join(resourcesDir, 'app.asar');
  const origBak = join(resourcesDir, 'app.asar.orig.bak');
  if (!existsSync(asarPath)) {
    return { ok: false, error: `app.asar not found: ${asarPath}` };
  }
  if (!existsSync(origBak)) {
    copyFileSync(asarPath, origBak);
  }

  const bootstrapBuf = readFileSync(join(__dirname, 'account-pool-bootstrap.mjs'));
  const agyAcpAdapterBuf = readFileSync(join(__dirname, 'agy-acp-adapter.mjs'));
  const injectJsBuf = readFileSync(join(__dirname, 'account-pool-inject.js'));

  const res = rebuildAsar(asarPath, (header, { getOrigText }) => {
    const rawMain = getOrigText('out/main/index.js');
    const rawHtml = getOrigText('out/renderer/index.html');
    if (!rawMain || !rawHtml) {
      throw new Error('MathModel out/main/index.js or out/renderer/index.html missing inside app.asar');
    }

    const cleanMain = stripMainPatch(rawMain);
    const nextMain = patchMainBuiltinMcp(patchMainAcpAdapter(patchMainGeminiContext(`${MARKER_MAIN} import './account-pool-bootstrap.mjs';\n${cleanMain}`)));

    const cleanHtml = stripHtmlPatch(rawHtml);
    const tag = `  ${MARKER_HTML}<script src="./account-pool-inject.js" defer></script>\n`;
    let nextHtml;
    if (cleanHtml.includes('</head>')) {
      nextHtml = cleanHtml.replace('</head>', `${tag}</head>`);
    } else {
      nextHtml = `${cleanHtml}\n${tag}`;
    }

    let rendererChunkPatched = null;
    for (const rel of listRendererIndexEntries(header)) {
      const rawRend = getOrigText(rel);
      if (!rawRend) continue;
      const cleanRend = stripRendererPatch(rawRend);
      const patchedRend = patchRendererGeminiContext(cleanRend, ctxTokens);
      if (patchedRend.patched) {
        setPackedFile(header, rel, Buffer.from(patchedRend.text, 'utf8'));
        rendererChunkPatched = rel;
        break;
      }
    }
    if (!rendererChunkPatched) {
      throw new Error('Failed to locate MathModel renderer YT(model) lookup function for Gemini context hook');
    }

    setPackedFile(header, 'out/main/account-pool-bootstrap.mjs', bootstrapBuf);
    setPackedFile(header, 'out/main/agy-acp-adapter.mjs', agyAcpAdapterBuf);
    setPackedFile(header, 'out/renderer/account-pool-inject.js', injectJsBuf);
    setPackedFile(header, 'out/main/index.js', Buffer.from(nextMain, 'utf8'));
    setPackedFile(header, 'out/renderer/index.html', Buffer.from(nextHtml, 'utf8'));

    return { ok: true, patched: true, geminiContextTokens: ctxTokens, rendererChunkPatched };
  });

  const exeSync = syncMathModelExeAsarHash(dirname(resourcesDir), res.headerSha256);
  const status = getMathModelPatchStatus({ resourcesDir });
  return { ...res, exeSync, status };
}

export function restoreMathModelPatch({ resourcesDir = defaultMathModelResourcesDir() } = {}) {
  const asarPath = join(resourcesDir, 'app.asar');
  if (!existsSync(asarPath)) {
    return { ok: false, error: `app.asar not found: ${asarPath}` };
  }

  const res = rebuildAsar(asarPath, (header, { getOrigText }) => {
    const rawMain = getOrigText('out/main/index.js');
    const rawHtml = getOrigText('out/renderer/index.html');
    if (rawMain) {
      const nextMain = stripMainPatch(rawMain);
      setPackedFile(header, 'out/main/index.js', Buffer.from(nextMain, 'utf8'));
    }
    if (rawHtml) {
      const nextHtml = stripHtmlPatch(rawHtml);
      setPackedFile(header, 'out/renderer/index.html', Buffer.from(nextHtml, 'utf8'));
    }
    for (const rel of listRendererIndexEntries(header)) {
      const rawRend = getOrigText(rel);
      if (!rawRend) continue;
      if (rawRend.includes(MARKER_GEMINI_CTX_BEGIN) || rawRend.includes(MARKER_GEMINI_CTX_REND_END)) {
        const nextRend = stripRendererPatch(rawRend);
        setPackedFile(header, rel, Buffer.from(nextRend, 'utf8'));
      }
    }
    deleteEntry(header, 'out/main/account-pool-bootstrap.mjs');
    deleteEntry(header, 'out/main/agy-acp-adapter.mjs');
    deleteEntry(header, 'out/renderer/account-pool-inject.js');
    return { ok: true, restored: true };
  });

  const exeSync = syncMathModelExeAsarHash(dirname(resourcesDir), res.headerSha256);
  const status = getMathModelPatchStatus({ resourcesDir });
  return { ...res, exeSync, status };
}

const isEntrypoint = process.argv[1] && /patch-mathmodel\.mjs$/.test(process.argv[1]);
if (isEntrypoint) {
  const args = process.argv.slice(2);
  const idx = args.indexOf('--resources');
  const resourcesDir = idx >= 0 && args[idx + 1] ? args[idx + 1] : defaultMathModelResourcesDir();
  const ctxIdx = args.indexOf('--gemini-context');
  const geminiContextTokens = ctxIdx >= 0 && args[ctxIdx + 1]
    ? normalizeGeminiContextTokens(args[ctxIdx + 1])
    : DEFAULT_GEMINI_CONTEXT_TOKENS;

  let out;
  if (args.includes('--restore')) {
    out = restoreMathModelPatch({ resourcesDir });
  } else if (args.includes('--status')) {
    out = getMathModelPatchStatus({ resourcesDir });
  } else {
    out = installMathModelPatch({ resourcesDir, geminiContextTokens });
  }
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
}
