/**
 * Antigravity Account Pool — Liquid Glass UI controller.
 *
 * Features:
 *   - Request generation fencing & sinceRev conditional polling
 *   - Optimistic UI updates with rollback (hot switch, pin, enable/disable, delete + undo)
 *   - Keyed DOM reconciliation & custom Liquid Glass dropdowns (GlassSelect)
 *   - Progressive async refresh & built-in per-account/global proxy management
 */

const TOKEN = new URLSearchParams(location.search).get('token') || '';
let loadedUiVersion = null;
const CURRENT_CONV_ID = window.sidecar?.conversationId
  || new URLSearchParams(location.search).get('conversationId')
  || null;
const REDUCED_MOTION = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
const el = (id) => document.getElementById(id);
const setBtnLabel = (btn, text) => {
  if (!btn) return;
  const span = btn.querySelector('.specular-button__label');
  if (span) {
    for (const node of Array.from(span.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE) {
        node.textContent = text;
        return;
      }
    }
    span.appendChild(document.createTextNode(text));
  } else {
    btn.textContent = text;
  }
};

const dom = {
  envBadge: el('env-badge'),
  poolSummary: el('pool-summary'),
  diagBtn: el('diag-btn'),
  refresh: el('refresh'),
  refreshProgress: el('refresh-progress'),
  activeCard: el('active-card'),
  activeEmail: el('active-email'),
  activePlan: el('active-plan'),
  activeCap: el('active-cap'),
  activeSub: el('active-sub'),
  activeGaugeArc: el('active-gauge-arc'),
  activeHead: el('active-head'),
  modeBadge: el('mode-badge'),
  modeText: el('mode-text'),
  relayStats: el('relay-stats'),
  autoSwitch: el('auto-switch'),
  multiConv: el('multi-conv'),
  threshold: el('threshold'),
  thresholdOut: el('threshold-out'),
  pollSec: el('poll-sec'),
  cooldownSec: el('cooldown-sec'),
  saveAdvSettings: el('save-adv-settings'),
  autopatchBanner: el('autopatch-banner'),
  autopatchBannerText: el('autopatch-banner-text'),
  autopatchApplyBtn: el('autopatch-apply-btn'),
  autoPatchToggle: el('auto-patch-toggle'),
  autopatchStatusText: el('autopatch-status-text'),
  autopatchCheckBtn: el('autopatch-check-btn'),
  autopatchRestoreBtn: el('autopatch-restore-btn'),
  geminiApiKey: el('gemini-api-key'),
  saveGeminiKey: el('save-gemini-key'),
  clearGeminiKey: el('clear-gemini-key'),
  geminiKeyStatus: el('gemini-key-status'),
  convCard: el('conv-card'),
  convToggle: el('conv-toggle'),
  convBadge: el('conv-badge'),
  convBodyWrap: el('conv-body-wrap'),
  convCurrentBar: el('conv-current-bar'),
  convList: el('conv-list'),
  proxyToggle: el('proxy-toggle'),
  proxyBadge: el('proxy-badge'),
  proxyBodyWrap: el('proxy-body-wrap'),
  proxyCoreDot: el('proxy-core-dot'),
  proxyCoreText: el('proxy-core-text'),
  proxyCoreInstall: el('proxy-core-install'),
  proxyCoreRestart: el('proxy-core-restart'),
  proxyTestAll: el('proxy-test-all'),
  proxyGlobalSelect: el('proxy-global-select'),
  proxyAppSelect: el('proxy-app-select'),
  proxyAppStatus: el('proxy-app-status'),
  proxySubUrl: el('proxy-sub-url'),
  proxyImportFormat: el('proxy-import-format'),
  proxyImportUrlBtn: el('proxy-import-url-btn'),
  proxyRawInput: el('proxy-raw-input'),
  proxyImportTextBtn: el('proxy-import-text-btn'),
  proxyMsg: el('proxy-msg'),
  proxySubList: el('proxy-sub-list'),
  proxyNodeList: el('proxy-node-list'),
  filterBar: el('filter-bar'),
  filterIndicator: el('filter-indicator'),
  tokenRangeBar: el('token-range-bar'),
  tokenRangeToggle: el('token-range-toggle'),
  tokenRangeExpandHint: el('token-range-expand-hint'),
  tokenRangeTotal: el('token-range-total'),
  tokenSpeedPill: el('token-speed-pill'),
  tokenSpeedText: el('token-speed-text'),
  tokenRangeMeta: el('token-range-meta'),
  tokenRangeSub: el('token-range-sub'),
  tokenRangeDetailWrap: el('token-range-detail-wrap'),
  tokenRangeDetailTitle: el('token-range-detail-title'),
  tokenRangeReset: el('token-range-reset'),
  tokenRangeModels: el('token-range-models'),
  sortBtn: el('sort-btn'),
  sortLabel: el('sort-label'),
  searchWrap: el('search-wrap'),
  searchInput: el('search-input'),
  accounts: el('accounts'),
  addBtn: el('add'),
  addPanel: el('add-panel'),
  addClose: el('add-close'),
  oauthStart: el('oauth-start'),
  oauthProgress: el('oauth-progress'),
  oauthStatus: el('oauth-status'),
  oauthAccount: el('oauth-account'),
  oauthCopy: el('oauth-copy'),
  oauthReopen: el('oauth-reopen'),
  oauthCancel: el('oauth-cancel'),
  tokenInput: el('token-input'),
  addSubmit: el('add-submit'),
  addMsg: el('add-msg'),
  logToggle: el('log-toggle'),
  logBodyWrap: el('log-body-wrap'),
  logList: el('log-list'),
  diagOverlay: el('diag-overlay'),
  diagClose: el('diag-close'),
  diagBody: el('diag-body'),
  diagResetTokens: el('diag-reset-tokens'),
  diagExport: el('diag-export'),
  toast: el('toast'),
  toastText: el('toast-text'),
  toastAction: el('toast-action'),
  gselectMenu: el('gselect-menu'),
};

let lastState = null;
let lastRev = 0;
let pollTimer = null;
let fastPollTimer = null;
let reqGen = 0;

// UI view state
let activeFilter = 'all'; // all | ready | pro | issue
const TOKEN_RANGE_LABELS = {
  '5h': '5h',
  '7d': '一周',
  '30d': '一月',
  all: '永久',
};
let activeTokenRange = 'all';
let lastServerTokenRange = null;
let tokenCardExpanded = false;
try {
  const savedRange = localStorage.getItem('ag_pool_token_range');
  if (savedRange && savedRange in TOKEN_RANGE_LABELS) {
    activeTokenRange = savedRange;
  }
} catch { /* ignore */ }

function getPoolTokenUsage(state, range = activeTokenRange) {
  return state?.tokenUsageByRange?.[range] || state?.tokenUsage || null;
}

function getAccountTokenUsage(a, range = activeTokenRange) {
  return a?.tokenUsageByRange?.[range] || a?.tokenUsage || { totalTokens: 0, requests: 0, models: [] };
}

const SORT_MODES = [
  { id: 'default', label: '默认' },
  { id: 'headroom', label: '额度' },
  { id: 'tokens', label: 'Token' },
  { id: 'recent', label: '最近' },
];
let sortIdx = 0;
let searchQuery = '';
const expandedIds = new Set();
const exitingDeleteIds = new Set();
const refreshingIds = new Set();

const chevronDownSvg = '<svg class="gselect-chev" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M2.6 4.4 6 7.8l3.4-3.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const checkSvg = '<svg class="gselect-opt-check" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><path d="M2.3 6.2 4.8 8.7 9.7 3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function renderGlassSelectTriggerHtml({ cls = '', attrs = '', label = '', value = '', title = '' }) {
  return `<button class="gselect-trigger ${cls}" type="button" role="combobox" aria-haspopup="listbox" aria-expanded="false" data-value="${esc(value)}" ${title ? `title="${esc(title)}"` : ''} ${attrs}><span class="gselect-label">${esc(label)}</span>${chevronDownSvg}</button>`;
}

function setGlassSelectTrigger(trigger, label, value) {
  if (!trigger) return;
  trigger.dataset.value = value ?? '';
  const lbl = trigger.querySelector('.gselect-label');
  if (lbl) lbl.textContent = label ?? '';
}

let activeSelect = null; // { trigger, options, value, focusIdx, onSelect }

function closeGlassSelect({ restoreFocus = false } = {}) {
  const cur = activeSelect;
  if (!cur) return;
  activeSelect = null;
  cur.trigger?.setAttribute('aria-expanded', 'false');
  dom.gselectMenu?.classList.add('hidden');
  dom.gselectMenu?.classList.remove('is-up');
  if (dom.gselectMenu) dom.gselectMenu.innerHTML = '';
  if (restoreFocus) cur.trigger?.focus?.();
}

function positionGlassMenu(trigger) {
  const menu = dom.gselectMenu;
  if (!menu || !trigger) return;
  const r = trigger.getBoundingClientRect();
  const vw = window.innerWidth || 420;
  const vh = window.innerHeight || 680;
  const minW = Math.max(r.width, 168);
  const maxW = Math.max(168, vw - 16);
  const w = Math.min(maxW, Math.max(minW, r.width));
  menu.style.minWidth = `${Math.round(w)}px`;
  menu.style.maxWidth = `${Math.round(maxW)}px`;

  const estH = Math.min(240, menu.scrollHeight || 180);
  const spaceBelow = vh - r.bottom - 8;
  const spaceAbove = r.top - 8;
  const openUp = spaceBelow < estH && spaceAbove > spaceBelow;
  menu.classList.toggle('is-up', openUp);

  const availH = Math.max(96, Math.min(240, openUp ? spaceAbove : spaceBelow));
  menu.style.maxHeight = `${Math.round(availH)}px`;

  const renderedW = Math.min(maxW, Math.max(w, menu.offsetWidth || w));
  const left = Math.max(8, Math.min(r.left, vw - renderedW - 8));
  menu.style.left = `${Math.round(left)}px`;

  if (openUp) {
    const actualH = Math.min(availH, menu.scrollHeight || availH);
    menu.style.top = `${Math.round(Math.max(8, r.top - actualH - 4))}px`;
  } else {
    menu.style.top = `${Math.round(r.bottom + 4)}px`;
  }
}

function renderGlassMenuOptions() {
  const menu = dom.gselectMenu;
  if (!menu || !activeSelect) return;
  const { options, value, focusIdx } = activeSelect;
  menu.innerHTML = options.map((opt, idx) => {
    const sel = String(opt.value) === String(value);
    const foc = idx === focusIdx;
    return `<button type="button" role="option" aria-selected="${sel}" class="gselect-opt ${sel ? 'is-selected' : ''} ${foc ? 'is-focused' : ''}" data-opt-idx="${idx}">${
      opt.badge ? `<span class="gselect-opt-badge">${esc(opt.badge)}</span>` : ''
    }<span class="gselect-opt-label">${esc(opt.label)}</span>${
      opt.meta ? `<span class="gselect-opt-meta">${esc(opt.meta)}</span>` : ''
    }${sel ? checkSvg : ''}</button>`;
  }).join('');
}

function openGlassSelect(trigger, { options, value, onSelect }) {
  if (!trigger || !dom.gselectMenu || trigger.disabled) return;
  if (activeSelect?.trigger === trigger) {
    closeGlassSelect({ restoreFocus: true });
    return;
  }
  closeGlassSelect();
  const selIdx = Math.max(0, options.findIndex((o) => String(o.value) === String(value)));
  activeSelect = { trigger, options, value, focusIdx: selIdx, onSelect };
  trigger.setAttribute('aria-expanded', 'true');
  renderGlassMenuOptions();
  dom.gselectMenu.classList.remove('hidden');
  positionGlassMenu(trigger);
  dom.gselectMenu.querySelector('.gselect-opt.is-selected')?.scrollIntoView({ block: 'nearest' });
}

dom.gselectMenu?.addEventListener('click', (ev) => {
  const optBtn = ev.target.closest('button[data-opt-idx]');
  if (!optBtn || !activeSelect) return;
  const idx = Number(optBtn.dataset.optIdx);
  const opt = activeSelect.options[idx];
  const { trigger, onSelect } = activeSelect;
  closeGlassSelect({ restoreFocus: true });
  if (opt && onSelect) onSelect(opt, trigger);
});

document.addEventListener('pointerdown', (ev) => {
  if (!activeSelect) return;
  if (dom.gselectMenu?.contains(ev.target) || activeSelect.trigger?.contains?.(ev.target)) return;
  closeGlassSelect();
}, { capture: true, passive: true });

window.addEventListener('resize', () => closeGlassSelect(), { passive: true });
window.addEventListener('scroll', (ev) => {
  if (!activeSelect) return;
  if (dom.gselectMenu && (ev.target === dom.gselectMenu || dom.gselectMenu.contains(ev.target))) return;
  closeGlassSelect();
}, { capture: true, passive: true });

document.addEventListener('keydown', (ev) => {
  if (!activeSelect) return;
  const { options } = activeSelect;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    closeGlassSelect({ restoreFocus: true });
  } else if (ev.key === 'ArrowDown') {
    ev.preventDefault();
    activeSelect.focusIdx = (activeSelect.focusIdx + 1) % Math.max(1, options.length);
    renderGlassMenuOptions();
    dom.gselectMenu?.querySelector('.gselect-opt.is-focused')?.scrollIntoView({ block: 'nearest' });
  } else if (ev.key === 'ArrowUp') {
    ev.preventDefault();
    activeSelect.focusIdx = (activeSelect.focusIdx - 1 + Math.max(1, options.length)) % Math.max(1, options.length);
    renderGlassMenuOptions();
    dom.gselectMenu?.querySelector('.gselect-opt.is-focused')?.scrollIntoView({ block: 'nearest' });
  } else if (ev.key === 'Enter' || ev.key === ' ') {
    ev.preventDefault();
    const opt = options[activeSelect.focusIdx];
    const { trigger, onSelect } = activeSelect;
    closeGlassSelect({ restoreFocus: true });
    if (opt && onSelect) onSelect(opt, trigger);
  }
});

// ------------------------------------------------------------------ helpers

async function api(path, body) {
  const opts = { method: body !== undefined ? 'POST' : 'GET', headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
    if (TOKEN) opts.headers['x-sidecar-token'] = TOKEN;
  }
  const res = await fetch(path, opts);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error: text.slice(0, 300) };
  }
}

function hideToast() {
  if (dom.toast.classList.contains('hidden')) return;
  if (REDUCED_MOTION) {
    dom.toast.classList.add('hidden');
    return;
  }
  dom.toast.classList.add('is-leaving');
  clearTimeout(toast._leaveT);
  toast._leaveT = setTimeout(() => {
    dom.toast.classList.add('hidden');
    dom.toast.classList.remove('is-leaving');
  }, 170);
}

function toast(msg, kind = 'info', ms = 3600, action = null) {
  clearTimeout(toast._t);
  clearTimeout(toast._leaveT);
  dom.toastText.textContent = msg;
  dom.toast.className = `toast glass-surface ${kind}`;
  if (action && action.label && typeof action.onClick === 'function') {
    dom.toastAction.textContent = action.label;
    dom.toastAction.classList.remove('hidden');
    dom.toastAction.onclick = () => {
      hideToast();
      action.onClick();
    };
  } else {
    dom.toastAction.classList.add('hidden');
    dom.toastAction.onclick = null;
  }
  toast._t = setTimeout(hideToast, ms);
}

function openPanel(panelEl) {
  if (!panelEl) return;
  clearTimeout(panelEl._closeT);
  panelEl.classList.remove('is-closing', 'hidden');
  if (!REDUCED_MOTION) {
    panelEl.classList.remove('is-opening');
    void panelEl.offsetWidth;
    panelEl.classList.add('is-opening');
  }
}

function closePanel(panelEl, immediate = false) {
  if (!panelEl || panelEl.classList.contains('hidden')) return;
  clearTimeout(panelEl._closeT);
  if (immediate || REDUCED_MOTION) {
    panelEl.classList.remove('is-opening', 'is-closing');
    panelEl.classList.add('hidden');
    return;
  }
  panelEl.classList.remove('is-opening');
  panelEl.classList.add('is-closing');
  panelEl._closeT = setTimeout(() => {
    panelEl.classList.add('hidden');
    panelEl.classList.remove('is-closing');
  }, 170);
}

function moveFilterIndicator() {
  const ind = dom.filterIndicator;
  const activeChip = dom.filterBar?.querySelector('.chip.is-active');
  if (!ind || !activeChip) return;
  ind.style.width = `${activeChip.offsetWidth}px`;
  ind.style.height = `${activeChip.offsetHeight}px`;
  ind.style.transform = `translate3d(${activeChip.offsetLeft}px, ${activeChip.offsetTop}px, 0)`;
  ind.style.opacity = '1';
}

function pulseActiveSwitch(targetId = null) {
  if (REDUCED_MOTION) return;
  dom.activeCard.classList.remove('is-switching');
  void dom.activeCard.offsetWidth;
  dom.activeCard.classList.add('is-switching');
  clearTimeout(pulseActiveSwitch._t);
  pulseActiveSwitch._t = setTimeout(() => dom.activeCard.classList.remove('is-switching'), 520);

  if (targetId) {
    const card = dom.accounts.querySelector(`.acct[data-id="${CSS.escape(targetId)}"]`);
    if (card) {
      card.classList.remove('is-just-activated');
      void card.offsetWidth;
      card.classList.add('is-just-activated');
      setTimeout(() => card.classList.remove('is-just-activated'), 560);
    }
  }
}

const fmtPct = (v) => (v === null || v === undefined ? '—' : `${v}%`);

