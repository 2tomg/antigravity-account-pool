/* ag-pool-mathmodel-v1 */
(() => {
  if (window.__AG_POOL_MATHMODEL_INJECTED__) return;
  window.__AG_POOL_MATHMODEL_INJECTED__ = true;

  const RELAY_URL = 'http://127.0.0.1:18090';
  const UI_URL = 'http://127.0.0.1:18091';
  const WIDTH_KEY = 'ag_pool_mathmodel_drawer_width';

  let drawerOpen = false;
  let iframeLoadedUrl = null;
  let drawerWidth = 460;
  let navBtnEl = null;
  try {
    const saved = Number(localStorage.getItem(WIDTH_KEY));
    if (Number.isFinite(saved) && saved >= 360 && saved <= 760) drawerWidth = saved;
  } catch {}

  function currentTheme() {
    return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  }

  function formatTokRate(tokPerSec) {
    const v = Number(tokPerSec || 0);
    if (!Number.isFinite(v) || v <= 0) return '';
    if (v >= 1000) return `${(v / 1000).toFixed(2)}K tok/s`;
    if (v >= 100) return `${Math.round(v)} tok/s`;
    return `${v.toFixed(1)} tok/s`;
  }

  function themePalette(theme) {
    if (theme === 'light') {
      return {
        bg: '#f7f5f0',
        headerBg: '#efece4',
        border: 'rgba(28, 32, 28, 0.12)',
        fg: '#1b1f1b',
        muted: '#656963',
        btnBg: 'rgba(28, 32, 28, 0.06)',
        btnHover: 'rgba(28, 32, 28, 0.12)',
        accent: '#0d7f63',
        accentBg: 'rgba(13, 127, 99, 0.12)',
        shadow: '-12px 0 38px rgba(0, 0, 0, 0.18)',
      };
    }
    return {
      bg: '#101218',
      headerBg: '#161922',
      border: 'rgba(255, 255, 255, 0.11)',
      fg: '#eceff4',
      muted: '#9aa3b2',
      btnBg: 'rgba(255, 255, 255, 0.08)',
      btnHover: 'rgba(255, 255, 255, 0.15)',
      accent: '#34d399',
      accentBg: 'rgba(52, 211, 153, 0.14)',
      shadow: '-12px 0 42px rgba(0, 0, 0, 0.55)',
    };
  }

  function applyDrawerTheme() {
    const theme = currentTheme();
    const pal = themePalette(theme);
    const drawer = document.getElementById('ag-pool-drawer');
    const hdr = document.getElementById('ag-pool-drawer-hdr');
    const title = document.getElementById('ag-pool-drawer-title');
    const badge = document.getElementById('ag-pool-gw-badge');
    const statusBar = document.getElementById('ag-pool-sync-banner');
    if (drawer) {
      drawer.style.background = pal.bg;
      drawer.style.color = pal.fg;
      drawer.style.borderLeftColor = pal.border;
      drawer.style.boxShadow = pal.shadow;
    }
    if (hdr) {
      hdr.style.background = pal.headerBg;
      hdr.style.borderBottomColor = pal.border;
    }
    if (title) title.style.color = pal.fg;
    if (badge) {
      badge.style.color = pal.accent;
      badge.style.background = pal.accentBg;
      badge.style.borderColor = pal.border;
    }
    if (statusBar) {
      statusBar.style.borderBottomColor = pal.border;
      statusBar.style.color = pal.muted;
    }
    for (const btn of document.querySelectorAll('.ag-pool-hdr-btn')) {
      btn.style.background = pal.btnBg;
      btn.style.color = pal.fg;
      btn.style.borderColor = pal.border;
    }
    const iframe = document.getElementById('ag-pool-iframe');
    if (iframe && iframe.contentWindow) {
      try {
        iframe.contentWindow.postMessage({ type: 'ag-pool-theme', theme }, '*');
      } catch {}
    }
  }

  function ensureDrawerDom() {
    if (document.getElementById('ag-pool-drawer')) return;

    const backdrop = document.createElement('div');
    backdrop.id = 'ag-pool-backdrop';
    backdrop.style.cssText = [
      'position:fixed', 'inset:0', 'z-index:9989',
      'background:rgba(0,0,0,0.32)', 'backdrop-filter:blur(2px)',
      'display:none', 'opacity:0', 'transition:opacity 160ms ease',
    ].join(';');
    backdrop.addEventListener('click', () => setDrawerOpen(false));

    const drawer = document.createElement('aside');
    drawer.id = 'ag-pool-drawer';
    drawer.style.cssText = [
      'position:fixed', 'top:0', 'right:0', 'bottom:0',
      `width:${drawerWidth}px`, 'max-width:92vw', 'min-width:360px',
      'z-index:9990', 'display:flex', 'flex-direction:column',
      'border-left:1px solid rgba(255,255,255,0.12)',
      'transform:translateX(102%)', 'transition:transform 200ms cubic-bezier(0.22,1,0.36,1)',
      'pointer-events:auto',
    ].join(';');

    const resizer = document.createElement('div');
    resizer.title = '拖拽调整面板宽度';
    resizer.style.cssText = 'position:absolute;left:-4px;top:0;bottom:0;width:8px;cursor:ew-resize;z-index:5;';
    resizer.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const startW = drawer.getBoundingClientRect().width;
      const iframe = document.getElementById('ag-pool-iframe');
      if (iframe) iframe.style.pointerEvents = 'none';
      const onMove = (mv) => {
        const nextW = Math.max(360, Math.min(760, Math.round(startW + (startX - mv.clientX))));
        drawerWidth = nextW;
        drawer.style.width = `${nextW}px`;
      };
      const onUp = () => {
        if (iframe) iframe.style.pointerEvents = '';
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        try { localStorage.setItem(WIDTH_KEY, String(drawerWidth)); } catch {}
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    const hdr = document.createElement('div');
    hdr.id = 'ag-pool-drawer-hdr';
    hdr.style.cssText = [
      'height:44px', 'shrink:0', 'flex-shrink:0', 'padding:0 12px',
      'display:flex', 'align-items:center', 'justify-content:space-between', 'gap:8px',
      'border-bottom:1px solid rgba(255,255,255,0.1)',
      '-webkit-app-region:no-drag', 'user-select:none',
    ].join(';');

    const left = document.createElement('div');
    left.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:0;';

    const title = document.createElement('span');
    title.id = 'ag-pool-drawer-title';
    title.textContent = 'Antigravity 账号池';
    title.style.cssText = 'font-size:13px;font-weight:600;white-space:nowrap;';

    const gwBadge = document.createElement('span');
    gwBadge.id = 'ag-pool-gw-badge';
    gwBadge.textContent = 'ACP :18090';
    gwBadge.title = 'Antigravity CLI (ACP 合规) 与遥测端口';
    gwBadge.style.cssText = 'font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;border:1px solid transparent;white-space:nowrap;';

    left.appendChild(title);
    left.appendChild(gwBadge);

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;align-items:center;gap:6px;flex-shrink:0;';

    function mkBtn(label, titleText, onClick) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ag-pool-hdr-btn';
      b.textContent = label;
      b.title = titleText;
      b.style.cssText = [
        'height:26px', 'padding:0 9px', 'border-radius:7px',
        'font-size:11.5px', 'font-weight:500', 'cursor:pointer',
        'border:1px solid rgba(255,255,255,0.12)', 'transition:opacity 120ms',
      ].join(';');
      b.addEventListener('click', onClick);
      return b;
    }

    const syncBanner = document.createElement('div');
    syncBanner.id = 'ag-pool-sync-banner';
    syncBanner.style.cssText = 'display:none;padding:6px 12px;font-size:11.5px;border-bottom:1px solid transparent;align-items:center;justify-content:space-between;gap:8px;';

    const syncBtn = mkBtn('同步模型', '从官方 Antigravity CLI (agy models) 拉取最新模型写入 MathModel 配置', async () => {
      syncBtn.disabled = true;
      const old = syncBtn.textContent;
      syncBtn.textContent = '同步中...';
      try {
        const res = await fetch(`${UI_URL}/api/mathmodel/sync-provider`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ noBackup: true }),
        });
        const j = await res.json();
        syncBanner.style.display = 'flex';
        if (j?.ok) {
          syncBanner.innerHTML = '';
          const msg = document.createElement('span');
          msg.textContent = `已同步 ${j.modelCount} 个模型（首选 ${j.preferredModel}），刷新界面生效。`;
          const relBtn = document.createElement('button');
          relBtn.type = 'button';
          relBtn.textContent = '立即刷新';
          relBtn.style.cssText = 'padding:2px 8px;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer;font-size:11px;';
          relBtn.addEventListener('click', () => location.reload());
          syncBanner.appendChild(msg);
          syncBanner.appendChild(relBtn);
        } else {
          syncBanner.textContent = `同步失败: ${j?.error || '未知错误'}`;
        }
      } catch (err) {
        syncBanner.style.display = 'flex';
        syncBanner.textContent = `无法连接账号池服务 (${UI_URL}): ${err?.message || err}`;
      } finally {
        syncBtn.disabled = false;
        syncBtn.textContent = old;
      }
    });

    const reloadBtn = mkBtn('刷新', '重新加载账号池界面', () => {
      iframeLoadedUrl = null;
      loadIframe(true);
    });

    const closeBtn = mkBtn('关闭', '收起面板 (Esc)', () => setDrawerOpen(false));

    actions.appendChild(syncBtn);
    actions.appendChild(reloadBtn);
    actions.appendChild(closeBtn);
    hdr.appendChild(left);
    hdr.appendChild(actions);

    const body = document.createElement('div');
    body.style.cssText = 'position:relative;flex:1;min-height:0;overflow:hidden;';

    const loadingNotice = document.createElement('div');
    loadingNotice.id = 'ag-pool-loading';
    loadingNotice.style.cssText = 'position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;text-align:center;font-size:12.5px;';
    loadingNotice.textContent = '正在连接 Antigravity 账号池服务...';

    const iframe = document.createElement('iframe');
    iframe.id = 'ag-pool-iframe';
    iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;background:transparent;';

    body.appendChild(loadingNotice);
    body.appendChild(iframe);

    drawer.appendChild(resizer);
    drawer.appendChild(hdr);
    drawer.appendChild(syncBanner);
    drawer.appendChild(body);

    document.body.appendChild(backdrop);
    document.body.appendChild(drawer);
    applyDrawerTheme();
  }

  async function loadIframe(force = false) {
    ensureDrawerDom();
    const targetUrl = `${UI_URL}/?host=mathmodel&theme=${encodeURIComponent(currentTheme())}`;
    const iframe = document.getElementById('ag-pool-iframe');
    const loading = document.getElementById('ag-pool-loading');
    if (!iframe) return;

    if (!force && iframeLoadedUrl && iframe.src) {
      applyDrawerTheme();
      return;
    }

    if (loading) {
      loading.style.display = 'flex';
      loading.textContent = '正在连接 Antigravity 账号池服务...';
    }

    let ok = false;
    for (let i = 0; i < 10; i++) {
      try {
        const r = await fetch(`${UI_URL}/__standalone/health`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) {
          ok = true;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 350));
    }

    if (!ok) {
      if (loading) {
        loading.innerHTML = '<span>账号池本地界面服务（:18091）尚未响应。</span><span style="opacity:0.7;font-size:11.5px;">请确认已安装 Node.js 或重启 MathModel。</span>';
      }
      return;
    }

    iframe.onload = () => {
      if (loading) loading.style.display = 'none';
      applyDrawerTheme();
    };
    iframeLoadedUrl = targetUrl;
    iframe.src = targetUrl;
  }

  function setDrawerOpen(next) {
    ensureDrawerDom();
    drawerOpen = Boolean(next);
    const backdrop = document.getElementById('ag-pool-backdrop');
    const drawer = document.getElementById('ag-pool-drawer');
    const navBtn = document.getElementById('ag-pool-nav-btn');

    if (drawerOpen) {
      loadIframe(false);
      if (speedPollTimer) {
        clearTimeout(speedPollTimer);
        speedPollTimer = null;
      }
      pollPoolStatus();
      backdrop.style.display = 'block';
      requestAnimationFrame(() => {
        backdrop.style.opacity = '1';
        drawer.style.transform = 'translateX(0)';
      });
    } else {
      backdrop.style.opacity = '0';
      drawer.style.transform = 'translateX(102%)';
      setTimeout(() => {
        if (!drawerOpen) backdrop.style.display = 'none';
      }, 210);
    }

    if (navBtn) {
      navBtn.setAttribute('aria-expanded', String(drawerOpen));
      if (drawerOpen) navBtn.classList.add('bg-sidebar-accent', 'text-sidebar-accent-fg');
      else navBtn.classList.remove('bg-sidebar-accent', 'text-sidebar-accent-fg');
    }
  }

  function injectSidebarButton() {
    if (navBtnEl && navBtnEl.isConnected) return;
    const existing = document.getElementById('ag-pool-nav-btn');
    if (existing) {
      navBtnEl = existing;
      return;
    }
    const anchor = document.querySelector('[data-tour="new-thread"]');
    const navContainer = anchor?.parentElement;
    if (!navContainer) return;

    const btn = document.createElement('button');
    btn.id = 'ag-pool-nav-btn';
    btn.type = 'button';
    btn.className = 'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-sidebar-fg transition hover:bg-sidebar-accent/70 cursor-pointer';
    btn.title = '打开 Antigravity CLI (ACP) 与账号池面板 (Ctrl+Shift+A)';
    btn.setAttribute('aria-expanded', 'false');

    btn.innerHTML = [
      '<svg viewBox="0 0 18 18" width="15" height="15" class="shrink-0 text-muted-fg" aria-hidden="true">',
      '  <ellipse cx="9" cy="4.6" rx="5.6" ry="2.1" fill="none" stroke="currentColor" stroke-width="1.35"/>',
      '  <path d="M3.4 4.6v4.1c0 1.16 2.5 2.1 5.6 2.1s5.6-.94 5.6-2.1V4.6" fill="none" stroke="currentColor" stroke-width="1.35"/>',
      '  <path d="M3.4 8.7v4.1c0 1.16 2.5 2.1 5.6 2.1s5.6-.94 5.6-2.1V8.7" fill="none" stroke="currentColor" stroke-width="1.35"/>',
      '</svg>',
      '<span class="min-w-0 flex-1 truncate">账号池</span>',
      '<span id="ag-pool-nav-badge" style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;opacity:0.85;">',
      '  <span id="ag-pool-nav-dot" style="width:6px;height:6px;border-radius:999px;background:#6b7280;display:inline-block;"></span>',
      '  <span id="ag-pool-nav-rate" style="display:none;font-variant-numeric:tabular-nums;"></span>',
      '</span>',
    ].join('');

    btn.addEventListener('click', () => setDrawerOpen(!drawerOpen));

    const extLink = navContainer.querySelector('a[href="#/extensions"], a[href="/extensions"]');
    if (extLink && extLink.nextSibling) {
      navContainer.insertBefore(btn, extLink.nextSibling);
    } else if (extLink) {
      navContainer.appendChild(btn);
    } else {
      navContainer.appendChild(btn);
    }
    navBtnEl = btn;
  }

  let speedPollTimer = null;
  async function pollPoolStatus() {
    if (document.hidden) return;
    const dot = document.getElementById('ag-pool-nav-dot');
    const rateEl = document.getElementById('ag-pool-nav-rate');
    const gwBadge = document.getElementById('ag-pool-gw-badge');
    let nextMs = 2500;
    try {
      const r = await fetch(`${RELAY_URL}/__pool/speed`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) {
        const s = await r.json();
        if (dot) {
          dot.style.background = s.live ? '#22d3ee' : '#22c55e';
          dot.style.boxShadow = s.live ? '0 0 8px rgba(34,211,238,0.8)' : 'none';
        }
        if (rateEl) {
          if (s.live && Number(s.tokPerSec || 0) > 0) {
            rateEl.textContent = formatTokRate(s.tokPerSec);
            rateEl.style.display = 'inline';
            nextMs = 700;
          } else {
            rateEl.style.display = 'none';
          }
        }
        if (gwBadge) {
          gwBadge.textContent = s.live ? `ACP · ${formatTokRate(s.tokPerSec) || '生成中'}` : 'ACP 在线';
        }
      } else if (dot) {
        dot.style.background = '#f59e0b';
      }
    } catch {
      if (dot) dot.style.background = '#6b7280';
      if (rateEl) rateEl.style.display = 'none';
      if (gwBadge) gwBadge.textContent = 'ACP 离线';
    } finally {
      speedPollTimer = setTimeout(pollPoolStatus, nextMs);
    }
  }

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drawerOpen) {
      e.preventDefault();
      setDrawerOpen(false);
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setDrawerOpen(!drawerOpen);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (speedPollTimer) { clearTimeout(speedPollTimer); speedPollTimer = null; }
    } else if (!speedPollTimer) {
      pollPoolStatus();
    }
  });

  const themeObserver = new MutationObserver(() => applyDrawerTheme());
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  const domObserver = new MutationObserver(() => injectSidebarButton());
  const startObserve = () => {
    injectSidebarButton();
    if (document.body) {
      domObserver.observe(document.body, { childList: true, subtree: true });
    }
    if (!speedPollTimer) pollPoolStatus();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObserve, { once: true });
  } else {
    startObserve();
  }
})();
