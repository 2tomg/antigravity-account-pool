/**
 * React Bits (vanilla WebGL2 / 2D Canvas / SVG refraction port — zero external dependencies)
 *   1. SpecularButton  (#version 300 es perimeter light shader + glass tint)
 *   2. GlowCursor      (#version 300 es Navier-Stokes thin fluid bloom trail)
 *   3. GradientASCII   (#version 300 es animated horizon ASCII gradient background)
 *   4. ParticleText    (2D Canvas anti-aliased vector particle title)
 *   5. ReflectiveCard  (#version 300 es metallic brushed studio plate with bevel, warp, softbox sweep, glare & 3D spring tilt)
 *   6. GlassSurface    (Chromium SVG displacement + RGB chromatic refraction & frosted fallback)
 *   7. PixelCard       (2D Canvas twinkling pixel matrix with wave reveal, spotlight, glow & click pulse)
 *
 * Exposes window.ReactBits and auto-mounts on DOMContentLoaded.
 */
(function initReactBits() {
  'use strict';

  const getTheme = () =>
    document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';

  const prefersReducedMotion = () =>
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const wrap = (value) => value - Math.floor(value);

  const compileShader = (gl, type, source) => {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
    gl.deleteShader(shader);
    return null;
  };

  const linkProgram = (gl, vertexSrc, fragmentSrc, attribBindings) => {
    const vs = typeof vertexSrc === 'string' ? compileShader(gl, gl.VERTEX_SHADER, vertexSrc) : vertexSrc;
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSrc);
    const program = gl.createProgram();
    if (!vs || !fs || !program) {
      if (typeof vertexSrc === 'string' && vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (program) gl.deleteProgram(program);
      return null;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    if (attribBindings) {
      for (const [loc, name] of Object.entries(attribBindings)) {
        gl.bindAttribLocation(program, Number(loc), name);
      }
    }
    gl.linkProgram(program);
    if (typeof vertexSrc === 'string') gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      return null;
    }
    const uniforms = {};
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(program, i);
      if (!info) continue;
      const loc = gl.getUniformLocation(program, info.name);
      uniforms[info.name] = loc;
      if (info.name.endsWith('[0]')) {
        uniforms[info.name.slice(0, -3)] = loc;
      }
    }
    return { program, uniforms };
  };

  // ===========================================================================
  // 1. SpecularButton (WebGL2 perimeter specular rim light)
  // ===========================================================================

  const SB_PAD = 24;
  const SB_TAU = Math.PI * 2;
  let sharedProbeCtx = null;
  const getSharedProbeCtx = () => {
    if (!sharedProbeCtx) {
      sharedProbeCtx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    }
    return sharedProbeCtx;
  };

  const SB_VERTEX = `#version 300 es
in vec2 aPosition;
void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

  const SB_FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uCenter;
uniform vec2 uHalf;
uniform float uRadius;
uniform float uPx;
uniform float uSpot;
uniform vec2 uEntry;
uniform vec3 uLineColor;
uniform vec3 uBaseColor;
uniform float uIntensity;
uniform vec2 uWindow;
uniform float uThickness;
uniform float uGlow;
out vec4 outColor;

float roundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float loopPosition(vec2 p, vec2 b, float r) {
  vec2 inner = b - r;
  float arc = 1.5707963 * r;
  float quarter = inner.x + inner.y + arc;
  vec2 a = abs(p);
  vec2 q = a - inner;
  float s = q.x > 0.0 && q.y > 0.0
    ? inner.y + atan(q.y, q.x) * r
    : (q.x > q.y ? min(a.y, inner.y) : inner.y + arc + inner.x - min(a.x, inner.x));
  if (p.x < 0.0) s = p.y >= 0.0 ? 2.0 * quarter - s : 2.0 * quarter + s;
  else if (p.y < 0.0) s = 4.0 * quarter - s;
  return s / max(4.0 * quarter, 0.0001);
}

float lobe(float position, float center) {
  float gap = abs(fract(position - center + 0.5) - 0.5);
  return 1.0 - smoothstep(uWindow.x, uWindow.x + uWindow.y, gap);
}

void main() {
  vec2 p = gl_FragCoord.xy - uCenter;
  float d = roundedBox(p, uHalf, uRadius);
  float position = loopPosition(p, uHalf, uRadius);
  float key = lobe(position, uSpot);
  float back = lobe(position, uSpot + 0.5);
  float streak = key + back * 0.45;
  float width = max(uThickness * uPx * mix(1.0, max(key, back), 0.6), 0.35);
  float band = smoothstep(-width - 0.6, -width + 0.6, d) * (1.0 - smoothstep(-0.6, 0.6, d));
  float hair = smoothstep(-uPx - 0.6, -uPx + 0.6, d) * (1.0 - smoothstep(-0.6, 0.6, d));
  float inside = 1.0 - smoothstep(-0.6, 0.6, d);
  vec2 pool = (p - uEntry) / (uHalf.y * vec2(1.6, 1.1));
  float glow = streak * 0.2 * exp(-abs(d + width * 0.5) / (5.0 * uPx)) + inside * 0.08 * exp(-dot(pool, pool));
  float light = clamp((band * streak + glow * uGlow) * uIntensity, 0.0, 1.0);
  vec4 base = vec4(uBaseColor, 1.0) * hair * 0.6;
  outColor = vec4(uLineColor, 1.0) * light + base * (1.0 - light);
}`;

  const sbLoopPosition = (x, y, halfX, halfY, r) => {
    const innerX = halfX - r;
    const innerY = halfY - r;
    const arc = (Math.PI / 2) * r;
    const quarter = innerX + innerY + arc;
    const ax = Math.abs(x);
    const ay = Math.abs(y);
    const qx = ax - innerX;
    const qy = ay - innerY;
    let s;
    if (qx > 0 && qy > 0) s = innerY + Math.atan2(qy, qx) * r;
    else if (qx > qy) s = Math.min(ay, innerY);
    else s = innerY + arc + innerX - Math.min(ax, innerX);
    if (x < 0) s = y >= 0 ? 2 * quarter - s : 2 * quarter + s;
    else if (y < 0) s = 4 * quarter - s;
    return wrap(s / Math.max(4 * quarter, 0.0001));
  };

  const sbRimPoint = (position, halfX, halfY, r) => {
    const innerX = halfX - r;
    const innerY = halfY - r;
    const arc = (Math.PI / 2) * r;
    const quarter = innerX + innerY + arc;
    let s = wrap(position) * 4 * quarter;
    let signX = 1;
    let signY = 1;
    if (s > 3 * quarter) {
      s = 4 * quarter - s;
      signY = -1;
    } else if (s > 2 * quarter) {
      s -= 2 * quarter;
      signX = -1;
      signY = -1;
    } else if (s > quarter) {
      s = 2 * quarter - s;
      signX = -1;
    }
    let x = innerX - (s - innerY - arc);
    let y = halfY;
    if (s <= innerY) {
      x = halfX;
      y = s;
    } else if (s <= innerY + arc) {
      const angle = (s - innerY) / Math.max(r, 0.0001);
      x = innerX + Math.cos(angle) * r;
      y = innerY + Math.sin(angle) * r;
    }
    return [x * signX, y * signY];
  };

  function getSpecularThemeConfig(primary, theme) {
    if (theme === 'light') {
      return primary
        ? {
            tint: '#09090b',
            tintOpacity: 0.1,
            textColor: '#09090b',
            lineColor: '#2563eb',
            baseColor: '#71717a',
            intensity: 1.05,
            idleIntensity: 0.45,
          }
        : {
            tint: '#09090b',
            tintOpacity: 0.045,
            textColor: '#09090b',
            lineColor: '#3b82f6',
            baseColor: '#a1a1aa',
            intensity: 0.95,
            idleIntensity: 0.35,
          };
    }
    return primary
      ? {
          tint: '#ffffff',
          tintOpacity: 0.11,
          textColor: '#f8fafc',
          lineColor: '#ffffff',
          baseColor: '#727684',
          intensity: 1.12,
          idleIntensity: 0.46,
        }
      : {
          tint: '#ffffff',
          tintOpacity: 0.04,
          textColor: '#f5f5f5',
          lineColor: '#ffffff',
          baseColor: '#525252',
          intensity: 1.0,
          idleIntensity: 0.35,
        };
  }

  function mountSpecularButton(button, options = {}) {
    if (!button || button._rbSpecular) return button?._rbSpecular || null;

    const primary = Boolean(
      options.primary ?? (button.dataset.specularPrimary === '1' || button.classList.contains('btn-primary'))
    );
    const radius = Number.isFinite(options.radius) ? options.radius : 13;
    const blur = Number.isFinite(options.blur) ? options.blur : 14;
    const shineSize = Number.isFinite(options.shineSize) ? options.shineSize : primary ? 13 : 10;
    const shineFade = Number.isFinite(options.shineFade) ? options.shineFade : 34;
    const thickness = Number.isFinite(options.thickness) ? options.thickness : primary ? 1.3 : 1.2;
    const glowAmount = Number.isFinite(options.glow) ? options.glow : primary ? 1.15 : 1;
    const followMouse = options.followMouse ?? true;
    const proximity = Number.isFinite(options.proximity) ? options.proximity : 250;
    const autoAnimate = options.autoAnimate ?? false;
    const speed = Number.isFinite(options.speed) ? options.speed : 0.35;

    let label = button.querySelector(':scope > .specular-button__label');
    if (!label) {
      label = document.createElement('span');
      label.className = 'specular-button__label';
      const nodes = Array.from(button.childNodes);
      for (const node of nodes) {
        if (node.nodeType === Node.ELEMENT_NODE && node.classList.contains('specular-button__light')) continue;
        label.appendChild(node);
      }
      button.appendChild(label);
    }

    let canvas = button.querySelector(':scope > .specular-button__light');
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = 'specular-button__light';
      canvas.setAttribute('aria-hidden', 'true');
      button.insertBefore(canvas, label);
    }

    button.classList.add('specular-button');
    button.style.setProperty('--sb-radius', `${radius}px`);
    button.style.setProperty('--sb-blur', `${blur}px`);

    const reduce = prefersReducedMotion();
    const probe = getSharedProbeCtx();
    const colorCache = new Map();
    const view = { width: 1, height: 1, ratio: 1 };
    const pointer = { x: 0, y: 0, known: false };
    const state = { spot: 0, level: 0, press: 0, ready: false };

    let settings = {};
    let gl = null;
    let linked = null;
    let buffer = null;
    let vao = null;
    let glFailed = false;
    let raf = 0;
    let last = 0;
    let visible = false;
    let destroyed = false;

    const applyTheme = () => {
      const themeCfg = getSpecularThemeConfig(primary, getTheme());
      settings = {
        radius: Math.max(0, radius),
        tint: options.tint || themeCfg.tint,
        tintOpacity: options.tintOpacity ?? themeCfg.tintOpacity,
        textColor: options.textColor || themeCfg.textColor,
        lineColor: options.lineColor || themeCfg.lineColor,
        baseColor: options.baseColor || themeCfg.baseColor,
        intensity: options.intensity ?? themeCfg.intensity,
        idleIntensity: clamp(options.idleIntensity ?? themeCfg.idleIntensity, 0, 1),
        shineSize: Math.max(0, shineSize),
        shineFade: Math.max(0, shineFade),
        thickness: Math.max(0, thickness),
        glow: Math.max(0, glowAmount),
        followMouse,
        proximity: Math.max(1, proximity),
        autoAnimate,
        speed,
      };
      button.style.setProperty('--sb-tint', settings.tint);
      button.style.setProperty('--sb-tint-opacity', String(settings.tintOpacity));
      button.style.setProperty('--sb-text-color', settings.textColor);
    };
    applyTheme();

    const toRgb = (value) => {
      if (colorCache.has(value)) return colorCache.get(value);
      let rgb = [1, 1, 1];
      if (probe) {
        probe.clearRect(0, 0, 1, 1);
        probe.fillStyle = '#000000';
        probe.fillStyle = value;
        probe.fillRect(0, 0, 1, 1);
        const data = probe.getImageData(0, 0, 1, 1).data;
        rgb = [data[0] / 255, data[1] / 255, data[2] / 255];
      }
      colorCache.set(value, rgb);
      return rgb;
    };

    const ensureGl = () => {
      if (gl || glFailed || destroyed) return Boolean(gl);
      const w = button.offsetWidth;
      const h = button.offsetHeight;
      if (w <= 0 || h <= 0) return false;
      const ctx = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
      });
      if (!ctx) {
        glFailed = true;
        return false;
      }
      const prog = linkProgram(ctx, SB_VERTEX, SB_FRAGMENT, { 0: 'aPosition' });
      if (!prog) {
        glFailed = true;
        return false;
      }
      gl = ctx;
      linked = prog;
      buffer = gl.createBuffer();
      vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindVertexArray(null);
      return true;
    };

    const cornerRadius = () => Math.min(settings.radius, view.width / 2, view.height / 2);

    const restSpot = () => {
      const r = cornerRadius();
      const inset = r * (1 - Math.SQRT1_2);
      return sbLoopPosition(inset - view.width / 2, view.height / 2 - inset, view.width / 2, view.height / 2, r);
    };

    const aim = () => {
      if (!settings.followMouse || button.disabled || !pointer.known) return null;
      const rect = button.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const scale = rect.width / view.width || 1;
      const halfX = view.width / 2;
      const halfY = view.height / 2;
      const x = (pointer.x - rect.left - rect.width / 2) / scale;
      const y = (rect.top + rect.height / 2 - pointer.y) / scale;
      const distance = Math.hypot(Math.max(Math.abs(x) - halfX, 0), Math.max(Math.abs(y) - halfY, 0));
      const t = clamp(1 - distance / settings.proximity, 0, 1);
      const near = t * t * (3 - 2 * t);
      const nearest = sbLoopPosition(x, y, halfX, halfY, cornerRadius());
      if (distance > 0) return { spot: nearest, near };
      const depth = clamp(Math.min(halfX - Math.abs(x), halfY - Math.abs(y)) / (halfY * 0.8), 0, 1);
      const sway = restSpot() - (x / halfX) * 0.06 - (y / halfY) * 0.02;
      const offset = sway - nearest - Math.round(sway - nearest);
      return { spot: wrap(nearest + offset * depth * depth * (3 - 2 * depth)), near };
    };

    const draw = () => {
      if (!gl || !linked) return;
      const { width, height } = view;
      const scaleX = canvas.width / (width + SB_PAD * 2);
      const scaleY = canvas.height / (height + SB_PAD * 2);
      const u = linked.uniforms;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(linked.program);
      gl.uniform2f(u.uCenter, (SB_PAD + width / 2) * scaleX, (SB_PAD + height / 2) * scaleY);
      gl.uniform2f(u.uHalf, (width / 2) * scaleX, (height / 2) * scaleY);
      const r = Math.min(settings.radius, width / 2, height / 2);
      gl.uniform1f(u.uRadius, r * scaleX);
      gl.uniform1f(u.uPx, view.ratio);
      const [rimX, rimY] = sbRimPoint(state.spot, width / 2, height / 2, r);
      const pull = 1 - Math.min(0.35 * (height / 2), Math.hypot(rimX, rimY)) / Math.max(Math.hypot(rimX, rimY), 0.0001);
      gl.uniform1f(u.uSpot, state.spot);
      gl.uniform2f(u.uEntry, rimX * pull * scaleX, rimY * pull * scaleY);
      gl.uniform3fv(u.uLineColor, toRgb(settings.lineColor));
      gl.uniform3fv(u.uBaseColor, toRgb(settings.baseColor));
      gl.uniform1f(u.uIntensity, settings.intensity * (state.level + state.press * 0.8));
      gl.uniform2f(u.uWindow, settings.shineSize / 360 + state.press * 0.06, settings.shineFade / 360 + 0.0001);
      gl.uniform1f(u.uThickness, settings.thickness);
      gl.uniform1f(u.uGlow, settings.glow);
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    };

    const measure = () => {
      const w = button.offsetWidth;
      const h = button.offsetHeight;
      if (w <= 0 || h <= 0) return false;
      view.width = Math.max(1, w);
      view.height = Math.max(1, h);
      view.ratio = Math.min(window.devicePixelRatio || 1, 3);
      canvas.width = Math.max(1, Math.round((view.width + SB_PAD * 2) * view.ratio));
      canvas.height = Math.max(1, Math.round((view.height + SB_PAD * 2) * view.ratio));
      return true;
    };

    const frame = (now) => {
      raf = 0;
      if (!visible || destroyed || document.hidden) return;
      if (view.width <= 1 && !measure()) return;
      if (!ensureGl()) return;
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 1 / 60;
      last = now;
      const target = aim();
      const spinning = settings.autoAnimate && !reduce;
      const steering = Boolean(target && target.near > 0);
      if (!state.ready) {
        state.spot = restSpot();
        state.level = settings.autoAnimate ? 1 : settings.idleIntensity;
        state.ready = true;
      }
      let diff = 0;
      if (spinning && !steering) {
        state.spot = wrap(state.spot + (settings.speed / SB_TAU) * dt);
      } else {
        diff = (steering ? target.spot : restSpot()) - state.spot;
        diff -= Math.round(diff);
        state.spot = wrap(state.spot + diff * (1 - Math.exp(-dt * 8)));
      }
      const level = settings.autoAnimate
        ? 1
        : settings.idleIntensity + (1 - settings.idleIntensity) * (target ? target.near : 0);
      state.level += (level - state.level) * (1 - Math.exp(-dt * 7));
      state.press *= Math.exp(-dt * 5);
      draw();
      const settling =
        Math.abs(diff) > 0.0002 || Math.abs(level - state.level) > 0.001 || state.press > 0.002;
      if (settling || (spinning && !steering)) raf = requestAnimationFrame(frame);
      else last = 0;
    };

    const wake = () => {
      if (!raf && visible && !destroyed && !document.hidden && button.offsetWidth > 0 && button.offsetHeight > 0) {
        raf = requestAnimationFrame(frame);
      }
    };

    const onPointerMove = (e) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      pointer.known = true;
      wake();
    };
    const onPointerDown = (e) => {
      pointer.x = e.clientX;
      pointer.y = e.clientY;
      pointer.known = true;
      if (!button.disabled) state.press = 1;
      wake();
    };
    const onPointerEnd = (e) => {
      if (e.pointerType === 'mouse') return;
      pointer.known = false;
      wake();
    };
    const onPointerLeave = () => {
      pointer.known = false;
      wake();
    };

    let resizeTimer = 0;
    let needsMeasure = false;
    const resizeObserver = new ResizeObserver(() => {
      needsMeasure = true;
      if (resizeTimer) clearTimeout(resizeTimer);
      if (destroyed || !visible) return;
      resizeTimer = setTimeout(() => {
        resizeTimer = 0;
        if (destroyed || !visible) return;
        needsMeasure = false;
        if (measure() && gl && state.ready) draw();
        wake();
      }, 140);
    });
    resizeObserver.observe(button);

    const intersection = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (visible) {
        if (needsMeasure && !resizeTimer) {
          needsMeasure = false;
          if (measure() && gl && state.ready) draw();
        }
        last = 0;
        wake();
      }
    });
    intersection.observe(button);

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onPointerEnd, { passive: true });
    window.addEventListener('pointercancel', onPointerEnd, { passive: true });
    document.documentElement.addEventListener('pointerleave', onPointerLeave);
    button.addEventListener('pointerdown', onPointerDown, { passive: true });

    if (button.offsetWidth > 0 && button.offsetHeight > 0) {
      visible = true;
      measure();
      wake();
    }

    const handle = {
      refreshTheme() {
        applyTheme();
        if (state.ready && gl) draw();
        wake();
      },
      destroy() {
        destroyed = true;
        clearTimeout(resizeTimer);
        resizeTimer = 0;
        cancelAnimationFrame(raf);
        resizeObserver.disconnect();
        intersection.disconnect();
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerEnd);
        window.removeEventListener('pointercancel', onPointerEnd);
        document.documentElement.removeEventListener('pointerleave', onPointerLeave);
        button.removeEventListener('pointerdown', onPointerDown);
        if (gl) {
          if (buffer) gl.deleteBuffer(buffer);
          if (vao) gl.deleteVertexArray(vao);
          if (linked?.program) gl.deleteProgram(linked.program);
          gl.getExtension('WEBGL_lose_context')?.loseContext();
        }
        delete button._rbSpecular;
      },
    };
    button._rbSpecular = handle;
    return handle;
  }

  // ===========================================================================
  // 2. GlowCursor (WebGL2 Navier-Stokes thin fluid bloom pointer overlay)
  // ===========================================================================

  const GC_VERTEX = `#version 300 es
in vec2 aPosition;
uniform vec2 uTexel;
out vec2 vUv;
out vec2 vL;
out vec2 vR;
out vec2 vT;
out vec2 vB;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  vL = vUv - vec2(uTexel.x, 0.0);
  vR = vUv + vec2(uTexel.x, 0.0);
  vT = vUv + vec2(0.0, uTexel.y);
  vB = vUv - vec2(0.0, uTexel.y);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

  const GC_HEADER = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
in vec2 vL;
in vec2 vR;
in vec2 vT;
in vec2 vB;
out vec4 outColor;
`;

  const GC_SPLAT = `${GC_HEADER}
uniform sampler2D uTarget;
uniform float uAspect;
uniform vec2 uA;
uniform vec2 uB;
uniform float uRadius;
uniform float uWide;
uniform vec3 uValue;
uniform float uMode;
uniform float uStrength;
float erf(float x) {
  float x2 = x * x;
  float a = 0.147;
  return sign(x) * sqrt(1.0 - exp(-x2 * (1.2732395 + a * x2) / (1.0 + a * x2)));
}
float sweep(float along, float length, float across, float radius) {
  return exp(-across * across / (radius * radius)) * 0.5 * (erf(along / radius) - erf((along - length) / radius));
}
void main() {
  vec2 p = vec2(vUv.x * uAspect, vUv.y);
  vec2 a = vec2(uA.x * uAspect, uA.y);
  vec2 ab = vec2(uB.x * uAspect, uB.y) - a;
  float len = length(ab);
  vec2 dir = len > 1e-6 ? ab / len : vec2(1.0, 0.0);
  vec2 ap = p - a;
  vec3 base = texture(uTarget, vUv).xyz;
  if (uMode > 1.5) {
    float along = dot(ap, dir);
    float across = dot(ap, vec2(-dir.y, dir.x));
    if (uMode > 2.5) {
      outColor = vec4(mix(base, uValue, sweep(along, len, across, uRadius) * uStrength), 1.0);
      return;
    }
    vec3 add = vec3(uValue.xy * sweep(along, len, across, uRadius), uValue.z * sweep(along, len, across, uWide));
    outColor = vec4(base + add, 1.0);
    return;
  }
  float h = clamp(dot(ap, ab) / max(dot(ab, ab), 1e-9), 0.0, 1.0);
  vec2 d = ap - ab * h;
  float r2 = dot(d, d);
  float falloff = exp(-r2 / (uRadius * uRadius));
  float wide = exp(-r2 / (uWide * uWide));
  vec3 result = uMode > 0.5 ? mix(base, uValue, falloff * uStrength) : base + vec3(uValue.xy * falloff, uValue.z * wide);
  outColor = vec4(result, 1.0);
}`;

  const GC_ADVECT = `${GC_HEADER}
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform vec2 uVelocityTexel;
uniform float uDt;
uniform vec4 uDecay;
void main() {
  vec2 coord = vUv - uDt * texture(uVelocity, vUv).xy * uVelocityTexel;
  outColor = texture(uSource, coord) * uDecay;
}`;

  const GC_MACCORMACK = `${GC_HEADER}
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform sampler2D uForward;
uniform sampler2D uBack;
uniform vec2 uVelocityTexel;
uniform vec2 uSourceTexel;
uniform float uDt;
uniform vec4 uDecay;
void main() {
  vec2 coord = vUv - uDt * texture(uVelocity, vUv).xy * uVelocityTexel;
  vec4 forward = texture(uForward, vUv);
  vec4 corrected = forward + 0.5 * (texture(uSource, vUv) - texture(uBack, vUv));
  vec2 base = (floor(coord / uSourceTexel - 0.5) + 0.5) * uSourceTexel;
  vec4 a = texture(uSource, base);
  vec4 b = texture(uSource, base + vec2(uSourceTexel.x, 0.0));
  vec4 c = texture(uSource, base + vec2(0.0, uSourceTexel.y));
  vec4 d = texture(uSource, base + uSourceTexel);
  vec4 low = min(min(a, b), min(c, d));
  vec4 high = max(max(a, b), max(c, d));
  outColor = clamp(corrected, low, high) * uDecay;
}`;

  const GC_DIVERGENCE = `${GC_HEADER}
uniform sampler2D uVelocity;
void main() {
  float left = texture(uVelocity, vL).x;
  float right = texture(uVelocity, vR).x;
  float top = texture(uVelocity, vT).y;
  float bottom = texture(uVelocity, vB).y;
  vec2 center = texture(uVelocity, vUv).xy;
  if (vL.x < 0.0) left = -center.x;
  if (vR.x > 1.0) right = -center.x;
  if (vT.y > 1.0) top = -center.y;
  if (vB.y < 0.0) bottom = -center.y;
  outColor = vec4(0.5 * (right - left + top - bottom), 0.0, 0.0, 1.0);
}`;

  const GC_SCALE = `${GC_HEADER}
uniform sampler2D uSource;
uniform float uValue;
void main() {
  outColor = texture(uSource, vUv) * uValue;
}`;

  const GC_PRESSURE = `${GC_HEADER}
uniform sampler2D uPressure;
uniform sampler2D uDivergence;
void main() {
  float left = texture(uPressure, vL).x;
  float right = texture(uPressure, vR).x;
  float top = texture(uPressure, vT).x;
  float bottom = texture(uPressure, vB).x;
  float divergence = texture(uDivergence, vUv).x;
  outColor = vec4((left + right + bottom + top - divergence) * 0.25, 0.0, 0.0, 1.0);
}`;

  const GC_GRADIENT = `${GC_HEADER}
uniform sampler2D uPressure;
uniform sampler2D uVelocity;
void main() {
  float left = texture(uPressure, vL).x;
  float right = texture(uPressure, vR).x;
  float top = texture(uPressure, vT).x;
  float bottom = texture(uPressure, vB).x;
  vec2 velocity = texture(uVelocity, vUv).xy - vec2(right - left, top - bottom);
  outColor = vec4(velocity, 0.0, 1.0);
}`;

  const GC_SHADE = `
uniform vec3 uColor;
uniform vec3 uSecondary;
uniform float uIntensity;
uniform float uHotspot;
vec3 shade(vec3 dye) {
  float energy = max(dye.x, 0.0);
  float heat = clamp(dye.y, 0.0, energy);
  float gas = max(dye.z, 0.0);
  float fresh = heat / max(energy, 0.0001);
  vec3 tint = mix(uSecondary, uColor, fresh);
  return (tint * energy + uSecondary * gas + vec3(heat * heat * 0.3 * uHotspot)) * uIntensity;
}`;

  const GC_PREFILTER = `${GC_HEADER}${GC_SHADE}
uniform sampler2D uDye;
uniform vec2 uDyeTexel;
void main() {
  vec2 o = uDyeTexel * 0.5;
  vec3 light = shade(texture(uDye, vUv + vec2(-o.x, -o.y)).xyz);
  light += shade(texture(uDye, vUv + vec2(o.x, -o.y)).xyz);
  light += shade(texture(uDye, vUv + vec2(-o.x, o.y)).xyz);
  light += shade(texture(uDye, vUv + vec2(o.x, o.y)).xyz);
  outColor = vec4(light * 0.25, 1.0);
}`;

  const GC_DOWN = `${GC_HEADER}
uniform sampler2D uSource;
uniform vec2 uSourceTexel;
void main() {
  vec2 o = uSourceTexel;
  vec3 color = texture(uSource, vUv).rgb * 4.0;
  color += texture(uSource, vUv + vec2(-o.x, -o.y)).rgb;
  color += texture(uSource, vUv + vec2(o.x, -o.y)).rgb;
  color += texture(uSource, vUv + vec2(-o.x, o.y)).rgb;
  color += texture(uSource, vUv + vec2(o.x, o.y)).rgb;
  outColor = vec4(color / 8.0, 1.0);
}`;

  const GC_UP = `${GC_HEADER}
uniform sampler2D uSource;
uniform vec2 uSourceTexel;
void main() {
  vec2 o = uSourceTexel;
  vec3 color = texture(uSource, vUv + vec2(-o.x * 2.0, 0.0)).rgb;
  color += texture(uSource, vUv + vec2(o.x * 2.0, 0.0)).rgb;
  color += texture(uSource, vUv + vec2(0.0, -o.y * 2.0)).rgb;
  color += texture(uSource, vUv + vec2(0.0, o.y * 2.0)).rgb;
  color += texture(uSource, vUv + vec2(-o.x, -o.y)).rgb * 2.0;
  color += texture(uSource, vUv + vec2(o.x, -o.y)).rgb * 2.0;
  color += texture(uSource, vUv + vec2(-o.x, o.y)).rgb * 2.0;
  color += texture(uSource, vUv + vec2(o.x, o.y)).rgb * 2.0;
  outColor = vec4(color / 12.0, 1.0);
}`;

  const GC_DISPLAY = `${GC_HEADER}${GC_SHADE}
uniform sampler2D uDye;
uniform sampler2D uBloom;
uniform float uGlow;
uniform float uGrain;
uniform float uTime;
uniform float uLight;
float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
void main() {
  vec3 dye = texture(uDye, vUv).xyz;
  vec3 light = shade(dye);
  vec3 bloom = texture(uBloom, vUv).rgb * uGlow;
  float edge = smoothstep(0.0, 0.02, min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y)));
  float grain = 1.0 + (hash(gl_FragCoord.xy + fract(uTime * 13.7) * 97.0) - 0.5) * uGrain * 2.0;
  if (uLight > 0.5) {
    float energy = max(dye.x, 0.0);
    float heat = clamp(dye.y, 0.0, energy);
    float gas = max(dye.z, 0.0);
    float fresh = heat / max(energy, 0.0001);
    vec3 tint = mix(uSecondary, uColor, fresh);
    float halo = dot(bloom, vec3(0.2126, 0.7152, 0.0722));
    float density = 1.0 - exp(-((energy * 1.1 + gas * 0.8) * uIntensity + halo * 0.25));
    float tone = dot(tint, vec3(0.2126, 0.7152, 0.0722));
    vec3 ink = tint * min(1.0, 0.5 / max(tone, 0.001)) * mix(0.95, 0.72, smoothstep(0.5, 3.0, energy));
    ink = mix(ink, vec3(1.0), clamp(heat * heat * 0.05 * uHotspot, 0.0, 0.45));
    density = clamp(density * grain, 0.0, 1.0) * edge;
    outColor = vec4(ink * density, density);
  } else {
    vec3 color = 1.0 - exp(-(light + bloom) * grain);
    color *= edge;
    outColor = vec4(color, max(color.r, max(color.g, color.b)));
  }
}`;

  const GC_QUALITY = {
    low: { sim: 96, dye: 384 },
    medium: { sim: 128, dye: 576 },
    high: { sim: 160, dye: 768 },
  };
  const GC_PRESSURE_STEPS = 10;
  const GC_FLOW = 0.75;
  const GC_BLOOM_LEVELS = 3;

  const toHsv = ([r, g, b]) => {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const delta = max - min;
    let hue = 0;
    if (delta > 0) {
      if (max === r) hue = ((g - b) / delta) % 6;
      else if (max === g) hue = (b - r) / delta + 2;
      else hue = (r - g) / delta + 4;
    }
    return [(hue * 60 + 360) % 360, max > 0 ? delta / max : 0, max];
  };

  const fromHsv = (hue, saturation, value) => {
    const h = (((hue % 360) + 360) % 360) / 60;
    const c = value * saturation;
    const x = c * (1 - Math.abs((h % 2) - 1));
    const m = value - c;
    const [r, g, b] =
      h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
    return [r + m, g + m, b + m];
  };

  function mountGlowCursor(container, options = {}) {
    if (!container || container._rbGlowCursor) return container?._rbGlowCursor || null;

    let canvas = container.querySelector(':scope > .glow-cursor__canvas');
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = 'glow-cursor__canvas';
      canvas.setAttribute('aria-hidden', 'true');
      container.appendChild(canvas);
    }

    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl || !gl.getExtension('EXT_color_buffer_float')) {
      return null;
    }

    const vs = compileShader(gl, gl.VERTEX_SHADER, GC_VERTEX);
    if (!vs) return null;

    const passes = {
      splat: linkProgram(gl, vs, GC_SPLAT, { 0: 'aPosition' }),
      advect: linkProgram(gl, vs, GC_ADVECT, { 0: 'aPosition' }),
      maccormack: linkProgram(gl, vs, GC_MACCORMACK, { 0: 'aPosition' }),
      divergence: linkProgram(gl, vs, GC_DIVERGENCE, { 0: 'aPosition' }),
      scale: linkProgram(gl, vs, GC_SCALE, { 0: 'aPosition' }),
      pressure: linkProgram(gl, vs, GC_PRESSURE, { 0: 'aPosition' }),
      gradient: linkProgram(gl, vs, GC_GRADIENT, { 0: 'aPosition' }),
      prefilter: linkProgram(gl, vs, GC_PREFILTER, { 0: 'aPosition' }),
      down: linkProgram(gl, vs, GC_DOWN, { 0: 'aPosition' }),
      up: linkProgram(gl, vs, GC_UP, { 0: 'aPosition' }),
      display: linkProgram(gl, vs, GC_DISPLAY, { 0: 'aPosition' }),
    };
    if (Object.values(passes).some((p) => !p)) {
      gl.deleteShader(vs);
      return null;
    }

    const vao = gl.createVertexArray();
    const buffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    const probe = document.createElement('canvas');
    probe.width = 1;
    probe.height = 1;
    const probeCtx = probe.getContext('2d', { willReadFrequently: true });
    const reduce = prefersReducedMotion();

    const s = {
      color: options.color ?? '#5f8bff',
      secondaryColor: options.secondaryColor ?? '',
      intensity: Math.max(0, options.intensity ?? 0.9),
      trailWidth: clamp(options.trailWidth ?? 0.9, 0.35, 40),
      linger: clamp(options.linger ?? 0.95, 0.1, 10),
      glow: Math.max(0, options.glow ?? 0.65),
      hotspot: Math.max(0, options.hotspot ?? 0.55),
      followSpeed: clamp(options.followSpeed ?? 0.68, 0, 1),
      grain: Math.max(0, options.grain ?? 0),
      clickBurst: options.clickBurst ?? true,
      quality: GC_QUALITY[options.quality] ? options.quality : 'high',
      theme: getTheme(),
      maxDevicePixelRatio: options.maxDevicePixelRatio ?? 2,
      enabled: options.enabled ?? true,
    };

    const syncBlend = () => {
      canvas.style.mixBlendMode = s.theme === 'light' ? 'normal' : 'screen';
    };
    syncBlend();

    const state = {
      width: 1,
      height: 1,
      ratio: 1,
      colorKey: '',
      color: [0.37, 0.55, 1],
      secondary: [0.25, 0.3, 1],
      pointer: { x: 0, y: 0, inside: false },
      emitter: { x: 0, y: 0, vx: 0, vy: 0, px: 0, py: 0 },
      ready: false,
      bursts: [],
      active: -Infinity,
      time: 0,
      allocated: '',
      targets: null,
    };

    let raf = 0;
    let last = 0;
    let alive = true;
    let visible = true;
    let resizePending = false;
    let resizeTimer = 0;

    const toRgb = (value, fallback) => {
      if (!probeCtx || !value) return fallback;
      const css = /^[0-9a-f]{3,8}$/i.test(value) ? `#${value}` : value;
      probeCtx.clearRect(0, 0, 1, 1);
      probeCtx.fillStyle = '#000000';
      probeCtx.fillStyle = css;
      probeCtx.fillRect(0, 0, 1, 1);
      const d = probeCtx.getImageData(0, 0, 1, 1).data;
      return [d[0] / 255, d[1] / 255, d[2] / 255];
    };

    const resolveColors = () => {
      const key = `${s.color}|${s.secondaryColor}`;
      if (key === state.colorKey) return;
      state.colorKey = key;
      state.color = toRgb(s.color, [0.37, 0.55, 1]);
      if (s.secondaryColor) {
        state.secondary = toRgb(s.secondaryColor, state.color);
      } else {
        const [h, sat, val] = toHsv(state.color);
        state.secondary = fromHsv(h + 8, Math.min(1, sat * 1.1 + 0.05), val);
      }
    };

    const createTarget = (w, h, internalFormat, format, filter) => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, format, gl.HALF_FLOAT, null);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return { texture, fbo, width: w, height: h, texel: [1 / w, 1 / h] };
    };

    const createPair = (w, h, internalFormat, format, filter) => {
      let read = createTarget(w, h, internalFormat, format, filter);
      let write = createTarget(w, h, internalFormat, format, filter);
      return {
        get read() { return read; },
        get write() { return write; },
        swap() { const tmp = read; read = write; write = tmp; },
        targets() { return [read, write]; },
      };
    };

    const destroyTarget = (target) => {
      gl.deleteTexture(target.texture);
      gl.deleteFramebuffer(target.fbo);
    };

    const release = () => {
      const t = state.targets;
      if (!t) return;
      [
        ...t.velocity.targets(),
        ...t.dye.targets(),
        ...t.pressure.targets(),
        t.divergence,
        t.forward,
        t.back,
        ...t.bloom,
      ].forEach(destroyTarget);
      state.targets = null;
    };

    const clearTargets = () => {
      const t = state.targets;
      if (!t) return;
      gl.clearColor(0, 0, 0, 0);
      [...t.velocity.targets(), ...t.dye.targets(), ...t.pressure.targets()].forEach((target) => {
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
        gl.clear(gl.COLOR_BUFFER_BIT);
      });
    };

    const allocate = () => {
      const key = `${s.quality}|${state.width}|${state.height}|${canvas.width}|${canvas.height}`;
      if (key === state.allocated && state.targets) return;
      release();
      state.allocated = key;
      const preset = GC_QUALITY[s.quality];
      const aspect = state.width / Math.max(1, state.height);
      const dims = (base) => (aspect >= 1 ? [Math.round(base * aspect), base] : [base, Math.round(base / aspect)]);
      const [simW, simH] = dims(preset.sim);
      let [dyeW, dyeH] = dims(preset.dye);
      const shrink = Math.min(1, canvas.width / dyeW, canvas.height / dyeH);
      dyeW = Math.max(2, Math.round(dyeW * shrink));
      dyeH = Math.max(2, Math.round(dyeH * shrink));
      const bloom = [];
      let bloomW = dyeW >> 1;
      let bloomH = dyeH >> 1;
      for (let i = 0; i < GC_BLOOM_LEVELS; i++) {
        bloom.push(createTarget(Math.max(1, bloomW), Math.max(1, bloomH), gl.RGBA16F, gl.RGBA, gl.LINEAR));
        bloomW >>= 1;
        bloomH >>= 1;
      }
      state.targets = {
        velocity: createPair(simW, simH, gl.RG16F, gl.RG, gl.LINEAR),
        dye: createPair(dyeW, dyeH, gl.RGBA16F, gl.RGBA, gl.LINEAR),
        forward: createTarget(dyeW, dyeH, gl.RGBA16F, gl.RGBA, gl.LINEAR),
        back: createTarget(dyeW, dyeH, gl.RGBA16F, gl.RGBA, gl.LINEAR),
        pressure: createPair(simW, simH, gl.R16F, gl.RED, gl.NEAREST),
        divergence: createTarget(simW, simH, gl.R16F, gl.RED, gl.NEAREST),
        bloom,
      };
    };

    const applyResize = () => {
      const width = Math.max(1, container.clientWidth || window.innerWidth);
      const height = Math.max(1, container.clientHeight || window.innerHeight);
      const ratio = Math.min(window.devicePixelRatio || 1, Math.max(0.5, s.maxDevicePixelRatio || 2));
      const pw = Math.max(1, Math.round(width * ratio));
      const ph = Math.max(1, Math.round(height * ratio));
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      state.width = width;
      state.height = height;
      state.ratio = ratio;
      allocate();
    };

    const draw = (target) => {
      if (target) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
        gl.viewport(0, 0, target.width, target.height);
      } else {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, canvas.width, canvas.height);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const use = (pass, texel) => {
      gl.useProgram(pass.program);
      if (pass.uniforms.uTexel) gl.uniform2f(pass.uniforms.uTexel, texel[0], texel[1]);
      return pass.uniforms;
    };

    const bind = (unit, target) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, target.texture);
      return unit;
    };

    const splat = (pair, ax, ay, bx, by, radius, value, mode, strength, wide = radius) => {
      const u = use(passes.splat, pair.read.texel);
      gl.uniform1i(u.uTarget, bind(0, pair.read));
      gl.uniform1f(u.uAspect, state.width / state.height);
      gl.uniform2f(u.uA, ax / state.width, 1 - ay / state.height);
      gl.uniform2f(u.uB, bx / state.width, 1 - by / state.height);
      gl.uniform1f(u.uRadius, radius / state.height);
      gl.uniform1f(u.uWide, wide / state.height);
      gl.uniform3f(u.uValue, value[0], value[1], value[2]);
      gl.uniform1f(u.uMode, mode);
      gl.uniform1f(u.uStrength, strength);
      draw(pair.write);
      pair.swap();
    };

    const toGrid = (vx, vy) => {
      const { velocity } = state.targets;
      return [(vx * velocity.read.width) / state.width, (-vy * velocity.read.height) / state.height];
    };

    // Finer hairline trail radius
    const lightRadius = () => Math.max(s.trailWidth * 0.45, (state.height / state.targets.dye.read.height) * 0.52);

    const emit = (dt, now) => {
      const { emitter, pointer } = state;
      const { velocity, dye } = state.targets;
      emitter.px = emitter.x;
      emitter.py = emitter.y;
      if (reduce || s.followSpeed >= 1) {
        emitter.x = pointer.x;
        emitter.y = pointer.y;
      } else {
        const omega = 10 + s.followSpeed * 50;
        const steps = Math.max(1, Math.ceil(dt / 0.004));
        const h = dt / steps;
        for (let k = 0; k < steps; k++) {
          emitter.vx += (omega * omega * (pointer.x - emitter.x) - 2 * omega * emitter.vx) * h;
          emitter.vy += (omega * omega * (pointer.y - emitter.y) - 2 * omega * emitter.vy) * h;
          emitter.x += emitter.vx * h;
          emitter.y += emitter.vy * h;
        }
      }
      const dx = emitter.x - emitter.px;
      const dy = emitter.y - emitter.py;
      const length = Math.hypot(dx, dy);
      if (length < 0.05 || !s.enabled) return;
      const radius = lightRadius();
      if (!reduce) {
        const target = toGrid(dx / Math.max(dt, 1e-3), dy / Math.max(dt, 1e-3));
        splat(velocity, emitter.px, emitter.py, emitter.x, emitter.y, radius * 2.4 + 6, [target[0], target[1], 0], 3, GC_FLOW * 0.55);
      }
      splat(dye, emitter.px, emitter.py, emitter.x, emitter.y, radius, [4.2, 4.2, 0.28], 2, 1, radius * 2.1 + 2);
      state.active = now;
    };

    const burst = (x, y, now) => {
      const { velocity, dye } = state.targets;
      const radius = lightRadius();
      const jets = 6;
      const base = Math.random() * Math.PI * 2;
      for (let k = 0; k < jets; k++) {
        const angle = base + (k / jets) * Math.PI * 2 + (Math.random() - 0.5) * 0.5;
        const cx = Math.cos(angle);
        const cy = Math.sin(angle);
        const reach = 14 + Math.random() * 10;
        const ax = x + cx * 2;
        const ay = y + cy * 2;
        const bx = x + cx * reach;
        const by = y + cy * reach;
        if (!reduce) {
          const target = toGrid(Math.cos(angle + 0.6) * 620, Math.sin(angle + 0.6) * 620);
          splat(velocity, ax, ay, bx, by, 12, [target[0], target[1], 0], 1, 0.85);
        }
        splat(dye, ax, ay, bx, by, radius * 0.95, [1.9, 1.9, 0.24], 0, 1, radius * 2.8 + 3);
      }
      splat(dye, x, y, x + 0.01, y, radius * 1.6, [1.5, 1.5, 0.28], 0, 1, radius * 3.8 + 5);
      state.active = now;
    };

    const step = (dt) => {
      const { velocity, dye, pressure, divergence, forward, back } = state.targets;
      if (!reduce) {
        let u = use(passes.divergence, velocity.read.texel);
        gl.uniform1i(u.uVelocity, bind(0, velocity.read));
        draw(divergence);

        u = use(passes.scale, pressure.read.texel);
        gl.uniform1i(u.uSource, bind(0, pressure.read));
        gl.uniform1f(u.uValue, 0.8);
        draw(pressure.write);
        pressure.swap();

        u = use(passes.pressure, pressure.read.texel);
        gl.uniform1i(u.uDivergence, bind(1, divergence));
        for (let i = 0; i < GC_PRESSURE_STEPS; i++) {
          gl.uniform1i(u.uPressure, bind(0, pressure.read));
          draw(pressure.write);
          pressure.swap();
        }

        u = use(passes.gradient, velocity.read.texel);
        gl.uniform1i(u.uPressure, bind(0, pressure.read));
        gl.uniform1i(u.uVelocity, bind(1, velocity.read));
        draw(velocity.write);
        velocity.swap();

        u = use(passes.advect, velocity.read.texel);
        gl.uniform2f(u.uVelocityTexel, velocity.read.texel[0], velocity.read.texel[1]);
        gl.uniform1i(u.uVelocity, bind(0, velocity.read));
        gl.uniform1i(u.uSource, bind(0, velocity.read));
        gl.uniform1f(u.uDt, dt);
        const calm = Math.exp(-dt * 1.2);
        gl.uniform4f(u.uDecay, calm, calm, 1, 1);
        draw(velocity.write);
        velocity.swap();
      }

      const decay = [
        Math.exp((-dt * 4.6) / (s.linger * 0.8)),
        Math.exp((-dt * 4.6) / (s.linger * 0.2)),
        Math.exp((-dt * 4.6) / (s.linger * 1.2)),
        1,
      ];
      if (reduce) {
        const u = use(passes.advect, dye.read.texel);
        gl.uniform2f(u.uVelocityTexel, velocity.read.texel[0], velocity.read.texel[1]);
        gl.uniform1i(u.uVelocity, bind(0, velocity.read));
        gl.uniform1i(u.uSource, bind(1, dye.read));
        gl.uniform1f(u.uDt, 0);
        gl.uniform4f(u.uDecay, decay[0], decay[1], decay[2], decay[3]);
        draw(dye.write);
        dye.swap();
        return;
      }
      let u = use(passes.advect, dye.read.texel);
      gl.uniform2f(u.uVelocityTexel, velocity.read.texel[0], velocity.read.texel[1]);
      gl.uniform1i(u.uVelocity, bind(0, velocity.read));
      gl.uniform1i(u.uSource, bind(1, dye.read));
      gl.uniform1f(u.uDt, dt);
      gl.uniform4f(u.uDecay, 1, 1, 1, 1);
      draw(forward);
      gl.uniform1i(u.uSource, bind(1, forward));
      gl.uniform1f(u.uDt, -dt);
      draw(back);

      u = use(passes.maccormack, dye.read.texel);
      gl.uniform2f(u.uVelocityTexel, velocity.read.texel[0], velocity.read.texel[1]);
      gl.uniform2f(u.uSourceTexel, dye.read.texel[0], dye.read.texel[1]);
      gl.uniform1i(u.uVelocity, bind(0, velocity.read));
      gl.uniform1i(u.uSource, bind(1, dye.read));
      gl.uniform1i(u.uForward, bind(2, forward));
      gl.uniform1i(u.uBack, bind(3, back));
      gl.uniform1f(u.uDt, dt);
      gl.uniform4f(u.uDecay, decay[0], decay[1], decay[2], decay[3]);
      draw(dye.write);
      dye.swap();
    };

    const setShade = (u) => {
      gl.uniform3f(u.uColor, state.color[0], state.color[1], state.color[2]);
      gl.uniform3f(u.uSecondary, state.secondary[0], state.secondary[1], state.secondary[2]);
      gl.uniform1f(u.uIntensity, s.intensity);
      gl.uniform1f(u.uHotspot, s.hotspot);
    };

    const render = () => {
      const { dye, bloom } = state.targets;
      if (s.glow > 0) {
        let u = use(passes.prefilter, bloom[0].texel);
        gl.uniform1i(u.uDye, bind(0, dye.read));
        gl.uniform2f(u.uDyeTexel, dye.read.texel[0], dye.read.texel[1]);
        setShade(u);
        draw(bloom[0]);
        u = use(passes.down, bloom[0].texel);
        for (let i = 1; i < bloom.length; i++) {
          gl.uniform1i(u.uSource, bind(0, bloom[i - 1]));
          gl.uniform2f(u.uSourceTexel, bloom[i - 1].texel[0], bloom[i - 1].texel[1]);
          draw(bloom[i]);
        }
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        u = use(passes.up, bloom[0].texel);
        for (let i = bloom.length - 1; i > 0; i--) {
          gl.uniform1i(u.uSource, bind(0, bloom[i]));
          gl.uniform2f(u.uSourceTexel, bloom[i].texel[0], bloom[i].texel[1]);
          draw(bloom[i - 1]);
        }
        gl.disable(gl.BLEND);
      }
      const u = use(passes.display, [1 / canvas.width, 1 / canvas.height]);
      gl.uniform1i(u.uDye, bind(0, dye.read));
      gl.uniform1i(u.uBloom, bind(1, bloom[0]));
      setShade(u);
      gl.uniform1f(u.uGlow, s.glow > 0 ? (s.glow * 1.4) / GC_BLOOM_LEVELS : 0);
      gl.uniform1f(u.uGrain, s.grain);
      gl.uniform1f(u.uTime, state.time);
      gl.uniform1f(u.uLight, s.theme === 'light' ? 1 : 0);
      draw(null);
    };

    const blank = () => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    };

    const frame = (now) => {
      raf = 0;
      if (resizePending && !resizeTimer) {
        resizePending = false;
        applyResize();
      }
      if (!alive || !visible || document.hidden) return;
      const dt = last ? Math.min(1 / 30, (now - last) / 1000) : 1 / 60;
      last = now;
      state.time += dt;
      const wanted = Math.min(window.devicePixelRatio || 1, Math.max(0.5, s.maxDevicePixelRatio || 2));
      if (Math.abs(wanted - state.ratio) > 0.01) applyResize();
      allocate();
      resolveColors();
      gl.bindVertexArray(vao);
      gl.disable(gl.BLEND);

      if (state.ready) emit(dt, now);
      while (state.bursts.length) {
        const [x, y] = state.bursts.shift();
        burst(x, y, now);
      }
      step(dt);
      render();

      const quiet = now - state.active > s.linger * 1200 + 900;
      const resting = Math.hypot(state.emitter.vx, state.emitter.vy) < 1;
      if (quiet && resting) {
        clearTargets();
        blank();
        last = 0;
        return;
      }
      raf = requestAnimationFrame(frame);
    };

    const wake = () => {
      if (!raf && alive && visible && !document.hidden) raf = requestAnimationFrame(frame);
    };

    const onPointerMove = (e) => {
      const rect = container.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const inside = x >= 0 && y >= 0 && x <= rect.width && y <= rect.height;
      if (!inside) {
        if (state.pointer.inside) {
          state.pointer.inside = false;
          state.ready = false;
          wake();
        }
        return;
      }
      if (!state.ready) {
        state.emitter.x = x;
        state.emitter.y = y;
        state.emitter.px = x;
        state.emitter.py = y;
        state.emitter.vx = 0;
        state.emitter.vy = 0;
        state.ready = true;
      }
      state.pointer.x = x;
      state.pointer.y = y;
      state.pointer.inside = true;
      wake();
    };

    const onPointerDown = (e) => {
      if (!s.clickBurst || !s.enabled) return;
      const rect = container.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      if (x < 0 || y < 0 || x > rect.width || y > rect.height) return;
      state.bursts.push([x, y]);
      wake();
    };

    const onPointerLeave = () => {
      state.pointer.inside = false;
      state.ready = false;
      wake();
    };

    const onVisibility = () => {
      last = 0;
      wake();
    };

    const resizeObserver = new ResizeObserver(() => {
      resizePending = true;
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = 0;
        if (!alive || !visible || document.hidden) return;
        if (resizePending) {
          resizePending = false;
          applyResize();
          if (state.ready || state.bursts.length) wake();
          else blank();
        }
      }, 180);
    });
    resizeObserver.observe(container);

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    document.documentElement.addEventListener('pointerleave', onPointerLeave);
    document.addEventListener('visibilitychange', onVisibility);

    applyResize();
    blank();

    const handle = {
      refreshTheme() {
        s.theme = getTheme();
        syncBlend();
        wake();
      },
      destroy() {
        alive = false;
        clearTimeout(resizeTimer);
        resizeTimer = 0;
        cancelAnimationFrame(raf);
        resizeObserver.disconnect();
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerdown', onPointerDown);
        document.documentElement.removeEventListener('pointerleave', onPointerLeave);
        document.removeEventListener('visibilitychange', onVisibility);
        release();
        Object.values(passes).forEach((p) => gl.deleteProgram(p.program));
        gl.deleteShader(vs);
        gl.deleteBuffer(buffer);
        gl.deleteVertexArray(vao);
        gl.getExtension('WEBGL_lose_context')?.loseContext();
        delete container._rbGlowCursor;
      },
    };
    container._rbGlowCursor = handle;
    return handle;
  }

  // ===========================================================================
  // 3. GradientASCII (WebGL2 Horizon ASCII Gradient Background)
  // ===========================================================================

  const GA_MAX_COLORS = 8;
  const GA_MAX_CLICKS = 4;
  const GA_MAX_TRAIL = 24;
  const GA_CLICK_LIFE = 1.2;
  const GA_TRAIL_LIFE = 0.7;
  const GA_TRAIL_STEP = 0.015;
  const GA_INTRO_SECONDS = 2.4;
  const GA_ATLAS_CELL_W = 90;
  const GA_ATLAS_CELL_H = 150;
  const GA_ATLAS_COLUMNS = 16;
  const GA_FONT_SCALE = 0.78;
  const GA_DEFAULT_COLORS = ['#1e3fd8', '#f6f8ff', '#a5d8ff', '#38bdf8'];
  const GA_DEFAULT_CHARACTERS = ' =+xX0S8#@';
  const GA_DEFAULT_FONT = '"Geist Mono", "Cascadia Code", "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
  const GA_SHAPES = { horizon: 0, pinch: 1, rise: 2, eclipse: 3 };
  const GA_CLICK_EFFECTS = { none: 0, wave: 1, burst: 2 };

  const GA_VERTEX = `#version 300 es
out vec2 vUv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

  const GA_COMMON = `