function fmtAgo(iso) {
  if (!iso) return '—';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}秒前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}分钟前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}小时前`;
  return `${Math.floor(h / 24)}天前`;
}

function fmtReset(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return '已重置';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return h > 0 ? `${d}天${h}时` : `${d}天`;
  if (h > 0) return m > 0 ? `${h}时${m}分` : `${h}小时`;
  return `${Math.max(1, m)}分钟`;
}

function sourceLabel(src) {
  if (!src) return '';
  const map = {
    oauth: 'OAuth',
    sub2api: 'Sub2api',
    'antigravity-tools': 'Tools',
    'antigravity-live': '本机凭据',
    manual: '手动',
  };
  return map[src] || src;
}

function fmtMinutes(m) {
  if (m === null || m === undefined) return '—';
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h >= 24) return `${Math.floor(h / 24)} 天`;
  return r ? `${h} 小时 ${r} 分` : `${h} 小时`;
}

function fmtTokens(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0';
  if (v < 1000) return String(Math.round(v));
  if (v < 1e6) return `${(v / 1000).toFixed(v >= 100000 ? 0 : 1).replace(/\.0$/, '')}K`;
  if (v < 1e9) return `${(v / 1e6).toFixed(v >= 1e8 ? 1 : 2).replace(/\.?0+$/, '')}M`;
  return `${(v / 1e9).toFixed(2).replace(/\.?0+$/, '')}B`;
}

function fmtSpeed(v) {
  const n = Number(v || 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1000) return `${(n / 1000).toFixed(2)}K`;
  if (n >= 100) return String(Math.round(n));
  return n.toFixed(1);
}

function fmtTokensExact(n) {
  const v = Number(n || 0);
  return Number.isFinite(v) ? Math.max(0, Math.round(v)).toLocaleString('en-US') : '0';
}

function tokenBreakdownTitle(u) {
  if (!u || !u.totalTokens) return '暂无 Token 记录';
  const parts = [
    `总计 ${fmtTokensExact(u.totalTokens)}`,
    `输入 ${fmtTokensExact(u.inputTokens)}`,
    `输出 ${fmtTokensExact(u.outputTokens)}`,
  ];
  if (u.thoughtTokens) parts.push(`思考 ${fmtTokensExact(u.thoughtTokens)}`);
  if (u.cachedTokens) parts.push(`缓存 ${fmtTokensExact(u.cachedTokens)}`);
  parts.push(`${u.requests || 0} 次请求`);
  return parts.join(' · ');
}

function renderModelTokenRowsHtml(models, rangeLabel, emptyMsg) {
  const list = Array.isArray(models) ? models : [];
  if (!list.length) {
    return `<div class="muted token-empty-msg">${esc(emptyMsg)}</div>`;
  }
  const totalPool = list.reduce((sum, m) => sum + Number(m.totalTokens || 0), 0);
  const maxModelTokens = Math.max(1, ...list.map((m) => Number(m.totalTokens || 0)));
  return list.map((m, idx) => {
    const val = Number(m.totalTokens || 0);
    const barPct = Math.max(2, Math.round((val / maxModelTokens) * 100));
    const sharePct = totalPool > 0 ? Math.max(1, Math.round((val / totalPool) * 100)) : 0;
    const subBits = [
      `输入 ${fmtTokens(m.inputTokens)}`,
      `输出 ${fmtTokens(m.outputTokens)}`,
      m.thoughtTokens ? `思考 ${fmtTokens(m.thoughtTokens)}` : null,
      m.cachedTokens ? `缓存 ${fmtTokens(m.cachedTokens)}` : null,
      `${m.requests || 0} 次`,
    ].filter(Boolean).join(' · ');
    return `
      <div
        class="detail-token-row pixel-card"
        data-pixel-card="1"
        data-pc-colors="#e9d5ff,#a78bfa,#38bdf8,#34d399"
        data-pc-light-colors="#7c3aed,#6366f1,#0284c7,#059669"
        data-pc-glow-color="#a855f7"
        data-pc-light-glow-color="#8b5cf6"
        data-pc-shape="square"
        data-pc-origin="center"
        data-pc-gap="5"
        data-pc-pixel-size="2"
        data-pc-speed="35"
        data-pc-reveal="520"
        data-pc-spotlight="0.55"
        data-pc-glow="0.5"
        data-pc-opacity="0.42"
        data-pc-light-opacity="0.28"
        data-pc-fade="0.72"
        data-pc-trigger="hover"
        data-pc-radius="12"
        data-pc-intro-delay="${Math.min(idx * 65, 390)}"
        data-pc-no-focus="true"
      >
        <div class="detail-token-top">
          <span class="detail-token-model" title="${esc(m.model)}">${esc(m.model)}</span>
          <span class="detail-token-right">
            <span class="detail-token-val" title="${esc(`${rangeLabel} · ${tokenBreakdownTitle(m)}`)}">${esc(fmtTokens(val))}</span>
            <span class="detail-token-pct" title="占比">${sharePct}%</span>
          </span>
        </div>
        <div class="detail-token-bar"><i style="width:${barPct}%"></i></div>
        <div class="detail-token-sub" title="${esc(tokenBreakdownTitle(m))}">${esc(subBits)}</div>
      </div>
    `;
  }).join('');
}

function level(pct) {
  if (pct === null || pct === undefined) return 'unknown';
  const thr = Number(lastState?.settings?.thresholdPct ?? 8);
  if (pct <= Math.max(3, thr)) return 'bad';
  if (pct <= 25) return 'warn';
  return 'ok';
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** Deterministic monochrome geometric monogram per email (no emojis or rainbow hues). */
function avatarSvg(email) {
  const clean = String(email || 'ag').trim();
  const initial = (clean[0] || 'A').toUpperCase();
  const svg = `<span aria-hidden="true">${esc(initial)}</span>`;
  return { bg: '', svg };
}

let lastHeadPct = null;
function animateNumber(node, targetNum, suffix = '%') {
  if (REDUCED_MOTION || lastHeadPct === null || lastHeadPct === targetNum) {
    lastHeadPct = targetNum;
    node.textContent = `${targetNum}${suffix}`;
    return;
  }
  const from = lastHeadPct;
  const to = targetNum;
  lastHeadPct = targetNum;
  if (animateNumber._raf) cancelAnimationFrame(animateNumber._raf);
  const start = performance.now();
  const dur = 420;
  function step(now) {
    const t = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - t, 3);
    const cur = Math.round(from + (to - from) * eased);
    node.textContent = `${cur}${suffix}`;
    if (t < 1) animateNumber._raf = requestAnimationFrame(step);
    else animateNumber._raf = 0;
  }
  animateNumber._raf = requestAnimationFrame(step);
}

function tierBadge(tier) {
  if (!tier) return '';
  const t = String(tier).toUpperCase();
  const cls = t.includes('ULTRA') ? 'is-ultra' : (t.includes('FREE') ? 'is-free' : '');
  const label = t.includes('ULTRA') ? 'ULTRA' : (t.includes('PRO') ? 'PRO' : t);
  return `<span class="pill pill-tier ${cls}">${esc(label)}</span>`;
}

// ------------------------------------------------------------------ render

function renderHeader(state) {
  const active = state.active || {};
  const relay = state.relay || {};
  const accounts = state.accounts || [];
  const env = state.env || {};

  if (env.isRemoteSsh) {
    dom.envBadge.textContent = env.hostname ? `SSH · ${env.hostname}` : 'SSH 远程';
    dom.envBadge.classList.remove('hidden');
  } else {
    dom.envBadge.classList.add('hidden');
  }

  const readyCount = accounts.filter((a) => !a.disabled && a.health?.severity <= 1).length;
  dom.poolSummary.textContent = accounts.length
    ? `${readyCount}/${accounts.length} 个账号可用`
    : '暂无账号';

  dom.activeEmail.textContent = active.email || '未登录 / 不在池中';

  const bits = [];
  if (active.source === 'relay') bits.push('中继路由');
  else if (active.source === 'languageServer') bits.push('Antigravity 登录');
  else if (active.source === 'credentialBlob') bits.push('凭据');
  if (!active.inPool && active.email) bits.push('不在池中');
  dom.activeSub.textContent = bits.join(' · ') || '等待状态';

  const acct = accounts.find(
    (a) => a.isActive || (active.email && a.email.toLowerCase() === active.email.toLowerCase())
  );

  const useLiveForActive = active.source !== 'relay'
    && state.live?.email
    && active.email
    && state.live.email.toLowerCase() === active.email.toLowerCase();

  const plan = (useLiveForActive ? state.live?.plan : null) || acct?.tier;
  if (plan) {
    dom.activePlan.textContent = plan;
    dom.activePlan.classList.remove('hidden');
  } else {
    dom.activePlan.classList.add('hidden');
  }

  const cat = acct?.quota?.modelCatalog;
  if (cat) {
    const hasNeon = Boolean(cat.capabilities?.neon);
    dom.activeCap.textContent = hasNeon ? 'Neon 可用' : '仅基础模型';
    dom.activeCap.className = `pill pill-cap ${hasNeon ? '' : 'is-limited'}`;
    dom.activeCap.classList.remove('hidden');
  } else {
    dom.activeCap.classList.add('hidden');
  }

  // Radial gauge
  const live = useLiveForActive ? state.live?.headroom?.headroomPct : null;
  const pct = live !== null && live !== undefined ? live : acct?.quota?.headroomPct;
  const lv = level(pct);
  const circ = 106.81;
  if (pct !== null && pct !== undefined) {
    const clamped = Math.max(0, Math.min(100, Number(pct)));
    dom.activeGaugeArc.style.strokeDashoffset = (circ * (1 - clamped / 100)).toFixed(2);
    dom.activeGaugeArc.setAttribute('class', `gauge-arc ${lv}`);
    animateNumber(dom.activeHead, Number(pct), '%');
    dom.activeHead.className = `active-head ${lv}`;
  } else {
    lastHeadPct = null;
    dom.activeGaugeArc.style.strokeDashoffset = String(circ);
    dom.activeGaugeArc.setAttribute('class', 'gauge-arc unknown');
    dom.activeHead.textContent = '—';
    dom.activeHead.className = 'active-head unknown';
  }

  const dot = dom.activeCard.querySelector('.status-dot');
  dot.classList.toggle('warn', lv === 'warn');
  dot.classList.toggle('bad', lv === 'bad');

  renderMode(relay, getPoolTokenUsage(state));
}

function renderMode(relay, tokenUsage = null) {
  const badgeText = dom.modeBadge.querySelector('span');
  const isCompliant = lastState?.compliance?.mode === 'compliant';
  const apPort = lastState?.appProxy?.port ?? relay?.appProxyPort ?? 24088;

  if (isCompliant) {
    const autoSwTxt = lastState?.settings?.autoSwitch ? ' · 自动切号' : '';
    if (lastState?.compliance?.legacyCloudCodeActive) {
      badgeText.textContent = '合规直通';
      dom.modeBadge.className = 'pill pill-mode-cold';
      dom.modeText.textContent = `纯网络代理 :${apPort}${autoSwTxt} · 检测到旧 CLOUD_CODE_URL，重启后移除`;
    } else if (lastState?.hostApp === 'mathmodel') {
      const agy = lastState?.compliance?.agyCli;
      if (agy?.installed) {
        badgeText.textContent = 'ACP 合规';
        dom.modeBadge.className = 'pill pill-mode-hot';
        dom.modeText.textContent = `Antigravity CLI ${agy.version || ''} · ACP 直连 · 代理 :${apPort}${autoSwTxt}`.replace(/\s+/g, ' ').trim();
      } else {
        badgeText.textContent = '合规网关';
        dom.modeBadge.className = 'pill pill-mode-hot';
        dom.modeText.textContent = lastState?.compliance?.geminiApiKeyConfigured
          ? `官方 Gemini API 桥 :${relay.port || 18090} · AI Studio Key 已就绪`
          : `合规网关 :${relay.port || 18090} · 请安装 agy CLI 或配置 AI Studio Key`;
      }
    } else {
      badgeText.textContent = '合规代理';
      dom.modeBadge.className = 'pill pill-mode-hot';
      dom.modeText.textContent = `纯网络代理 :${apPort}${autoSwTxt} · 未修改客户端运行时`;
    }
  } else if (relay.active) {
    badgeText.textContent = '热切换';
    dom.modeBadge.className = 'pill pill-mode-hot';
    dom.modeText.textContent = relay.port
      ? `中继 :${relay.port} · 切号不断会话`
      : '中继已接入 · 切号不断会话';
  } else if (lastState?.hostApp === 'mathmodel' && relay.listening) {
    badgeText.textContent = 'ACP 热切换';
    dom.modeBadge.className = 'pill pill-mode-hot';
    const agy = lastState?.compliance?.agyCli;
    dom.modeText.textContent = relay.port
      ? `Antigravity CLI ${agy?.version || ''} · 中继 :${relay.port} · 热切换不断会话`.replace(/\s+/g, ' ').trim()
      : 'ACP 中继就绪 · 热切换不断会话';
  } else if (relay.listening) {
    badgeText.textContent = '需重启';
    dom.modeBadge.className = 'pill pill-mode-cold';
    dom.modeText.textContent = lastState?.env?.isRemoteSsh
      ? '中继就绪但未接入，请重连 SSH 或重启远端服务'
      : '中继就绪但未接入，请通过 launch.bat 启动';
  } else {
    badgeText.textContent = '回落模式';
    dom.modeBadge.className = 'pill pill-mode-off';
    dom.modeText.textContent = relay.error
      ? String(relay.error).slice(0, 60)
      : '无中继，切号会重启语言服务';
  }

  const reqs = relay.stats?.requests ?? 0;
  const tokTotal = tokenUsage?.totalTokens ?? 0;
  const rangeLabel = TOKEN_RANGE_LABELS[activeTokenRange] || '永久';
  const statBits = [];
  if (reqs > 0) statBits.push(`已转发 ${reqs}`);
  if (tokTotal > 0) statBits.push(`${rangeLabel} ${fmtTokens(tokTotal)} tok`);
  if (statBits.length) {
    dom.relayStats.textContent = statBits.join(' · ');
    dom.relayStats.title = tokTotal > 0 ? `${rangeLabel} · ${tokenBreakdownTitle(tokenUsage)}` : '';
    dom.relayStats.classList.remove('hidden');
  } else {
    dom.relayStats.title = '';
    dom.relayStats.classList.add('hidden');
  }
}

let latestSpeedSnapshot = null;

function renderTokenSpeed(speed, { fromState = false } = {}) {
  if (!dom.tokenSpeedPill || !dom.tokenSpeedText) return;
  if (fromState && latestSpeedSnapshot) {
    if (!speed) return;
    if ((latestSpeedSnapshot.seq ?? 0) > (speed.seq ?? 0)) return;
    if (latestSpeedSnapshot.live && !speed.live && (latestSpeedSnapshot.seq ?? 0) === (speed.seq ?? 0)) return;
  }
  if (!fromState && speed) {
    latestSpeedSnapshot = speed;
  } else if (speed && !latestSpeedSnapshot) {
    latestSpeedSnapshot = speed;
  }

  const s = speed || latestSpeedSnapshot || null;
  let cls = 'token-speed-pill is-idle';
  let text = '0 tok/s';
  let title = '实时 Token 生成速度（通过中继调用模型时实时显示）';

  if (s?.live) {
    if (s.phase === 'prefill') {
      cls = 'token-speed-pill is-prefill';
      text = '等待首字…';
      const waitSec = s.ttftMs ? ` · 已等待 ${(s.ttftMs / 1000).toFixed(1)}s` : '';
      title = `正在等待模型首字输出${s.model ? ` (${s.model})` : ''}${waitSec}`;
    } else {
      cls = 'token-speed-pill is-live';
      text = `${fmtSpeed(s.tokPerSec || 0)} tok/s`;
      const conc = s.activeStreams > 1 ? ` (${s.activeStreams} 路并发)` : '';
      const ttft = s.ttftMs !== null && s.ttftMs !== undefined ? ` · 首字 ${s.ttftMs}ms` : '';
      title = `实时生成速度${conc}${s.model ? ` · ${s.model}` : ''}${ttft}`;
    }
  } else {
    const last = s?.last || null;
    const lastRate = last?.tokPerSec ?? s?.tokPerSec ?? 0;
    if (last && lastRate > 0) {
      cls = 'token-speed-pill is-recent';
      text = `${fmtSpeed(lastRate)} tok/s`;
      const sec = ((last.durationMs || 0) / 1000).toFixed(1);
      const ttft = last.ttftMs !== null && last.ttftMs !== undefined ? ` · 首字 ${last.ttftMs}ms` : '';
      const decodeInfo = last.decodeTokPerSec && Math.abs(last.decodeTokPerSec - lastRate) >= 15
        ? ` · 输出流 ${fmtSpeed(last.decodeTokPerSec)} tok/s`
        : '';
      const peak = last.peakTokPerSec ? ` · 峰值 ${fmtSpeed(last.peakTokPerSec)} tok/s` : '';
      title = `上次生成 ${fmtSpeed(lastRate)} tok/s（${last.model || s.model || 'unknown'} · ${fmtTokens(last.tokens || 0)} tok / ${sec}s${ttft}${decodeInfo}${peak}）`;
    }
  }

  if (dom.tokenSpeedPill._lastClass !== cls) {
    dom.tokenSpeedPill.className = cls;
    dom.tokenSpeedPill._lastClass = cls;
  }
  if (dom.tokenSpeedText._lastText !== text) {
    dom.tokenSpeedText.textContent = text;
    dom.tokenSpeedText._lastText = text;
  }
  if (dom.tokenSpeedPill._lastTitle !== title) {
    dom.tokenSpeedPill.title = title;
    dom.tokenSpeedPill._lastTitle = title;
  }
}

function renderTokenRangeBar(state) {
  if (!dom.tokenRangeBar) return;
  dom.tokenRangeBar.querySelectorAll('.tr-chip[data-range]').forEach((btn) => {
    const on = btn.dataset.range === activeTokenRange;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', String(on));
  });
  const tu = getPoolTokenUsage(state);
  const allTu = getPoolTokenUsage(state, 'all');
  const total = tu?.totalTokens ?? 0;
  const reqs = tu?.requests ?? 0;
  const modelCnt = tu?.modelCount ?? 0;
  const rangeLabel = TOKEN_RANGE_LABELS[activeTokenRange] || '永久';

  dom.tokenRangeBar.classList.toggle('is-idle', total <= 0);
  dom.tokenRangeBar.classList.toggle('is-expanded', tokenCardExpanded);
  dom.tokenRangeToggle?.setAttribute('aria-expanded', String(tokenCardExpanded));
  dom.tokenRangeDetailWrap?.classList.toggle('is-open', tokenCardExpanded);
  if (dom.tokenRangeExpandHint) {
    dom.tokenRangeExpandHint.textContent = tokenCardExpanded ? '收起' : '明细';
  }

  renderTokenSpeed(state?.tokenSpeed, { fromState: true });

  if (dom.tokenRangeTotal) {
    dom.tokenRangeTotal.textContent = total > 0 ? `${fmtTokens(total)} tok` : '0 tok';
    dom.tokenRangeTotal.title = total > 0
      ? `${rangeLabel} · ${modelCnt} 个模型 · ${reqs} 次 · ${tokenBreakdownTitle(tu)}`
      : `${rangeLabel}暂无记录`;
  }
  if (dom.tokenRangeMeta) {
    dom.tokenRangeMeta.textContent = reqs > 0
      ? `${rangeLabel} · ${reqs} 次 · ${modelCnt} 模型`
      : `${rangeLabel} · 待记录`;
  }
  if (dom.tokenRangeSub) {
    if (total > 0) {
      const parts = [
        `输入 ${fmtTokens(tu.inputTokens)}`,
        `输出 ${fmtTokens(tu.outputTokens)}`,
      ];
      if (tu.thoughtTokens > 0) parts.push(`思考 ${fmtTokens(tu.thoughtTokens)}`);
      if (tu.cachedTokens > 0) parts.push(`缓存 ${fmtTokens(tu.cachedTokens)}`);
      dom.tokenRangeSub.textContent = parts.join(' · ');
    } else {
      dom.tokenRangeSub.textContent = `${rangeLabel}内暂无模型调用记录`;
    }
  }
  if (dom.tokenRangeDetailTitle) {
    dom.tokenRangeDetailTitle.textContent = modelCnt > 0
      ? `各模型用量 · ${rangeLabel} (${modelCnt})`
      : `各模型用量 · ${rangeLabel}`;
  }
  if (dom.tokenRangeReset) {
    const hasLifetime = (allTu?.totalTokens || total || 0) > 0;
    dom.tokenRangeReset.classList.toggle('hidden', !hasLifetime);
  }
  if (dom.tokenRangeModels) {
    const models = Array.isArray(tu?.byModel) ? tu.byModel : [];
    const emptyMsg = (allTu?.totalTokens || 0) > 0 && activeTokenRange !== 'all'
      ? `当前时段（${rangeLabel}）暂无记录，永久累计 ${fmtTokens(allTu.totalTokens)} tok`
      : '暂无模型 Token 记录（通过中继调用模型后自动统计）';
    const nextHtml = renderModelTokenRowsHtml(models, rangeLabel, emptyMsg);
    if (dom.tokenRangeModels._lastHtml !== nextHtml) {
      window.ReactBits?.unmountPixelCards?.(dom.tokenRangeModels);
      dom.tokenRangeModels.innerHTML = nextHtml;
      dom.tokenRangeModels._lastHtml = nextHtml;
    }
    if (tokenCardExpanded) {
      window.ReactBits?.mountPixelCards?.(dom.tokenRangeModels);
    }
  }
}

function renderHealth(h, availability) {
  if (!h) return '';
  const tone = h.severity >= 3 ? 'bad'
    : h.severity === 2 ? 'warn'
    : h.state === 'ready' ? 'ok'
    : h.state === 'disabled' ? 'off'
    : 'dim';
  const title = [h.label, h.detail].filter(Boolean).join(' · ');
  const uptime = availability?.uptimePct;
  const uptimeBit = uptime !== null && uptime !== undefined && availability?.checks >= 3
    ? `<span class="health-uptime" title="最近 ${availability.checks} 次检测可用率">${uptime}%</span>`
    : '';
  return `<span class="health health-${tone}" title="${esc(title)}">${esc(h.label)}${uptimeBit}</span>`;
}

function renderCapabilityBadge(a) {
  const cat = a.quota?.modelCatalog;
  if (!cat) return '';
  if (a.modelLimit) {
    return `<button class="cap-badge is-limited" type="button" data-act="toggle-detail" data-id="${esc(a.id)}" title="${esc(a.modelLimit.message)}">
      <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M6 1.5 11 10H1L6 1.5Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M6 4.8v2.2M6 8.3v.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>
      Pro 受限
    </button>`;
  }
  if (cat.capabilities?.neon) {
    return `<button class="cap-badge" type="button" data-act="toggle-detail" data-id="${esc(a.id)}" title="已开放 Neon / Argon / Carbon 等全部高级模型（点击查看明细）">
      <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M6 1 7.2 4.8 11 6 7.2 7.2 6 11 4.8 7.2 1 6l3.8-1.2L6 1Z" fill="currentColor"/></svg>
      Neon
    </button>`;
  }
  return '';
}

function renderSpark(spark, current, id) {
  if (!Array.isArray(spark) || spark.length < 3) return '';
  const w = 66, h = 16;
  const vals = spark.map((p) => p.v).filter((v) => v !== null && v !== undefined);
  if (vals.length < 3) return '';
  const min = Math.min(...vals), max = Math.max(...vals);
  const span = Math.max(1, max - min);
  const step = w / (vals.length - 1);
  const coords = vals.map((v, i) => {
    const x = Number((i * step).toFixed(1));
    const y = Number((h - ((v - min) / span) * (h - 4) - 2).toFixed(1));
    return [x, y];
  });
  const pts = coords.map(([x, y]) => `${x},${y}`).join(' ');
  const areaPts = `0,${h} ${pts} ${w},${h}`;
  const [lx, ly] = coords[coords.length - 1];
  const gradId = `sp-${String(id).replace(/[^a-z0-9]/gi, '')}`;
  return `<svg class="spark ${level(current)}" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true">
    <defs>
      <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="currentColor" stop-opacity="0.34"/>
        <stop offset="100%" stop-color="currentColor" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <polygon points="${areaPts}" fill="url(#${gradId})"/>
    <polyline points="${pts}" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" stroke-linecap="round"/>
    <circle cx="${lx}" cy="${ly}" r="1.7" fill="currentColor"/>
  </svg>`;
}

function renderModelTokenChips(a) {
  const tu = getAccountTokenUsage(a);
  const models = tu?.models;
  if (!Array.isArray(models) || !models.length) return '';
  const rangeLabel = TOKEN_RANGE_LABELS[activeTokenRange] || '永久';
  const top = models.slice(0, 3);
  const restCount = models.length - top.length;
  const chips = top.map((m) => `
    <button class="model-tok-chip" type="button" data-act="toggle-detail" data-id="${esc(a.id)}" title="${esc(`${rangeLabel} · ${m.model} · ${tokenBreakdownTitle(m)}`)}">
      <span class="model-tok-name">${esc(m.model)}</span>
      <span class="model-tok-num">${esc(fmtTokens(m.totalTokens))}</span>
    </button>
  `).join('');
  const moreChip = restCount > 0
    ? `<button class="model-tok-chip is-more" type="button" data-act="toggle-detail" data-id="${esc(a.id)}" title="展开查看${esc(rangeLabel)}全部 ${models.length} 个模型 Token 明细">+${restCount}</button>`
    : '';
  return `<div class="acct-model-tokens">${chips}${moreChip}</div>`;
}

function renderDetailsHtml(a) {
  const q = a.quota || {};
  const buckets = (q.buckets || []).map((b) => {
    const name = b.bucketId === 'gemini-5h' ? 'Gemini 5h'
      : b.bucketId === 'gemini-weekly' ? 'Gemini 周'
      : b.bucketId === '3p-5h' ? '3P 5h'
      : b.bucketId === '3p-weekly' ? '3P 周'
      : (b.bucketId || b.group || '额度');
    return `<div class="detail-bucket"><span>${esc(name)}</span><b>${fmtPct(b.pct)}</b></div>`;
  }).join('');

  const rangeLabel = TOKEN_RANGE_LABELS[activeTokenRange] || '永久';
  const tu = getAccountTokenUsage(a);
  const allTu = getAccountTokenUsage(a, 'all');
  const tuModels = Array.isArray(tu.models) ? tu.models : [];
  const emptyWindowMsg = (allTu?.totalTokens || 0) > 0 && activeTokenRange !== 'all'
    ? `当前时段（${rangeLabel}）暂无记录，永久累计 ${fmtTokens(allTu.totalTokens)} tok`
    : '暂无模型 Token 记录（通过中继调用模型后自动统计）';

  const tokenRowsHtml = `<div class="detail-token-list">${renderModelTokenRowsHtml(tuModels, rangeLabel, emptyWindowMsg)}</div>`;

  const hasAnyLifetime = (allTu?.totalTokens || tu.totalTokens || 0) > 0;
  const tokenSectionHtml = `
    <div>
      <div class="detail-section-head">
        <div class="detail-section-title">模型 Token 统计 · ${esc(rangeLabel)}</div>
        <div class="detail-section-actions">
          ${tu.totalTokens > 0 ? `<span class="detail-section-meta" title="${esc(tokenBreakdownTitle(tu))}">共 ${esc(fmtTokens(tu.totalTokens))}</span>` : ''}
          ${hasAnyLifetime ? `<button class="mini danger" type="button" data-act="reset-tokens" data-id="${esc(a.id)}">清零</button>` : ''}
        </div>
      </div>
      ${tokenRowsHtml}
    </div>
  `;

  const cat = q.modelCatalog;
  const limitHtml = a.modelLimit
    ? `<div class="detail-limit-box">${esc(a.modelLimit.message)}</div>`
    : (cat ? `<div class="muted">已开放 ${cat.enabledCount ?? 0} 个模型${cat.disabledCount ? `，禁用 ${cat.disabledCount} 个` : ''}</div>` : '');

  return `
    ${buckets ? `<div><div class="detail-section-title">全部分组额度</div><div class="detail-buckets">${buckets}</div></div>` : ''}
    ${tokenSectionHtml}
    ${limitHtml}
    <div class="detail-note-row">
      <input class="note-input" type="text" placeholder="添加备注（如：主力号 / 试用Pro）" value="${esc(a.note || '')}" data-id="${esc(a.id)}" maxlength="40">
      <button class="mini mini-accent" type="button" data-act="save-note" data-id="${esc(a.id)}">保存</button>
    </div>
  `;
}

function buildAccountInnerHtml(a, state) {
  const q = a.quota || {};
  const h = a.health || null;
  const isActive = a.isActive || (state.active?.email && a.email === state.active.email);
  const needsReauth = Boolean(h?.needsReauth);
  const expanded = expandedIds.has(a.id);

  const av = avatarSvg(a.email);

  const bar = (label, pct) => {
    if (pct === null || pct === undefined) return '';
    const lv = level(pct);
    return `<div class="qrow">
      <span class="qlabel">${label}</span>
      <span class="qbar"><i class="${lv}" style="width:${Math.max(2, pct)}%"></i></span>
      <span class="qval">${pct}%</span>
    </div>`;
  };
  const rows = (q.fiveHour === null || q.fiveHour === undefined)
    && (q.weekly === null || q.weekly === undefined)
    && q.headroomPct !== null && q.headroomPct !== undefined
    ? bar('模型额度', q.headroomPct)
    : (bar('5 小时', q.fiveHour) + bar('周额度', q.weekly));

  const gemOrder = { 'gemini-5h': 0, 'gemini-weekly': 1 };
  const gem = (q.buckets || [])
    .filter((b) => (b.bucketId === 'gemini-5h' || b.bucketId === 'gemini-weekly') && b.resetTime)
    .sort((x, y) => (gemOrder[x.bucketId] ?? 9) - (gemOrder[y.bucketId] ?? 9));

  const resetPills = gem.map((b) => {
    const k = b.bucketId === 'gemini-5h' ? '5小时' : '周';
    const v = fmtReset(b.resetTime);
    const exact = new Date(b.resetTime).toLocaleString('zh-CN', { hour12: false });
    return `<span class="reset-pill" title="将于 ${esc(exact)} 重置"><span class="reset-k">${k}</span><b class="reset-v">${esc(v)}</b></span>`;
  }).join('');

  const updatedText = q.fetchedAt ? fmtAgo(q.fetchedAt) : '';
  const updatedExact = q.fetchedAt ? new Date(q.fetchedAt).toLocaleString('zh-CN', { hour12: false }) : '';
  const srcText = sourceLabel(a.source);

  const bindingLabel = q.binding === 'gemini-5h' ? '5 小时'
    : q.binding === 'gemini-weekly' ? '周额度'
    : q.binding === 'model-fallback' ? '模型级' : null;

  const err = q.error && !needsReauth
    ? `<div class="acct-err ${q.network ? 'is-network' : ''}" title="${esc(q.error)}">${
        q.network ? '网络不可达，显示的是上次成功值' : esc(String(q.error).slice(0, 90))
      }</div>`
    : '';

  const headCls = level(q.headroomPct);

  const isIsolate = state.settings?.multiConversationMode !== 'shared';
  const convBindings = state.conversationBindings || {};
  const routedCount = (state.conversations || []).filter((c) => c.activeAccountId === a.id || c.boundAccountId === a.id).length;
  const boundExplicitCount = Object.values(convBindings).filter((id) => id === a.id).length;
  const displayConvCount = Math.max(routedCount, boundExplicitCount);
  const inFlight = state.inFlightByAccount?.[a.id] ?? 0;
  const isBoundToCurrent = Boolean(CURRENT_CONV_ID && convBindings[CURRENT_CONV_ID] === a.id);

  const isCompliant = state?.compliance?.mode === 'compliant';
  const isHotSwitch = !isCompliant && Boolean(state?.relay?.active || (state?.hostApp === 'mathmodel' && state?.relay?.listening));
  const isTosBlocked = Boolean(
    (q.tosStrikes ?? 0) > 0
    || q.forbidden
    || /TOS_VIOLATION|服务条款/i.test(String(a.disabledReason || ''))
  );
  const appealUrl = state?.compliance?.appealUrl || 'https://forms.gle/hGzM9MEUv2azZsrb9';
  const tosAppealRow = isTosBlocked ? `
    <div class="tos-appeal-row">
      <span class="tos-appeal-text">Antigravity 服务受限 · 其余 Google 服务正常</span>
      <a class="mini mini-accent tos-appeal-link" href="${esc(appealUrl)}" target="_blank" rel="noopener noreferrer" title="${esc(appealUrl)}">官方申诉表单</a>
    </div>
  ` : '';

  const proxies = state.proxies || [];
  const globalNode = state.globalProxyId ? proxies.find((p) => p.id === state.globalProxyId) : null;
  const effProxy = a.effectiveProxy || null;
  const proxyBadge = (!isCompliant && effProxy?.direct)
    ? '<span class="pill pill-proxy pill-proxy-direct" title="此账号强制直连，绕过全局代理">直连</span>'
    : ((!isCompliant && effProxy?.name)
      ? `<span class="pill pill-proxy ${effProxy.inherited ? '' : 'pill-proxy-custom'}" title="${effProxy.inherited ? '跟随全局代理' : '独立代理节点'}：${esc(effProxy.name)}">${effProxy.inherited ? '全局 · ' : '独立 · '}${esc(effProxy.name)}</span>`
      : '');
  const curProxyValue = a.proxyMode === 'direct'
    ? 'direct'
    : (a.proxyMode === 'node' && a.proxyId ? `node:${a.proxyId}` : 'inherit');
  const curProxyNode = a.proxyMode === 'node' && a.proxyId ? proxies.find((p) => p.id === a.proxyId) : null;
  const curProxyLabel = curProxyValue === 'direct'
    ? '仅此账号直连'
    : (curProxyNode
      ? `[${String(curProxyNode.type || '').toUpperCase()}] ${curProxyNode.name}`
      : `跟随全局 (${globalNode ? globalNode.name : '直连'})`);
  const proxySelectHtml = (!isCompliant && proxies.length) ? `
    <div class="acct-proxy-row">
      <span class="acct-proxy-label">代理节点</span>
      ${renderGlassSelectTriggerHtml({
        cls: 'acct-proxy-select',
        attrs: `data-acct-proxy="${esc(a.id)}" aria-label="选择此账号代理节点"`,
        label: curProxyLabel,
        value: curProxyValue,
        title: curProxyLabel,
      })}
    </div>
  ` : '';

  const recoveryNote = (a.disabled && a.autoRecoverable && !needsReauth) ? (() => {
    const ms = a.recovery?.nextProbeAt ? (Date.parse(a.recovery.nextProbeAt) - Date.now()) : NaN;
    const msg = Number.isFinite(ms) && ms > 0
      ? `将于 ${fmtReset(a.recovery.nextProbeAt)}后自动尝试恢复`
      : '下轮轮询自动检测恢复（恢复可用后将自动启用）';
    const tip = a.recovery?.lastProbeError ? `上次检测：${a.recovery.lastProbeError}` : '系统将周期性校验上游资格与额度';
    return `<div class="acct-err is-network" title="${esc(tip)}">${esc(msg)}</div>`;
  })() : '';

  const activeTu = getAccountTokenUsage(a);
  const tuTotal = activeTu?.totalTokens ?? 0;
  const tokenBadgeHtml = tuTotal > 0
    ? `<button class="cap-badge token-badge" type="button" data-act="toggle-detail" data-id="${esc(a.id)}" title="${esc(`${TOKEN_RANGE_LABELS[activeTokenRange]} · ${tokenBreakdownTitle(activeTu)}`)}">${esc(fmtTokens(tuTotal))} tok</button>`
    : '';
  const modelTokensStrip = renderModelTokenChips(a);

  return `
    <div class="acct-top">
      <div class="acct-avatar">${av.svg}</div>
      <div class="acct-id-col">
        <span class="acct-email" title="${esc(a.email)}">${esc(a.email)}</span>
        ${a.note ? `<span class="acct-note">${esc(a.note)}</span>` : ''}
      </div>
      <span class="acct-head ${headCls}" title="Gemini 综合剩余（5 小时与周额度取低者）">${needsReauth ? '—' : fmtPct(q.headroomPct)}</span>
    </div>

    <div class="acct-health">
      ${renderHealth(h, a.availability)}
      ${tierBadge(a.tier)}
      ${renderCapabilityBadge(a)}
      ${tokenBadgeHtml}
      ${proxyBadge}
      ${isActive ? '<span class="pill pill-active">当前</span>' : ''}
      ${(displayConvCount > 0 || inFlight > 0) && (isIsolate || boundExplicitCount > 0)
        ? `<span class="pill pill-conv-bound" title="当前路由到此账号的独立对话数">${inFlight > 0 ? '请求中 · ' : ''}${Math.max(1, displayConvCount)} 对话</span>`
        : ''}
    </div>

    <div class="acct-bars">${rows || '<div class="qrow muted">尚无额度数据</div>'}</div>

    ${modelTokensStrip}

    ${recoveryNote}

    ${needsReauth ? `
      <div class="reauth-row">
        <span class="reauth-text">授权已失效，需要重新登录</span>
        <button class="btn-mini-primary" data-act="reauth" data-id="${esc(a.id)}" data-email="${esc(a.email)}">重新授权</button>
      </div>
    ` : ''}

    ${(q.spark?.length >= 3 || bindingLabel || q.prediction) ? `
      <div class="acct-trend">
        ${renderSpark(q.spark, q.headroomPct, a.id)}
        ${bindingLabel ? `<span class="tag">受限：${bindingLabel}</span>` : ''}
        ${q.prediction ? `<span class="pred">约 ${fmtMinutes(q.prediction.minutesLeft)} 后见底</span>` : ''}
      </div>
    ` : ''}

    ${(resetPills || updatedText) ? `
      <div class="acct-meta-strip">
        ${resetPills ? `
          <div class="acct-resets" title="额度重置倒计时">
            <svg class="reset-ico" viewBox="0 0 14 14" width="11" height="11" aria-hidden="true">
              <circle cx="7" cy="7" r="5.3" fill="none" stroke="currentColor" stroke-width="1.3"/>
              <path d="M7 4v3.2l2.1 1.2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            ${resetPills}
          </div>
        ` : '<span></span>'}
        ${updatedText ? `<span class="acct-updated" title="上次刷新：${esc(updatedExact)}">${esc(updatedText)}</span>` : ''}
      </div>
    ` : ''}

    ${proxySelectHtml}
    ${tosAppealRow}

    <div class="acct-foot">
      <span class="acct-source">${esc(srcText)}</span>
      <span class="acct-actions">
        ${!isCompliant && CURRENT_CONV_ID && !needsReauth && !a.disabled ? `<button class="mini ${isBoundToCurrent ? 'is-pinned' : ''}" data-act="bind-current" data-id="${esc(a.id)}" title="${isBoundToCurrent ? '点击解除当前对话绑定' : '仅将当前对话绑定到此账号'}">${isBoundToCurrent ? '已绑本对话' : '本对话'}</button>` : ''}
        ${isActive || needsReauth || a.disabled ? '' : `<button class="mini mini-accent" data-act="switch" data-id="${esc(a.id)}" title="${isHotSwitch ? '热切换至此账号（不中断会话并继承上下文）' : '切换至此账号'}">${isHotSwitch ? '热切换' : '切换'}</button>`}
        <button class="mini mini-ico" data-act="refresh-one" data-id="${esc(a.id)}" title="单独刷新此账号" aria-label="刷新此账号">
          <svg viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
            <path d="M7 2.2a4.8 4.8 0 1 0 4.5 3.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
            <path d="M11.7 1.8v3.6H8.1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <button class="mini mini-ico ${a.pinned ? 'is-pinned' : ''}" data-act="${a.pinned ? 'unpin' : 'pin'}" data-id="${esc(a.id)}" title="${a.pinned ? '取消置顶' : '置顶'}" aria-label="置顶">
          <svg viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
            <path d="M8.8 2.2 11.8 5.2l-1.3.8-.5 2.4-2.5 2.5-1.5-1.5L3 12.2l2.8-3L4.3 7.7l2.5-2.5 2.4-.5.6-2.5Z" fill="${a.pinned ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>
          </svg>
        </button>
        <button class="mini mini-ico" data-act="toggle-detail" data-id="${esc(a.id)}" title="${expanded ? '收起详情' : '详情与备注'}" aria-label="详情">
          <svg viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
            <path d="${expanded ? 'M3.5 8.5 7 5l3.5 3.5' : 'M3.5 5.5 7 9l3.5-3.5'}" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
        <button class="mini" data-act="${a.disabled ? 'enable' : 'disable'}" data-id="${esc(a.id)}">${a.disabled ? '启用' : '停用'}</button>
        <button class="mini danger mini-ico" data-act="delete" data-id="${esc(a.id)}" title="删除账号" aria-label="删除">
          <svg viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
            <path d="M3 4h8M5.5 4V2.6h3V4M4.3 4l.5 7.4h4.4L9.7 4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </span>
    </div>

    <div class="acct-details-wrap collapse-wrap ${expanded ? 'is-open' : ''}" data-detail-for="${esc(a.id)}">
      <div class="collapse-inner">
        <div class="acct-details">${renderDetailsHtml(a)}</div>
      </div>
    </div>
    ${err}
  `;
}

function updateFilterCounts(accounts) {
  const counts = {
    all: accounts.length,
    ready: accounts.filter((a) => !a.disabled && a.health?.severity <= 1).length,
    pro: accounts.filter((a) => Boolean(a.quota?.modelCatalog?.capabilities?.neon)).length,
    issue: accounts.filter((a) => a.disabled || (a.health?.severity ?? 0) >= 2 || Boolean(a.modelLimit)).length,
  };
  dom.filterBar.querySelectorAll('[data-count]').forEach((elCount) => {
    const k = elCount.dataset.count;
    if (k in counts) elCount.textContent = String(counts[k]);
  });
  requestAnimationFrame(() => moveFilterIndicator());
}

function getVisibleAccounts(accounts) {
  let list = [...accounts];

  if (activeFilter === 'ready') {
    list = list.filter((a) => !a.disabled && a.health?.severity <= 1);
  } else if (activeFilter === 'pro') {
    list = list.filter((a) => Boolean(a.quota?.modelCatalog?.capabilities?.neon));
  } else if (activeFilter === 'issue') {
    list = list.filter((a) => a.disabled || (a.health?.severity ?? 0) >= 2 || Boolean(a.modelLimit));
  }

  if (searchQuery) {
    const q = searchQuery.toLowerCase();
    list = list.filter((a) =>
      String(a.email || '').toLowerCase().includes(q)
      || String(a.note || '').toLowerCase().includes(q)
      || String(a.tier || '').toLowerCase().includes(q)
    );
  }

  const mode = SORT_MODES[sortIdx].id;
  list.sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff) return pinDiff;
    if (mode === 'headroom') {
      return (b.quota?.headroomPct ?? -1) - (a.quota?.headroomPct ?? -1);
    }
    if (mode === 'tokens') {
      return (getAccountTokenUsage(b).totalTokens ?? 0) - (getAccountTokenUsage(a).totalTokens ?? 0);
    }
    if (mode === 'recent') {
      return String(b.lastUsedAt || '').localeCompare(String(a.lastUsedAt || ''));
    }
    return 0;
  });

  return list;
}

/** Keyed DOM reconciliation with GPU FLIP transitions and staggered entrances. */
function renderAccounts(state) {
  const allAccounts = state.accounts || [];
  updateFilterCounts(allAccounts);

  dom.searchWrap.classList.toggle('hidden', allAccounts.length < 3);
  if (allAccounts.length < 3 && searchQuery) {
    searchQuery = '';
    dom.searchInput.value = '';
  }

  const visible = getVisibleAccounts(allAccounts);

  if (!allAccounts.length) {
    window.ReactBits?.unmountPixelCards?.(dom.accounts);
    dom.accounts.innerHTML = `<div class="empty glass-surface">
      还没有账号。<br>点下方「添加账号」通过浏览器授权或粘贴 Token 添加。
    </div>`;
    return;
  }

  if (!visible.length) {
    window.ReactBits?.unmountPixelCards?.(dom.accounts);
    dom.accounts.innerHTML = `<div class="empty glass-surface">
      当前筛选条件下没有匹配的账号。
    </div>`;
    return;
  }

  dom.accounts.querySelectorAll('.empty').forEach((n) => n.remove());

  const existingMap = new Map();
  const prevTop = new Map();
  for (const child of dom.accounts.children) {
    const cid = child.dataset?.id;
    if (cid) {
      existingMap.set(cid, child);
      if (!REDUCED_MOTION) prevTop.set(cid, child.getBoundingClientRect().top);
    }
  }

  const keepIds = new Set(visible.map((a) => a.id));
  for (const [id, node] of existingMap) {
    if (!keepIds.has(id) && !exitingDeleteIds.has(id)) {
      window.ReactBits?.unmountPixelCards?.(node);
      node.remove();
      existingMap.delete(id);
    }
  }

  const newlyMounted = [];
  visible.forEach((a, index) => {
    const isActive = a.isActive || (state.active?.email && a.email === state.active.email);
    const needsReauth = Boolean(a.health?.needsReauth);
    const isRefreshing = refreshingIds.has(a.id);

    let card = existingMap.get(a.id);
    if (!card) {
      card = document.createElement('article');
      card.dataset.id = a.id;
      newlyMounted.push({ card, index });
    }

    card.className = [
      'acct',
      'glass-surface',
      isActive ? 'is-active' : '',
      a.disabled ? 'is-disabled' : '',
      needsReauth ? 'needs-reauth' : '',
      isRefreshing ? 'is-refreshing' : '',
    ].filter(Boolean).join(' ');

    const activeEl = document.activeElement;
    const hasOpenDropdown = Boolean(activeSelect?.trigger && card.contains(activeSelect.trigger));
    const isEditingThisNote = hasOpenDropdown
      || (activeEl?.classList?.contains('note-input')
      && activeEl.dataset?.id === a.id)
      || (activeEl?.classList?.contains('acct-proxy-select')
      && activeEl.dataset?.acctProxy === a.id);

    if (!isEditingThisNote) {
      const nextHtml = buildAccountInnerHtml(a, state);
      if (card._lastHtml !== nextHtml) {
        window.ReactBits?.unmountPixelCards?.(card);
        card.innerHTML = nextHtml;
        card._lastHtml = nextHtml;
        window.ReactBits?.mountPixelCards?.(card);
      }
    }

    const currentAtIdx = dom.accounts.children[index];
    if (currentAtIdx !== card) {
      dom.accounts.insertBefore(card, currentAtIdx || null);
    }
  });

  if (REDUCED_MOTION) return;

  for (const { card, index } of newlyMounted) {
    card.style.setProperty('--stagger', `${Math.min(index, 6) * 28}ms`);
    card.classList.add('is-entering');
    setTimeout(() => card.classList.remove('is-entering'), 480);
  }

  const moved = [];
  for (const a of visible) {
    const oldY = prevTop.get(a.id);
    if (oldY === undefined) continue;
    const card = dom.accounts.querySelector(`.acct[data-id="${CSS.escape(a.id)}"]`);
    if (!card) continue;
    const dy = oldY - card.getBoundingClientRect().top;
    if (Math.abs(dy) >= 2) moved.push({ card, dy });
  }
  if (moved.length) {
    for (const { card, dy } of moved) {
      card.style.transition = 'none';
      card.style.transform = `translate3d(0, ${dy}px, 0)`;
    }
    void dom.accounts.offsetHeight;
    requestAnimationFrame(() => {
      for (const { card } of moved) {
        card.style.transition = '';
        card.style.transform = '';
      }
    });
  }
}

function renderConversations(state) {
  const isIsolate = state.settings?.multiConversationMode !== 'shared';
  const bindings = state.conversationBindings || {};
  const boundCount = Object.keys(bindings).length;
  const convs = state.conversations || [];
  const accounts = (state.accounts || []).filter((a) => !a.disabled);

  if (!isIsolate && !boundCount) {
    dom.convBadge.textContent = '共享模式';
  } else if (boundCount > 0) {
    dom.convBadge.textContent = `${boundCount} 绑定`;
  } else {
    dom.convBadge.textContent = convs.length ? `${convs.length} 活跃 · 分流` : '自动分流';
  }

  if (CURRENT_CONV_ID) {
    const curBoundId = bindings[CURRENT_CONV_ID] || null;
    const curBoundEmail = curBoundId
      ? (state.accounts || []).find((a) => a.id === curBoundId)?.email || curBoundId
      : null;
    dom.convCurrentBar.innerHTML = `
      <span>当前会话 <code>${esc(CURRENT_CONV_ID.slice(0, 8))}</code> · ${curBoundEmail ? `锁定 <b>${esc(curBoundEmail)}</b>` : '自动独立分流'}</span>
      ${curBoundId ? `<button class="mini" type="button" data-unbind-conv="${esc(CURRENT_CONV_ID)}">解除</button>` : ''}
    `;
    dom.convCurrentBar.classList.remove('hidden');
  } else {
    dom.convCurrentBar.classList.add('hidden');
  }

  // Skip rebuilding dropdown list while a dropdown trigger inside it is open or focused
  if (activeSelect?.trigger && dom.convList.contains(activeSelect.trigger)) return;
  if (document.activeElement && dom.convList.contains(document.activeElement)) return;

  if (!convs.length) {
    dom.convList.innerHTML = '<div class="muted" style="font-size:10.5px;">暂无运行中或最近对话；多开 Antigravity 对话时中继会自动分流。</div>';
    return;
  }

  dom.convList.innerHTML = convs.map((c) => {
    const selectedId = c.boundAccountId || '';
    const selectedAcct = selectedId ? accounts.find((a) => a.id === selectedId) : null;
    const selectedLabel = selectedAcct ? selectedAcct.email : '自动独立分配';
    const meta = c.boundAccountId
      ? `已锁定 · ${c.activeEmail || c.boundAccountId}`
      : (c.activeEmail ? `自动路由 · ${c.activeEmail}` : `ID ${c.shortId}`);
    return `
      <div class="conv-row" data-conv-row="${esc(c.id)}">
        <div class="conv-row-info">
          <div class="conv-row-title-line">
            <span class="conv-live-dot ${c.busy ? 'is-busy' : ''}"></span>
            <span class="conv-row-title" title="${esc(c.title)}">${esc(c.title)}</span>
          </div>
          <span class="conv-row-meta" title="${esc(meta)}">${esc(meta)}</span>
        </div>
        ${renderGlassSelectTriggerHtml({
          cls: 'conv-select',
          attrs: `data-conv-id="${esc(c.id)}" aria-label="选择对话账号"`,
          label: selectedLabel,
          value: selectedId,
          title: selectedLabel,
        })}
      </div>
    `;
  }).join('');
}

function renderRefreshState(state) {
  const p = state.pollProgress;
  if (p?.running) {
    dom.refresh.classList.add('spin');
    dom.refreshProgress.textContent = p.total ? `${p.completed}/${p.total}` : '…';
    dom.refreshProgress.classList.remove('hidden');
  } else if (!fastPollTimer) {
    dom.refresh.classList.remove('spin');
    dom.refreshProgress.classList.add('hidden');
  }
}

function renderLog(events) {
  if (!events.length) {
    dom.logList.innerHTML = '<li class="muted">暂无事件</li>';
    return;
  }
  dom.logList.innerHTML = events.map((e) => {
    const detail = typeof e.detail === 'string' ? e.detail : JSON.stringify(e.detail);
    return `<li><span class="ev-kind">${esc(e.kind)}</span>
      <span class="ev-detail" title="${esc(detail)}">${esc(String(detail).slice(0, 140))}</span>
      <span class="ev-time">${esc(fmtAgo(e.at))}</span></li>`;
  }).join('');
}

function fmtBytes(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '';
  const num = Number(n);
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtExpire(epochSec) {
  if (!epochSec || !Number.isFinite(Number(epochSec))) return '';
  const d = new Date(Number(epochSec) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function showProxyMsg(text, kind = 'ok') {
  if (!dom.proxyMsg) return;
  if (!text) {
    dom.proxyMsg.classList.add('hidden');
    return;
  }
  dom.proxyMsg.textContent = text;
  dom.proxyMsg.className = `msg ${kind}`;
  dom.proxyMsg.classList.remove('hidden');
}

function formatProxyErrorBadge(err) {
  const s = String(err || '').trim();
  if (!s) return '—';
  if (/reality\s+auth|authentication\s+failed|auth(?:entication)?\s*fail|unauthorized|invalid\s+user|forbidden|407/i.test(s)) {
    return '认证失败';
  }
  if (/timeout|timed\s*out|deadline\s+exceeded|超时|abort/i.test(s)) {
    return '超时';
  }
  if (/tls|x509|cert|handshake/i.test(s)) {
    return '握手失败';
  }
  if (/no such host|dns|enotfound|eai_again|lookup/i.test(s)) {
    return '解析失败';
  }
  if (/refused|reset|eof|unreachable|aborted|broken pipe|connect error|连接或握手失败|连接失败/i.test(s)) {
    return '连接失败';
  }
  if (/内核/.test(s)) {
    return '无内核';
  }
  return '测速失败';
}

function renderProxyCard(state) {
  if (!dom.proxyToggle) return;
  const nodes = state.proxies || [];
  const subs = state.proxySubscriptions || [];
  const core = state.proxyCore || {};
  const globalId = state.globalProxyId || null;
  const gNode = globalId ? nodes.find((n) => n.id === globalId) : null;
  const customAcctCount = (state.accounts || []).filter((a) => a.proxyMode === 'node').length;
  const appMode = state.appProxyMode || 'inherit';
  const appId = state.appProxyId || null;
  const appNode = appMode === 'node' && appId ? nodes.find((n) => n.id === appId) : null;
  const ap = state.appProxy || null;

  if (gNode) {
    dom.proxyBadge.textContent = `全局 · ${gNode.name}`;
    dom.proxyBadge.className = 'pill pill-proxy-custom';
  } else if (appNode) {
    dom.proxyBadge.textContent = `客户端 · ${appNode.name}`;
    dom.proxyBadge.className = 'pill pill-proxy-custom';
  } else if (customAcctCount > 0) {
    dom.proxyBadge.textContent = `${nodes.length} 节点 · 分账号`;
    dom.proxyBadge.className = 'pill pill-proxy-custom';
  } else if (nodes.length > 0) {
    dom.proxyBadge.textContent = `${nodes.length} 节点 · 直连`;
    dom.proxyBadge.className = 'pill pill-conv-count';
  } else {
    dom.proxyBadge.textContent = '直连';
    dom.proxyBadge.className = 'pill pill-conv-count';
  }

  dom.proxyCoreDot.className = `proxy-core-dot ${core.running ? 'is-running' : (nodes.length && !core.installed ? 'is-warn' : '')}`;
  if (!core.installed) {
    dom.proxyCoreText.textContent = '未安装内置内核（支持自动下载 mihomo）';
    dom.proxyCoreInstall.classList.remove('hidden');
    dom.proxyCoreRestart.classList.add('hidden');
  } else {
    dom.proxyCoreInstall.classList.add('hidden');
    dom.proxyCoreRestart.classList.remove('hidden');
    dom.proxyCoreText.textContent = core.running
      ? `mihomo ${core.version || ''} 运行中 (${core.listenerCount ?? 0} 端口)`
      : `mihomo ${core.version || ''} 就绪（导入节点后按需拉起）`;
  }
  dom.proxyTestAll.disabled = !nodes.length;

  if (activeSelect?.trigger !== dom.proxyGlobalSelect && document.activeElement !== dom.proxyGlobalSelect) {
    const label = gNode ? `[${String(gNode.type || '').toUpperCase()}] ${gNode.name}` : '直连（跟随系统/外部代理）';
    setGlassSelectTrigger(dom.proxyGlobalSelect, label, globalId || '');
  }

  if (dom.proxyAppSelect && activeSelect?.trigger !== dom.proxyAppSelect && document.activeElement !== dom.proxyAppSelect) {
    const appVal = appMode === 'direct' ? 'direct' : (appNode ? `node:${appNode.id}` : 'inherit');
    const appLabel = appMode === 'direct'
      ? '直连（仅代理账号池）'
      : (appNode
        ? `[${String(appNode.type || '').toUpperCase()}] ${appNode.name}`
        : `跟随全局 (${gNode ? gNode.name : '直连'})`);
    setGlassSelectTrigger(dom.proxyAppSelect, appLabel, appVal);
  }
  if (dom.proxyAppStatus) {
    if (ap?.port) {
      if (ap.attached) {
        dom.proxyAppStatus.textContent = `:${ap.port} 已接入`;
        dom.proxyAppStatus.className = 'pill pill-active';
        dom.proxyAppStatus.title = `Antigravity 客户端已通过 ${ap.url} 访问外部接口`;
      } else if (ap.effectiveName) {
        dom.proxyAppStatus.textContent = `:${ap.port} 待重启接入`;
        dom.proxyAppStatus.className = 'pill pill-mode-cold';
        dom.proxyAppStatus.title = '内置客户端代理已就绪；通过 launch.bat 或 launch.ps1 启动 Antigravity 后生效';
      } else {
        dom.proxyAppStatus.textContent = `:${ap.port} 直连`;
        dom.proxyAppStatus.className = 'pill pill-conv-count';
        dom.proxyAppStatus.title = '当前客户端代理配置为直连';
      }
      dom.proxyAppStatus.classList.remove('hidden');
    } else {
      dom.proxyAppStatus.classList.add('hidden');
    }
  }

  if (subs.length) {
    dom.proxySubList.innerHTML = subs.map((s) => {
      const ui = s.userInfo || {};
      const used = (ui.upload ?? 0) + (ui.download ?? 0);
      const usageTxt = ui.total ? `${fmtBytes(used)} / ${fmtBytes(ui.total)}` : '';
      const expTxt = ui.expire ? `到期 ${fmtExpire(ui.expire)}` : '';
      const meta = [s.format?.toUpperCase(), `${s.nodeCount ?? 0} 节点`, usageTxt, expTxt].filter(Boolean).join(' · ');
      return `
        <div class="proxy-sub-row">
          <div class="proxy-sub-info">
            <span class="proxy-sub-name" title="${esc(s.url)}">${esc(s.name || '订阅')}</span>
            <span class="proxy-sub-meta">${esc(s.lastError ? `失败: ${s.lastError}` : meta)}</span>
          </div>
          <div class="proxy-sub-actions">
            <button class="mini" type="button" data-sub-act="refresh" data-sub-id="${esc(s.id)}">更新</button>
            <button class="mini danger" type="button" data-sub-act="delete" data-sub-id="${esc(s.id)}">删</button>
          </div>
        </div>
      `;
    }).join('');
  } else {
    dom.proxySubList.innerHTML = '';
  }

  if (!nodes.length) {
    dom.proxyNodeList.innerHTML = '<div class="muted" style="font-size:10.5px;">暂无内置代理节点；可上方导入 Clash 或 V2Ray 订阅链接。</div>';
    return;
  }

  dom.proxyNodeList.innerHTML = nodes.map((n) => {
    const isGlobal = globalId === n.id;
    const ms = n.latencyMs;
    const latCls = ms === null || ms === undefined
      ? (n.lastError ? 'bad' : 'dim')
      : (ms <= 450 ? 'ok' : (ms <= 1200 ? 'warn' : 'bad'));
    const latTxt = ms !== null && ms !== undefined ? `${ms}ms` : (n.lastError ? formatProxyErrorBadge(n.lastError) : '—');
    const subBits = [
      `${n.server}:${n.port}`,
      n.listenerPort ? `:${n.listenerPort}` : null,
      n.exitIp ? `出口 ${n.exitIp}` : null,
    ].filter(Boolean).join(' · ');

    return `
      <div class="proxy-node-row ${isGlobal ? 'is-global' : ''}">
        <div class="proxy-node-head">
          <div class="proxy-node-top">
            <span class="proxy-proto">${esc(n.type)}</span>
            <span class="proxy-node-name" title="${esc(n.name)}">${esc(n.name)}</span>
          </div>
          <span class="proxy-latency ${latCls}" title="${esc(n.lastError || '')}">${esc(latTxt)}</span>
        </div>
        <div class="proxy-node-foot">
          <span class="proxy-node-sub" title="${esc(n.lastError || subBits)}">${esc(subBits)}</span>
          <div class="proxy-node-actions">
            <button class="mini" type="button" data-node-act="edit" data-node-id="${esc(n.id)}">编辑</button>
            <button class="mini" type="button" data-node-act="test" data-node-id="${esc(n.id)}">测速</button>
            <button class="mini ${isGlobal ? 'is-pinned' : ''}" type="button" data-node-act="global" data-node-id="${esc(n.id)}">${isGlobal ? '取消全局' : '全局'}</button>
            <button class="mini danger" type="button" data-node-act="delete" data-node-id="${esc(n.id)}">删</button>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

