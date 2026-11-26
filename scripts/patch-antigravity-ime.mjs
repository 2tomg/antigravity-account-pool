#!/usr/bin/env node
/**
 * Reversible in-place ASAR patcher fixing long-prompt Chinese IME input lag in Antigravity:
 *   1. Throttles installWcvThreeLayerHoleReporter's root MutationObserver & skips forced
 *      elementFromPoint layout queries during active Chinese IME composition.
 *   2. Disables synchronous Chromium Hunspell spellchecking and heavy CSS transitions on
 *      prompt <textarea> / [contenteditable] regions while composing.
 *
 * Preserves exact byte size of dist/preload.js and ASAR header JSON so zero ASAR offsets shift,
 * and updates dist/preload.js SHA-256 integrity hashes cleanly.
 */

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, openSync, readFileSync, readSync, writeSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const ASAR_PATH = process.env.ANTIGRAVITY_ASAR_PATH || join(
  process.env.LOCALAPPDATA || '',
  'Programs',
  'antigravity',
  'resources',
  'app.asar'
);
const BACKUP_PATH = `${ASAR_PATH}.bak-before-ime-fix`;

function parseAsarMeta(fd) {
  const pre = Buffer.alloc(16);
  readSync(fd, pre, 0, 16, 0);
  const headerObjLen = pre.readUInt32LE(4);
  const headerStrLen = pre.readUInt32LE(12);
  const headerBuf = Buffer.alloc(headerStrLen);
  readSync(fd, headerBuf, 0, headerStrLen, 16);
  const headerJson = headerBuf.toString('utf8');
  const header = JSON.parse(headerJson);
  const dataBase = 8 + headerObjLen;
  const entry = header?.files?.dist?.files?.['preload.js'];
  if (!entry || typeof entry.size !== 'number' || entry.offset === undefined) {
    throw new Error('dist/preload.js entry not found in app.asar header');
  }
  return {
    headerObjLen,
    headerStrLen,
    headerJson,
    header,
    entry,
    preloadOffset: dataBase + Number(entry.offset),
    preloadSize: entry.size,
  };
}

function buildPatchedPreload(origText, targetByteLen) {
  let code = origText;

  // 1. Replace call site in non-SSH init block (exact byte-preserving slot)
  const callNeedles = [
    '/*susu-ui-hidden*/       ;',
    'installImePerfFix();      ',
  ];
  const callSlot = callNeedles.find((n) => code.includes(n));
  if (!callSlot) {
    throw new Error('Expected call slot inside dist/preload.js not found');
  }
  const callReplacement = 'installImePerfFix();      ';
  if (Buffer.byteLength(callReplacement, 'utf8') !== Buffer.byteLength(callSlot, 'utf8')) {
    throw new Error('Call slot length mismatch');
  }
  code = code.replace(callSlot, callReplacement);

  // 2. Guard + debounce MutationObserver stationary callback in installWcvThreeLayerHoleReporter
  const statOrig = "const onStationary = () => schedule('stationary-overlay');";
  const statV1 = "let _imeT=null;const onStationary=()=>{if(g.__agImeComposing||_imeT)return;_imeT=setTimeout(()=>{_imeT=null;schedule('stationary-overlay');},180);};";
  if (code.includes(statOrig)) {
    code = code.replace(statOrig, statV1);
  } else if (!code.includes('g.__agImeComposing')) {
    throw new Error('onStationary hook point not found in dist/preload.js');
  }

  // 3. Replace SUSU-OVERLAY block with clean installImePerfFix padded to exact targetByteLen
  const startMarker = '/* SUSU-OVERLAY-START */';
  const endMarker = '/* SUSU-OVERLAY-END */';
  const sIdx = code.indexOf(startMarker);
  const eIdx = code.indexOf(endMarker);
  if (sIdx < 0 || eIdx < sIdx) {
    throw new Error('/* SUSU-OVERLAY-START */ .. /* SUSU-OVERLAY-END */ markers not found');
  }

  const head = code.slice(0, sIdx);
  const tail = code.slice(eIdx + endMarker.length);

  const imeFixBody = `${startMarker}
function installImePerfFix() {
    const g = globalThis;
    if (g.__agImePerfInstalled || !g.document) return;
    g.__agImePerfInstalled = true;
    g.__agImeComposing = false;

    const disableSpellcheck = (target) => {
        const el = target?.nodeType === 1 ? target : target?.parentElement;
        if (!el || typeof el.closest !== 'function') return;
        const ed = el.closest('textarea, input, [contenteditable="true"], [contenteditable=""], [role="textbox"]');
        if (!ed) return;
        if (ed.spellcheck !== false) ed.spellcheck = false;
        if (ed.getAttribute('spellcheck') !== 'false') ed.setAttribute('spellcheck', 'false');
        if (ed.getAttribute('autocorrect') !== 'off') ed.setAttribute('autocorrect', 'off');
        if (ed.getAttribute('autocapitalize') !== 'off') ed.setAttribute('autocapitalize', 'off');
    };

    let endTimer = 0;
    const setComposing = (on) => {
        if (endTimer) {
            g.clearTimeout?.(endTimer);
            endTimer = 0;
        }
        if (on) {
            g.__agImeComposing = true;
            g.document.documentElement?.classList?.add('ag-ime-composing');
        } else {
            endTimer = g.setTimeout?.(() => {
                endTimer = 0;
                g.__agImeComposing = false;
                g.document.documentElement?.classList?.remove('ag-ime-composing');
            }, 180) || 0;
        }
    };

    const ensureStyle = () => {
        const doc = g.document;
        if (!doc || doc.getElementById('ag-ime-perf-style')) return;
        const host = doc.head || doc.documentElement;
        if (!host) return;
        const st = doc.createElement('style');
        st.id = 'ag-ime-perf-style';
        st.textContent = 'html.ag-ime-composing [contenteditable],html.ag-ime-composing textarea{transition:none!important;animation:none!important;}';
        host.appendChild(st);
    };

    const opts = { capture: true, passive: true };
    g.document.addEventListener('focusin', (e) => { ensureStyle(); disableSpellcheck(e?.target); }, opts);
    g.document.addEventListener('compositionstart', (e) => { ensureStyle(); disableSpellcheck(e?.target); setComposing(true); }, opts);
    g.document.addEventListener('compositionend', () => setComposing(false), opts);
    g.document.addEventListener('blur', () => { if (g.__agImeComposing) setComposing(false); }, opts);
    if (g.document.readyState !== 'loading') ensureStyle();
    else g.document.addEventListener('DOMContentLoaded', ensureStyle, { once: true });
}
${endMarker}`;

  const rawBytes = Buffer.byteLength(head, 'utf8') + Buffer.byteLength(imeFixBody, 'utf8') + Buffer.byteLength(tail, 'utf8');
  const padNeeded = targetByteLen - rawBytes;
  if (padNeeded < 0) {
    throw new Error(`IME fix body exceeds available slot by ${-padNeeded} bytes`);
  }
  const padComment = padNeeded === 0 ? '' : (padNeeded >= 4 ? `/*${' '.repeat(padNeeded - 4)}*/` : ' '.repeat(padNeeded));
  const finalCode = head + imeFixBody.replace(endMarker, `${padComment}${endMarker}`) + tail;

  if (Buffer.byteLength(finalCode, 'utf8') !== targetByteLen) {
    throw new Error(`Final preload byte size mismatch: ${Buffer.byteLength(finalCode, 'utf8')} !== ${targetByteLen}`);
  }
  // Verify valid JS syntax
  new vm.Script(finalCode, { filename: 'dist/preload.js' });
  return finalCode;
}