float hash12(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}`;

  const GA_FIELD = `#version 300 es
precision highp float;
precision highp int;
uniform float uAspect;
uniform float uTime;
uniform int uShape;
uniform vec3 uRamp[8];
uniform int uCount;
uniform float uScale;
uniform float uSoftness;
uniform float uFlow;
uniform vec2 uSeed;
uniform vec4 uTrail[24];
uniform float uRadius;
uniform vec4 uClicks[4];
uniform int uClickEffect;
uniform float uIntro;
uniform float uFrame;
in vec2 vUv;
layout(location = 0) out vec4 outColor;
layout(location = 1) out vec4 outAux;
${GA_COMMON}
vec2 hash22(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * vec3(0.1031, 0.103, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.xx + q.yz) * q.zy) * 2.0 - 1.0;
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(hash22(i), f);
  float b = dot(hash22(i + vec2(1.0, 0.0)), f - vec2(1.0, 0.0));
  float c = dot(hash22(i + vec2(0.0, 1.0)), f - vec2(0.0, 1.0));
  float d = dot(hash22(i + vec2(1.0, 1.0)), f - vec2(1.0, 1.0));
  return 0.5 + 0.5 * mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

vec3 labToRgb(vec3 lab) {
  float l = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
  float m = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
  float s = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;
  l = l * l * l;
  m = m * m * m;
  s = s * s * s;
  return vec3(
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  );
}