function renderPatchStatus(state) {
  const advAutopatch = dom.autopatchStatusText?.closest('.adv-autopatch');
  const isCompliant = state?.compliance?.mode === 'compliant';
  const isHotSwitch = !isCompliant && Boolean(state?.relay?.active || (state?.hostApp === 'mathmodel' && state?.relay?.listening));
  if (state?.hostApp === 'mathmodel') {
    dom.autopatchBanner?.classList.add('hidden');
    advAutopatch?.classList.add('hidden');
    if (dom.autopatchStatusText) dom.autopatchStatusText.textContent = '当前运行于 MathModel Agent 独立托管模式';
    return;
  }
  advAutopatch?.classList.remove('hidden');
  const autoPatchRow = dom.autoPatchToggle?.closest('.switch-row');
  const s = state?.settings || {};
  if (dom.autoPatchToggle) {
    dom.autoPatchToggle.checked = s.autoPatchOnUpdate !== false;
  }
  const ps = state?.patchStatus;

  if (isCompliant) {
    autoPatchRow?.classList.add('hidden');
    dom.autopatchCheckBtn?.classList.add('hidden');
    if (!ps || !ps.installed) {
      if (dom.autopatchStatusText) dom.autopatchStatusText.textContent = '未检测到本机桌面端安装';
      dom.autopatchBanner?.classList.add('hidden');
      dom.autopatchRestoreBtn?.classList.add('hidden');
      return;
    }
    const verTxt = ps.version ? `v${ps.version}` : '桌面端';
    const hasLegacyPatch = Boolean(ps.asarPatched || ps.lsPatched);
    dom.autopatchRestoreBtn?.classList.toggle('hidden', !hasLegacyPatch);
    if (dom.autopatchStatusText) {
      dom.autopatchStatusText.textContent = hasLegacyPatch
        ? `${verTxt} · 含旧版二进制补丁 · 可还原官方原版`
        : `${verTxt} · 官方原版未修改 · 符合条款`;
    }
    if (dom.autopatchBanner) {
      dom.autopatchBanner.classList.toggle('hidden', !hasLegacyPatch);
      if (hasLegacyPatch && dom.autopatchBannerText && dom.autopatchApplyBtn) {
        dom.autopatchBannerText.textContent = `${verTxt} 仍含旧版二进制补丁，还原为官方原版后完全合规`;
        dom.autopatchApplyBtn.textContent = '还原官方原版';
        dom.autopatchApplyBtn.dataset.mode = 'restore';
      }
    }
    return;
  }

  autoPatchRow?.classList.remove('hidden');
  dom.autopatchCheckBtn?.classList.remove('hidden');
  dom.autopatchRestoreBtn?.classList.add('hidden');
  if (!ps || !ps.installed) {
    if (dom.autopatchStatusText) dom.autopatchStatusText.textContent = '未检测到本机桌面端安装';
    dom.autopatchBanner?.classList.add('hidden');
    return;
  }
  const verTxt = ps.version ? `v${ps.version}` : '桌面端';
  const updTxt = ps.appUpdateEnabled ? '自动更新开启' : '自动更新冻结';
  const patchTxt = ps.needsRepatch ? '待重打补丁' : 'ASAR + LS 补丁完整';
  if (dom.autopatchStatusText) {
    dom.autopatchStatusText.textContent = `${verTxt} · ${updTxt} · ${patchTxt}`;
  }

  const showBanner = Boolean(ps.needsRepatch || !ps.appUpdateEnabled);
  if (dom.autopatchBanner) {
    dom.autopatchBanner.classList.toggle('hidden', !showBanner);
    if (showBanner && dom.autopatchBannerText && dom.autopatchApplyBtn) {
      if (ps.needsRepatch) {
        dom.autopatchBannerText.textContent = `${verTxt} 已更新，本地补丁待重新应用`;
        dom.autopatchApplyBtn.textContent = '立即应用并重启';
        dom.autopatchApplyBtn.dataset.mode = 'apply';
      } else {
        dom.autopatchBannerText.textContent = `${verTxt} 自动更新当前处于屏蔽状态`;
        dom.autopatchApplyBtn.textContent = '恢复自动更新';
        dom.autopatchApplyBtn.dataset.mode = 'enable-update';
      }
    }
  }
}