function verifyCurrent() {
  if (!existsSync(ASAR_PATH)) throw new Error(`Missing ${ASAR_PATH}`);
  const fd = openSync(ASAR_PATH, 'r');
  try {
    const meta = parseAsarMeta(fd);
    const buf = Buffer.alloc(meta.preloadSize);
    readSync(fd, buf, 0, meta.preloadSize, meta.preloadOffset);
    const actualHash = createHash('sha256').update(buf).digest('hex');
    const text = buf.toString('utf8');
    new vm.Script(text, { filename: 'dist/preload.js' });
    const hashMatch = meta.entry.integrity?.hash === actualHash && meta.entry.integrity?.blocks?.[0] === actualHash;
    const imeFixActive = text.includes('installImePerfFix()') && text.includes('__agImeComposing');
    console.log(JSON.stringify({
      ok: hashMatch && imeFixActive,
      size: meta.preloadSize,
      hashMatch,
      imeFixActive,
      actualHash,
      expectedHash: meta.entry.integrity?.hash,
    }));
    if (!hashMatch) process.exitCode = 2;
  } finally {
    closeSync(fd);
  }
}

function applyPatch() {
  if (!existsSync(ASAR_PATH)) throw new Error(`Missing ${ASAR_PATH}`);
  if (!existsSync(BACKUP_PATH)) {
    copyFileSync(ASAR_PATH, BACKUP_PATH);
    console.log(`Created backup: ${BACKUP_PATH}`);
  }

  let fd = openSync(ASAR_PATH, 'r');
  let meta, origBuf, origHash;
  try {
    meta = parseAsarMeta(fd);
    origBuf = Buffer.alloc(meta.preloadSize);
    readSync(fd, origBuf, 0, meta.preloadSize, meta.preloadOffset);
    origHash = createHash('sha256').update(origBuf).digest('hex');
    if (origHash !== meta.entry.integrity?.hash) {
      throw new Error(`Pre-patch integrity mismatch: ${origHash} !== ${meta.entry.integrity?.hash}`);
    }
  } finally {
    closeSync(fd);
  }

  const origText = origBuf.toString('utf8');
  const nextText = buildPatchedPreload(origText, meta.preloadSize);
  const nextBuf = Buffer.from(nextText, 'utf8');
  const nextHash = createHash('sha256').update(nextBuf).digest('hex');

  const nextHeaderJson = meta.headerJson.split(origHash).join(nextHash);
  if (Buffer.byteLength(nextHeaderJson, 'utf8') !== meta.headerStrLen) {
    throw new Error('Header JSON byte length changed unexpectedly');
  }
  const nextHeaderBuf = Buffer.from(nextHeaderJson, 'utf8');

  const wfd = openSync(ASAR_PATH, 'r+');
  try {
    writeSync(wfd, nextHeaderBuf, 0, nextHeaderBuf.length, 16);
    writeSync(wfd, nextBuf, 0, nextBuf.length, meta.preloadOffset);
  } finally {
    closeSync(wfd);
  }

  console.log(`EXACT_SIZE_OK (${nextBuf.length} bytes)`);
  console.log(`SHA256_OK (${origHash.slice(0, 12)} -> ${nextHash.slice(0, 12)})`);
  console.log('JS_SYNTAX_OK');
  console.log('IME_FIX_ACTIVE');
}

function restoreBackup() {
  if (!existsSync(BACKUP_PATH)) throw new Error(`Backup missing: ${BACKUP_PATH}`);
  copyFileSync(BACKUP_PATH, ASAR_PATH);
  console.log(`Restored ${ASAR_PATH} from ${BACKUP_PATH}`);
}

const cmd = process.argv[2] || '--verify';
if (cmd === '--apply') applyPatch();
else if (cmd === '--restore') restoreBackup();
else verifyCurrent();