vec3 encode(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

vec3 horizon(vec2 p, float time, out float order) {
  float span = 0.5 * max(uAspect, 1.0);
  float x = p.x / span;
  float arch = -0.17 - 0.2 * x * x + 0.02 * sin(time * 0.6);
  float soft = mix(0.05, 0.22, uSoftness);
  float edge = p.y - arch;
  float rim = 0.38 * smoothstep(-soft, 0.42, edge);
  vec2 sun = vec2(0.08 * sin(time * 0.31) * span, 0.58);
  float spread = length((p - sun) / vec2(0.95 * span, 0.75));
  float sky = mix(0.55, 1.0, smoothstep(0.2, 0.95, spread));
  order = clamp(edge * 1.3, 0.0, 1.0);
  return vec3(rim, sky, smoothstep(0.18, 0.62, edge));
}

vec3 pinch(vec2 p, float time, out float order) {
  float span = 0.5 * max(uAspect, 0.75);
  float x = p.x / span;
  float sway = 0.02 * sin(x * 1.7 + time * 0.55);
  float breathe = 1.0 + 0.06 * sin(time * 0.8);
  float width = (0.13 + 0.22 * x * x) * breathe * mix(0.85, 1.2, uSoftness);
  float y = abs(p.y - sway) / width;
  float t = exp(-pow(y, 2.2)) * (0.42 + 0.58 * exp(-x * x * 1.8));
  order = clamp(abs(p.y - sway) * 2.4 + abs(x) * 0.3, 0.0, 1.0);
  return vec3(t, t, 0.0);
}

vec3 rise(vec2 p, float time, out float order) {
  float wide = max(uAspect, 0.9);
  vec2 center = vec2(0.05 * sin(time * 0.45) * wide, -0.7);
  vec2 radius = vec2(0.82 * wide, 0.64 * (1.0 + 0.04 * sin(time * 0.8)));
  float d = length((p - center) / radius);
  float soft = mix(0.6, 1.15, uSoftness);
  float t = clamp(pow(clamp(1.0 - d, 0.0, 1.0), soft) * 1.35, 0.0, 1.0);
  order = clamp((d - 0.2) * 1.3, 0.0, 1.0);
  return vec3(t, t, 0.0);
}

vec3 eclipse(vec2 p, float time, out float order) {
  float fit = min(1.0, uAspect * 1.25);
  float r = 0.23 * fit * (1.0 + 0.015 * sin(time * 0.9));
  float angle = atan(p.y, p.x);
  float rays = noise(vec2(cos(angle), sin(angle)) * 2.2 + time * 0.08) * 0.8 + 0.6;
  float d = length(p) - r;
  float reach = mix(0.07, 0.15, uSoftness) * rays * fit;
  float t = smoothstep(-0.006, 0.006 + 0.02 * uSoftness, d) * exp(-max(d, 0.0) / reach);
  order = clamp(d * 2.0, 0.0, 1.0);
  return vec3(t, t, 0.0);
}

vec4 tone(float t) {
  float x = smoothstep(0.3, 1.0, t) * float(uCount - 1);
  int index = int(floor(x));
  return vec4(mix(uRamp[index], uRamp[min(index + 1, uCount - 1)], fract(x)), smoothstep(0.0, 0.38, t));
}

void main() {
  vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
  float time = uTime;
  vec2 q = p / uScale;
  vec2 warp = vec2(
    noise(q * 1.6 + uSeed + vec2(0.0, time * 0.3)),
    noise(q * 1.6 + uSeed.yx + vec2(4.3, -time * 0.24))
  ) - 0.5;
  q += warp * uFlow * (uShape == 3 ? 0.04 : 0.18);
  float order = 0.0;
  vec3 shape;
  if (uShape == 0) shape = horizon(q, time, order);
  else if (uShape == 1) shape = pinch(q, time, order);
  else if (uShape == 2) shape = rise(q, time, order);
  else shape = eclipse(q, time, order);

  float reveal = clamp((uIntro * 1.45 - order) / 0.45, 0.0, 1.0);
  reveal = reveal * reveal * (3.0 - 2.0 * reveal);

  float scramble = 0.0;
  for (int i = 0; i < 24; i++) {
    vec4 point = uTrail[i];
    if (point.z <= 0.0) continue;
    vec2 d = p - point.xy;
    scramble = max(scramble, point.z * exp(-dot(d, d) / (uRadius * uRadius)));
  }
  for (int i = 0; i < 4; i++) {
    vec4 c = uClicks[i];
    if (c.w <= 0.0) continue;
    float d = length(p - c.xy);
    if (uClickEffect == 1) {
      scramble = max(scramble, exp(-pow((d - c.z * 0.75) / 0.06, 2.0)) * c.w);
    } else if (uClickEffect == 2) {
      float size = 0.08 + 0.22 * (1.0 - exp(-c.z * 5.0));
      scramble = max(scramble, (1.0 - smoothstep(size * 0.6, size, d)) * c.w);
    }
  }
  vec2 t = clamp(shape.xy * mix(0.7, 1.0, reveal), 0.0, 1.0);
  vec4 mixed = mix(tone(t.x), tone(t.y), shape.z);
  vec3 color = encode(labToRgb(mixed.rgb));
  float alpha = mixed.a * reveal;
  float dither = (hash12(gl_FragCoord.xy + uFrame * 13.7) - 0.5) / 255.0;
  outColor = clamp(vec4(color * alpha + dither, alpha + dither), 0.0, 1.0);
  outAux = vec4(reveal, scramble, 0.0, 1.0);
}`;

  const GA_GLYPHS = `
uniform sampler2D uField;
uniform sampler2D uAux;
uniform sampler2D uAtlas;
uniform vec2 uResolution;
uniform vec2 uCell;
uniform vec2 uOffset;
uniform vec2 uAtlasGrid;
uniform float uCount;
uniform float uDensity;
uniform float uOpacity;
uniform float uFlicker;
uniform float uDepth;
uniform float uGlyphTime;
uniform float uSeedValue;
uniform float uLight;
${GA_COMMON}
float sampleGlyph(float index, vec2 local, vec2 coord, float soft) {
  float column = mod(index, uAtlasGrid.x);
  float row = floor(index / uAtlasGrid.x);
  vec2 atlasUv = vec2((column + local.x) / uAtlasGrid.x, (row + 1.0 - local.y) / uAtlasGrid.y);
  vec2 continuous = coord / uAtlasGrid;
  float scale = exp2(soft);
  return textureGrad(uAtlas, atlasUv, dFdx(continuous) * scale, dFdy(continuous) * scale).a;
}

vec4 glyphAt(vec2 px) {
  vec2 coord = (px - uOffset) / uCell;
  vec2 cell = floor(coord);
  vec2 local = coord - cell;
  vec2 uv = clamp(((cell + 0.5) * uCell + uOffset) / uResolution, vec2(0.0), vec2(1.0));
  vec4 field = texture(uField, uv);
  vec4 aux = texture(uAux, uv);
  vec3 visible = uLight > 0.5 ? field.rgb + (1.0 - field.a) : field.rgb;
  float luma = dot(visible, vec3(0.2126, 0.7152, 0.0722));
  float value = uLight > 0.5 ? clamp((1.0 - luma) * 1.5, 0.0, 1.0) : luma;
  float pick = hash12(cell + uSeedValue * 7.31);
  float level = hash12(cell * 1.73 + 4.1 + uSeedValue);
  float tick = floor(uGlyphTime * 9.0 + level * 9.0);
  float wobble = (hash12(cell * 2.31 + tick * 17.7) - 0.5) * uFlicker * 0.4 + (level - 0.5) * 0.1;
  float tone = clamp(pow(value, 0.75) + wobble, 0.0, 1.0);
  float index = floor(tone * (uCount - 1.0) + 0.5);
  float decode = max(aux.g, 1.0 - aux.r);
  if (decode > 0.02) {
    float frame = floor(uGlyphTime * 20.0);
    if (hash12(cell * 3.7 + frame * 5.3) < decode * 1.25) index = 1.0 + floor(hash12(cell + frame * 1.37) * (uCount - 1.0));
  }
  float present = step(pick, uDensity * mix(1.0, 0.3 + tone * 1.1, 0.55));
  float cutoff = smoothstep(0.03, 0.1, value);
  float focus = step(hash12(cell * 0.71 + 9.2 + uSeedValue), uDepth);
  float coverage = sampleGlyph(index, local, coord, focus * 1.2);
  float alpha = uOpacity * present * cutoff * coverage * mix(1.0, 0.35 + 0.65 * level, 0.55) * (1.0 - focus * 0.5);
  if (uLight < 0.5) {
    vec3 light = field.rgb * 0.55 + vec3(0.03) * field.a;
    return vec4(light * alpha, 0.6 * field.a * alpha);
  }
  vec3 ink = visible * 0.8;
  return vec4(ink * alpha, alpha);
}`;

  const GA_HALO = `#version 300 es
precision highp float;
uniform float uDownscale;
in vec2 vUv;
out vec4 outColor;
${GA_GLYPHS}
void main() {
  outColor = glyphAt(gl_FragCoord.xy * uDownscale);
}`;

  const GA_BLUR = `#version 300 es
precision highp float;
uniform sampler2D uSource;
uniform vec2 uStep;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec4 sum = texture(uSource, vUv) * 0.2270270270;
  sum += texture(uSource, vUv + uStep * 1.3846153846) * 0.3162162162;
  sum += texture(uSource, vUv - uStep * 1.3846153846) * 0.3162162162;
  sum += texture(uSource, vUv + uStep * 3.2307692308) * 0.0702702703;
  sum += texture(uSource, vUv - uStep * 3.2307692308) * 0.0702702703;
  outColor = sum;
}`;

  const GA_COMPOSITE = `#version 300 es