function render(state) {
  if (state?.uiVersion) {
    if (!loadedUiVersion) {
      loadedUiVersion = state.uiVersion;
    } else if (loadedUiVersion !== state.uiVersion) {
      try {
        const lastReload = Number(sessionStorage.getItem('ag_pool_ui_reload') || 0);
        if (Date.now() - lastReload > 3000) {
          sessionStorage.setItem('ag_pool_ui_reload', String(Date.now()));
          location.reload();
          return;
        }
      } catch {
        location.reload();
        return;
      }
    }
  }
  const prevById = lastState?.accounts
    ? new Map(lastState.accounts.map((x) => [x.id, x]))
    : null;
  lastState = state;
  if (state?.rev) lastRev = state.rev;
  const srvRange = state?.settings?.tokenRange;
  if (srvRange && srvRange in TOKEN_RANGE_LABELS && srvRange !== lastServerTokenRange) {
    lastServerTokenRange = srvRange;
    activeTokenRange = srvRange;
    try { localStorage.setItem('ag_pool_token_range', srvRange); } catch { /* ignore */ }
  }
  if (prevById && Array.isArray(state?.accounts)) {
    for (const curr of state.accounts) {
      const prev = prevById.get(curr.id);
      if (prev?.disabled && !curr.disabled && curr.recoveredAt && curr.recoveredAt !== prev.recoveredAt) {
        toast(`账号 ${curr.email} 已自动恢复可用`, 'ok');
      }
    }
  }
  renderHeader(state);
  renderPatchStatus(state);
  renderTokenRangeBar(state);
  renderRefreshState(state);

  const s = state.settings || {};
  const isCompliant = state?.compliance?.mode === 'compliant';
  const isHotSwitch = !isCompliant && Boolean(state?.relay?.active || (state?.hostApp === 'mathmodel' && state?.relay?.listening));
  dom.autoSwitch.closest('.switch-row')?.classList.remove('hidden');
  dom.multiConv.closest('.switch-row')?.classList.toggle('hidden', isCompliant);
  dom.threshold.previousElementSibling?.classList.remove('hidden');
  dom.threshold.classList.remove('hidden');
  dom.convCard?.classList.toggle('hidden', isCompliant);

  const c = state?.compliance || {};
  if (dom.geminiKeyStatus) {
    if (c.agyCli?.installed && lastState?.hostApp === 'mathmodel') {
      dom.geminiKeyStatus.textContent = c.geminiApiKeyConfigured
        ? `可选备用已配置 (${c.geminiApiKeyMasked || 'AIza...'}) · 当前优先走 agy ACP`
        : `无需配置 · 当前直接通过 agy ${c.agyCli.version || ''} ACP 驱动`;
    } else {
      dom.geminiKeyStatus.textContent = c.geminiApiKeyConfigured
        ? `已配置 (${c.geminiApiKeyMasked || 'AIza...'})`
        : '未配置（填入 AIza... 后可直接驱动 MathModel）';
    }
  }
  dom.clearGeminiKey?.classList.toggle('hidden', !c.geminiApiKeyConfigured);

  dom.autoSwitch.checked = Boolean(s.autoSwitch);
  dom.multiConv.checked = s.multiConversationMode !== 'shared';
  if (document.activeElement !== dom.threshold) {
    dom.threshold.value = String(s.thresholdPct ?? 8);
  }
  dom.thresholdOut.textContent = `${s.thresholdPct ?? 8}%`;
  if (document.activeElement !== dom.pollSec) dom.pollSec.value = String(s.pollSec ?? 60);
  if (document.activeElement !== dom.cooldownSec) dom.cooldownSec.value = String(s.cooldownSec ?? 120);

  renderConversations(state);
  renderProxyCard(state);
  renderAccounts(state);
  renderLog(state.events || []);
  moveFilterIndicator();
}

