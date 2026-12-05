/**
 * Liquid Glass Optical Cursor & Motion Engine for Antigravity Account Pool.
 *
 * Responsibilities:
 *   1. Syncs host theme (--background luminance & `theme-change` events) to data-theme.
 *   2. Drives a single damped-lerp rAF loop tracking:
 *      - Background architectural micro-dot spotlight (--gx / --gy / --grid-active)
 *      - High-transparency card cursor coordinates (--mx / --my / --card-glow)
 *        plus orbiting prismatic rim angle (--angle) for soft glowing edges
 *      - Subtle ±2px magnetic micro-pull on primary CTAs & icon buttons
 *   3. Stops rAF automatically when settled (<0.2px delta) so idle CPU usage is 0%.
 */

(function () {
  const REDUCED_MOTION = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

  /** Parse #rgb, #rrggbb, or rgb(a) into [r, g, b]. */
  function parseColor(str) {
    if (!str || typeof str !== 'string') return null;
    const s = str.trim();
    const hex = s.match(/^#([0-9a-f]{3,8})$/i);
    if (hex) {
      const h = hex[1];
      if (h.length === 3 || h.length === 4) {
        return [
          parseInt(h[0] + h[0], 16),
          parseInt(h[1] + h[1], 16),
          parseInt(h[2] + h[2], 16),
        ];
      }
      if (h.length >= 6) {
        return [
          parseInt(h.slice(0, 2), 16),
          parseInt(h.slice(2, 4), 16),
          parseInt(h.slice(4, 6), 16),
        ];
      }
    }
    const rgb = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgb) {
      return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    }
    return null;
  }

  function luminance(rgb) {
    if (!rgb) return 0.04;
    const [r, g, b] = rgb.map((v) => {
      const n = v / 255;
      return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  /** Detect Antigravity's active theme from --background and update data-theme. */
  function syncHostTheme() {
    const cs = getComputedStyle(document.documentElement);
    const bg = cs.getPropertyValue('--background') || cs.backgroundColor;
    const rgb = parseColor(bg);
    const isLight = rgb ? luminance(rgb) > 0.42 : false;
    const next = isLight ? 'light' : 'dark';
    if (document.documentElement.getAttribute('data-theme') !== next) {
      document.documentElement.setAttribute('data-theme', next);
    }
  }

  function shortestAngleDelta(from, to) {
    return ((((to - from) % 360) + 540) % 360) - 180;
  }

  /** Damped rAF cursor engine: prismatic glowing edge + grid reveal + magnetic pull. */
  function attachCursorLight() {
    if (REDUCED_MOTION) return;

    const gridBg = document.querySelector('.noir-grid-bg');
    let activeCard = null;
    let activeCardRect = null;
    let activeMag = null;
    let activeMagRect = null;
    let rafId = 0;

    function clearRectCaches() {
      activeCardRect = null;
      activeMagRect = null;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }
    window.addEventListener('scroll', clearRectCaches, { passive: true, capture: true });
    window.addEventListener('resize', clearRectCaches, { passive: true });

    let curGX = -999;
    let curGY = -999;
    let tgtGX = -999;
    let tgtGY = -999;

    let curMX = 0;
    let curMY = 0;
    let tgtMX = 0;
    let tgtMY = 0;

    let curAngle = 128;
    let tgtAngle = 128;

    let curMagX = 0;
    let curMagY = 0;
    let tgtMagX = 0;
    let tgtMagY = 0;

    function resetMagnetic(el) {
      if (!el) return;
      el.style.removeProperty('--mag-x');
      el.style.removeProperty('--mag-y');
    }

    function applyCardVars(el, mx, my, angle) {
      el.style.setProperty('--mx', `${mx.toFixed(1)}px`);
      el.style.setProperty('--my', `${my.toFixed(1)}px`);
      el.style.setProperty('--angle', `${angle.toFixed(1)}deg`);
    }

    function tick() {
      rafId = 0;
      let moving = false;

      if (gridBg && tgtGX > -500) {
        const dgx = tgtGX - curGX;
        const dgy = tgtGY - curGY;
        curGX += dgx * 0.2;
        curGY += dgy * 0.2;
        gridBg.style.setProperty('--gx', `${curGX.toFixed(1)}px`);
        gridBg.style.setProperty('--gy', `${curGY.toFixed(1)}px`);
        if (Math.abs(dgx) > 0.2 || Math.abs(dgy) > 0.2) moving = true;
      }

      if (activeCard) {
        const dmx = tgtMX - curMX;
        const dmy = tgtMY - curMY;
        const da = shortestAngleDelta(curAngle, tgtAngle);
        curMX += dmx * 0.2;
        curMY += dmy * 0.2;
        curAngle += da * 0.2;
        applyCardVars(activeCard, curMX, curMY, curAngle);
        if (Math.abs(dmx) > 0.2 || Math.abs(dmy) > 0.2 || Math.abs(da) > 0.25) moving = true;
      }

      if (activeMag) {
        const dx = tgtMagX - curMagX;
        const dy = tgtMagY - curMagY;
        curMagX += dx * 0.24;
        curMagY += dy * 0.24;
        activeMag.style.setProperty('--mag-x', `${curMagX.toFixed(2)}px`);
        activeMag.style.setProperty('--mag-y', `${curMagY.toFixed(2)}px`);
        if (Math.abs(dx) > 0.08 || Math.abs(dy) > 0.08) moving = true;
      }

      if (moving) {
        rafId = requestAnimationFrame(tick);
      } else {
        if (gridBg && tgtGX > -500) {
          curGX = tgtGX;
          curGY = tgtGY;
          gridBg.style.setProperty('--gx', `${curGX.toFixed(1)}px`);
          gridBg.style.setProperty('--gy', `${curGY.toFixed(1)}px`);
        }
        if (activeCard) {
          curMX = tgtMX;
          curMY = tgtMY;
          curAngle = tgtAngle;
          applyCardVars(activeCard, curMX, curMY, curAngle);
        }
        if (activeMag) {
          curMagX = tgtMagX;
          curMagY = tgtMagY;
          activeMag.style.setProperty('--mag-x', `${curMagX.toFixed(2)}px`);
          activeMag.style.setProperty('--mag-y', `${curMagY.toFixed(2)}px`);
        }
      }
    }

    document.addEventListener('pointermove', (e) => {
      if (gridBg) {
        if (tgtGX < -500) {
          curGX = e.clientX;
          curGY = e.clientY;
        }
        tgtGX = e.clientX;
        tgtGY = e.clientY;
        gridBg.style.setProperty('--grid-active', '1');
      }

      const card = e.target?.closest?.('.glass-surface') ?? null;
      if (activeCard && activeCard !== card) {
        activeCard.style.removeProperty('--card-glow');
        activeCardRect = null;
      }
      if (card) {
        if (activeCard !== card || !activeCardRect) {
          activeCardRect = card.getBoundingClientRect();
        }
        const rect = activeCardRect;
        const lx = e.clientX - rect.left;
        const ly = e.clientY - rect.top;
        const angle = (Math.atan2(ly - rect.height / 2, lx - rect.width / 2) * 180) / Math.PI + 90;
        if (activeCard !== card) {
          curMX = lx;
          curMY = ly;
          curAngle = angle;
          activeCard = card;
          applyCardVars(activeCard, curMX, curMY, curAngle);
        }
        tgtMX = lx;
        tgtMY = ly;
        tgtAngle = angle;
        activeCard.style.setProperty('--card-glow', '1');
      } else {
        activeCard = null;
        activeCardRect = null;
      }

      const mag = e.target?.closest?.('.btn-primary, .icon-btn') ?? null;
      if (activeMag && activeMag !== mag) {
        resetMagnetic(activeMag);
        activeMagRect = null;
        curMagX = 0;
        curMagY = 0;
        tgtMagX = 0;
        tgtMagY = 0;
      }
      if (mag && !mag.disabled) {
        if (activeMag !== mag || !activeMagRect) {
          activeMagRect = mag.getBoundingClientRect();
        }
        const rect = activeMagRect;
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const rx = rect.width ? (e.clientX - cx) / (rect.width / 2) : 0;
        const ry = rect.height ? (e.clientY - cy) / (rect.height / 2) : 0;
        activeMag = mag;
        tgtMagX = Math.max(-2, Math.min(2, rx * 2));
        tgtMagY = Math.max(-2, Math.min(2, ry * 2));
      } else {
        activeMag = null;
      }

      if (!rafId) rafId = requestAnimationFrame(tick);
    }, { passive: true });

    document.addEventListener('pointerleave', () => {
      if (gridBg) gridBg.style.removeProperty('--grid-active');
      if (activeCard) {
        activeCard.style.removeProperty('--card-glow');
        activeCard = null;
      }
      if (activeMag) {
        resetMagnetic(activeMag);
        activeMag = null;
      }
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }, { passive: true });
  }

  function attachResizeClass() {
    let resizeTimer = 0;
    window.addEventListener('resize', () => {
      document.documentElement.classList.add('is-resizing');
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = 0;
        document.documentElement.classList.remove('is-resizing');
      }, 160);
    }, { passive: true });
  }

  function boot() {
    syncHostTheme();
    attachResizeClass();
    attachCursorLight();

    window.addEventListener('message', (ev) => {
      if (ev.data?.type === 'theme-change') {
        requestAnimationFrame(syncHostTheme);
      }
    });

    if (window.MutationObserver) {
      const obs = new MutationObserver(() => syncHostTheme());
      obs.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  window.LiquidGlass = { syncHostTheme };
})();