precision highp float;
uniform sampler2D uHalo;
uniform float uGlow;
uniform float uGradient;
uniform float uGrain;
uniform float uFrame;
in vec2 vUv;
out vec4 outColor;
${GA_GLYPHS}
void main() {
  vec4 base = texture(uField, vUv) * uGradient;
  vec4 glyph = glyphAt(gl_FragCoord.xy);
  vec4 halo = texture(uHalo, vUv) * uGlow;
  vec4 color;
  if (uLight < 0.5) {
    color = base + glyph + halo;
  } else {
    color = glyph + base * (1.0 - glyph.a);
    color += halo * 0.6 * (1.0 - color.a);
  }
  float grain = (hash12(gl_FragCoord.xy + uFrame * vec2(17.0, 59.0)) + hash12(gl_FragCoord.xy * 1.31 + uFrame * 7.0) - 1.0) * uGrain;
  float body = clamp(color.a, 0.0, 1.0);
  color.rgb += grain * (0.25 + body) * 0.5;
  color.a = clamp(color.a, 0.0, 1.0);
  color.rgb = clamp(color.rgb, 0.0, color.a);
  outColor = color;
}`;

  const gaLinear = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const gaToLab = ([r, g, b]) => {
    const lr = gaLinear(r);
    const lg = gaLinear(g);
    const lb = gaLinear(b);
    const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
    const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
    const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
  };

  function gaLink(gl, vertexShader, fragmentSrc) {
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSrc);
    const program = gl.createProgram();
    if (!vertexShader || !fs || !program) {
      if (fs) gl.deleteShader(fs);
      if (program) gl.deleteProgram(program);
      return null;
    }
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(fs);
    return { program, uniforms: {} };
  }

  function gaResolve(gl, item) {
    if (!gl.getProgramParameter(item.program, gl.LINK_STATUS)) return false;
    const count = gl.getProgramParameter(item.program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const info = gl.getActiveUniform(item.program, i);
      if (!info) continue;
      const name = info.name.replace(/\[0\]$/, '');
      item.uniforms[name] = gl.getUniformLocation(item.program, name);
    }
    return true;
  }

  function gaCreateTarget(gl, count) {
    const textures = Array.from({ length: count }, () => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return texture;
    });
    return { textures, framebuffer: gl.createFramebuffer(), width: 0, height: 0 };
  }

  function gaSizeTarget(gl, target, width, height) {
    if (target.width === width && target.height === height) return;
    target.width = width;
    target.height = height;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
    target.textures.forEach((texture, i) => {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, texture, 0);
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function gaBuildAtlas(gl, characters, fontFamily) {
    const list = [...new Set([...characters].filter((ch) => ch !== '\n' && ch !== '\r'))];
    if (!list.length) list.push(' ');
    const font = `300 ${Math.round(GA_ATLAS_CELL_H * GA_FONT_SCALE)}px ${fontFamily}`;
    const columns = Math.min(GA_ATLAS_COLUMNS, list.length);
    const rows = Math.ceil(list.length / columns);
    const canvas = document.createElement('canvas');
    canvas.width = GA_ATLAS_CELL_W * columns;
    canvas.height = GA_ATLAS_CELL_H * rows;
    const context = canvas.getContext('2d');
    if (context) {
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = 'high';
      context.font = font;
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillStyle = '#fff';
      list.forEach((char, index) => {
        const col = index % columns;
        const row = Math.floor(index / columns);
        context.fillText(char, col * GA_ATLAS_CELL_W + GA_ATLAS_CELL_W / 2, row * GA_ATLAS_CELL_H + GA_ATLAS_CELL_H / 2 + 4);
      });
    }
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return { texture, count: list.length, grid: [columns, rows] };
  }

  function mountGradientASCII(container, options = {}) {
    if (!container || container._rbGradientAscii) return container?._rbGradientAscii || null;

    let canvas = container.querySelector(':scope > .gradient-ascii-canvas');
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = 'gradient-ascii-canvas';
      canvas.setAttribute('aria-hidden', 'true');
      container.appendChild(canvas);
    }

    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl) return null;

    const parallel = gl.getExtension('KHR_parallel_shader_compile');
    const vs = compileShader(gl, gl.VERTEX_SHADER, GA_VERTEX);
    if (!vs) return null;

    const field = gaLink(gl, vs, GA_FIELD);
    const halo = gaLink(gl, vs, GA_HALO);
    const blur = gaLink(gl, vs, GA_BLUR);
    const composite = gaLink(gl, vs, GA_COMPOSITE);
    gl.deleteShader(vs);
    if (!field || !halo || !blur || !composite) return null;

    const programs = [field, halo, blur, composite];
    if (!parallel && !programs.every((item) => gaResolve(gl, item))) {
      programs.forEach((item) => gl.deleteProgram(item.program));
      return null;
    }

    const vao = gl.createVertexArray();
    const fieldTarget = gaCreateTarget(gl, 2);
    const haloA = gaCreateTarget(gl, 1);
    const haloB = gaCreateTarget(gl, 1);

    const paletteInput = (Array.isArray(options.colors) && options.colors.length ? options.colors : GA_DEFAULT_COLORS).slice(0, GA_MAX_COLORS);
    const s = {
      colors: paletteInput.length > 1 ? paletteInput : [paletteInput[0], paletteInput[0]],
      shape: GA_SHAPES[options.shape] ?? 0,
      characters: options.characters || GA_DEFAULT_CHARACTERS,
      cellSize: clamp(options.cellSize ?? 18, 6, 64),
      density: clamp(options.density ?? 0.8, 0, 1),
      glyphOpacity: clamp(options.glyphOpacity ?? 0.85, 0, 1),
      glow: clamp(options.glow ?? 0.2, 0, 2),
      depthOfField: clamp(options.depthOfField ?? 0, 0, 1),
      flicker: clamp(options.flicker ?? 0.2, 0, 1),
      softness: clamp(options.softness ?? 0.5, 0, 1),
      scale: clamp(options.scale ?? 1, 0.4, 2.5),
      flow: clamp(options.flow ?? 0.5, 0, 2),
      speed: Math.max(0, options.speed ?? 1),
      gradientOpacity: clamp(options.gradientOpacity ?? 0.9, 0, 1),
      grain: clamp(options.grain ?? 0.08, 0, 0.4),
      variation: Math.max(0, options.variation ?? 0),
      mouseInteraction: options.mouseInteraction ?? true,
      scrambleRadius: clamp(options.scrambleRadius ?? 0.1, 0.02, 0.4),
      clickEffect: GA_CLICK_EFFECTS[options.clickEffect] ?? 1,
      intro: options.intro ?? true,
      lightMode: options.lightMode ?? getTheme() === 'light',
      fontFamily: options.fontFamily || GA_DEFAULT_FONT,
      dpr: options.dpr,
    };

    const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    const colorCache = new Map();
    const parseColor = (value) => {
      const key = String(value);
      const cached = colorCache.get(key);
      if (cached) return cached;
      let rgb = [0, 0, 0];
      if (probe) {
        probe.clearRect(0, 0, 1, 1);
        probe.fillStyle = '#000000';
        probe.fillStyle = key;
        probe.fillRect(0, 0, 1, 1);
        const d = probe.getImageData(0, 0, 1, 1).data;
        rgb = [d[0] / 255, d[1] / 255, d[2] / 255];
      }
      colorCache.set(key, rgb);
      return rgb;
    };

    const reduce = prefersReducedMotion();
    const view = { width: 1, height: 1, ratio: 1 };
    const ramp = new Float32Array(GA_MAX_COLORS * 3);
    const clickData = new Float32Array(GA_MAX_CLICKS * 4);
    const clicks = [];
    const trailData = new Float32Array(GA_MAX_TRAIL * 4);
    const trail = [];
    const pointer = { x: 0, y: 0, inside: false };

    let atlas = null;
    let atlasKey = '';
    let paletteKey = '';
    let time = 0;
    let glyphTime = 0;
    let introClock = s.intro && !reduce ? 0 : 1;
    let frameSeed = 0;
    let grainClock = 0;
    let raf = 0;
    let last = 0;
    let visible = true;
    let disposed = false;
    let ready = !parallel;

    const linked = () =>
      !parallel || programs.every((item) => gl.getProgramParameter(item.program, parallel.COMPLETION_STATUS_KHR));

    const releasePrograms = () => {
      if (gl.isContextLost()) return;
      if (!ready && !linked()) {
        requestAnimationFrame(releasePrograms);
        return;
      }
      programs.forEach((item) => gl.deleteProgram(item.program));
    };

    const syncAtlas = () => {
      const key = `${s.fontFamily}|${s.characters}`;
      if (key === atlasKey && atlas) return;
      atlasKey = key;
      if (atlas) gl.deleteTexture(atlas.texture);
      atlas = gaBuildAtlas(gl, s.characters, s.fontFamily);
      document.fonts?.load?.(`300 64px ${s.fontFamily}`, s.characters).then(
        () => {
          if (disposed || atlasKey !== key) return;
          if (atlas) gl.deleteTexture(atlas.texture);
          atlas = gaBuildAtlas(gl, s.characters, s.fontFamily);
          draw();
        },
        () => {}
      );
    };

    const syncPalette = () => {
      const activeColors = s.lightMode
        ? ['#2563eb', '#e0f2fe', '#93c5fd', '#0284c7']
        : s.colors;
      const key = `${s.lightMode}|${activeColors.join(',')}`;
      if (key === paletteKey) return;
      paletteKey = key;
      activeColors.forEach((color, i) => ramp.set(gaToLab(parseColor(color)), i * 3));
    };

    const bindGlyphs = (program, width, height) => {
      if (!atlas) return;
      const u = program.uniforms;
      const cellH = s.cellSize * view.ratio;
      const cellW = cellH * (GA_ATLAS_CELL_W / GA_ATLAS_CELL_H);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, fieldTarget.textures[0]);
      gl.uniform1i(u.uField, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, fieldTarget.textures[1]);
      gl.uniform1i(u.uAux, 1);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, atlas.texture);
      gl.uniform1i(u.uAtlas, 2);
      gl.uniform2f(u.uResolution, width, height);
      gl.uniform2f(u.uCell, cellW, cellH);
      gl.uniform2f(
        u.uOffset,
        (width - Math.ceil(width / cellW) * cellW) / 2,
        (height - Math.ceil(height / cellH) * cellH) / 2
      );
      gl.uniform2f(u.uAtlasGrid, atlas.grid[0], atlas.grid[1]);
      gl.uniform1f(u.uCount, atlas.count);
      gl.uniform1f(u.uDensity, s.density);
      gl.uniform1f(u.uOpacity, s.glyphOpacity);
      gl.uniform1f(u.uFlicker, reduce ? 0 : s.flicker);
      gl.uniform1f(u.uDepth, s.depthOfField);
      gl.uniform1f(u.uGlyphTime, glyphTime);
      gl.uniform1f(u.uSeedValue, s.variation);
      gl.uniform1f(u.uLight, s.lightMode ? 1 : 0);
    };

    const draw = () => {
      if (!ready) return;
      const aspect = view.width / view.height;
      syncAtlas();
      syncPalette();
      gl.bindVertexArray(vao);
      gl.disable(gl.BLEND);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fieldTarget.framebuffer);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      gl.viewport(0, 0, fieldTarget.width, fieldTarget.height);
      gl.useProgram(field.program);
      const fu = field.uniforms;
      gl.uniform1f(fu.uAspect, aspect);
      gl.uniform1f(fu.uTime, time);
      gl.uniform1i(fu.uShape, s.shape);
      gl.uniform3fv(fu.uRamp, ramp);
      gl.uniform1i(fu.uCount, s.colors.length);
      gl.uniform1f(fu.uScale, s.scale);
      gl.uniform1f(fu.uSoftness, s.softness);
      gl.uniform1f(fu.uFlow, s.flow);
      gl.uniform2f(fu.uSeed, s.variation * 3.17, s.variation * 1.91);
      gl.uniform4fv(fu.uTrail, trailData);
      gl.uniform1f(fu.uRadius, s.scrambleRadius);
      gl.uniform4fv(fu.uClicks, clickData);
      gl.uniform1i(fu.uClickEffect, s.clickEffect);
      gl.uniform1f(fu.uIntro, introClock);
      gl.uniform1f(fu.uFrame, frameSeed);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      const glowing = s.glow > 0.001;
      if (glowing) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, haloA.framebuffer);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        gl.viewport(0, 0, haloA.width, haloA.height);
        gl.useProgram(halo.program);
        bindGlyphs(halo, canvas.width, canvas.height);
        gl.uniform1f(halo.uniforms.uDownscale, canvas.width / haloA.width);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        gl.useProgram(blur.program);
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform1i(blur.uniforms.uSource, 0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, haloB.framebuffer);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        gl.bindTexture(gl.TEXTURE_2D, haloA.textures[0]);
        gl.uniform2f(blur.uniforms.uStep, 1 / haloA.width, 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindFramebuffer(gl.FRAMEBUFFER, haloA.framebuffer);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
        gl.bindTexture(gl.TEXTURE_2D, haloB.textures[0]);
        gl.uniform2f(blur.uniforms.uStep, 0, 1 / haloA.height);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(composite.program);
      bindGlyphs(composite, canvas.width, canvas.height);
      const cu = composite.uniforms;
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, haloA.textures[0]);
      gl.uniform1i(cu.uHalo, 3);
      gl.uniform1f(cu.uGlow, glowing ? s.glow : 0);
      gl.uniform1f(cu.uGradient, s.gradientOpacity);
      gl.uniform1f(cu.uGrain, s.grain);
      gl.uniform1f(cu.uFrame, frameSeed);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const resize = () => {
      view.width = Math.max(1, container.clientWidth || window.innerWidth);
      view.height = Math.max(1, container.clientHeight || window.innerHeight);
      view.ratio = Math.min(s.dpr || window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.round(view.width * view.ratio));
      canvas.height = Math.max(1, Math.round(view.height * view.ratio));
      gaSizeTarget(gl, fieldTarget, Math.max(1, Math.round(canvas.width / 2)), Math.max(1, Math.round(canvas.height / 2)));
      const hw = Math.max(1, Math.round(canvas.width / 4));
      const hh = Math.max(1, Math.round(canvas.height / 4));
      gaSizeTarget(gl, haloA, hw, hh);
      gaSizeTarget(gl, haloB, hw, hh);
      draw();
      wake();
    };

    const updateInput = (dt) => {
      trail.forEach((pt) => { pt.age += dt; });
      while (trail.length && trail[trail.length - 1].age > GA_TRAIL_LIFE) trail.pop();
      for (let i = 0; i < GA_MAX_TRAIL; i++) {
        const pt = trail[i];
        if (!pt) {
          trailData[i * 4 + 2] = 0;
          continue;
        }
        const k = 1 - pt.age / GA_TRAIL_LIFE;
        trailData.set([pt.x, pt.y, k * k, 0], i * 4);
      }
      clicks.forEach((c) => { c.age += dt; });
      while (clicks.length && clicks[clicks.length - 1].age > GA_CLICK_LIFE) clicks.pop();
      for (let i = 0; i < GA_MAX_CLICKS; i++) {
        const c = clicks[i];
        if (!c) {
          clickData[i * 4 + 3] = 0;
          continue;
        }
        const k = c.age / GA_CLICK_LIFE;
        const env = Math.min(1, c.age / 0.08) * (1 - k) * (1 - k);
        clickData.set([c.x, c.y, c.age, env], i * 4);
      }
    };

    const frame = (now) => {
      raf = 0;
      if (disposed || !visible || document.hidden) return;
      if (!ready) {
        if (!gl.isContextLost() && !linked()) {
          raf = requestAnimationFrame(frame);
          return;
        }
        if (!programs.every((item) => gaResolve(gl, item))) {
          handle.destroy();
          return;
        }
        ready = true;
      }
      const dt = last ? clamp((now - last) / 1000, 0.001, 0.05) : 1 / 60;
      last = now;
      if (!reduce) {
        time += dt * s.speed * 0.5;
        glyphTime += dt * Math.max(s.speed, 0.15);
      }
      if (introClock < 1) introClock = Math.min(1, introClock + dt / GA_INTRO_SECONDS);
      grainClock += dt;
      if (!reduce && grainClock > 1 / 24) {
        grainClock = 0;
        frameSeed = (frameSeed + 1) % 97;
      }
      updateInput(dt);
      draw();
      const busy = !reduce || introClock < 1 || clicks.length > 0 || trail.length > 0;
      if (busy) raf = requestAnimationFrame(frame);
      else last = 0;
    };

    function wake() {
      if (!raf && !disposed && visible && !document.hidden) raf = requestAnimationFrame(frame);
    }

    const locate = (e) => {
      const rect = container.getBoundingClientRect();
      const x = (e.clientX - rect.left) / Math.max(1, rect.width);
      const y = 1 - (e.clientY - rect.top) / Math.max(1, rect.height);
      const aspect = rect.width / Math.max(1, rect.height);
      pointer.inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
      pointer.x = (x - 0.5) * aspect;
      pointer.y = y - 0.5;
    };

    const onPointerMove = (e) => {
      locate(e);
      if (!pointer.inside || !s.mouseInteraction || reduce) return;
      const head = trail[0];
      const gap = head ? Math.hypot(pointer.x - head.x, pointer.y - head.y) : Infinity;
      if (gap < GA_TRAIL_STEP) return;
      if (head && head.age < 0.1) {
        const steps = Math.min(6, Math.floor(gap / (GA_TRAIL_STEP * 2)));
        for (let i = 1; i <= steps; i++) {
          const k = i / (steps + 1);
          trail.unshift({ x: head.x + (pointer.x - head.x) * k, y: head.y + (pointer.y - head.y) * k, age: 0 });
        }
      }
      trail.unshift({ x: pointer.x, y: pointer.y, age: 0 });
      trail.length = Math.min(trail.length, GA_MAX_TRAIL);
      wake();
    };

    const onPointerDown = (e) => {
      locate(e);
      if (!pointer.inside || !s.clickEffect || reduce) return;
      clicks.unshift({ x: pointer.x, y: pointer.y, age: 0 });
      if (clicks.length > GA_MAX_CLICKS) clicks.pop();
      wake();
    };

    const onVisibility = () => {
      last = 0;
      wake();
    };

    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);
    const intersection = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (visible) {
        last = 0;
        wake();
      }
    });
    intersection.observe(container);

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    resize();

    const handle = {
      refreshTheme() {
        s.lightMode = getTheme() === 'light';
        syncPalette();
        draw();
        wake();
      },
      destroy() {
        if (disposed) return;
        disposed = true;
        cancelAnimationFrame(raf);
        resizeObserver.disconnect();
        intersection.disconnect();
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerdown', onPointerDown);
        document.removeEventListener('visibilitychange', onVisibility);
        [fieldTarget, haloA, haloB].forEach((target) => {
          target.textures.forEach((tex) => gl.deleteTexture(tex));
          gl.deleteFramebuffer(target.framebuffer);
        });
        if (atlas) gl.deleteTexture(atlas.texture);
        gl.deleteVertexArray(vao);
        if (canvas.isConnected) {
          releasePrograms();
        } else {
          programs.forEach((item) => gl.deleteProgram(item.program));
          gl.getExtension('WEBGL_lose_context')?.loseContext();
        }
        delete container._rbGradientAscii;
      },
    };
    container._rbGradientAscii = handle;
    return handle;
  }

  // ===========================================================================
  // 4. DepthText (CSS 3D Layered Extrusion Title)
  // ===========================================================================

  const DT_MAX_LAYERS = 64;
  const DT_INTRO_MS = 1200;
  const DT_PUSH_STIFFNESS = 260;
  const DT_PUSH_DAMPING = 17;
  const DT_PRESS_EXTRA = 0.25;
  const DT_FLOAT_EASE = 0.7;

  const dtLayerColor = (faceColor, depthColor, index, total) => {
    const progress = total <= 1 ? 1 : index / total;
    const eased = progress * progress;
    const faceMix = Math.round((1 - eased) * 72 + 4);
    return `color-mix(in srgb, color-mix(in srgb, ${faceColor} ${faceMix}%, ${depthColor}) 92%, black)`;
  };

  const dtFadeColor = (depthColor, index, total, outline) => {
    const reach = (layer) => Math.pow(clamp(1 - (layer - 0.5) / total, 0, 1), 1.6);
    const here = reach(index);
    const behind = index >= total ? 0 : reach(index + 1);
    const alpha = outline ? here : behind >= 1 ? 1 : 1 - (1 - here) / (1 - behind);
    return `color-mix(in srgb, ${depthColor} ${(clamp(alpha, 0, 1) * 100).toFixed(2)}%, transparent)`;
  };

  const dtTransform = (rotateX, rotateY, lift = 0, roll = 0, sink = 0) =>
    [
      lift ? `translateY(${lift.toFixed(2)}px)` : '',
      roll ? `rotateZ(${roll.toFixed(3)}deg)` : '',
      `rotateX(${rotateX.toFixed(3)}deg) rotateY(${rotateY.toFixed(3)}deg)`,
      sink ? `translateZ(${(-sink).toFixed(2)}px)` : '',
    ]
      .filter(Boolean)
      .join(' ');

  function mountDepthText(container, options = {}) {
    if (!container || container._rbDepthText) return container?._rbDepthText || null;

    const text = options.text ?? 'Elevate';
    const safeLayers = clamp(Math.round(Number(options.layers) || 34), 2, DT_MAX_LAYERS);
    const safeDepth = clamp(Number(options.depth) ?? 2.4, 0, 12);
    const faceColor = options.faceColor ?? 'currentColor';
    const depthColor = options.depthColor ?? '#7c3aed';
    const gradientDepth = Boolean(options.gradientDepth);
    const safeTilt = clamp(Number(options.tilt) ?? 7.5, 0, 12);
    const pointerTracking = options.pointerTracking ?? true;
    const safeSmoothing = clamp(Number(options.smoothing) ?? 0.14, 0.02, 0.35);
    const safePerspective = clamp(Number(options.perspective) ?? 900, 300, 2000);
    const autoOrbit = options.autoOrbit ?? true;
    const safeOrbitSpeed = clamp(Number(options.orbitSpeed) ?? 0.35, 0, 2);
    const safePush = clamp(Number(options.hoverPush) ?? 0, 0, 1);
    const float = Boolean(options.float);
    const fontSize = options.fontSize ?? 'clamp(1.45rem, 6.8vw, 2.25rem)';
    const fontWeight = options.fontWeight ?? 900;
    const shadow = options.shadow ?? true;
    const outline = Boolean(options.outline);
    const intro = options.intro ?? true;
    const extent = safeLayers * safeDepth;

    const root = document.createElement('span');
    root.className = `depth-text${outline ? ' depth-text--outline' : ''}`;
    root.style.setProperty('--depth-text-perspective', `${safePerspective}px`);
    root.style.setProperty('--depth-text-font-size', String(fontSize));
    root.style.setProperty('--depth-text-font-weight', String(fontWeight));
    root.style.setProperty('--depth-text-face-color', faceColor);
    root.style.setProperty(
      '--depth-text-shadow',
      shadow && !gradientDepth
        ? `0 0.18em 0.32em color-mix(in srgb, ${depthColor} 24%, rgba(0, 0, 0, 0.42))`
        : 'none'
    );
    root.style.setProperty(
      '--depth-text-face-shadow',
      shadow ? '0 0.035em 0.07em rgba(0, 0, 0, 0.28)' : 'none'
    );

    const baseRotation = { x: -safeTilt * 0.32, y: safeTilt * 0.42 };
    const stage = document.createElement('span');
    stage.className = 'depth-text__stage';
    stage.style.transform = dtTransform(baseRotation.x, baseRotation.y);
    stage.style.setProperty('--depth-text-grow', intro ? '0' : '1');

    for (let layerIndex = 0; layerIndex < safeLayers; layerIndex += 1) {
      const index = safeLayers - layerIndex;
      const span = document.createElement('span');
      span.setAttribute('aria-hidden', 'true');
      span.className = `depth-text__layer${index === safeLayers ? ' depth-text__layer--back' : ''}`;
      span.textContent = text;
      span.style.color = gradientDepth
        ? dtFadeColor(depthColor, index, safeLayers, outline)
        : dtLayerColor(faceColor, depthColor, index, safeLayers);
      span.style.transform = `translateZ(calc(var(--depth-text-grow, 1) * ${(-index * safeDepth).toFixed(2)}px))`;
      stage.appendChild(span);
    }

    const face = document.createElement('span');
    face.className = 'depth-text__face';
    face.textContent = text;
    stage.appendChild(face);
    root.appendChild(stage);
    container.innerHTML = '';
    container.appendChild(root);

    const reducedMotion = prefersReducedMotion();
    const finePointer = window.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? true;
    const canTrackPointer = pointerTracking && finePointer && !reducedMotion;
    const listensToHover = (safePush > 0 || float) && !reducedMotion;

    const motion = { push: 0, velocity: 0, float: 0 };
    const current = { ...baseRotation };
    const target = { ...baseRotation };
    let introProgress = intro ? 0 : 1;
    let frameId = 0;
    let visible = true;
    let activePointer = false;
    let hovered = false;
    let pressed = false;
    let lastTime = 0;
    let size = root.offsetHeight || 40;
    const startTime = performance.now();

    const sinkAmount = () => clamp(motion.push, -0.25, 1);

    const applyTransform = (now = performance.now()) => {
      const time = (now - startTime) / 1000;
      const drift = motion.float;
      stage.style.transform = dtTransform(
        current.x + (drift ? Math.cos(time * 1.19) * 2 * drift : 0),
        current.y + (drift ? Math.sin(time * 0.86 + 2.1) * 4 * drift : 0),
        drift ? Math.sin(time * 1.43) * size * 0.045 * drift : 0,
        drift ? Math.sin(time * 1.03 + 0.8) * 1.6 * drift : 0,
        sinkAmount() * extent
      );
    };

    let growStr = intro ? '0' : '1';
    const applyGrow = () => {
      const grow = introProgress >= 1 ? 1 : 1 - Math.pow(1 - introProgress, 3);
      const value = grow * (1 - sinkAmount());
      const next = value === 1 ? '1' : value.toFixed(4);
      if (next !== growStr) {
        growStr = next;
        stage.style.setProperty('--depth-text-grow', next);
      }
    };

    if (reducedMotion) {
      introProgress = 1;
      applyGrow();
      applyTransform();
      const staticHandle = { refreshTheme() {}, destroy() { root.remove(); delete container._rbDepthText; } };
      container._rbDepthText = staticHandle;
      return staticHandle;
    }

    const stop = () => {
      if (frameId) cancelAnimationFrame(frameId);
      frameId = 0;
    };

    let lastOrbitDraw = 0;
    const tick = (now) => {
      if (!visible || document.hidden) {
        frameId = 0;
        return;
      }
      const delta = lastTime ? Math.min(now - lastTime, 64) : 16;
      lastTime = now;

      if (introProgress < 1) {
        introProgress = Math.min(1, introProgress + delta / DT_INTRO_MS);
      }

      if ((!canTrackPointer || !activePointer) && autoOrbit) {
        const elapsed = (now - startTime) / 1000;
        const orbit = elapsed * safeOrbitSpeed * Math.PI * 2;
        const fallbackAmount = canTrackPointer ? 0.18 : 0.55;
        target.x = baseRotation.x + Math.sin(orbit) * safeTilt * fallbackAmount;
        target.y = baseRotation.y + Math.cos(orbit * 0.85) * safeTilt * fallbackAmount;
      }

      current.x += (target.x - current.x) * safeSmoothing;
      current.y += (target.y - current.y) * safeSmoothing;

      const pushGoal =
        safePush > 0 && (hovered || pressed) ? Math.min(1, safePush + (pressed ? DT_PRESS_EXTRA : 0)) : 0;
      let remaining = delta / 1000;
      while (remaining > 0) {
        const stepDt = Math.min(remaining, 1 / 120);
        motion.velocity += (DT_PUSH_STIFFNESS * (pushGoal - motion.push) - DT_PUSH_DAMPING * motion.velocity) * stepDt;
        motion.push += motion.velocity * stepDt;
        remaining -= stepDt;
      }
      const springIdle = Math.abs(pushGoal - motion.push) < 0.0005 && Math.abs(motion.velocity) < 0.002;
      if (springIdle) {
        motion.push = pushGoal;
        motion.velocity = 0;
      }

      const floatGoal = float && !hovered && !pressed ? 1 : 0;
      motion.float += (floatGoal - motion.float) * (1 - Math.exp(-delta / 1000 / DT_FLOAT_EASE));
      if (Math.abs(floatGoal - motion.float) < 0.001) motion.float = floatGoal;

      const active = activePointer || hovered || pressed || !springIdle || introProgress < 1;
      if (document.documentElement.classList.contains('is-resizing')) {
        lastTime = now;
        frameId = requestAnimationFrame(tick);
        return;
      }
      if (active || now - lastOrbitDraw >= 28) {
        lastOrbitDraw = now;
        applyGrow();
        applyTransform(now);
      }

      const settled = Math.abs(target.x - current.x) < 0.001 && Math.abs(target.y - current.y) < 0.001;
      if (!autoOrbit && !motion.float && settled && springIdle && introProgress >= 1) {
        frameId = 0;
        return;
      }
      frameId = requestAnimationFrame(tick);
    };

    const start = () => {
      if (frameId || !visible || document.hidden) return;
      lastTime = 0;
      frameId = requestAnimationFrame(tick);
    };

    const handlePointerMove = (e) => {
      const rect = root.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      activePointer = true;
      const x = clamp((e.clientX - (rect.left + rect.width / 2)) / (rect.width * 0.8), -1, 1);
      const y = clamp((e.clientY - (rect.top + rect.height / 2)) / (rect.height * 0.8), -1, 1);
      target.x = baseRotation.x - y * safeTilt;
      target.y = baseRotation.y + x * safeTilt;
      start();
    };

    const handlePointerLeave = () => {
      activePointer = false;
      target.x = baseRotation.x;
      target.y = baseRotation.y;
      start();
    };

    const handlePointerOut = (e) => {
      if (!e.relatedTarget) handlePointerLeave();
    };

    const isHoverPointer = (e) => e.pointerType === 'mouse' || e.pointerType === 'pen';
    const handleEnter = (e) => {
      if (!isHoverPointer(e)) return;
      hovered = true;
      start();
    };
    const handleLeave = () => {
      hovered = false;
      pressed = false;
      start();
    };
    const handleDown = () => {
      pressed = true;
      start();
    };
    const handleUp = (e) => {
      pressed = false;
      if (!isHoverPointer(e)) hovered = false;
      start();
    };

    if (canTrackPointer) {
      window.addEventListener('pointermove', handlePointerMove, { passive: true });
      window.addEventListener('pointerout', handlePointerOut);
      window.addEventListener('blur', handlePointerLeave);
    }
    if (listensToHover) {
      root.addEventListener('pointerenter', handleEnter);
      root.addEventListener('pointerleave', handleLeave);
      root.addEventListener('pointerdown', handleDown);
      root.addEventListener('pointerup', handleUp);
      root.addEventListener('pointercancel', handleLeave);
    }

    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      if (visible) start();
      else stop();
    });
    observer.observe(root);

    const resizeObserver = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect?.height;
      if (h > 0) size = h;
    });
    resizeObserver.observe(root);

    window.addEventListener('focus', start);
    document.addEventListener('visibilitychange', start);

    applyGrow();
    applyTransform();
    start();

    const handle = {
      refreshTheme() {
        applyTransform();
      },
      destroy() {
        window.removeEventListener('focus', start);
        document.removeEventListener('visibilitychange', start);
        if (canTrackPointer) {
          window.removeEventListener('pointermove', handlePointerMove);
          window.removeEventListener('pointerout', handlePointerOut);
          window.removeEventListener('blur', handlePointerLeave);
        }
        if (listensToHover) {
          root.removeEventListener('pointerenter', handleEnter);
          root.removeEventListener('pointerleave', handleLeave);
          root.removeEventListener('pointerdown', handleDown);
          root.removeEventListener('pointerup', handleUp);
          root.removeEventListener('pointercancel', handleLeave);
        }
        observer.disconnect();
        resizeObserver.disconnect();
        stop();
        root.remove();
        delete container._rbDepthText;
      },
    };
    container._rbDepthText = handle;
    return handle;
  }

  // ===========================================================================
  // 5. ReflectiveCard (WebGL2 metallic brushed studio plate + spring 3D tilt)
  // ===========================================================================

  const RC_THEMES = {
    dark: {
      '--rc-base': '#1d1c22',
      '--rc-shadow': '0 22px 44px -20px rgba(0, 0, 0, 0.8), 0 6px 16px -8px rgba(0, 0, 0, 0.5)',
      '--rc-ink': '#f4f4f5',
      '--rc-muted': 'rgba(244, 244, 245, 0.6)',
      '--rc-tile': 'linear-gradient(180deg, #3a3644 0%, #27242f 100%)',
      '--rc-tile-edge': 'rgba(255, 255, 255, 0.07)',
      '--rc-tile-highlight': 'rgba(255, 255, 255, 0.12)',
      '--rc-tile-shadow': '0 4px 10px -4px rgba(0, 0, 0, 0.7)',
      '--rc-rim': 'rgba(255, 255, 255, 0.07)',
      '--rc-rim-highlight': 'rgba(255, 255, 255, 0.1)',
    },
    light: {
      '--rc-base': '#e7e7ea',
      '--rc-shadow': '0 22px 44px -22px rgba(24, 24, 27, 0.3), 0 6px 16px -10px rgba(24, 24, 27, 0.16)',
      '--rc-ink': '#18181b',
      '--rc-muted': 'rgba(24, 24, 27, 0.6)',
      '--rc-tile': 'linear-gradient(180deg, #ffffff 0%, #f6f6f8 100%)',
      '--rc-tile-edge': 'rgba(24, 24, 27, 0.08)',
      '--rc-tile-highlight': 'rgba(255, 255, 255, 1)',
      '--rc-tile-shadow': '0 4px 10px -5px rgba(24, 24, 27, 0.25)',
      '--rc-rim': 'rgba(24, 24, 27, 0.08)',
      '--rc-rim-highlight': 'rgba(255, 255, 255, 0.8)',
    },
  };

  const RC_VIEW_DISTANCE = 900;
  const RC_OVERSCAN = 1.2;
  const RC_INTRO_MS = 1400;

  const RC_VERTEX = `#version 300 es