// -------------------------------------------------------------------- load

async function load({ silent = false, slim = false, sinceRev = null } = {}) {
  const gen = ++reqGen;
  try {
    const qs = [];
    if (slim) qs.push('slim=1');
    if (sinceRev !== null && sinceRev !== undefined) qs.push(`sinceRev=${encodeURIComponent(sinceRev)}`);
    const path = qs.length ? `/api/state?${qs.join('&')}` : '/api/state';
    const state = await api(path);
    if (gen !== reqGen) return;
    if (state.ok && state.unchanged) {
      if (state.rev) lastRev = state.rev;
      return state;
    }
    if (state.ok) render(state);
    else if (!silent) toast(state.error || '状态读取失败', 'error');
    return state;
  } catch (e) {
    if (!silent) toast(`连接后端失败：${e.message}`, 'error');
    return null;
  }
}

function schedulePoll() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (!fastPollTimer && !document.hidden) {
      load({ silent: true, slim: true, sinceRev: lastRev });
    }
  }, 15000);
}

let speedPollTimer = null;
let speedPollInFlight = false;
let lastSpeedSeq = null;
let wasSpeedLive = false;

function scheduleSpeedPoll(delayMs = 800) {
  if (speedPollTimer) clearTimeout(speedPollTimer);
  speedPollTimer = setTimeout(pollSpeedTick, delayMs);
}

async function pollSpeedTick() {
  speedPollTimer = null;
  if (document.hidden || speedPollInFlight) {
    if (!document.hidden) scheduleSpeedPoll(1000);
    return;
  }
  speedPollInFlight = true;
  let nextDelay = 1500;
  try {
    const r = await api('/api/token-speed');
    if (r && r.ok !== false) {
      renderTokenSpeed(r);
      const finished = (wasSpeedLive && !r.live)
        || (lastSpeedSeq !== null && typeof r.seq === 'number' && r.seq > lastSpeedSeq);
      wasSpeedLive = Boolean(r.live);
      if (typeof r.seq === 'number') lastSpeedSeq = r.seq;
      if (finished && !fastPollTimer) {
        load({ silent: true, slim: true }).catch(() => {});
      }
      nextDelay = r.live ? 500 : 1500;
    }
  } catch {
    nextDelay = 2500;
  } finally {
    speedPollInFlight = false;
    if (!document.hidden) scheduleSpeedPoll(nextDelay);
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if (!fastPollTimer) load({ silent: true, slim: false });
    scheduleSpeedPoll(50);
  } else if (speedPollTimer) {
    clearTimeout(speedPollTimer);
    speedPollTimer = null;
  }
});

function stopFastPoll() {
  if (fastPollTimer) {
    clearInterval(fastPollTimer);
    fastPollTimer = null;
  }
}

function startFastPoll() {
  stopFastPoll();
  let ticks = 0;
  let inFlight = false;
  fastPollTimer = setInterval(async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      ticks++;
      const st = await load({ silent: true, slim: true });
      if ((st && !st.pollProgress?.running) || ticks > 150) {
        stopFastPoll();
        await load({ silent: true, slim: false });
        toast('全部账号额度与权限已刷新', 'ok');
      }
    } finally {
      inFlight = false;
    }
  }, 320);
}

// ----------------------------------------------------------------- actions

dom.refresh.addEventListener('click', async () => {
  if (fastPollTimer) return;
  dom.refresh.classList.add('spin');
  const r = await api('/api/refresh', { force: true, forceCatalog: true, async: true });
  if (r.ok) {
    startFastPoll();
  } else {
    dom.refresh.classList.remove('spin');
    toast(r.error || '刷新启动失败', 'error');
  }
});

dom.autoSwitch.addEventListener('change', async () => {
  const on = dom.autoSwitch.checked;
  const r = await api('/api/settings', { autoSwitch: on });
  if (r.ok && r.state) render(r.state);
  if (!r.ok) toast(r.error || '保存失败', 'error');
  else toast(on ? '自动切换已开启' : '自动切换已关闭', 'ok');
});

dom.multiConv.addEventListener('change', async () => {
  const isolate = dom.multiConv.checked;
  const mode = isolate ? 'isolate' : 'shared';
  const r = await api('/api/settings', { multiConversationMode: mode });
  if (r.ok && r.state) render(r.state);
  if (!r.ok) toast(r.error || '保存失败', 'error');
  else toast(isolate ? '已开启多对话独立账号分流' : '已切回全局共享账号模式', 'ok');
});

dom.convToggle.addEventListener('click', () => {
  const open = dom.convBodyWrap.classList.toggle('is-open');
  dom.convToggle.setAttribute('aria-expanded', String(open));
  dom.convToggle.classList.toggle('open', open);
});

dom.convList.addEventListener('click', (ev) => {
  const trigger = ev.target.closest('button.conv-select[data-conv-id]');
  if (!trigger) return;
  const conversationId = trigger.dataset.convId;
  const currentId = trigger.dataset.value || '';
  const accounts = (lastState?.accounts || []).filter((a) => !a.disabled);
  const options = [
    { value: '', label: '自动独立分配' },
    ...accounts.map((a) => ({ value: a.id, label: a.email })),
  ];
  openGlassSelect(trigger, {
    options,
    value: currentId,
    onSelect: async (opt) => {
      const accountId = opt.value || null;
      const row = trigger.closest('.conv-row');
      setGlassSelectTrigger(trigger, opt.label, opt.value);
      trigger.disabled = true;
      const r = await api('/api/conversation/bind', { conversationId, accountId });
      trigger.disabled = false;
      if (r.ok) {
        reqGen++;
        if (r.state) render(r.state);
        const updatedRow = dom.convList.querySelector(`.conv-row[data-conv-row="${CSS.escape(conversationId)}"]`) || row;
        updatedRow?.classList.add('is-bound-flash');
        toast(accountId ? `对话已绑定到 ${r.email || '指定账号'}` : '已恢复该对话自动分流', 'ok');
      } else {
        toast(r.error || '绑定失败', 'error');
        if (lastState) renderConversations(lastState);
      }
    },
  });
});

dom.convCurrentBar.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-unbind-conv]');
  if (!btn) return;
  const conversationId = btn.dataset.unbindConv;
  const r = await api('/api/conversation/bind', { conversationId, accountId: null });
  if (r.ok && r.state) {
    reqGen++;
    render(r.state);
    toast('已解除当前对话绑定', 'ok');
  } else if (!r.ok) {
    toast(r.error || '解绑失败', 'error');
  }
});

// Built-in proxy manager actions
dom.proxyToggle?.addEventListener('click', () => {
  const open = dom.proxyBodyWrap.classList.toggle('is-open');
  dom.proxyToggle.setAttribute('aria-expanded', String(open));
  dom.proxyToggle.classList.toggle('open', open);
});

dom.proxyGlobalSelect?.addEventListener('click', () => {
  const nodes = lastState?.proxies || [];
  const currentId = lastState?.globalProxyId || '';
  const options = [
    { value: '', label: '直连（跟随系统/外部代理）' },
    ...nodes.map((n) => ({
      value: n.id,
      badge: String(n.type || '').toUpperCase(),
      label: n.name,
      meta: n.latencyMs !== null && n.latencyMs !== undefined ? `${n.latencyMs}ms` : '',
    })),
  ];
  openGlassSelect(dom.proxyGlobalSelect, {
    options,
    value: currentId,
    onSelect: async (opt) => {
      const proxyId = opt.value || null;
      setGlassSelectTrigger(dom.proxyGlobalSelect, proxyId ? `[${opt.badge}] ${opt.label}` : opt.label, opt.value);
      dom.proxyGlobalSelect.disabled = true;
      const r = await api('/api/proxies/global', { proxyId });
      dom.proxyGlobalSelect.disabled = false;
      if (r.ok && r.state) {
        reqGen++;
        render(r.state);
        toast(proxyId ? '已设置全局代理节点' : '已切回直连模式', 'ok');
      } else {
        toast(r.error || '全局代理设置失败', 'error');
        if (lastState) renderProxyCard(lastState);
      }
    },
  });
});

dom.proxyAppSelect?.addEventListener('click', () => {
  const nodes = lastState?.proxies || [];
  const gNode = lastState?.globalProxyId ? nodes.find((p) => p.id === lastState.globalProxyId) : null;
  const appMode = lastState?.appProxyMode || 'inherit';
  const currentVal = appMode === 'direct' ? 'direct' : (appMode === 'node' && lastState?.appProxyId ? `node:${lastState.appProxyId}` : 'inherit');
  const options = [
    { value: 'inherit', label: `跟随全局 (${gNode ? gNode.name : '直连'})` },
    { value: 'direct', label: '直连（仅代理账号池）' },
    ...nodes.map((n) => ({
      value: `node:${n.id}`,
      badge: String(n.type || '').toUpperCase(),
      label: n.name,
      meta: n.latencyMs !== null && n.latencyMs !== undefined ? `${n.latencyMs}ms` : '',
    })),
  ];
  openGlassSelect(dom.proxyAppSelect, {
    options,
    value: currentVal,
    onSelect: async (opt) => {
      let mode = 'inherit';
      let proxyId = null;
      if (opt.value === 'direct') mode = 'direct';
      else if (opt.value.startsWith('node:')) {
        mode = 'node';
        proxyId = opt.value.slice(5);
      }
      setGlassSelectTrigger(dom.proxyAppSelect, mode === 'node' ? `[${opt.badge}] ${opt.label}` : opt.label, opt.value);
      dom.proxyAppSelect.disabled = true;
      const r = await api('/api/proxies/app', { mode, proxyId });
      dom.proxyAppSelect.disabled = false;
      if (r.ok && r.state) {
        reqGen++;
        render(r.state);
        toast(mode === 'node' ? '已设置客户端代理节点' : (mode === 'direct' ? '客户端已设为直连' : '客户端已恢复跟随全局代理'), 'ok');
      } else {
        toast(r.error || '客户端代理设置失败', 'error');
        if (lastState) renderProxyCard(lastState);
      }
    },
  });
});

dom.proxyImportFormat?.addEventListener('click', () => {
  const cur = dom.proxyImportFormat.dataset.value || 'auto';
  openGlassSelect(dom.proxyImportFormat, {
    options: [
      { value: 'auto', label: '自动识别' },
      { value: 'clash', label: 'Clash YAML' },
      { value: 'v2ray', label: 'V2Ray URI' },
    ],
    value: cur,
    onSelect: (opt) => {
      const shortMap = { auto: '自动', clash: 'Clash', v2ray: 'V2Ray' };
      setGlassSelectTrigger(dom.proxyImportFormat, shortMap[opt.value] || opt.label, opt.value);
    },
  });
});

dom.proxyCoreInstall?.addEventListener('click', async () => {
  dom.proxyCoreInstall.disabled = true;
  dom.proxyCoreInstall.textContent = '下载中…';
  showProxyMsg('正在下载 mihomo 内核（首次约 20MB）…', 'ok');
  try {
    const r = await api('/api/proxies/core/install', {});
    if (r.ok && r.state) {
      reqGen++;
      render(r.state);
      showProxyMsg(`已安装内置内核 ${r.version || ''}`, 'ok');
      toast(`mihomo ${r.version || ''} 安装完成`, 'ok');
    } else {
      showProxyMsg(r.error || '内核下载失败', 'error');
      toast(r.error || '内核下载失败', 'error');
    }
  } finally {
    dom.proxyCoreInstall.disabled = false;
    dom.proxyCoreInstall.textContent = '下载内核';
  }
});

dom.proxyCoreRestart?.addEventListener('click', async () => {
  dom.proxyCoreRestart.disabled = true;
  try {
    const r = await api('/api/proxies/core/restart', {});
    if (r.ok && r.state) {
      reqGen++;
      render(r.state);
      toast('内置代理内核已重载', 'ok');
    } else {
      toast(r.error || '重载失败', 'error');
    }
  } finally {
    dom.proxyCoreRestart.disabled = false;
  }
});

dom.proxyTestAll?.addEventListener('click', async () => {
  dom.proxyTestAll.disabled = true;
  dom.proxyTestAll.textContent = '测速中…';
  try {
    const r = await api('/api/proxies/test', { checkIp: false });
    if (r.ok && r.state) {
      reqGen++;
      render(r.state);
      const okCnt = (r.results || []).filter((x) => x.ok).length;
      toast(`测速完成：${okCnt}/${(r.results || []).length} 个节点可用`, 'ok');
    } else {
      toast(r.error || '测速失败', 'error');
    }
  } finally {
    dom.proxyTestAll.disabled = false;
    dom.proxyTestAll.textContent = '全测';
  }
});

dom.proxyImportUrlBtn?.addEventListener('click', async () => {
  const url = dom.proxySubUrl.value.trim();
  if (!url) {
    showProxyMsg('请输入 Clash 或 V2Ray 订阅链接', 'error');
    return;
  }
  dom.proxyImportUrlBtn.disabled = true;
  dom.proxyImportUrlBtn.textContent = '导入中…';
  showProxyMsg('正在拉取订阅并同步内置代理内核…', 'ok');
  try {
    const r = await api('/api/proxies/import', {
      url,
      format: dom.proxyImportFormat.dataset.value || 'auto',
      autoInstallCore: true,
    });
    if (r.ok && r.state) {
      reqGen++;
      render(r.state);
      dom.proxySubUrl.value = '';
      showProxyMsg(`已导入 (${r.format})：新增 ${r.added}，更新 ${r.updated}，共 ${r.total} 个节点`, 'ok');
      toast(`订阅导入完成：共 ${r.total} 个节点`, 'ok');
    } else {
      showProxyMsg(r.error || '订阅导入失败', 'error');
      toast(r.error || '订阅导入失败', 'error');
    }
  } finally {
    dom.proxyImportUrlBtn.disabled = false;
    dom.proxyImportUrlBtn.textContent = '导入';
  }
});

