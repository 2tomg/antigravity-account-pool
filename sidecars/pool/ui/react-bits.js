/**
 * React Bits (vanilla WebGL2 / 2D Canvas port — zero external dependencies)
 *   1. SpecularButton  (#version 300 es perimeter light shader + glass tint)
 *   2. GlowCursor      (#version 300 es Navier-Stokes thin fluid bloom trail)
 *   3. GradientASCII   (#version 300 es animated horizon ASCII gradient background)
 *   4. ParticleText    (2D Canvas anti-aliased vector particle title)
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

    const resizeObserver = new ResizeObserver(() => {
      if (measure() && gl && state.ready) draw();
      wake();
    });
    resizeObserver.observe(button);

    const intersection = new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (visible) {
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
      if (resizePending) {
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
      wake();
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

    const resizeObserver = new ResizeObserver(() => {
      size = root.offsetHeight || 40;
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
  // Auto-mount & Theme Observer
  // ===========================================================================

  const mounted = [];

  function refreshTheme() {
    const isLight = getTheme() === 'light';
    for (const h of mounted) {
      h?.refreshTheme?.(isLight);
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
    refreshTheme,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoMount, { once: true });
  } else {
    autoMount();
  }
})();