in vec2 aPosition;
out vec2 vUv;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

  const RC_PLATE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uEnv;
uniform vec2 uEnvSize;
uniform vec2 uSize;
uniform float uRadius;
uniform float uScale;
uniform mat3 uRotate;
uniform float uCapture;
uniform float uBlur;
uniform float uRough;
uniform float uMetal;
uniform vec3 uTint;
uniform float uGray;
uniform float uWarp;
uniform float uWarpScale;
uniform float uShine;
uniform float uBevel;
uniform float uGlare;
uniform vec2 uPointer;
uniform float uTheme;

const float VIEW = ${RC_VIEW_DISTANCE.toFixed(1)};
const float OVERSCAN = ${RC_OVERSCAN.toFixed(2)};
const float CONTENT = 46.0;

float hash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 hash2(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.103, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy) * 2.0 - 1.0;
}

vec3 gradientNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  vec2 ga = hash2(i);
  vec2 gb = hash2(i + vec2(1.0, 0.0));
  vec2 gc = hash2(i + vec2(0.0, 1.0));
  vec2 gd = hash2(i + vec2(1.0, 1.0));
  float va = dot(ga, f);
  float vb = dot(gb, f - vec2(1.0, 0.0));
  float vc = dot(gc, f - vec2(0.0, 1.0));
  float vd = dot(gd, f - vec2(1.0, 1.0));
  float k = va - vb - vc + vd;
  float value = va + u.x * (vb - va) + u.y * (vc - va) + u.x * u.y * k;
  vec2 slope = ga + u.x * (gb - ga) + u.y * (gc - ga) + u.x * u.y * (ga - gb - gc + gd) + du * (u.yx * k + vec2(vb, vc) - va);
  return vec3(value, slope);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float erf(float x) {
  float x2 = x * x;
  return sign(x) * sqrt(1.0 - exp(-x2 * (1.2732395 + 0.147 * x2) / (1.0 + 0.147 * x2)));
}