dom.proxyImportTextBtn?.addEventListener('click', async () => {
  const text = dom.proxyRawInput.value.trim();
  if (!text) {
    showProxyMsg('请粘贴 Clash YAML 或 V2Ray 节点链接', 'error');
    return;
  }
  dom.proxyImportTextBtn.disabled = true;
  dom.proxyImportTextBtn.textContent = '解析中…';
  try {
    const r = await api('/api/proxies/import', {
      text,
      format: dom.proxyImportFormat.dataset.value || 'auto',
      autoInstallCore: true,
    });
    if (r.ok && r.state) {
      reqGen++;
      render(r.state);
      dom.proxyRawInput.value = '';
      showProxyMsg(`已解析 (${r.format})：新增 ${r.added}，更新 ${r.updated}，共 ${r.total} 个节点`, 'ok');
      toast(`节点导入完成：+${r.added} / 更新 ${r.updated}`, 'ok');
    } else {
      showProxyMsg(r.error || '节点解析失败', 'error');
      toast(r.error || '节点解析失败', 'error');
    }
  } finally {
    dom.proxyImportTextBtn.disabled = false;
    dom.proxyImportTextBtn.textContent = '解析并导入';
  }
});

dom.proxySubList?.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-sub-act]');
  if (!btn) return;
  const id = btn.dataset.subId;
  const act = btn.dataset.subAct;
  btn.disabled = true;
  try {
    if (act === 'refresh') {
      const r = await api('/api/proxies/refresh-sub', { id });
      if (r.ok && r.state) {
        reqGen++;
        render(r.state);
        toast(`订阅已更新：共 ${r.total} 个节点`, 'ok');
      } else {
        toast(r.error || '订阅更新失败', 'error');
      }
    } else if (act === 'delete') {
      const r = await api('/api/proxies/delete-sub', { id, deleteNodes: true });
      if (r.ok && r.state) {
        reqGen++;
        render(r.state);
        toast('已移除订阅及关联节点', 'ok');
      } else {
        toast(r.error || '移除失败', 'error');
      }
    }
  } finally {
    btn.disabled = false;
  }
});

dom.proxyNodeList?.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-node-act]');
  if (!btn) return;
  const id = btn.dataset.nodeId;
  const act = btn.dataset.nodeAct;
  btn.disabled = true;
  try {
    if (act === 'edit') {
      await openProxyEditDialog(id);
    } else if (act === 'test') {
      const r = await api('/api/proxies/test', { id, checkIp: true });
      if (r.state) {
        reqGen++;
        render(r.state);
      }
      if (r.ok) {
        toast(`延迟 ${r.latencyMs}ms${r.exitIp ? ` · 出口 ${r.exitIp}` : ''}`, 'ok');
      } else {
        toast(r.error || '节点测速失败', 'error');
      }
    } else if (act === 'global') {
      const isCurGlobal = lastState?.globalProxyId === id;
      const r = await api('/api/proxies/global', { proxyId: isCurGlobal ? null : id });
      if (r.ok && r.state) {
        reqGen++;
        render(r.state);
        toast(isCurGlobal ? '已取消全局代理' : '已设为全局代理', 'ok');
      } else {
        toast(r.error || '设置失败', 'error');
      }
    } else if (act === 'delete') {
      const r = await api('/api/proxies/delete', { id });
      if (r.ok && r.state) {
        reqGen++;
        render(r.state);
        toast('已删除代理节点', 'ok');
      } else {
        toast(r.error || '删除失败', 'error');
      }
    }
  } finally {
    btn.disabled = false;
  }
});

async function openProxyEditDialog(nodeId) {
  const res = await api('/api/proxies/get', { id: nodeId });
  if (!res.ok || !res.node) {
    toast(res.error || '无法读取节点配置', 'error');
    return;
  }

  const node = res.node;
  const cfg = node.config && typeof node.config === 'object' ? { ...node.config } : {};
  const initType = String(cfg.type || node.type || 'vless').toLowerCase();
  const stdTypes = ['vless', 'vmess', 'trojan', 'ss', 'hysteria2', 'tuic', 'socks5', 'http'];
  const typeOpts = stdTypes.includes(initType) ? stdTypes : [initType, ...stdTypes];
  const initNet = String(cfg.network || 'tcp').toLowerCase();
  const netOpts = ['tcp', 'ws', 'grpc', 'h2', 'http', 'xhttp'];
  const finalNetOpts = netOpts.includes(initNet) ? netOpts : [initNet, ...netOpts];

  const initPath = cfg['ws-opts']?.path !== undefined
    ? String(cfg['ws-opts'].path)
    : (cfg['h2-opts']?.path !== undefined
      ? String(cfg['h2-opts'].path)
      : (cfg['xhttp-opts']?.path !== undefined
        ? String(cfg['xhttp-opts'].path)
        : (Array.isArray(cfg['http-opts']?.path) ? cfg['http-opts'].path.join(', ') : String(cfg['http-opts']?.path ?? ''))));

  const wsHost = cfg['ws-opts']?.headers?.Host ?? cfg['ws-opts']?.headers?.host ?? '';
  const h2Host = Array.isArray(cfg['h2-opts']?.host) ? cfg['h2-opts'].host.join(', ') : (cfg['h2-opts']?.host ?? '');
  const httpHostRaw = cfg['http-opts']?.headers?.Host ?? cfg['http-opts']?.headers?.host ?? '';
  const httpHost = Array.isArray(httpHostRaw) ? httpHostRaw.join(', ') : httpHostRaw;
  const xhttpHost = cfg['xhttp-opts']?.host ?? '';
  const initHost = String(wsHost || h2Host || httpHost || xhttpHost || '');
  const initGrpc = String(cfg['grpc-opts']?.['grpc-service-name'] ?? '');
  const initXhttpMode = String(cfg['xhttp-opts']?.mode ?? '');
  const initSni = String(cfg.servername ?? cfg.sni ?? '');
  const initAlpn = Array.isArray(cfg.alpn) ? cfg.alpn.join(', ') : String(cfg.alpn ?? '');
  const initPbk = String(cfg['reality-opts']?.['public-key'] ?? '');
  const initSid = String(cfg['reality-opts']?.['short-id'] ?? '');

  const overlay = document.createElement('div');
  overlay.className = 'dialog-overlay';
  overlay.innerHTML = `
    <div class="dialog glass-surface glass-modal proxy-edit-dialog" role="dialog" aria-modal="true" aria-labelledby="pe-title">
      <div class="panel-head">
        <h3 id="pe-title">编辑代理节点</h3>
        <button id="pe-close" class="icon-btn" type="button" aria-label="关闭编辑">
          <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
          </svg>
        </button>
      </div>

      <div class="proxy-edit-body">
        <div class="proxy-edit-grid">
          <label class="proxy-edit-field proxy-edit-span2">
            <span>节点名称</span>
            <input id="pe-name" type="text" value="${esc(cfg.name ?? node.name ?? '')}" placeholder="节点显示名称">
          </label>
          <label class="proxy-edit-field">
            <span>协议类型</span>
            <select id="pe-type">
              ${typeOpts.map((t) => `<option value="${esc(t)}" ${t === initType ? 'selected' : ''}>${esc(t.toUpperCase())}</option>`).join('')}
            </select>
          </label>
          <label class="proxy-edit-field">
            <span>端口</span>
            <input id="pe-port" type="number" min="1" max="65535" step="1" value="${esc(String(cfg.port ?? node.port ?? 443))}">
          </label>
          <label class="proxy-edit-field proxy-edit-span2">
            <span>服务器地址 (Domain / IP)</span>
            <input id="pe-server" type="text" value="${esc(cfg.server ?? node.server ?? '')}" spellcheck="false" placeholder="example.com 或 1.2.3.4">
          </label>

          <label class="proxy-edit-field proxy-edit-span2" data-pe-types="vless,vmess,tuic">
            <span>UUID</span>
            <input id="pe-uuid" type="text" value="${esc(cfg.uuid ?? '')}" spellcheck="false" placeholder="用户 UUID">
          </label>
          <label class="proxy-edit-field" data-pe-types="socks5,http">
            <span>用户名 (可选)</span>
            <input id="pe-username" type="text" value="${esc(cfg.username ?? '')}" spellcheck="false" placeholder="留空无认证">
          </label>
          <label class="proxy-edit-field" data-pe-types="trojan,ss,hysteria2,tuic,socks5,http">
            <span>密码 (Password)</span>
            <input id="pe-password" type="text" value="${esc(cfg.password ?? '')}" spellcheck="false" placeholder="连接密码">
          </label>
          <label class="proxy-edit-field" data-pe-types="vmess,ss">
            <span>加密方式 (Cipher)</span>
            <input id="pe-cipher" type="text" value="${esc(cfg.cipher ?? '')}" spellcheck="false" placeholder="auto / aes-256-gcm">
          </label>
          <label class="proxy-edit-field" data-pe-types="vmess">
            <span>AlterID</span>
            <input id="pe-alter-id" type="number" min="0" max="65535" step="1" value="${esc(cfg.alterId !== undefined && cfg.alterId !== null ? String(cfg.alterId) : '')}" placeholder="0">
          </label>
          <label class="proxy-edit-field" data-pe-types="vless">
            <span>Flow (可选)</span>
            <input id="pe-flow" type="text" value="${esc(cfg.flow ?? '')}" spellcheck="false" placeholder="xtls-rprx-vision">
          </label>
          <label class="proxy-edit-field" data-pe-types="hysteria2">
            <span>混淆 (Obfs)</span>
            <input id="pe-obfs" type="text" value="${esc(cfg.obfs ?? '')}" spellcheck="false" placeholder="salamander">
          </label>
          <label class="proxy-edit-field" data-pe-types="hysteria2">
            <span>混淆密码</span>
            <input id="pe-obfs-pass" type="text" value="${esc(cfg['obfs-password'] ?? '')}" spellcheck="false">
          </label>
          <label class="proxy-edit-field" data-pe-types="tuic">
            <span>拥塞控制</span>
            <input id="pe-congestion" type="text" value="${esc(cfg['congestion-controller'] ?? '')}" spellcheck="false" placeholder="bbr">
          </label>
          <label class="proxy-edit-field" data-pe-types="tuic">
            <span>UDP 模式</span>
            <input id="pe-udp-mode" type="text" value="${esc(cfg['udp-relay-mode'] ?? '')}" spellcheck="false" placeholder="native">
          </label>

          <label class="proxy-edit-field" data-pe-types="vless,vmess,trojan,hysteria2,tuic,socks5,http">
            <span>SNI / ServerName</span>
            <input id="pe-sni" type="text" value="${esc(initSni)}" spellcheck="false" placeholder="伪装域名 / SNI">
          </label>
          <label class="proxy-edit-field" data-pe-types="vless,vmess,trojan">
            <span>uTLS 指纹</span>
            <input id="pe-fp" type="text" value="${esc(cfg['client-fingerprint'] ?? '')}" spellcheck="false" placeholder="chrome">
          </label>
          <label class="proxy-edit-field proxy-edit-span2" data-pe-types="vless,vmess,trojan,hysteria2,tuic">
            <span>ALPN (逗号分隔)</span>
            <input id="pe-alpn" type="text" value="${esc(initAlpn)}" spellcheck="false" placeholder="h2, http/1.1">
          </label>

          <label class="proxy-edit-field" data-pe-types="vless">
            <span>Reality Public Key</span>
            <input id="pe-pbk" type="text" value="${esc(initPbk)}" spellcheck="false" placeholder="公钥">
          </label>
          <label class="proxy-edit-field" data-pe-types="vless">
            <span>Reality Short ID</span>
            <input id="pe-sid" type="text" value="${esc(initSid)}" spellcheck="false" placeholder="short-id">
          </label>

          <label class="proxy-edit-field" data-pe-types="vless,vmess,trojan">
            <span>传输协议 (Network)</span>
            <select id="pe-network">
              ${finalNetOpts.map((n) => `<option value="${esc(n)}" ${n === initNet ? 'selected' : ''}>${esc(n.toUpperCase())}</option>`).join('')}
            </select>
          </label>
          <label class="proxy-edit-field" data-pe-types="vless,vmess,trojan" data-pe-nets="ws,h2,http,xhttp">
            <span>Host / 伪装域名</span>
            <input id="pe-host" type="text" value="${esc(initHost)}" spellcheck="false" placeholder="example.com">
          </label>
          <label class="proxy-edit-field proxy-edit-span2" data-pe-types="vless,vmess,trojan" data-pe-nets="ws,h2,http,xhttp">
            <span>Path (路径)</span>
            <input id="pe-path" type="text" value="${esc(initPath)}" spellcheck="false" placeholder="/">
          </label>
          <label class="proxy-edit-field" data-pe-types="vless,vmess,trojan" data-pe-nets="grpc">
            <span>gRPC ServiceName</span>
            <input id="pe-grpc-service" type="text" value="${esc(initGrpc)}" spellcheck="false" placeholder="serviceName">
          </label>
          <label class="proxy-edit-field" data-pe-types="vless,vmess,trojan" data-pe-nets="xhttp">
            <span>XHTTP 模式 (Mode)</span>
            <input id="pe-xhttp-mode" type="text" value="${esc(initXhttpMode)}" spellcheck="false" placeholder="auto / packet-up / stream-up">
          </label>
        </div>

        <div class="proxy-edit-checks">
          <label class="proxy-edit-check" data-pe-types="vless,vmess,socks5,http">
            <input id="pe-tls" type="checkbox" ${cfg.tls ? 'checked' : ''}>
            <span>启用 TLS</span>
          </label>
          <label class="proxy-edit-check" data-pe-types="vless">
            <input id="pe-reality-mlkem" type="checkbox" ${cfg['reality-opts']?.['support-x25519mlkem768'] !== false ? 'checked' : ''}>
            <span>Reality MLKEM768</span>
          </label>
          <label class="proxy-edit-check" data-pe-types="vless,vmess,trojan,hysteria2,tuic,socks5,http">
            <input id="pe-skip-cert" type="checkbox" ${cfg['skip-cert-verify'] ? 'checked' : ''}>
            <span>跳过证书校验</span>
          </label>
          <label class="proxy-edit-check">
            <input id="pe-udp" type="checkbox" ${cfg.udp ? 'checked' : ''}>
            <span>启用 UDP</span>
          </label>
        </div>

        <details class="advanced proxy-edit-raw">
          <summary>高级：原始 Mihomo 节点 JSON 配置</summary>
          <div class="proxy-edit-raw-body">
            <div class="proxy-edit-raw-head">
              <span class="hint">修改后将以 JSON 为准覆盖节点参数</span>
              <button id="pe-raw-sync" class="mini" type="button">从表单重生成</button>
            </div>
            <textarea id="pe-raw-json" rows="6" spellcheck="false"></textarea>
          </div>
        </details>

        <p id="pe-msg" class="msg proxy-edit-msg hidden"></p>
      </div>

      <div class="dialog-actions proxy-edit-actions">
        <button id="pe-cancel" class="btn" type="button">取消</button>
        <button id="pe-save-test" class="btn" type="button">保存并测速</button>
        <button id="pe-save" class="btn btn-primary" type="button">保存</button>
      </div>
    </div>`;

  const q = (sel) => overlay.querySelector(sel);
  const peName = q('#pe-name');
  const peType = q('#pe-type');
  const pePort = q('#pe-port');
  const peServer = q('#pe-server');
  const peUuid = q('#pe-uuid');
  const peUsername = q('#pe-username');
  const pePassword = q('#pe-password');
  const peCipher = q('#pe-cipher');
  const peAlterId = q('#pe-alter-id');
  const peFlow = q('#pe-flow');
  const peObfs = q('#pe-obfs');
  const peObfsPass = q('#pe-obfs-pass');
  const peCongestion = q('#pe-congestion');
  const peUdpMode = q('#pe-udp-mode');
  const peSni = q('#pe-sni');
  const peFp = q('#pe-fp');
  const peAlpn = q('#pe-alpn');
  const pePbk = q('#pe-pbk');
  const peSid = q('#pe-sid');
  const peNetwork = q('#pe-network');
  const peHost = q('#pe-host');
  const pePath = q('#pe-path');
  const peGrpc = q('#pe-grpc-service');
  const peXhttpMode = q('#pe-xhttp-mode');
  const peTls = q('#pe-tls');
  const peRealityMlkem = q('#pe-reality-mlkem');
  const peSkipCert = q('#pe-skip-cert');
  const peUdp = q('#pe-udp');
  const peRawJson = q('#pe-raw-json');
  const peRawSync = q('#pe-raw-sync');
  const peMsg = q('#pe-msg');
  const peSaveBtn = q('#pe-save');
  const peSaveTestBtn = q('#pe-save-test');
  const peCancelBtn = q('#pe-cancel');
  const peCloseBtn = q('#pe-close');

  let rawJsonDirty = false;
  let closed = false;

  const setMsg = (txt) => {
    if (!txt) {
      peMsg.classList.add('hidden');
      peMsg.textContent = '';
    } else {
      peMsg.textContent = txt;
      peMsg.className = 'msg error proxy-edit-msg';
    }
  };

  const readFormData = () => {
    const serverVal = peServer.value.trim().replace(/^\[(.+)\]$/, '$1');
    const portVal = Number(pePort.value);
    const nameVal = peName.value.trim() || (serverVal ? `${serverVal}:${portVal}` : '');
    const typeVal = peType.value.trim().toLowerCase();
    return {
      name: nameVal,
      type: typeVal,
      server: serverVal,
      port: portVal,
      fields: {
        uuid: peUuid.value.trim(),
        username: peUsername.value.trim(),
        password: pePassword.value.trim(),
        cipher: peCipher.value.trim(),
        alterId: peAlterId.value.trim(),
        flow: peFlow.value.trim(),
        obfs: peObfs.value.trim(),
        obfsPassword: peObfsPass.value.trim(),
        congestionController: peCongestion.value.trim(),
        udpRelayMode: peUdpMode.value.trim(),
        sni: peSni.value.trim(),
        clientFingerprint: peFp.value.trim(),
        alpn: peAlpn.value.trim(),
        realityPublicKey: pePbk.value.trim(),
        realityShortId: peSid.value.trim(),
        realityMlkem768: peRealityMlkem.checked,
        network: peNetwork.value.trim().toLowerCase() || 'tcp',
        transportHost: peHost.value.trim(),
        transportPath: pePath.value.trim(),
        grpcServiceName: peGrpc.value.trim(),
        xhttpMode: peXhttpMode.value.trim(),
        tls: peTls.checked,
        skipCertVerify: peSkipCert.checked,
        udp: peUdp.checked,
      },
    };
  };

  const buildPreviewConfig = () => {
    const form = readFormData();
    const c = JSON.parse(JSON.stringify(cfg));
    c.name = form.name;
    c.type = form.type;
    c.server = form.server;
    c.port = Number.isInteger(form.port) ? form.port : cfg.port;
    const f = form.fields;
    const setOrDel = (k, v) => { if (v) c[k] = v; else delete c[k]; };
    setOrDel('uuid', f.uuid);
    setOrDel('username', f.username);
    setOrDel('password', f.password);
    setOrDel('cipher', f.cipher);
    setOrDel('flow', f.flow);
    setOrDel('obfs', f.obfs);
    setOrDel('obfs-password', f.obfsPassword);
    setOrDel('congestion-controller', f.congestionController);
    setOrDel('udp-relay-mode', f.udpRelayMode);
    setOrDel('client-fingerprint', f.clientFingerprint);
    if (f.alterId === '') delete c.alterId;
    else if (Number.isInteger(Number(f.alterId))) c.alterId = Number(f.alterId);
    if (form.type === 'vless' || form.type === 'vmess') c.tls = Boolean(f.tls);
    else if (f.tls) c.tls = true;
    else delete c.tls;
    c.udp = Boolean(f.udp);
    if (f.skipCertVerify) c['skip-cert-verify'] = true;
    else delete c['skip-cert-verify'];
    if (form.type === 'vless' || form.type === 'vmess') {
      delete c.sni;
      setOrDel('servername', f.sni);
    } else {
      delete c.servername;
      setOrDel('sni', f.sni);
    }
    const alpnArr = f.alpn.split(',').map((x) => x.trim()).filter(Boolean);
    if (alpnArr.length) c.alpn = alpnArr;
    else delete c.alpn;
    if (f.realityPublicKey) {
      c['reality-opts'] = { ...(c['reality-opts'] || {}), 'public-key': f.realityPublicKey, 'support-x25519mlkem768': Boolean(f.realityMlkem768) };
      if (f.realityShortId) c['reality-opts']['short-id'] = f.realityShortId;
      else delete c['reality-opts']['short-id'];
    } else {
      delete c['reality-opts'];
    }
    const net = f.network === 'httpupgrade' ? 'ws' : (f.network === 'splithttp' ? 'xhttp' : f.network);
    c.network = net;
    if (net !== 'ws') delete c['ws-opts'];
    if (net !== 'grpc') delete c['grpc-opts'];
    if (net !== 'h2') delete c['h2-opts'];
    if (net !== 'http') delete c['http-opts'];
    if (net !== 'xhttp') delete c['xhttp-opts'];
    if (net === 'ws') {
      const ws = { ...(c['ws-opts'] || {}), path: f.transportPath || '/' };
      if (f.transportHost) ws.headers = { ...(ws.headers || {}), Host: f.transportHost };
      else if (ws.headers) {
        delete ws.headers.Host;
        if (!Object.keys(ws.headers).length) delete ws.headers;
      }
      c['ws-opts'] = ws;
    } else if (net === 'grpc') {
      if (f.grpcServiceName) c['grpc-opts'] = { ...(c['grpc-opts'] || {}), 'grpc-service-name': f.grpcServiceName };
      else delete c['grpc-opts'];
    } else if (net === 'h2') {
      const h2 = { ...(c['h2-opts'] || {}) };
      setOrDel('path', f.transportPath);
      const hosts = f.transportHost.split(',').map((s) => s.trim()).filter(Boolean);
      if (hosts.length) h2.host = hosts; else delete h2.host;
      if (Object.keys(h2).length) c['h2-opts'] = h2; else delete c['h2-opts'];
    } else if (net === 'http') {
      const ho = { ...(c['http-opts'] || {}) };
      const paths = f.transportPath.split(',').map((s) => s.trim()).filter(Boolean);
      if (paths.length) ho.path = paths; else delete ho.path;
      const hosts = f.transportHost.split(',').map((s) => s.trim()).filter(Boolean);
      if (hosts.length) ho.headers = { ...(ho.headers || {}), Host: hosts };
      else if (ho.headers) {
        delete ho.headers.Host;
        if (!Object.keys(ho.headers).length) delete ho.headers;
      }
      if (Object.keys(ho).length) c['http-opts'] = ho; else delete c['http-opts'];
    } else if (net === 'xhttp') {
      const xo = { ...(c['xhttp-opts'] || {}), path: f.transportPath || '/' };
      if (f.transportHost) xo.host = f.transportHost;
      else delete xo.host;
      if (f.xhttpMode) xo.mode = f.xhttpMode;
      else delete xo.mode;
      c['xhttp-opts'] = xo;
    }
    return c;
  };

  const syncRawPreview = () => {
    if (rawJsonDirty) return;
    peRawJson.value = JSON.stringify(buildPreviewConfig(), null, 2);
  };

  const syncFieldVisibility = () => {
    const t = peType.value.toLowerCase();
    const net = peNetwork.value.toLowerCase();
    const hasTransport = ['vless', 'vmess', 'trojan'].includes(t);
    for (const elNode of overlay.querySelectorAll('[data-pe-types]')) {
      const allowedTypes = elNode.dataset.peTypes.split(',');
      let show = allowedTypes.includes(t);
      if (show && elNode.dataset.peNets) {
        const allowedNets = elNode.dataset.peNets.split(',');
        show = hasTransport && allowedNets.includes(net);
      }
      elNode.classList.toggle('hidden', !show);
    }
  };

  const closeModal = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey, true);
    if (REDUCED_MOTION) {
      overlay.remove();
    } else {
      overlay.classList.add('is-closing');
      setTimeout(() => overlay.remove(), 170);
    }
  };

  const submitEdit = async (testAfterSave) => {
    setMsg('');
    let payload;
    if (rawJsonDirty) {
      let parsedRaw;
      try {
        parsedRaw = JSON.parse(peRawJson.value);
      } catch (e) {
        setMsg(`JSON 格式错误：${e?.message || e}`);
        return;
      }
      if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
        setMsg('原始配置必须是 JSON 对象');
        return;
      }
      const rawServer = String(parsedRaw.server || '').trim().replace(/^\[(.+)\]$/, '$1');
      const rawPort = Number(parsedRaw.port);
      if (!rawServer || /\s/.test(rawServer)) {
        setMsg('原始配置中的服务器地址不能为空或包含空格');
        return;
      }
      if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
        setMsg('原始配置中的端口必须是 1-65535 之间的整数');
        return;
      }
      payload = { id: node.id, rawConfig: parsedRaw, testAfterSave };
    } else {
      const form = readFormData();
      if (!form.server || /\s/.test(form.server)) {
        setMsg('服务器地址不能为空或包含空格');
        peServer.focus();
        return;
      }
      if (!Number.isInteger(form.port) || form.port < 1 || form.port > 65535) {
        setMsg('端口必须是 1-65535 之间的整数');
        pePort.focus();
        return;
      }
      if (form.type === 'vmess' && form.fields.alterId !== '') {
        const aid = Number(form.fields.alterId);
        if (!Number.isInteger(aid) || aid < 0 || aid > 65535) {
          setMsg('AlterID 必须是 0-65535 之间的整数');
          peAlterId.focus();
          return;
        }
      }
      payload = {
        id: node.id,
        name: form.name,
        type: form.type,
        server: form.server,
        port: form.port,
        fields: form.fields,
        testAfterSave,
      };
    }

    peSaveBtn.disabled = true;
    peSaveTestBtn.disabled = true;
    peCancelBtn.disabled = true;
    if (testAfterSave) peSaveTestBtn.textContent = '测速中…';
    else peSaveBtn.textContent = '保存中…';

    try {
      const r = await api('/api/proxies/update', payload);
      if (r.ok) {
        if (r.state) {
          reqGen++;
          render(r.state);
        }
        closeModal();
        if (testAfterSave) {
          if (r.testResult?.ok) {
            toast(`已保存节点 · ${r.testResult.latencyMs}ms${r.testResult.exitIp ? ` · 出口 ${r.testResult.exitIp}` : ''}`, 'ok');
          } else {
            toast(`节点已保存（测速未通：${r.testResult?.error || '连接失败'}）`, 'info');
          }
        } else if (r.coreSyncError) {
          toast(`节点已保存（核心未重载：${r.coreSyncError}）`, 'info');
        } else {
          toast(`已保存节点 ${r.node?.name || ''}`, 'ok');
        }
      } else {
        setMsg(r.error || '保存失败');
      }
    } catch (err) {
      setMsg(err?.message || '保存失败');
    } finally {
      if (!closed) {
        peSaveBtn.disabled = false;
        peSaveTestBtn.disabled = false;
        peCancelBtn.disabled = false;
        peSaveBtn.textContent = '保存';
        peSaveTestBtn.textContent = '保存并测速';
      }
    }
  };

  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeModal();
    } else if (e.key === 'Enter' && e.target?.tagName !== 'TEXTAREA' && e.target?.tagName !== 'BUTTON' && e.target?.tagName !== 'SUMMARY') {
      e.preventDefault();
      submitEdit(false);
    }
  }

  overlay.addEventListener('input', (e) => {
    if (e.target === peRawJson) {
      rawJsonDirty = true;
      return;
    }
    syncRawPreview();
  });
  overlay.addEventListener('change', (e) => {
    if (e.target === peType || e.target === peNetwork) {
      syncFieldVisibility();
    }
    if (e.target !== peRawJson) syncRawPreview();
  });

  peRawSync.addEventListener('click', () => {
    rawJsonDirty = false;
    syncRawPreview();
    setMsg('');
  });
  peCloseBtn.addEventListener('click', closeModal);
  peCancelBtn.addEventListener('click', closeModal);
  peSaveBtn.addEventListener('click', () => submitEdit(false));
  peSaveTestBtn.addEventListener('click', () => submitEdit(true));
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeModal();
  });

  syncFieldVisibility();
  syncRawPreview();
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(overlay);
  peServer.focus();
}

dom.accounts.addEventListener('click', (ev) => {
  const trigger = ev.target.closest('button.acct-proxy-select[data-acct-proxy]');
  if (!trigger) return;
  const id = trigger.dataset.acctProxy;
  const curVal = trigger.dataset.value || 'inherit';
  const nodes = lastState?.proxies || [];
  const globalNode = lastState?.globalProxyId ? nodes.find((p) => p.id === lastState.globalProxyId) : null;
  const options = [
    { value: 'inherit', label: `跟随全局 (${globalNode ? globalNode.name : '直连'})` },
    { value: 'direct', label: '仅此账号直连' },
    ...nodes.map((p) => ({
      value: `node:${p.id}`,
      badge: String(p.type || '').toUpperCase(),
      label: p.name,
      meta: p.latencyMs !== null && p.latencyMs !== undefined ? `${p.latencyMs}ms` : '',
    })),
  ];
  openGlassSelect(trigger, {
    options,
    value: curVal,
    onSelect: async (opt) => {
      let proxyMode = 'inherit';
      let proxyId = null;
      if (opt.value === 'direct') {
        proxyMode = 'direct';
      } else if (opt.value.startsWith('node:')) {
        proxyMode = 'node';
        proxyId = opt.value.slice(5);
      }
      setGlassSelectTrigger(trigger, proxyMode === 'node' ? `[${opt.badge}] ${opt.label}` : opt.label, opt.value);
      trigger.disabled = true;
      const r = await api('/api/account/proxy', { id, proxyMode, proxyId });
      trigger.disabled = false;
      if (r.ok && r.state) {
        reqGen++;
        render(r.state);
        toast(proxyMode === 'node' ? '已为该账号分配独立代理' : (proxyMode === 'direct' ? '该账号已设为直连' : '已恢复跟随全局代理'), 'ok');
      } else {
        toast(r.error || '代理设置失败', 'error');
        if (lastState) renderAccounts(lastState);
      }
    },
  });
});

dom.threshold.addEventListener('input', () => {
  dom.thresholdOut.textContent = `${dom.threshold.value}%`;
});

dom.threshold.addEventListener('change', async () => {
  const r = await api('/api/settings', { thresholdPct: Number(dom.threshold.value) });
  if (r.ok && r.state) render(r.state);
  else if (!r.ok) toast(r.error || '保存失败', 'error');
});

dom.saveAdvSettings.addEventListener('click', async () => {
  const pollSec = Math.max(15, Math.min(600, Number(dom.pollSec.value || 60)));
  const cooldownSec = Math.max(10, Math.min(1800, Number(dom.cooldownSec.value || 120)));
  const r = await api('/api/settings', { pollSec, cooldownSec });
  if (r.ok) {
    if (r.state) render(r.state);
    toast('轮询与冷却策略已保存', 'ok');
  } else {
    toast(r.error || '保存失败', 'error');
  }
});

dom.autoPatchToggle?.addEventListener('change', async () => {
  const autoPatchOnUpdate = Boolean(dom.autoPatchToggle.checked);
  const r = await api('/api/settings', { autoPatchOnUpdate });
  if (r.ok) {
    if (r.state) render(r.state);
    toast(autoPatchOnUpdate ? '已开启更新后自动重打补丁' : '已暂停自动重打补丁', 'ok');
  } else {
    dom.autoPatchToggle.checked = !autoPatchOnUpdate;
    toast(r.error || '设置失败', 'error');
  }
});

async function triggerAutopatchAction(mode = 'apply') {
  if (mode === 'restore') {
    const r = await api('/api/autopatch/restore', {});
    if (r.state) render(r.state);
    if (r.ok) {
      toast('已还原 Antigravity 官方原版文件', 'ok');
    } else if (r.locked) {
      toast('Antigravity 正在运行并占用文件，请关闭后运行 launch.ps1 -RestoreOfficial 或 scripts/auto-patch.mjs --restore', 'error', 6500);
    } else {
      toast(r.error || '还原失败', 'error', 5500);
    }
    return;
  }
  if (mode === 'enable-update') {
    const r = await api('/api/autopatch/enable-update', {});
    if (r.state) render(r.state);
    toast(r.ok ? '已恢复 Antigravity 自动更新源' : (r.error || '恢复失败'), r.ok ? 'ok' : 'error');
    return;
  }
  const r = await api('/api/autopatch/apply', { relaunch: true });
  if (!r.ok) {
    toast(r.error || '补丁应用失败', 'error');
    return;
  }
  if (r.relaunching) {
    toast('已预构建补丁，正在应用并重启 Antigravity…', 'ok');
  } else {
    if (r.state) render(r.state);
    toast('客户端补丁与自动更新检查完成', 'ok');
  }
}

dom.autopatchRestoreBtn?.addEventListener('click', async () => {
  dom.autopatchRestoreBtn.disabled = true;
  try {
    await triggerAutopatchAction('restore');
  } finally {
    dom.autopatchRestoreBtn.disabled = false;
  }
});

dom.saveGeminiKey?.addEventListener('click', async () => {
  const geminiApiKey = dom.geminiApiKey?.value?.trim() || '';
  if (!geminiApiKey) {
    toast('请先输入 Google AI Studio API Key (AIza...)', 'error');
    dom.geminiApiKey?.focus();
    return;
  }
  dom.saveGeminiKey.disabled = true;
  try {
    const r = await api('/api/settings', { geminiApiKey });
    if (r.ok) {
      if (dom.geminiApiKey) dom.geminiApiKey.value = '';
      if (r.state) render(r.state);
      toast('已保存 Google AI Studio API Key（合规直连已就绪）', 'ok');
    } else {
      toast(r.error || '保存 API Key 失败', 'error', 5000);
    }
  } finally {
    dom.saveGeminiKey.disabled = false;
  }
});

dom.clearGeminiKey?.addEventListener('click', async () => {
  dom.clearGeminiKey.disabled = true;
  try {
    const r = await api('/api/settings', { geminiApiKey: '' });
    if (r.ok) {
      if (dom.geminiApiKey) dom.geminiApiKey.value = '';
      if (r.state) render(r.state);
      toast('已清除 Gemini 官方 API Key', 'ok');
    } else {
      toast(r.error || '清除失败', 'error');
    }
  } finally {
    dom.clearGeminiKey.disabled = false;
  }
});

dom.autopatchApplyBtn?.addEventListener('click', async () => {
  const mode = dom.autopatchApplyBtn.dataset.mode || 'apply';
  dom.autopatchApplyBtn.disabled = true;
  try {
    await triggerAutopatchAction(mode);
  } finally {
    dom.autopatchApplyBtn.disabled = false;
  }
});

dom.autopatchCheckBtn?.addEventListener('click', async () => {
  dom.autopatchCheckBtn.disabled = true;
  try {
    const r = await api('/api/autopatch/status', { force: true });
    if (r.state) render(r.state);
    const ps = r.patchStatus;
    if (!ps?.installed) {
      toast('未检测到本机 Antigravity 客户端', 'info');
    } else if (ps.needsRepatch) {
      await triggerAutopatchAction('apply');
    } else if (!ps.appUpdateEnabled) {
      await triggerAutopatchAction('enable-update');
    } else {
      toast(`v${ps.version || ''} 补丁完整且自动更新已开启`, 'ok');
    }
  } finally {
    dom.autopatchCheckBtn.disabled = false;
  }
});

// Filter / sort / search
dom.filterBar.addEventListener('click', (ev) => {
  const chip = ev.target.closest('button[data-filter]');
  if (!chip) return;
  activeFilter = chip.dataset.filter;
  dom.filterBar.querySelectorAll('.chip').forEach((c) => {
    const on = c === chip;
    c.classList.toggle('is-active', on);
    c.setAttribute('aria-selected', String(on));
  });
  moveFilterIndicator();
  if (lastState) renderAccounts(lastState);
});

if (window.ResizeObserver && dom.filterBar) {
  let filterIndRaf = 0;
  new ResizeObserver(() => {
    if (filterIndRaf) return;
    filterIndRaf = requestAnimationFrame(() => {
      filterIndRaf = 0;
      moveFilterIndicator();
    });
  }).observe(dom.filterBar);
}

dom.tokenRangeBar?.addEventListener('click', (ev) => {
  const chip = ev.target.closest('button.tr-chip[data-range]');
  if (!chip) return;
  const nextRange = chip.dataset.range;
  if (!(nextRange in TOKEN_RANGE_LABELS) || nextRange === activeTokenRange) return;
  activeTokenRange = nextRange;
  lastServerTokenRange = nextRange;
  try { localStorage.setItem('ag_pool_token_range', nextRange); } catch { /* ignore */ }
  if (lastState) {
    renderHeader(lastState);
    renderTokenRangeBar(lastState);
    renderAccounts(lastState);
  }
  api('/api/settings', { tokenRange: nextRange }).catch(() => {});
});

dom.tokenRangeToggle?.addEventListener('click', () => {
  tokenCardExpanded = !tokenCardExpanded;
  if (lastState) {
    renderTokenRangeBar(lastState);
  } else {
    dom.tokenRangeBar?.classList.toggle('is-expanded', tokenCardExpanded);
    dom.tokenRangeToggle.setAttribute('aria-expanded', String(tokenCardExpanded));
    dom.tokenRangeDetailWrap?.classList.toggle('is-open', tokenCardExpanded);
    if (dom.tokenRangeExpandHint) dom.tokenRangeExpandHint.textContent = tokenCardExpanded ? '收起' : '明细';
    if (tokenCardExpanded && dom.tokenRangeModels) {
      window.ReactBits?.mountPixelCards?.(dom.tokenRangeModels);
    }
  }
});

dom.tokenRangeReset?.addEventListener('click', async (ev) => {
  ev.stopPropagation();
  const ok = await confirmInline({
    title: '清空全部 Token 统计',
    body: '确定要清空所有账号与模型的 Token 统计记录吗？',
    confirmLabel: '清空',
    danger: true,
  });
  if (!ok) return;
  dom.tokenRangeReset.disabled = true;
  try {
    const r = await api('/api/token-usage/reset', {});
    if (r.ok && r.state) {
      reqGen++;
      render(r.state);
      toast('已清空全部模型 Token 统计', 'ok');
    } else {
      toast(r.error || '清空失败', 'error');
    }
  } finally {
    dom.tokenRangeReset.disabled = false;
  }
});

dom.sortBtn.addEventListener('click', () => {
  sortIdx = (sortIdx + 1) % SORT_MODES.length;
  dom.sortLabel.textContent = SORT_MODES[sortIdx].label;
  if (lastState) renderAccounts(lastState);
});

dom.searchInput.addEventListener('input', () => {
  searchQuery = dom.searchInput.value.trim();
  if (lastState) renderAccounts(lastState);
});