float band(float x, float halfWidth, float sigma) {
  float s = 1.4142136 * max(sigma, 0.0001);
  return 0.5 * (erf((x + halfWidth) / s) - erf((x - halfWidth) / s));
}

float strip(vec2 q, vec2 center, vec2 dir, float halfWidth, vec2 sigma) {
  vec2 normal = vec2(-dir.y, dir.x);
  return band(dot(q - center, normal), halfWidth, length(sigma * normal));
}

const vec2 SWEEP = vec2(0.5, 0.86);
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

float softbox(vec2 q, vec2 sigma) {
  float key = strip(q, vec2(-0.1, -0.16), normalize(SWEEP), 0.022, sigma + 0.018);
  float top = band(q.y + 0.6, 0.12, sigma.y + 0.05);
  float side = band(q.x - 0.46, 0.05, sigma.x + 0.05);
  return key + top * 0.8 + side * 0.35;
}

float room(vec2 q, vec2 sigma) {
  float fall = smoothstep(-0.55, 0.5, q.y);
  float flag = strip(q, vec2(0.24, -0.02), normalize(SWEEP), 0.09, sigma + 0.08);
  return mix(0.85, 0.12, fall) * (1.0 - 0.6 * flag);
}

vec4 sampleEnv(vec2 uv) {
  vec2 st = uv * uEnvSize - 0.5;
  vec2 i = floor(st);
  vec2 f = st - i;
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;
  vec2 w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w2 = (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 g0 = w0 + w1;
  vec2 g1 = w2 + w3;
  vec2 c0 = (i + 0.5 + w1 / g0 - 1.0) / uEnvSize;
  vec2 c1 = (i + 0.5 + w3 / g1 + 1.0) / uEnvSize;
  vec4 a = texture(uEnv, c0) * g0.x + texture(uEnv, vec2(c1.x, c0.y)) * g1.x;
  vec4 b = texture(uEnv, vec2(c0.x, c1.y)) * g0.x + texture(uEnv, c1) * g1.x;
  return a * g0.y + b * g1.y;
}

vec3 toLinear(vec3 c) {
  return pow(max(c, 0.0), vec3(2.2));
}

void main() {
  vec2 p = vec2(vUv.x - 0.5, 0.5 - vUv.y) * uSize;
  vec2 halfSize = uSize * 0.5;
  float r = min(uRadius, min(halfSize.x, halfSize.y));
  vec2 corner = abs(p) - halfSize + r;
  vec2 side = vec2(p.x >= 0.0 ? 1.0 : -1.0, p.y >= 0.0 ? 1.0 : -1.0);
  float d;
  vec2 outward;
  if (corner.x > 0.0 && corner.y > 0.0) {
    d = length(corner) - r;
    outward = normalize(corner) * side;
  } else if (corner.x > corner.y) {
    d = corner.x - r;
    outward = vec2(side.x, 0.0);
  } else {
    d = corner.y - r;
    outward = vec2(0.0, side.y);
  }
  float coverage = clamp(0.5 - d * uScale, 0.0, 1.0);

  float chamferWidth = min(uBevel, max(r, 1.0));
  float chamfer = chamferWidth > 0.01 ? 1.0 - smoothstep(0.0, chamferWidth, -d) : 0.0;
  vec2 slope = outward * chamfer;

  vec2 wp = p / (220.0 * uWarpScale);
  vec3 w1 = gradientNoise(wp);
  vec3 w2 = gradientNoise(wp * 2.07 + 13.7);
  vec2 ripple = (w1.yz + w2.yz * 0.5) * uWarp;
  slope += ripple * 0.008;

  float grain = valueNoise(vec2(p.x * 0.008, p.y * 0.55)) * 0.45 + valueNoise(vec2(p.x * 0.019 + 3.7, p.y * 0.23)) * 0.35 + valueNoise(vec2(p.x * 0.004 + 9.2, p.y * 0.09)) * 0.2;
  float brush = uRough * uRough;
  slope.y += (grain - 0.5) * brush * 0.004;

  vec3 normal = uRotate * normalize(vec3(slope, 1.0));
  vec3 position = uRotate * vec3(p, 0.0);
  vec3 view = normalize(position - vec3(0.0, 0.0, VIEW));
  vec3 bounce = reflect(view, normal);
  vec2 q = bounce.xy / max(bounce.z, 0.2);

  vec2 footprint = fwidth(q);
  vec2 sigma = sqrt(vec2(uBlur / VIEW) * vec2(uBlur / VIEW) + footprint * footprint * 0.5);
  sigma += vec2(0.004, 0.05) * uRough;

  vec2 shift = clamp((q - p / VIEW) * CONTENT + ripple * 10.0, -uSize, uSize);
  vec2 cp = (p + shift) / (uSize * OVERSCAN);
  vec4 reflected = uCapture > 0.0 ? sampleEnv(vec2(0.5 + cp.x, 0.5 - cp.y)) : vec4(0.0, 0.0, 0.0, 1.0);
  vec3 captured = toLinear(reflected.rgb) * (0.5 / max(pow(reflected.a, 2.2), 0.02));
  captured = mix(vec3(dot(captured, LUMA)), captured, 1.0 - uGray);
  captured = pow(max(captured * 1.2, 0.0), vec3(mix(2.0, 1.5, uTheme)));

  vec3 scene = mix(vec3(room(q, sigma)), captured, uCapture * (1.0 - chamfer) * mix(1.0, 0.6, uTheme));
  scene *= 1.0 + (grain - 0.5) * brush * 0.3;

  vec2 toPointer = (uPointer - p) / (120.0 + uBlur * 4.0);
  vec2 spread = toPointer * vec2(1.0, 1.0 / (1.0 + 2.5 * uRough));
  float reach = dot(spread, spread);
  float glint = max(1.0 + 3.0 * dot(slope, toPointer), 0.0);
  float glare = (exp(-reach * 1.6) + exp(-reach * 0.35) * 0.15) * glint * uGlare * (1.0 + 0.8 * (grain - 0.5) * brush);
  float highlight = (softbox(q, sigma) * uShine + glare) * mix(0.4, 1.0, uMetal);

  vec3 dark = vec3(0.005, 0.005, 0.006) + uTint * (scene * 0.05 * uMetal + highlight * 0.36);
  vec3 light = uTint * (vec3(0.83, 0.83, 0.85) * (1.0 - 0.45 * uMetal * (1.0 - clamp(scene, 0.0, 1.0))) + highlight * 0.35);
  vec3 color = mix(dark, light, uTheme);
  color = min(color, 0.7) + 0.3 * (1.0 - exp(-max(color - 0.7, 0.0) / 0.3));
  color = pow(clamp(color, 0.0, 1.0), vec3(1.0 / 2.2));

  color += (hash(gl_FragCoord.xy) - 0.5) / 255.0;
  color = clamp(color, 0.0, 1.0);
  fragColor = vec4(color * coverage, coverage);
}`;

  const rcParseColor = (value) => {
    const text = String(value || '').trim();
    const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text);
    if (hex) {
      const full = hex[1].length === 3 ? hex[1].replace(/./g, (d) => d + d) : hex[1];
      return [0, 2, 4].map((idx) => parseInt(full.slice(idx, idx + 2), 16) / 255);
    }
    const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text);
    if (rgb) return [rgb[1], rgb[2], rgb[3]].map((ch) => clamp(parseFloat(ch) / 255, 0, 1));
    return [1, 1, 1];
  };

  const rcLinearColor = (value) => rcParseColor(value).map((c) => Math.pow(c, 2.2));

  function createReflectiveRenderer(canvas) {
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'default',
    });
    if (!gl) return null;

    const plateProgram = linkProgram(gl, RC_VERTEX, RC_PLATE, { 0: 'aPosition' });
    if (!plateProgram) return null;

    const dummyTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, dummyTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);

    const rotation = new Float32Array(9);

    const renderPlate = ({ width, height, rotateX, rotateY, glare, pointerX, pointerY, settings }) => {
      if (gl.isContextLost()) return;
      const cx = Math.cos(rotateX);
      const sx = Math.sin(rotateX);
      const cy = Math.cos(rotateY);
      const sy = Math.sin(rotateY);
      rotation.set([cy, sx * sy, -cx * sy, 0, cx, sx, sy, -sx * cy, cx * cy]);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.useProgram(plateProgram.program);
      gl.bindVertexArray(vao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, dummyTex);

      const u = plateProgram.uniforms;
      gl.uniform1i(u.uEnv, 0);
      gl.uniform2f(u.uEnvSize, 1, 1);
      gl.uniform2f(u.uSize, width, height);
      gl.uniform1f(u.uRadius, settings.radius);
      gl.uniform1f(u.uScale, canvas.width / Math.max(1, width));
      gl.uniformMatrix3fv(u.uRotate, false, rotation);
      gl.uniform1f(u.uCapture, 0);
      gl.uniform1f(u.uBlur, settings.blurStrength);
      gl.uniform1f(u.uRough, settings.roughness);
      gl.uniform1f(u.uMetal, settings.metalness);
      gl.uniform3fv(u.uTint, settings.tint);
      gl.uniform1f(u.uGray, settings.grayscale);
      gl.uniform1f(u.uWarp, settings.warp);
      gl.uniform1f(u.uWarpScale, settings.warpScale);
      gl.uniform1f(u.uShine, settings.shine);
      gl.uniform1f(u.uBevel, settings.bevel);
      gl.uniform1f(u.uGlare, glare);
      gl.uniform2f(u.uPointer, pointerX, pointerY);
      gl.uniform1f(u.uTheme, settings.theme);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const dispose = () => {
      if (gl.isContextLost()) return;
      gl.deleteTexture(dummyTex);
      gl.deleteBuffer(buffer);
      gl.deleteVertexArray(vao);
      gl.deleteProgram(plateProgram.program);
    };

    return { renderPlate, dispose };
  }

  function mountReflectiveCard(root, options = {}) {
    if (!root) return null;
    if (root._rbReflectiveCard) return root._rbReflectiveCard;

    const body = root.querySelector('.reflective-card__body');
    const canvas = root.querySelector('.reflective-card__canvas');
    if (!body || !canvas) return null;

    const darkTint = options.tint ?? '#7c3aed';
    const lightTint = options.lightTint ?? '#e4dcff';
    const settings = {
      tint: rcLinearColor(getTheme() === 'light' ? lightTint : darkTint),
      metalness: clamp(options.metalness ?? 0.8, 0, 1),
      roughness: clamp(options.roughness ?? 0.3, 0, 1),
      blurStrength: clamp(options.blurStrength ?? 6, 0, 40),
      grayscale: clamp(options.grayscale ?? 1, 0, 1),
      warp: clamp(options.warp ?? 0.6, 0, 2),
      warpScale: clamp(options.warpScale ?? 1, 0.2, 4),
      shine: clamp(options.shine ?? 1, 0, 3),
      bevel: clamp(options.bevel ?? 2.5, 0, 16),
      glare: clamp(options.glare ?? 0.5, 0, 1),
      enableTilt: options.enableTilt !== false,
      tiltStrength: clamp(options.tiltStrength ?? 6, 0, 30),
      radius: Math.max(0, options.radius ?? 16),
      theme: getTheme() === 'light' ? 1 : 0,
      intro: options.intro !== false,
    };

    const applyThemeVars = (isLight) => {
      const palette = isLight ? 'light' : 'dark';
      const vars = RC_THEMES[palette];
      for (const [k, v] of Object.entries(vars)) {
        root.style.setProperty(k, v);
      }
      settings.theme = isLight ? 1 : 0;
      settings.tint = rcLinearColor(isLight ? lightTint : darkTint);
    };

    root.style.setProperty('--rc-radius', `${settings.radius}px`);
    if (options.width !== undefined) {
      root.style.setProperty('--rc-width', typeof options.width === 'number' ? `${options.width}px` : options.width);
    }
    if (options.height !== undefined) {
      root.style.setProperty('--rc-height', typeof options.height === 'number' ? `${options.height}px` : options.height);
    }
    if (options.statusColor !== undefined) {
      root.style.setProperty('--rc-status', options.statusColor);
    }
    applyThemeVars(getTheme() === 'light');

    const reduced = prefersReducedMotion();
    if (settings.intro && !reduced) {
      root.style.setProperty('--rc-presence', '0');
      root.style.setProperty('--rc-lift', '14px');
    }

    let renderer = createReflectiveRenderer(canvas);
    const x = { p: 0, v: 0, target: 0 };
    const y = { p: 0, v: 0, target: 0 };
    const light = { p: 0, target: 0 };
    const pointer = { x: 0, y: 0 };
    const size = { width: body.offsetWidth || 320, height: body.offsetHeight || 110, scale: 1 };

    let presence = 1;
    let presenceStart = 0;
    let slowUntil = 0;
    let touchId = null;
    let raf = 0;
    let last = 0;
    let visible = true;
    let pageVisible = document.visibilityState !== 'hidden';
    let lost = false;
    let destroyed = false;
    let resizePending = false;
    let resizeTimer = 0;

    const write = () => {
      const effTilt = root.classList.contains('is-expanded')
        ? Math.min(settings.tiltStrength, 2.5)
        : settings.tiltStrength;
      const angle = settings.enableTilt && !reduced ? effTilt : 0;
      const st = root.style;
      st.setProperty('--rc-rotate-x', `${(y.p * angle).toFixed(3)}deg`);
      st.setProperty('--rc-rotate-y', `${(-x.p * angle).toFixed(3)}deg`);
      const eased = 1 - Math.pow(1 - presence, 3);
      st.setProperty('--rc-presence', eased.toFixed(4));
      st.setProperty('--rc-lift', `${((1 - eased) * 14).toFixed(2)}px`);
    };

    const applyResize = () => {
      size.width = body.offsetWidth || size.width;
      size.height = body.offsetHeight || size.height;
      size.scale = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(size.width * size.scale));
      const h = Math.max(1, Math.round(size.height * size.scale));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
    };

    const wake = () => {
      if (destroyed || raf || lost || !visible || !pageVisible) return;
      last = performance.now();
      raf = requestAnimationFrame(frame);
    };

    const resize = () => {
      resizePending = true;
      wake();
    };

    const frame = (now) => {
      raf = 0;
      if (destroyed || lost) return;
      if (resizePending) {
        resizePending = false;
        applyResize();
      }
      const dt = Math.min(0.05, (now - last) / 1000 || 0);
      last = now;
      const slow = now < slowUntil;
      const stiffness = slow ? 24 : 120;
      const damping = slow ? 9 : 16;
      const steps = Math.max(1, Math.ceil(dt / (1 / 120)));
      const h = dt / steps;
      for (let i = 0; i < steps; i++) {
        for (const axis of [x, y]) {
          axis.v += (stiffness * (axis.target - axis.p) - damping * axis.v) * h;
          axis.p += axis.v * h;
        }
      }
      const tau = light.target > light.p ? 0.18 : slow ? 0.9 : 0.45;
      light.p += (light.target - light.p) * (1 - Math.exp(-dt / tau));
      if (presence < 1) presence = clamp((now - presenceStart) / 650, 0, 1);

      const moving =
        Math.abs(x.target - x.p) > 0.0005 ||
        Math.abs(y.target - y.p) > 0.0005 ||
        Math.abs(x.v) > 0.0005 ||
        Math.abs(y.v) > 0.0005 ||
        Math.abs(light.target - light.p) > 0.002 ||
        presence < 1;
      if (!moving) {
        x.p = x.target;
        y.p = y.target;
        x.v = 0;
        y.v = 0;
        light.p = light.target;
      }
      write();

      if (renderer) {
        const effTilt = root.classList.contains('is-expanded')
          ? Math.min(settings.tiltStrength, 2.5)
          : settings.tiltStrength;
        const angle = (settings.enableTilt && !reduced ? effTilt : 0) * (Math.PI / 180);
        renderer.renderPlate({
          width: size.width,
          height: size.height,
          rotateX: y.p * angle,
          rotateY: -x.p * angle,
          glare: settings.glare * light.p,
          pointerX: pointer.x,
          pointerY: pointer.y,
          settings,
        });
      }

      if (moving && visible && pageVisible) raf = requestAnimationFrame(frame);
    };

    const aim = (nx, ny, on = true) => {
      x.target = clamp(nx, -1, 1);
      y.target = clamp(ny, -1, 1);
      light.target = on ? 1 : 0;
      slowUntil = 0;
      wake();
    };

    const aimAt = (event) => {
      const rect = root.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
      pointer.x = nx * size.width * 0.5;
      pointer.y = ny * size.height * 0.5;
      aim(nx, ny);
    };

    const release = () => aim(0, 0, false);

    const onEnter = (event) => {
      if (event.pointerType === 'mouse') aimAt(event);
    };
    const onMove = (event) => {
      if (event.pointerType === 'mouse' || event.pointerId === touchId) aimAt(event);
    };
    const onLeave = (event) => {
      if (event.pointerType === 'mouse') release();
    };
    const onDown = (event) => {
      if (event.pointerType === 'mouse') return;
      touchId = event.pointerId;
      aimAt(event);
    };
    const onUp = (event) => {
      if (event.pointerId !== touchId) return;
      touchId = null;
      release();
    };

    root.addEventListener('pointerenter', onEnter);
    root.addEventListener('pointermove', onMove);
    root.addEventListener('pointerleave', onLeave);
    root.addEventListener('pointerdown', onDown);
    root.addEventListener('pointerup', onUp);
    root.addEventListener('pointercancel', onUp);

    const onLost = (event) => {
      event.preventDefault();
      lost = true;
      cancelAnimationFrame(raf);
      raf = 0;
    };
    const onRestored = () => {
      if (destroyed) return;
      lost = false;
      renderer?.dispose?.();
      renderer = createReflectiveRenderer(canvas);
      resizePending = true;
      wake();
    };
    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);

    const resizeObserver = new ResizeObserver(() => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        resizeTimer = 0;
        if (!destroyed) resize();
      }, 140);
    });
    resizeObserver.observe(body);
    resize();

    const intersection = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      wake();
    });
    intersection.observe(root);

    const onVisibility = () => {
      pageVisible = document.visibilityState !== 'hidden';
      wake();
    };
    document.addEventListener('visibilitychange', onVisibility);

    if (settings.intro && !reduced) {
      x.p = 0.62;
      y.p = -0.55;
      light.p = 1;
      pointer.x = 0.62 * size.width * 0.5;
      pointer.y = -0.55 * size.height * 0.5;
      presence = 0;
      presenceStart = performance.now();
      slowUntil = performance.now() + RC_INTRO_MS;
    }
    write();
    wake();

    const handle = {
      refreshTheme(isLight) {
        applyThemeVars(Boolean(isLight));
        resizePending = true;
        wake();
      },
      destroy() {
        destroyed = true;
        clearTimeout(resizeTimer);
        resizeTimer = 0;
        cancelAnimationFrame(raf);
        raf = 0;
        resizeObserver.disconnect();
        intersection.disconnect();
        document.removeEventListener('visibilitychange', onVisibility);
        root.removeEventListener('pointerenter', onEnter);
        root.removeEventListener('pointermove', onMove);
        root.removeEventListener('pointerleave', onLeave);
        root.removeEventListener('pointerdown', onDown);
        root.removeEventListener('pointerup', onUp);
        root.removeEventListener('pointercancel', onUp);
        canvas.removeEventListener('webglcontextlost', onLost);
        canvas.removeEventListener('webglcontextrestored', onRestored);
        renderer?.dispose?.();
        renderer = null;
        delete root._rbReflectiveCard;
      },
    };
    root._rbReflectiveCard = handle;
    return handle;
  }

  // ===========================================================================
  // 6. GlassSurface (Chromium SVG displacement + RGB chromatic refraction)
  // ===========================================================================

  const glassHandles = new Set();
  let gsUid = 0;
  let cachedSvgSupport = null;

  function supportsSvgBackdropFilter() {
    if (cachedSvgSupport !== null) return cachedSvgSupport;
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      cachedSvgSupport = false;
      return false;
    }
    const ua = navigator.userAgent || '';
    const isWebkit = /Safari/.test(ua) && !/Chrome|Chromium|Edg/.test(ua);
    const isFirefox = /Firefox/.test(ua);
    if (isWebkit || isFirefox) {
      cachedSvgSupport = false;
      return false;
    }
    const probe = document.createElement('div');
    probe.style.backdropFilter = 'url(#rb-glass-probe)';
    cachedSvgSupport = probe.style.backdropFilter !== '';
    return cachedSvgSupport;
  }

  const gsSvgEl = (tag, attrs = {}) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
    return node;
  };

  function mountGlassSurface(el, options = {}) {
    if (!el) return null;
    if (el._rbGlassSurface) return el._rbGlassSurface;

    const id = ++gsUid;
    const filterId = `rb-glass-filter-${id}`;
    const redGradId = `rb-glass-red-${id}`;
    const blueGradId = `rb-glass-blue-${id}`;
    const softId = `rb-glass-soft-${id}`;

    const borderRadius = Math.max(0, Number(options.borderRadius ?? 16));
    const borderWidth = clamp(Number(options.borderWidth ?? 0.07), 0.01, 0.45);
    const brightness = clamp(Number(options.brightness ?? 50), 0, 100);
    const opacity = clamp(Number(options.opacity ?? 0.93), 0, 1);
    const blur = clamp(Number(options.blur ?? 10), 0, 40);
    const displace = clamp(Number(options.displace ?? 0.5), 0, 10);
    const backgroundOpacity = clamp(Number(options.backgroundOpacity ?? 0.14), 0, 1);
    const lightBackgroundOpacity = clamp(Number(options.lightBackgroundOpacity ?? 0.32), 0, 1);
    const saturation = clamp(Number(options.saturation ?? 1.4), 0, 3);
    const distortionScale = Number.isFinite(Number(options.distortionScale)) ? Number(options.distortionScale) : -140;
    const redOffset = Number(options.redOffset ?? 0);
    const greenOffset = Number(options.greenOffset ?? 9);
    const blueOffset = Number(options.blueOffset ?? 18);
    const xChannel = options.xChannel || 'R';
    const yChannel = options.yChannel || 'G';
    const mixBlendMode = options.mixBlendMode || 'difference';
    const refraction = options.refraction !== false;

    const useSvg = Boolean(refraction && supportsSvgBackdropFilter());
    el.classList.add('rb-glass-surface', useSvg ? 'rb-glass-surface--svg' : 'rb-glass-surface--fallback');

    const applyTheme = (isLight) => {
      el.style.setProperty('--rb-glass-frost', String(isLight ? lightBackgroundOpacity : backgroundOpacity));
    };
    applyTheme(getTheme() === 'light');
    el.style.setProperty('--rb-glass-saturation', String(saturation));
    el.style.setProperty('--rb-filter-id', `url(#${filterId})`);

    const injected = [];
    let resizeObserver = null;
    let resizeTimer = 0;
    let feImage = null;
    let lastMapKey = '';

    const updateMap = () => {
      if (!useSvg || !feImage) return;
      const rect = el.getBoundingClientRect();
      const actualWidth = rect.width || el.offsetWidth || 0;
      const actualHeight = rect.height || el.offsetHeight || 0;
      if (actualWidth < 2 || actualHeight < 2) return;

      const key = `${Math.round(actualWidth)}x${Math.round(actualHeight)}`;
      if (key === lastMapKey) return;
      lastMapKey = key;

      const rx = Math.min(borderRadius, actualWidth * 0.5, actualHeight * 0.5);
      const edgeSize = Math.min(actualWidth, actualHeight) * (borderWidth * 0.5);
      const innerW = Math.max(1, actualWidth - edgeSize * 2);
      const innerH = Math.max(1, actualHeight - edgeSize * 2);
      const innerRx = Math.max(0, rx - edgeSize * 0.5);

      const svgContent = [
        `<svg width="${actualWidth}" height="${actualHeight}" viewBox="0 0 ${actualWidth} ${actualHeight}" xmlns="http://www.w3.org/2000/svg">`,
        '<defs>',
        `<linearGradient id="${redGradId}" x1="100%" y1="0%" x2="0%" y2="0%"><stop offset="0%" stop-color="#0000"/><stop offset="100%" stop-color="red"/></linearGradient>`,
        `<linearGradient id="${blueGradId}" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="#0000"/><stop offset="100%" stop-color="blue"/></linearGradient>`,
        `<filter id="${softId}" filterUnits="userSpaceOnUse" x="0" y="0" width="${actualWidth}" height="${actualHeight}" color-interpolation-filters="sRGB"><feGaussianBlur stdDeviation="${blur}"/></filter>`,
        '</defs>',
        `<rect x="0" y="0" width="${actualWidth}" height="${actualHeight}" fill="black"/>`,
        `<rect x="0" y="0" width="${actualWidth}" height="${actualHeight}" rx="${rx}" fill="url(#${redGradId})"/>`,
        `<rect x="0" y="0" width="${actualWidth}" height="${actualHeight}" rx="${rx}" fill="url(#${blueGradId})" style="mix-blend-mode:${mixBlendMode}"/>`,
        `<rect x="${edgeSize}" y="${edgeSize}" width="${innerW}" height="${innerH}" rx="${innerRx}" fill="hsl(0 0% ${brightness}% / ${opacity})" filter="url(#${softId})"/>`,
        '</svg>',
      ].join('');

      feImage.setAttribute('href', `data:image/svg+xml,${encodeURIComponent(svgContent)}`);
    };

    const sheen = document.createElement('span');
    sheen.className = 'rb-glass-surface__sheen';
    sheen.setAttribute('aria-hidden', 'true');
    el.prepend(sheen);
    injected.push(sheen);

    if (useSvg) {
      const svg = gsSvgEl('svg', {
        class: 'rb-glass-surface__filter',
        'aria-hidden': 'true',
      });
      const defs = gsSvgEl('defs');
      const filter = gsSvgEl('filter', {
        id: filterId,
        'color-interpolation-filters': 'sRGB',
        x: '0%',
        y: '0%',
        width: '100%',
        height: '100%',
      });

      feImage = gsSvgEl('feImage', {
        x: '0',
        y: '0',
        width: '100%',
        height: '100%',
        preserveAspectRatio: 'none',
        result: 'map',
      });
      filter.appendChild(feImage);

      const channels = [
        { offset: redOffset, res: 'dispRed', out: 'red', mat: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0' },
        { offset: greenOffset, res: 'dispGreen', out: 'green', mat: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0' },
        { offset: blueOffset, res: 'dispBlue', out: 'blue', mat: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0' },
      ];
      for (const ch of channels) {
        filter.appendChild(gsSvgEl('feDisplacementMap', {
          in: 'SourceGraphic',
          in2: 'map',
          scale: String(distortionScale + ch.offset),
          xChannelSelector: xChannel,
          yChannelSelector: yChannel,
          result: ch.res,
        }));
        filter.appendChild(gsSvgEl('feColorMatrix', {
          in: ch.res,
          type: 'matrix',
          values: ch.mat,
          result: ch.out,
        }));
      }
      filter.appendChild(gsSvgEl('feBlend', { in: 'red', in2: 'green', mode: 'screen', result: 'rg' }));
      filter.appendChild(gsSvgEl('feBlend', { in: 'rg', in2: 'blue', mode: 'screen', result: 'output' }));
      filter.appendChild(gsSvgEl('feGaussianBlur', { in: 'output', stdDeviation: String(displace) }));

      defs.appendChild(filter);
      svg.appendChild(defs);
      el.prepend(svg);
      injected.push(svg);

      updateMap();
      if (window.ResizeObserver) {
        resizeObserver = new ResizeObserver(() => {
          if (resizeTimer) clearTimeout(resizeTimer);
          resizeTimer = setTimeout(() => {
            resizeTimer = 0;
            updateMap();
          }, 150);
        });
        resizeObserver.observe(el);
      }
    } else {
      const rim = document.createElement('span');
      rim.className = 'rb-glass-surface__rim';
      rim.setAttribute('aria-hidden', 'true');
      el.prepend(rim);
      injected.push(rim);
    }

    const handle = {
      el,
      refreshTheme(isLight) {
        applyTheme(Boolean(isLight));
      },
      update() {
        lastMapKey = '';
        updateMap();
      },
      destroy() {
        clearTimeout(resizeTimer);
        resizeTimer = 0;
        resizeObserver?.disconnect();
        resizeObserver = null;
        for (const node of injected) node.remove();
        el.classList.remove('rb-glass-surface--svg', 'rb-glass-surface--fallback');
        el.style.removeProperty('--rb-glass-frost');
        el.style.removeProperty('--rb-glass-saturation');
        el.style.removeProperty('--rb-filter-id');
        delete el._rbGlassSurface;
        glassHandles.delete(handle);
      },
    };

    el._rbGlassSurface = handle;
    glassHandles.add(handle);
    return handle;
  }

  function unmountGlassSurfaces(root = document) {
    if (!root) return;
    if (root._rbGlassSurface) root._rbGlassSurface.destroy();
    if (root.querySelectorAll) {
      root.querySelectorAll('[data-rb-glass="1"]').forEach((node) => {
        node._rbGlassSurface?.destroy();
      });
    }
  }

  function mountGlassSurfaces(root = document) {
    for (const h of [...glassHandles]) {
      if (!h.el?.isConnected) h.destroy();
    }
    if (!root) return [];

    const numAttr = (node, attr, fallback) => {
      const raw = node.getAttribute(attr);
      if (raw === null || raw === '') return fallback;
      const val = Number(raw);
      return Number.isFinite(val) ? val : fallback;
    };

    const targets = [];
    if (root.matches?.('[data-rb-glass="1"]')) targets.push(root);
    if (root.querySelectorAll) {
      root.querySelectorAll('[data-rb-glass="1"]').forEach((node) => targets.push(node));
    }

    const res = [];
    for (const node of targets) {
      const h = mountGlassSurface(node, {
        borderRadius: numAttr(node, 'data-gs-radius', 16),
        borderWidth: numAttr(node, 'data-gs-border-width', 0.07),
        brightness: numAttr(node, 'data-gs-brightness', 50),
        opacity: numAttr(node, 'data-gs-opacity', 0.93),
        blur: numAttr(node, 'data-gs-blur', 10),
        displace: numAttr(node, 'data-gs-displace', 0.5),
        backgroundOpacity: numAttr(node, 'data-gs-bg-opacity', 0.14),
        lightBackgroundOpacity: numAttr(node, 'data-gs-light-bg-opacity', 0.32),
        saturation: numAttr(node, 'data-gs-saturation', 1.4),
        distortionScale: numAttr(node, 'data-gs-distortion', -140),
        redOffset: numAttr(node, 'data-gs-red', 0),
        greenOffset: numAttr(node, 'data-gs-green', 9),
        blueOffset: numAttr(node, 'data-gs-blue', 18),
        xChannel: node.getAttribute('data-gs-x-channel') || 'R',
        yChannel: node.getAttribute('data-gs-y-channel') || 'G',
        mixBlendMode: node.getAttribute('data-gs-blend') || 'difference',
        refraction: node.getAttribute('data-gs-refraction') !== 'false',
      });
      if (h) res.push(h);
    }
    return res;
  }

  // ===========================================================================
  // 7. PixelCard (2D Canvas twinkling pixel matrix + wave reveal & spotlight)
  // ===========================================================================

  const pixelHandles = new Set();

  const PC_VARIANTS = {
    default: {
      gap: 5,
      speed: 35,
      colors: { dark: ['#f8fafc', '#f1f5f9', '#cbd5e1'], light: ['#18181b', '#52525b', '#a1a1aa'] },
      glow: { dark: '#cbd5e1', light: '#71717a' },
      noFocus: false,
    },
    blue: {
      gap: 10,
      speed: 25,
      colors: { dark: ['#e0f2fe', '#7dd3fc', '#0ea5e9'], light: ['#0c4a6e', '#0369a1', '#0284c7'] },
      glow: { dark: '#0ea5e9', light: '#0284c7' },
      noFocus: false,
    },
    yellow: {
      gap: 3,
      speed: 20,
      colors: { dark: ['#fef08a', '#fde047', '#eab308'], light: ['#713f12', '#a16207', '#ca8a04'] },
      glow: { dark: '#eab308', light: '#ca8a04' },
      noFocus: false,
    },
    pink: {
      gap: 6,
      speed: 80,
      colors: { dark: ['#fecdd3', '#fda4af', '#e11d48'], light: ['#831843', '#be123c', '#e11d48'] },
      glow: { dark: '#e11d48', light: '#be123c' },
      noFocus: true,
    },
  };

  const PC_SHAPES = { square: 0, circle: 1, diamond: 2 };
  const PC_TRIGGERS = ['hover', 'click', 'always'];
  const PC_APPEAR = 0.26;
  const PC_EXIT = 0.22;

  const pcSmoothstep = (edge0, edge1, value) => {
    const t = clamp((value - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  };

  const pcEaseOutBack = (t) => {
    const c = 1.9;
    const u = t - 1;
    return 1 + (c + 1) * u * u * u + c * u * u;
  };

  const pcToList = (value) =>
    (Array.isArray(value) ? value : String(value ?? '').split(','))
      .map((c) => c.trim())
      .filter(Boolean);

  const pcToRgb = (color) => {
    const ctx = getSharedProbeCtx();
    if (!ctx) return [255, 255, 255];
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#fff';
    ctx.fillStyle = String(color || '#fff');
    ctx.fillRect(0, 0, 1, 1);
    const data = ctx.getImageData(0, 0, 1, 1).data;
    return [data[0], data[1], data[2]];
  };

  function mountPixelCard(container, options = {}) {
    if (!container) return null;
    if (container._rbPixelCard) return container._rbPixelCard;

    let canvas = container.querySelector('.pixel-card-canvas');
    const createdCanvas = !canvas;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = 'pixel-card-canvas';
      canvas.setAttribute('aria-hidden', 'true');
      container.prepend(canvas);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      if (createdCanvas) canvas.remove();
      return null;
    }

    const reduce = prefersReducedMotion();
    const preset = PC_VARIANTS[options.variant] || PC_VARIANTS.default;
    const darkList = pcToList(options.colors);
    const lightList = pcToList(options.lightColors);
    const darkGlow = options.glowColor;
    const lightGlow = options.lightGlowColor;
    const darkOpacity = options.opacity ?? 1;
    const lightOpacity = options.lightOpacity ?? darkOpacity;
    const focusOff = options.noFocus ?? preset.noFocus;
    const radius = Math.max(0, Number(options.radius ?? 24));

    const settings = {
      colors: darkList.length ? darkList : preset.colors.dark,
      gap: Math.max(2, Number(options.gap ?? preset.gap) || preset.gap),
      speed: clamp(Number(options.speed ?? preset.speed) || 0, 0, 100),
      pixelSize: Math.max(0.5, Number(options.pixelSize ?? 2)),
      shape: PC_SHAPES[options.shape] ?? 0,
      origin: options.origin === 'pointer' ? 'pointer' : 'center',
      revealDuration: Math.max(50, Number(options.revealDuration ?? 600)),
      spotlight: clamp(Number(options.spotlight ?? 0.5), 0, 1),
      glow: clamp(Number(options.glow ?? 0.5), 0, 1),
      glowColor: pcToRgb(darkGlow || preset.glow.dark),
      opacity: clamp(Number(darkOpacity), 0, 1),
      fade: clamp(Number(options.fade ?? 0), 0, 1),
      trigger: PC_TRIGGERS.includes(options.trigger) ? options.trigger : 'hover',
      clickPulse: options.clickPulse !== false,
      intro: options.intro !== false,
      introDelay: Math.max(0, Number(options.introDelay ?? 0)),
    };

    container.classList.add('pixel-card');
    container.style.setProperty('--pixel-card-radius', `${radius}px`);
    if (options.width !== undefined) {
      container.style.setProperty(
        '--pixel-card-width',
        typeof options.width === 'number' ? `${options.width}px` : options.width
      );
    }
    if (options.height !== undefined) {
      container.style.setProperty(
        '--pixel-card-height',
        typeof options.height === 'number' ? `${options.height}px` : options.height
      );
    }
    const addedTabIndex = !focusOff && !container.hasAttribute('tabindex');
    if (addedTabIndex) container.setAttribute('tabindex', '0');

    const state = {
      alive: true,
      raf: 0,
      last: 0,
      time: 0,
      visible: true,
      width: 0,
      height: 0,
      ratio: 1,
      key: '',
      count: 0,
      x: new Float32Array(0),
      y: new Float32Array(0),
      tint: new Uint8Array(0),
      size: new Float32Array(0),
      phase: new Float32Array(0),
      rate: new Float32Array(0),
      jitter: new Float32Array(0),
      presence: new Float32Array(0),
      delay: new Float32Array(0),
      mask: new Float32Array(0),
      maskKey: '',
      mode: settings.trigger,
      active: false,
      changedAt: 0,
      originX: 0,
      originY: 0,
      maxDistance: 1,
      pointerX: 0,
      pointerY: 0,
      spotX: 0,
      spotY: 0,
      spotVX: 0,
      spotVY: 0,
      spotPower: 0,
      hovering: false,
      pulses: [],
      dt: 1 / 60,
      releaseAt: -1,
      introAt: -1,
    };

    let resizeTimer = 0;
    let needsRebuild = false;

    const schedule = () => {
      const span = settings.revealDuration / 1000;
      let far = 1;
      for (let i = 0; i < state.count; i++) {
        far = Math.max(far, Math.hypot(state.x[i] - state.originX, state.y[i] - state.originY));
      }
      state.maxDistance = far;
      for (let i = 0; i < state.count; i++) {
        const distance = Math.hypot(state.x[i] - state.originX, state.y[i] - state.originY) / far;
        state.delay[i] = state.active
          ? distance * span * 0.82 + state.jitter[i] * span * 0.18
          : (1 - distance) * span * 0.45 + state.jitter[i] * span * 0.1;
      }
    };

    const build = () => {
      const rect = container.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width < 2 || height < 2) return false;
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      const key = [width, height, ratio, settings.gap, settings.pixelSize, settings.colors.join(',')].join('|');
      if (key === state.key) return true;
      state.key = key;
      state.width = width;
      state.height = height;
      state.ratio = ratio;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);

      const columns = Math.floor((width - 1) / settings.gap) + 1;
      const rows = Math.floor((height - 1) / settings.gap) + 1;
      const offsetX = (width - (columns - 1) * settings.gap) / 2;
      const offsetY = (height - (rows - 1) * settings.gap) / 2;
      const count = columns * rows;
      const previous = state.presence;
      state.count = count;
      state.x = new Float32Array(count);
      state.y = new Float32Array(count);
      state.tint = new Uint8Array(count);
      state.size = new Float32Array(count);
      state.phase = new Float32Array(count);
      state.rate = new Float32Array(count);
      state.jitter = new Float32Array(count);
      state.presence = new Float32Array(count);
      state.delay = new Float32Array(count);
      let i = 0;
      for (let column = 0; column < columns; column++) {
        for (let row = 0; row < rows; row++) {
          state.x[i] = offsetX + column * settings.gap;
          state.y[i] = offsetY + row * settings.gap;
          state.tint[i] = Math.floor(Math.random() * settings.colors.length);
          state.size[i] = settings.pixelSize * (0.25 + Math.random() * 0.75);
          state.phase[i] = Math.random() * Math.PI * 2;
          state.rate[i] = 0.55 + Math.random() * 0.9;
          state.jitter[i] = Math.random();
          if (previous.length) state.presence[i] = previous[Math.min(i, previous.length - 1)];
          i++;
        }
      }
      state.maxDistance = Math.hypot(width, height);
      if (!state.hovering) {
        state.pointerX = width / 2;
        state.pointerY = height / 2;
        if (state.spotPower < 0.01) {
          state.spotX = state.pointerX;
          state.spotY = state.pointerY;
        }
        state.originX = width / 2;
        state.originY = height / 2;
      }
      schedule();
      return true;
    };

    const wake = () => {
      if (!state.raf && state.alive && state.visible) state.raf = requestAnimationFrame(frame);
    };

    const setActiveState = (value, px, py) => {
      if (state.active === value) return;
      state.active = value;
      state.changedAt = state.time;
      if (value) {
        const usePointer = settings.origin === 'pointer' && px !== undefined && py !== undefined;
        state.originX = usePointer ? px : state.width / 2;
        state.originY = usePointer ? py : state.height / 2;
      }
      schedule();
      if (value) container.setAttribute('data-active', '');
      else container.removeAttribute('data-active');
      wake();
    };

    const applyThemePalette = (isLight) => {
      const tone = isLight ? 'light' : 'dark';
      container.setAttribute('data-theme', tone);
      const customPalette = isLight ? (lightList.length ? lightList : darkList) : darkList;
      settings.colors = customPalette.length ? customPalette : preset.colors[tone];
      const glowHex = isLight ? (lightGlow || darkGlow) : darkGlow;
      settings.glowColor = pcToRgb(glowHex || preset.glow[tone]);
      settings.opacity = clamp(Number(isLight ? lightOpacity : darkOpacity), 0, 1);
      state.key = '';
      state.maskKey = '';
    };

    const draw = () => {
      const { width, height, ratio } = state;
      if (width < 2 || height < 2) return 0;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const maskKey = `${state.count}|${width}|${height}|${settings.fade}`;
      if (state.maskKey !== maskKey) {
        state.maskKey = maskKey;
        state.mask = new Float32Array(state.count);
        const near = Math.min(width, height) * 0.05;
        const far = Math.min(width, height) * 0.42;
        for (let i = 0; i < state.count; i++) {
          const edge = Math.min(state.x[i], width - state.x[i], state.y[i], height - state.y[i]);
          const t = clamp((edge - near) / (far - near), 0, 1);
          state.mask[i] = 1 - settings.fade * t * t * t * (t * (t * 6 - 15) + 10);
        }
      }

      let presenceSum = 0;
      const elapsed = state.time - state.changedAt;
      const appearStep = state.dt / PC_APPEAR;
      const exitStep = state.dt / PC_EXIT;
      for (let i = 0; i < state.count; i++) {
        const current = state.presence[i];
        const ready = elapsed >= state.delay[i] || reduce;
        const target = state.active ? (ready ? 1 : 0) : ready ? 0 : current;
        if (reduce) state.presence[i] = target;
        else if (target > current) state.presence[i] = Math.min(1, current + appearStep);
        else if (target < current) state.presence[i] = Math.max(0, current - exitStep);
        presenceSum += state.presence[i];
      }
      const presenceAvg = state.count ? presenceSum / state.count : 0;

      if (settings.glow > 0 && presenceAvg > 0.001) {
        const [r, g, b] = settings.glowColor;
        const cx = state.spotPower > 0.01 ? state.spotX : state.originX;
        const cy = state.spotPower > 0.01 ? state.spotY : state.originY;
        const reach = Math.max(width, height) * 0.85;
        const gradient = ctx.createRadialGradient(cx, cy, 0, cx, cy, reach);
        const strength = settings.glow * settings.opacity * 0.32 * Math.min(1, presenceAvg * 1.4);
        gradient.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${strength})`);
        gradient.addColorStop(0.45, `rgba(${r}, ${g}, ${b}, ${strength * 0.35})`);
        gradient.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, width, height);
      }

      const spotRadius = Math.min(width, height) * 0.38 + 30;
      const spotStrength = settings.spotlight * state.spotPower;
      const pulses = state.pulses;
      const twinkle = reduce ? 0 : pcSmoothstep(0, 100, settings.speed) > 0 ? 1 : 0;
      const frequency = (settings.speed / 35) * 1.35;

      for (let color = 0; color < settings.colors.length; color++) {
        ctx.fillStyle = settings.colors[color];
        for (let i = 0; i < state.count; i++) {
          if (state.tint[i] !== color) continue;
          const presence = state.presence[i];
          if (presence <= 0.002) continue;
          const x = state.x[i];
          const y = state.y[i];
          let size = state.size[i];
          let alpha = 0.5 + presence * 0.38;
          if (twinkle) {
            const wave = Math.sin(state.phase[i] + state.time * frequency * state.rate[i]);
            size *= 0.62 + 0.38 * wave;
            alpha += 0.12 * wave + (state.jitter[i] > 0.92 ? 0.35 * Math.max(0, wave) : 0);
          }
          size *= pcEaseOutBack(presence);
          const flash = presence < 1 && state.active ? Math.sin(presence * Math.PI) : 0;
          size *= 1 + flash * 0.9;
          alpha += flash * 0.6;
          if (spotStrength > 0.001) {
            const near = pcSmoothstep(spotRadius, 0, Math.hypot(x - state.spotX, y - state.spotY));
            size *= 1 + spotStrength * near * near * 2.4;
            alpha += spotStrength * near * 0.45;
          }
          alpha = Math.min(1, alpha) * state.mask[i] * settings.opacity;
          if (alpha <= 0.004) continue;
          for (let p = 0; p < pulses.length; p++) {
            const pulse = pulses[p];
            const band = (Math.hypot(x - pulse.x, y - pulse.y) - pulse.radius) / 26;
            const wave = Math.exp(-band * band) * pulse.power;
            size *= 1 + wave * 1.4;
            alpha = Math.min(1, alpha + wave * 0.5);
          }
          if (size <= 0.05) continue;
          ctx.globalAlpha = alpha;
          if (settings.shape === 1) {
            ctx.beginPath();
            ctx.arc(x, y, size * 0.5, 0, Math.PI * 2);
            ctx.fill();
          } else if (settings.shape === 2) {
            const half = size * 0.62;
            ctx.beginPath();
            ctx.moveTo(x, y - half);
            ctx.lineTo(x + half, y);
            ctx.lineTo(x, y + half);
            ctx.lineTo(x - half, y);
            ctx.closePath();
            ctx.fill();
          } else {
            ctx.fillRect(x - size * 0.5, y - size * 0.5, size, size);
          }
        }
      }
      ctx.globalAlpha = 1;
      return presenceSum;
    };

    function frame(now) {
      state.raf = 0;
      if (!state.alive) return;
      const dt = state.last ? Math.min(0.05, (now - state.last) / 1000) : 1 / 60;
      state.last = now;
      state.dt = dt;
      state.time += dt;
      if (state.count === 0 || (needsRebuild && !resizeTimer)) {
        needsRebuild = false;
        if (!build()) {
          state.last = 0;
          return;
        }
      }

      if (state.introAt >= 0 && state.time >= state.introAt) {
        state.introAt = -1;
        if (!state.active) {
          setActiveState(true);
          if (state.mode !== 'always') state.releaseAt = state.time + settings.revealDuration / 1000 + 0.7;
        }
      }

      if (state.releaseAt >= 0 && state.time >= state.releaseAt && !state.hovering && state.mode !== 'always') {
        state.releaseAt = -1;
        setActiveState(false);
      }

      const want = state.hovering && !reduce ? 1 : 0;
      state.spotPower += (want - state.spotPower) * (1 - Math.exp(-(want ? 6 : 3) * dt));
      const stiffness = 120;
      const damping = 2 * Math.sqrt(stiffness) * 0.9;
      state.spotVX += (stiffness * (state.pointerX - state.spotX) - damping * state.spotVX) * dt;
      state.spotVY += (stiffness * (state.pointerY - state.spotY) - damping * state.spotVY) * dt;
      state.spotX += state.spotVX * dt;
      state.spotY += state.spotVY * dt;

      const pulseSpeed = state.maxDistance / Math.max(0.35, (settings.revealDuration / 1000) * 0.9);
      state.pulses = state.pulses.filter((pulse) => {
        pulse.radius += pulseSpeed * dt;
        pulse.power = Math.max(0, 1 - pulse.radius / (state.maxDistance + 40));
        return pulse.power > 0;
      });

      const presence = draw();
      const settling =
        state.active ||
        state.introAt >= 0 ||
        presence > 0 ||
        state.pulses.length > 0 ||
        state.spotPower > 0.002 ||
        Math.abs(state.spotVX) + Math.abs(state.spotVY) > 0.5;
      if (settling && state.visible) state.raf = requestAnimationFrame(frame);
      else state.last = 0;
    }

    let introStarted = false;
    const maybeStartIntro = () => {
      if (introStarted || !state.visible || state.width < 2 || state.height < 2) return;
      if (settings.trigger === 'always' || (settings.intro && !reduce)) {
        introStarted = true;
        state.introAt = state.time + settings.introDelay / 1000;
        wake();
      }
    };

    const local = (event) => {
      const rect = container.getBoundingClientRect();
      return [event.clientX - rect.left, event.clientY - rect.top];
    };

    const onEnter = (event) => {
      const [px, py] = local(event);
      state.hovering = event.pointerType !== 'touch';
      state.pointerX = px;
      state.pointerY = py;
      if (state.spotPower < 0.01) {
        state.spotX = px;
        state.spotY = py;
        state.spotVX = 0;
        state.spotVY = 0;
      }
      if (state.mode === 'hover') {
        state.releaseAt = -1;
        state.introAt = -1;
        setActiveState(true, px, py);
      }
      wake();
    };

    const onMove = (event) => {
      const [px, py] = local(event);
      state.pointerX = px;
      state.pointerY = py;
      wake();
    };

    const onLeave = (event) => {
      state.hovering = false;
      if (state.mode === 'hover') {
        if (event.pointerType === 'touch') state.releaseAt = state.time + 1.2;
        else setActiveState(false);
      }
      wake();
    };

    const onDown = (event) => {
      const [px, py] = local(event);
      if (state.mode === 'click') {
        state.introAt = -1;
        state.releaseAt = -1;
        setActiveState(!state.active, px, py);
      } else if (!state.active) {
        setActiveState(true, px, py);
      }
      if (settings.clickPulse && !reduce && state.active) {
        state.pulses.push({ x: px, y: py, radius: 0, power: 1 });
      }
      wake();
    };

    const onOutside = (event) => {
      if (state.mode === 'click' && state.active && !container.contains(event.target)) setActiveState(false);
    };

    const onKey = (event) => {
      if (state.mode !== 'click' || event.target !== container) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      setActiveState(!state.active);
    };

    const onFocus = (event) => {
      if (event.currentTarget.contains(event.relatedTarget)) return;
      if (state.mode === 'hover') setActiveState(true);
    };

    const onBlur = (event) => {
      if (event.currentTarget.contains(event.relatedTarget)) return;
      if (state.mode === 'hover' && !state.hovering) setActiveState(false);
    };

    container.addEventListener('pointerenter', onEnter);
    container.addEventListener('pointermove', onMove);
    container.addEventListener('pointerleave', onLeave);
    container.addEventListener('pointerdown', onDown);
    container.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onOutside);
    if (!focusOff) {
      container.addEventListener('focus', onFocus);
      container.addEventListener('blur', onBlur);
    }

    const resizeObserver = window.ResizeObserver
      ? new ResizeObserver(() => {
          needsRebuild = true;
          if (resizeTimer) clearTimeout(resizeTimer);
          resizeTimer = setTimeout(() => {
            resizeTimer = 0;
            if (!state.alive) return;
            if (state.active || state.hovering || state.pulses.length > 0 || !introStarted) {
              needsRebuild = false;
              if (build()) {
                maybeStartIntro();
                wake();
              }
            }
          }, 160);
        })
      : null;
    resizeObserver?.observe(container);

    const visibility = new IntersectionObserver((entries) => {
      state.visible = entries.some((entry) => entry.isIntersecting);
      if (state.visible) {
        if (state.count === 0 || (needsRebuild && !resizeTimer)) {
          needsRebuild = false;
          build();
        }
        maybeStartIntro();
        wake();
      }
    });
    visibility.observe(container);

    applyThemePalette(getTheme() === 'light');
    if (build()) maybeStartIntro();

    const handle = {
      el: container,
      refreshTheme(isLight) {
        applyThemePalette(Boolean(isLight));
        needsRebuild = false;
        build();
        wake();
      },
      destroy() {
        state.alive = false;
        clearTimeout(resizeTimer);
        resizeTimer = 0;
        cancelAnimationFrame(state.raf);
        state.raf = 0;
        resizeObserver?.disconnect();
        visibility.disconnect();
        container.removeEventListener('pointerenter', onEnter);
        container.removeEventListener('pointermove', onMove);
        container.removeEventListener('pointerleave', onLeave);
        container.removeEventListener('pointerdown', onDown);
        container.removeEventListener('keydown', onKey);
        document.removeEventListener('pointerdown', onOutside);
        if (!focusOff) {
          container.removeEventListener('focus', onFocus);
          container.removeEventListener('blur', onBlur);
        }
        container.removeAttribute('data-active');
        if (addedTabIndex) container.removeAttribute('tabindex');
        if (createdCanvas) canvas.remove();
        delete container._rbPixelCard;
        pixelHandles.delete(handle);
      },
    };
    container._rbPixelCard = handle;
    pixelHandles.add(handle);
    return handle;
  }

  function unmountPixelCards(root = document) {
    if (!root) return;
    if (root._rbPixelCard) root._rbPixelCard.destroy();
    if (root.querySelectorAll) {
      root.querySelectorAll('[data-pixel-card="1"]').forEach((node) => {
        node._rbPixelCard?.destroy();
      });
    }
  }

  function mountPixelCards(root = document) {
    for (const h of [...pixelHandles]) {
      if (!h.el?.isConnected) h.destroy();
    }
    if (!root) return [];

    const numAttr = (node, attr, fallback) => {
      const raw = node.getAttribute(attr);
      if (raw === null || raw === '') return fallback;
      const val = Number(raw);
      return Number.isFinite(val) ? val : fallback;
    };

    const targets = [];
    if (root.matches?.('[data-pixel-card="1"]')) targets.push(root);
    if (root.querySelectorAll) {
      root.querySelectorAll('[data-pixel-card="1"]').forEach((node) => targets.push(node));
    }

    const res = [];
    for (const node of targets) {
      const h = mountPixelCard(node, {
        variant: node.getAttribute('data-pc-variant') || 'default',
        colors: node.getAttribute('data-pc-colors') || undefined,
        lightColors: node.getAttribute('data-pc-light-colors') || undefined,
        glowColor: node.getAttribute('data-pc-glow-color') || undefined,
        lightGlowColor: node.getAttribute('data-pc-light-glow-color') || undefined,
        shape: node.getAttribute('data-pc-shape') || 'square',
        origin: node.getAttribute('data-pc-origin') || 'center',
        gap: numAttr(node, 'data-pc-gap', undefined),
        pixelSize: numAttr(node, 'data-pc-pixel-size', 2),
        speed: numAttr(node, 'data-pc-speed', undefined),
        revealDuration: numAttr(node, 'data-pc-reveal', 600),
        spotlight: numAttr(node, 'data-pc-spotlight', 0.5),
        glow: numAttr(node, 'data-pc-glow', 0.5),
        opacity: numAttr(node, 'data-pc-opacity', 1),
        lightOpacity: numAttr(node, 'data-pc-light-opacity', undefined),
        fade: numAttr(node, 'data-pc-fade', 0),
        trigger: node.getAttribute('data-pc-trigger') || 'hover',
        radius: numAttr(node, 'data-pc-radius', 12),
        introDelay: numAttr(node, 'data-pc-intro-delay', 0),
        clickPulse: node.getAttribute('data-pc-click-pulse') !== 'false',
        intro: node.getAttribute('data-pc-intro') !== 'false',
        noFocus: node.getAttribute('data-pc-no-focus') === 'true',
      });
      if (h) res.push(h);
    }
    return res;
  }

  // ===========================================================================
  // Auto-mount & Theme Observer
  // ===========================================================================

  const mounted = [];

  function refreshTheme() {
    const isLight = getTheme() === 'light';
    for (const h of mounted) {
      h?.refreshTheme?.(isLight);
    }
    for (const h of [...glassHandles]) {
      if (!h.el?.isConnected) {
        h.destroy();
      } else {
        h.refreshTheme(isLight);
      }
    }
    for (const h of [...pixelHandles]) {
      if (!h.el?.isConnected) {
        h.destroy();
      } else {
        h.refreshTheme(isLight);
      }
    }
  }

  function autoMount() {
    const fallbackAsciiOpts = {
      colors: ['#1e3fd8', '#f6f8ff', '#a5d8ff', '#38bdf8'],
      shape: 'horizon',
      characters: ' =+xX0S8#@',
      cellSize: 18,
      density: 0.8,
      glyphOpacity: 0.85,
      gradientOpacity: 0.9,
      glow: 0.2,
      flicker: 0.2,
      softness: 0.5,
      scale: 1,
      flow: 0.5,
      speed: 1,
      grain: 0.08,
      mouseInteraction: true,
      scrambleRadius: 0.1,
      clickEffect: 'wave',
      intro: true,
    };

    const bgShardsEl = document.getElementById('bg-aero-shards');
    if (bgShardsEl) {
      if (window.AeroShards?.mountAeroShards) {
        const w = window.innerWidth || 420;
        const h = window.AeroShards.mountAeroShards(bgShardsEl, {
          shardColor: '#896ABD',
          accentColor: '#A855F7',
          backgroundColor: 'transparent',
          lightMode: getTheme() === 'light',
          placement: 'full',
          material: 'glass',
          markers: 'plus',
          count: w < 560 ? 420 : 680,
          depthOfField: 0.55,
          vignette: 0.3,
          mouseInteraction: true,
          pulseOnClick: true,
          holdToGather: true,
          onError() {
            bgShardsEl.classList.add('gradient-ascii-container', 'bg-gradient-ascii');
            const fb = mountGradientASCII(bgShardsEl, fallbackAsciiOpts);
            if (fb) mounted.push(fb);
          },
        });
        if (h) mounted.push(h);
      } else {
        bgShardsEl.classList.add('gradient-ascii-container', 'bg-gradient-ascii');
        const fb = mountGradientASCII(bgShardsEl, fallbackAsciiOpts);
        if (fb) mounted.push(fb);
      }
    }

    const bgAsciiEl = document.getElementById('bg-gradient-ascii');
    if (bgAsciiEl) {
      const h = mountGradientASCII(bgAsciiEl, fallbackAsciiOpts);
      if (h) mounted.push(h);
    }

    const glowLayer = document.getElementById('glow-cursor-layer');
    if (glowLayer) {
      const h = mountGlowCursor(glowLayer, {
        color: '#C084FC',
        secondaryColor: '#7C3AED',
        intensity: 0.92,
        trailWidth: 0.9,
        linger: 0.95,
        glow: 0.68,
        hotspot: 0.6,
        quality: 'low',
        maxDevicePixelRatio: 1,
        clickBurst: true,
      });
      if (h) mounted.push(h);
    }

    const depthTextEl = document.getElementById('brand-depth-text');
    if (depthTextEl) {
      const h = mountDepthText(depthTextEl, {
        text: "Altria's Studio",
        layers: 14,
        depth: 2.2,
        depthColor: '#7c3aed',
        gradientDepth: false,
        hoverPush: 0.5,
        float: false,
        tilt: 7.5,
        pointerTracking: true,
        smoothing: 0.14,
        perspective: 900,
        autoOrbit: true,
        orbitSpeed: 0.35,
        fontSize: 'clamp(1.45rem, 6.8vw, 2.25rem)',
        fontWeight: 900,
        shadow: true,
        outline: false,
        intro: true,
        faceColor: null,
      });
      if (h) mounted.push(h);
    }

    const rcNumAttr = (node, attr, fallback) => {
      const raw = node.getAttribute(attr);
      if (raw === null || raw === '') return fallback;
      const val = Number(raw);
      return Number.isFinite(val) ? val : fallback;
    };

    document.querySelectorAll('[data-reflective-card="1"]').forEach((card) => {
      const h = mountReflectiveCard(card, {
        tint: card.getAttribute('data-rc-tint') || '#7c3aed',
        lightTint: card.getAttribute('data-rc-light-tint') || '#e4dcff',
        metalness: rcNumAttr(card, 'data-rc-metalness', 0.8),
        roughness: rcNumAttr(card, 'data-rc-roughness', 0.3),
        blurStrength: rcNumAttr(card, 'data-rc-blur', 6),
        grayscale: rcNumAttr(card, 'data-rc-grayscale', 1),
        warp: rcNumAttr(card, 'data-rc-warp', 0.6),
        warpScale: rcNumAttr(card, 'data-rc-warp-scale', 1),
        shine: rcNumAttr(card, 'data-rc-shine', 1),
        bevel: rcNumAttr(card, 'data-rc-bevel', 2.5),
        glare: rcNumAttr(card, 'data-rc-glare', 0.5),
        radius: rcNumAttr(card, 'data-rc-radius', 16),
        tiltStrength: rcNumAttr(card, 'data-rc-tilt', 6),
        enableTilt: card.getAttribute('data-rc-enable-tilt') !== 'false',
        intro: card.getAttribute('data-rc-intro') !== 'false',
      });
      if (h) mounted.push(h);
    });

    mountGlassSurfaces(document);
    mountPixelCards(document);

    document.querySelectorAll('[data-specular="1"]').forEach((btn) => {
      const h = mountSpecularButton(btn, {
        radius: 13,
        followMouse: true,
        proximity: 250,
      });
      if (h) mounted.push(h);
    });

    const mo = new MutationObserver(() => refreshTheme());
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class', 'style'],
    });
  }

  window.ReactBits = {
    mountSpecularButton,
    mountGlowCursor,
    mountGradientASCII,
    mountDepthText,
    mountReflectiveCard,
    mountGlassSurface,
    mountGlassSurfaces,
    unmountGlassSurfaces,
    mountPixelCard,
    mountPixelCards,
    unmountPixelCards,
    refreshTheme,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoMount, { once: true });
  } else {
    autoMount();
  }
})();