// Account card actions with optimistic UI
dom.accounts.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-act]');
  if (!btn) return;
  const id = btn.dataset.id;
  const act = btn.dataset.act;

  if (act === 'toggle-detail') {
    const willOpen = !expandedIds.has(id);
    if (willOpen) expandedIds.add(id);
    else expandedIds.delete(id);
    const cardEl = btn.closest('.acct');
    const wrap = cardEl?.querySelector(`.acct-details-wrap[data-detail-for="${CSS.escape(id)}"]`);
    if (wrap) {
      wrap.classList.toggle('is-open', willOpen);
      const path = btn.querySelector('path');
      if (path) path.setAttribute('d', willOpen ? 'M3.5 8.5 7 5l3.5 3.5' : 'M3.5 5.5 7 9l3.5-3.5');
      btn.title = willOpen ? '收起详情' : '详情与备注';
      if (willOpen) window.ReactBits?.mountPixelCards?.(wrap);
      const acctObj = lastState?.accounts?.find((x) => x.id === id);
      cardEl._lastHtml = acctObj && lastState ? buildAccountInnerHtml(acctObj, lastState) : null;
    } else if (lastState) {
      renderAccounts(lastState);
    }
    return;
  }

  if (act === 'bind-current' && CURRENT_CONV_ID) {
    const already = lastState?.conversationBindings?.[CURRENT_CONV_ID] === id;
    const nextAccId = already ? null : id;
    const r = await api('/api/conversation/bind', { conversationId: CURRENT_CONV_ID, accountId: nextAccId });
    if (r.ok && r.state) {
      reqGen++;
      render(r.state);
      toast(nextAccId ? `本对话已锁定到 ${r.email || '此账号'}` : '已取消本对话账号锁定', 'ok');
    } else if (!r.ok) {
      toast(r.error || '操作失败', 'error');
    }
    return;
  }

  if (act === 'refresh-one') {
    if (refreshingIds.has(id)) return;
    refreshingIds.add(id);
    if (lastState) renderAccounts(lastState);
    try {
      const r = await api('/api/refresh', { id, force: true, forceCatalog: true });
      refreshingIds.delete(id);
      if (r.ok && r.state) {
        reqGen++;
        render(r.state);
        toast('账号额度与权限已刷新', 'ok', 2200);
      } else {
        if (lastState) renderAccounts(lastState);
        toast(r.error || '刷新失败', 'error');
      }
    } catch (e) {
      refreshingIds.delete(id);
      if (lastState) renderAccounts(lastState);
      toast(e.message, 'error');
    }
    return;
  }

  if (act === 'switch') {
    const snapshot = lastState ? JSON.parse(JSON.stringify(lastState)) : null;
    const isCompliant = lastState?.compliance?.mode === 'compliant';
    const isHot = !isCompliant && Boolean(lastState?.relay?.active || (lastState?.hostApp === 'mathmodel' && lastState?.relay?.listening));
    const targetAcct = lastState?.accounts?.find((a) => a.id === id);

    // Optimistic UI for instant hot switching
    if (isHot && targetAcct && lastState) {
      lastState.accounts.forEach((a) => { a.isActive = a.id === id; });
      lastState.active = { email: targetAcct.email, source: 'relay', inPool: true, id };
      render(lastState);
      pulseActiveSwitch(id);
    } else {
      btn.disabled = true;
      btn.textContent = '切换中…';
    }

    const r = await api('/api/switch', { id });
    if (r.ok) {
      reqGen++;
      if (r.state) render(r.state);
      else await load({ silent: true });
      pulseActiveSwitch(id);
      const usedLevel = r.result?.usedLevel;
      const mode = r.mode === 'hot'
        ? '热切换'
        : (usedLevel === 'cred-only' || r.mode === 'credential'
          ? '凭据切换'
          : (usedLevel === 'soft' || r.mode === 'soft' ? '平滑切换' : '已重启切换'));
      toast(
        r.mode === 'hot'
          ? `已热切到 ${r.result?.email || targetAcct?.email || ''}（不中断会话，继承当前上下文）`
          : `已切到 ${r.result?.email || targetAcct?.email || ''}（${mode}）`,
        'ok'
      );
    } else {
      if (snapshot) render(snapshot);
      toast(`切换失败：${r.result?.error || r.error || '未知错误'}`, 'error', 5500);
    }
    return;
  }

  if (act === 'reauth') {
    const email = btn.dataset.email || '';
    openPanel(dom.addPanel);
    beginOAuth({ reauthFor: email });
    return;
  }

  if (act === 'save-note') {
    const card = btn.closest('.acct');
    const noteInput = card?.querySelector('.note-input');
    const note = noteInput ? noteInput.value.trim() : '';
    const acct = lastState?.accounts?.find((a) => a.id === id);
    const prevNote = acct ? acct.note : null;
    if (acct) { acct.note = note || null; renderAccounts(lastState); }
    const r = await api('/api/account', { id, action: 'rename', note });
    if (r.ok && r.state) {
      reqGen++;
      render(r.state);
      toast('备注已更新', 'ok', 2000);
    } else if (!r.ok) {
      if (acct) { acct.note = prevNote; renderAccounts(lastState); }
      toast(r.error || '备注保存失败', 'error');
    }
    return;
  }

  if (act === 'reset-tokens') {
    const acct = (lastState?.accounts || []).find((x) => x.id === id);
    const ok = await confirmInline({
      title: '清零 Token 统计',
      body: `确定要清空 ${acct?.email || '此账号'} 的全部模型 Token 统计记录吗？`,
      confirmLabel: '清零',
      danger: true,
    });
    if (!ok) return;
    const r = await api('/api/token-usage/reset', { id });
    if (r.ok && r.state) {
      reqGen++;
      render(r.state);
      toast(`已清零 ${acct?.email || '账号'} 的 Token 统计`, 'ok');
    } else {
      toast(r.error || '清零失败', 'error');
    }
    return;
  }

  if (act === 'pin' || act === 'unpin' || act === 'enable' || act === 'disable') {
    const snapshot = lastState ? JSON.parse(JSON.stringify(lastState)) : null;
    const acct = lastState?.accounts?.find((a) => a.id === id);
    if (acct) {
      if (act === 'pin' || act === 'unpin') acct.pinned = act === 'pin';
      else acct.disabled = act === 'disable';
      render(lastState);
    }
    const r = await api('/api/account', { id, action: act });
    if (r.ok && r.state) {
      reqGen++;
      render(r.state);
    } else if (!r.ok) {
      if (snapshot) render(snapshot);
      toast(r.error || '操作失败', 'error');
    }
    return;
  }

  if (act === 'delete') {
    if (exitingDeleteIds.has(id)) return;
    const acct = (lastState?.accounts || []).find((x) => x.id === id);
    const ok = await confirmInline({
      title: '删除账号',
      body: `${acct?.email || '这个账号'} 将从账号池移除。\n不会退出 Antigravity 当前登录，移除后可在 60 秒内撤销。`,
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok) return;

    exitingDeleteIds.add(id);
    const cardEl = dom.accounts.querySelector(`.acct[data-id="${CSS.escape(id)}"]`);
    if (cardEl) cardEl.classList.add('is-exiting');

    const snapshot = lastState ? JSON.parse(JSON.stringify(lastState)) : null;

    try {
      const [r] = await Promise.all([
        api('/api/account', { id, action: 'delete' }),
        new Promise((resolve) => setTimeout(resolve, 150)),
      ]);
      exitingDeleteIds.delete(id);
      if (r.ok) {
        expandedIds.delete(id);
        reqGen++;
        if (r.state) {
          render(r.state);
        } else {
          const stale = dom.accounts.querySelector(`.acct[data-id="${CSS.escape(id)}"]`);
          if (stale) {
            window.ReactBits?.unmountPixelCards?.(stale);
            stale.remove();
          }
        }
        toast(`已移除 ${acct?.email || '账号'}`, 'ok', 6000, r.undoToken ? {
          label: '撤销',
          onClick: async () => {
            const rr = await api('/api/account', { action: 'restore', undoToken: r.undoToken });
            if (rr.ok && rr.state) {
              reqGen++;
              render(rr.state);
              toast(`已恢复 ${rr.email}`, 'ok');
            } else {
              toast(rr.error || '撤销失败', 'error');
            }
          },
        } : null);
      } else {
        cardEl?.classList.remove('is-exiting');
        if (snapshot) render(snapshot);
        toast(r.error || '删除失败', 'error');
      }
    } catch (err) {
      exitingDeleteIds.delete(id);
      cardEl?.classList.remove('is-exiting');
      if (snapshot) render(snapshot);
      toast(err?.message || '删除失败', 'error');
    }
  }
});

// Enter key saves note inside card
dom.accounts.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && ev.target.classList?.contains('note-input')) {
    ev.preventDefault();
    const id = ev.target.dataset.id;
    const btn = dom.accounts.querySelector(`button[data-act="save-note"][data-id="${CSS.escape(id)}"]`);
    btn?.click();
  }
});

function confirmInline({ title, body, confirmLabel = '确定', danger = false }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'dialog-overlay';
    overlay.innerHTML = `
      <div class="dialog glass-surface glass-modal" role="dialog" aria-modal="true" aria-labelledby="dlg-title">
        <h3 id="dlg-title">${esc(title)}</h3>
        <p>${esc(body).replace(/\n/g, '<br>')}</p>
        <div class="dialog-actions">
          <button class="btn" data-dlg="cancel">取消</button>
          <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-dlg="ok">${esc(confirmLabel)}</button>
        </div>
      </div>`;

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      if (REDUCED_MOTION) {
        overlay.remove();
        resolve(value);
      } else {
        overlay.classList.add('is-closing');
        setTimeout(() => {
          overlay.remove();
          resolve(value);
        }, 170);
      }
    };

    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      else if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    }

    overlay.addEventListener('click', (e) => {
      const act = e.target.closest('[data-dlg]')?.dataset.dlg;
      if (act === 'ok') finish(true);
      else if (act === 'cancel' || e.target === overlay) finish(false);
    });

    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(overlay);
    overlay.querySelector('[data-dlg="ok"]').focus();
  });
}

// ---------------------------------------------------------------- add & oauth

dom.addBtn.addEventListener('click', () => {
  const opening = dom.addPanel.classList.contains('hidden');
  if (opening) {
    openPanel(dom.addPanel);
    dom.oauthStart.focus();
  } else {
    closePanel(dom.addPanel);
    stopOAuthPoll();
  }
});

dom.addClose.addEventListener('click', () => {
  closePanel(dom.addPanel);
  stopOAuthPoll();
  dom.addMsg.classList.add('hidden');
});

let oauthFlowId = null;
let oauthTimer = null;
let lastOAuthUrl = null;

function stopOAuthPoll() {
  if (oauthTimer) { clearInterval(oauthTimer); oauthTimer = null; }
}

function showOAuthProgress(on, text = null, account = null) {
  dom.oauthProgress.classList.toggle('hidden', !on);
  dom.oauthStart.classList.toggle('hidden', on);
  if (text) dom.oauthStatus.textContent = text;
  if (account !== null) dom.oauthAccount.textContent = account;
}

async function beginOAuth({ reauthFor = null } = {}) {
  dom.oauthStart.disabled = true;
  lastOAuthUrl = null;
  showOAuthProgress(true, '正在打开浏览器…', reauthFor || '');

  const r = reauthFor
    ? await api('/api/oauth/reauth', { email: reauthFor })
    : await api('/api/oauth/start', {});

  dom.oauthStart.disabled = false;

  if (!r.ok) {
    showOAuthProgress(false);
    toast(r.error || '无法启动授权', 'error', 6000);
    return;
  }

  oauthFlowId = r.flowId;
  lastOAuthUrl = r.authUrl || null;
  showOAuthProgress(true, '等待浏览器授权…', reauthFor ? `重新授权 ${reauthFor}` : '');
  if (r.browserError) toast(r.browserError || '未能自动打开浏览器，请复制链接打开', 'error', 6000);

  pollOAuth();
  stopOAuthPoll();
  oauthTimer = setInterval(pollOAuth, 1500);
}

async function pollOAuth() {
  if (!oauthFlowId) return;
  let r;
  try {
    r = await api('/api/oauth/poll', { flowId: oauthFlowId });
  } catch {
    return;
  }
  if (!r.ok) {
    stopOAuthPoll();
    showOAuthProgress(false);
    toast(r.error || '授权状态读取失败', 'error');
    return;
  }

  if (r.authUrl) lastOAuthUrl = r.authUrl;
  if (r.email) dom.oauthAccount.textContent = r.email;

  if (r.status === 'done') {
    stopOAuthPoll();
    oauthFlowId = null;
    showOAuthProgress(false);
    closePanel(dom.addPanel);
    if (r.state) {
      reqGen++;
      render(r.state);
    }
    toast(`已添加 ${r.email}`, 'ok');
    setTimeout(() => load({ silent: true, slim: true }), 1800);
    return;
  }

  if (r.status === 'pending' || r.status === 'exchanging') {
    dom.oauthStatus.textContent = r.status === 'exchanging' ? '正在换取凭据…' : '等待浏览器授权…';
    return;
  }

  stopOAuthPoll();
  oauthFlowId = null;
  showOAuthProgress(false);
  toast(r.error || (r.status === 'cancelled' ? '已取消' : '授权失败'), 'error', 6000);
}

dom.oauthStart.addEventListener('click', () => beginOAuth());
dom.oauthCopy.addEventListener('click', async () => {
  if (!lastOAuthUrl) {
    toast('暂无可复制的授权链接', 'error');
    return;
  }
  try {
    await navigator.clipboard?.writeText(lastOAuthUrl);
    toast('已复制 OAuth 授权链接到剪贴板', 'ok');
  } catch {
    prompt('请复制下方链接在浏览器打开：', lastOAuthUrl);
  }
});
dom.oauthReopen.addEventListener('click', async () => {
  if (!oauthFlowId) return;
  const r = await api('/api/oauth/reopen', { flowId: oauthFlowId });
  if (r.authUrl) lastOAuthUrl = r.authUrl;
  if (!r.ok) toast(r.error || '无法重新打开', 'error');
});
dom.oauthCancel.addEventListener('click', async () => {
  if (oauthFlowId) await api('/api/oauth/cancel', { flowId: oauthFlowId });
  stopOAuthPoll();
  oauthFlowId = null;
  showOAuthProgress(false);
  closePanel(dom.addPanel);
});

dom.addSubmit.addEventListener('click', async () => {
  const token = dom.tokenInput.value.trim();
  if (!token) {
    dom.addMsg.textContent = '请粘贴 refresh token 或 JSON';
    dom.addMsg.className = 'msg error';
    dom.addMsg.classList.remove('hidden');
    return;
  }
  dom.addSubmit.disabled = true;
  setBtnLabel(dom.addSubmit, '验证中…');
  try {
    const r = await api('/api/add-token', { token });
    if (r.ok) {
      reqGen++;
      if (r.state) render(r.state);
      const summary = r.added + r.updated > 1
        ? `成功导入 ${r.added + r.updated} 个账号${r.failed ? `（失败 ${r.failed}）` : ''}`
        : `已添加 ${r.email}`;
      dom.addMsg.textContent = summary;
      dom.addMsg.className = 'msg ok';
      dom.addMsg.classList.remove('hidden');
      dom.tokenInput.value = '';
      toast(summary, 'ok');
      setTimeout(() => load({ silent: true, slim: true }), 1800);
    } else {
      dom.addMsg.textContent = r.error || '添加失败';
      dom.addMsg.className = 'msg error';
      dom.addMsg.classList.remove('hidden');
    }
  } finally {
    dom.addSubmit.disabled = false;
    setBtnLabel(dom.addSubmit, '验证并添加');
  }
});

// ------------------------------------------------------------ diagnostics

async function loadDiagnostics() {
  dom.diagBody.innerHTML = '<div class="muted">正在收集诊断数据…</div>';
  const r = await api('/api/diagnostics');
  if (!r.ok) {
    dom.diagBody.innerHTML = `<div class="msg error">${esc(r.error || '诊断读取失败')}</div>`;
    return;
  }
  const cache = r.dpapiCache || {};
  const rh = r.relayHealth || {};
  const tu = r.tokenUsageByRange?.all || r.tokenUsage || {};
  const tuCur = r.tokenUsageByRange?.[activeTokenRange] || tu;
  const rangeLabel = TOKEN_RANGE_LABELS[activeTokenRange] || '永久';
  const envDesc = r.env?.isRemoteSsh
    ? `SSH 远程 (${r.env.hostname || r.env.platform})`
    : `本地 (${r.env?.platform || 'win32'})`;
  const tokSummaryText = tu.totalTokens
    ? (activeTokenRange === 'all'
      ? `${fmtTokens(tu.totalTokens)}（${tu.modelCount || 0} 个模型 · ${tu.requests || 0} 次）`
      : `${rangeLabel} ${fmtTokens(tuCur.totalTokens || 0)} / 永久 ${fmtTokens(tu.totalTokens)}（${tu.modelCount || 0} 个模型 · ${tu.requests || 0} 次）`)
    : '暂无记录';
  const isMathModel = lastState?.hostApp === 'mathmodel';
  const comp = r.compliance || {};
  const rows = [
    ['运行环境', envDesc],
    ['合规模式', comp.mode === 'compliant' ? '开启（纯网络代理 + 官方 ACP / API）' : '兼容旧版'],
    ['Antigravity CLI', comp.agyCli?.installed ? `已安装 ${comp.agyCli.version || ''} (agy acp)`.trim() : '未安装'],
    ['Gemini 官方 Key', comp.geminiApiKeyConfigured ? (comp.geminiApiKeyMasked || '已配置') : (comp.agyCli?.installed ? '无需（走 agy ACP）' : '未配置')],
    ['官方申诉表单', comp.appealUrl || 'https://forms.gle/hGzM9MEUv2azZsrb9'],
    ['账号数量', `${r.poolCount ?? 0}`],
    ['中继/网关状态', r.relay?.listening ? (comp.mode === 'compliant' ? (isMathModel ? `遥测/API 服务 :${r.relay.port}` : `纯网络代理 :${r.relay?.appProxyPort || 24088}`) : (r.relay?.active ? `热切换在线 :${r.relay.port}` : '就绪未接入')) : '未启用'],
    ['累计 Token', tokSummaryText],
    ['密钥缓存', `${cache.size ?? 0} 项 · 命中 ${cache.hits ?? 0} / 穿透 ${cache.misses ?? 0}`],
    ['本机凭据登录', r.backend?.credential?.email || '未读取'],
    ['内置代理引擎', r.proxy?.core?.running ? `mihomo ${r.proxy.core.version || ''} :${r.proxy.core.ctrlPort} (${r.proxy.nodeCount} 节点)` : (r.proxy?.core?.installed ? `已安装 (${r.proxy.nodeCount} 节点)` : '未安装')],
    ['全局 / 独立代理', `${r.proxy?.globalProxyName || '直连'} · 独立覆盖 ${r.proxy?.accountOverrides ?? 0} 个`],
    ['客户端本地代理', r.relay?.appProxyUrl ? `${r.relay.appProxyUrl} (${r.appProxy?.attached ? '已接入' : (isMathModel ? '仅 Antigravity 使用' : '需通过 launch 启动')})` : '未启用'],
    ['Sidecar 启动', fmtAgo(r.startedAt)],
  ];
  dom.diagBody.innerHTML = rows.map(([k, v]) =>
    `<div class="diag-kv"><span>${esc(k)}</span><b>${esc(v)}</b></div>`
  ).join('');
}

dom.diagBtn.addEventListener('click', () => {
  openPanel(dom.diagOverlay);
  loadDiagnostics();
});

dom.diagResetTokens?.addEventListener('click', async () => {
  const ok = await confirmInline({
    title: '清空全部 Token 统计',
    body: '确定要清空所有账号与模型的 Token 统计记录吗？',
    confirmLabel: '清空',
    danger: true,
  });
  if (!ok) return;
  dom.diagResetTokens.disabled = true;
  try {
    const r = await api('/api/token-usage/reset', {});
    if (r.ok && r.state) {
      reqGen++;
      render(r.state);
      await loadDiagnostics();
      toast('已清空全部模型 Token 统计', 'ok');
    } else {
      toast(r.error || '清空失败', 'error');
    }
  } finally {
    dom.diagResetTokens.disabled = false;
  }
});

dom.diagClose.addEventListener('click', () => closePanel(dom.diagOverlay));
dom.diagOverlay.addEventListener('click', (e) => {
  if (e.target === dom.diagOverlay) closePanel(dom.diagOverlay);
});

dom.diagExport.addEventListener('click', async () => {
  const data = await api('/api/export');
  const json = JSON.stringify(data, null, 2);
  try {
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `antigravity-pool-snapshot-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已导出脱敏快照 JSON', 'ok');
  } catch {
    await navigator.clipboard?.writeText(json).catch(() => {});
    toast('已复制脱敏快照到剪贴板', 'ok');
  }
});

// ------------------------------------------------------------ logs & boot

dom.logToggle.addEventListener('click', () => {
  const open = dom.logBodyWrap.classList.toggle('is-open');
  dom.logToggle.setAttribute('aria-expanded', String(open));
  dom.logToggle.classList.toggle('open', open);
});

load();
schedulePoll();
scheduleSpeedPoll(400);
