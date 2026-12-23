/* ============================================================================
 * DiveColor · SCUBA HOLIC 수중 색 보정
 * Zero-dependency underwater photo & video color correction (WebGL + Canvas2D fallback)
 * ========================================================================== */
(function () {
  'use strict';

  /* ---------------------------------------------------------------- utils */
  function $(id) { return document.getElementById(id); }
  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    return Math.floor(sec / 60) + ':' + pad2(sec % 60);
  }
  function fmtBytes(b) {
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(0) + ' KB';
    return (b / 1048576).toFixed(1) + ' MB';
  }
  function nowStamp() {
    var d = new Date();
    return '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
  }
  function nextFrame() { return new Promise(function (r) { requestAnimationFrame(function () { r(); }); }); }
  function smoothstep(e0, e1, x) { var t = clamp((x - e0) / (e1 - e0), 0, 1); return t * t * (3 - 2 * t); }
  function cloneParams(p) {
    return {
      strength: p.strength, redBoost: p.redBoost, tint: p.tint, blueSuppress: p.blueSuppress,
      contrast: p.contrast, saturation: p.saturation, dehaze: p.dehaze,
      gains: p.gains.slice(), haze: p.haze.slice(), mode: p.mode ? 1 : 0
    };
  }

  /* -------------------------------------------------------------- presets */
  // v5: dehaze is now staged FIRST (water-veil black point), then channel gains, then
  // guard-railed red restoration / tint so cyan-blue Jeju water stays blue (never violet).
  var PRESETS = {
    shallow: {
      label: '얕은 물 (0~10m)',
      strength: 0.60, redBoost: 0.45, tint: 0.08, blueSuppress: 0.08,
      contrast: 1.04, saturation: 1.03, dehaze: 0.26,
      gains: [1.35, 1.02, 0.99], haze: [0.05, 0.14, 0.16]
    },
    deep: {
      label: '깊은 물 (10~30m)',
      strength: 0.95, redBoost: 0.85, tint: 0.28, blueSuppress: 0.18,
      contrast: 1.08, saturation: 1.05, dehaze: 0.42,
      gains: [1.70, 1.06, 1.00], haze: [0.05, 0.14, 0.16]
    },
    'gopro-dive': {
      // v9: GoPro Quik 'Dive' 색감 — 물 마스크가 청록(G≥B)·고휘도 수면까지 잡고, 물은 휘도 기반 사파이어
      // 그라데이션, 피사체는 2차 블랙 크러시 + 차가운 리프 비율 + 산호/갈조류에만 은은한 러스트.
      label: '🤿 고프로 Dive',
      mode: 1,
      strength: 1.00, redBoost: 1.10, tint: 0.00, blueSuppress: -0.15,
      contrast: 1.26, saturation: 1.22, dehaze: 0.50,
      gains: [1.00, 1.00, 1.00], haze: [0.03, 0.10, 0.15]
    },
    green: {
      label: '초록 물 (제주·탁한 물)',
      strength: 1.00, redBoost: 0.70, tint: 0.46, blueSuppress: 0.08,
      contrast: 1.06, saturation: 1.03, dehaze: 0.40,
      gains: [1.55, 1.00, 1.00], haze: [0.05, 0.14, 0.16]
    },
    original: {
      label: '원본',
      strength: 0, redBoost: 0, tint: 0, blueSuppress: 0,
      contrast: 1, saturation: 1, dehaze: 0,
      gains: [1, 1, 1], haze: [0.05, 0.14, 0.16]
    }
  };

  /* ---------------------------------------------------------------- state */
  var state = {
    mediaType: null,          // 'image' | 'video' | null
    mediaName: '',
    sourceW: 0, sourceH: 0,
    previewW: 0, previewH: 0,
    imgSource: null,
    textureSource: null,      // what is uploaded to the GL texture (may be capped)
    imgURL: null,
    videoURL: null,
    videoEl: null,
    videoEngine: null,        // 'element' | 'webcodecs' (v6: direct MP4Box + VideoDecoder for iOS .MOV)
    preset: 'auto',
    basePreset: 'auto',
    isCustom: false,
    params: cloneParams(PRESETS.deep),
    analysis: null,
    split: 0.5,
    splitMode: true,
    holdOriginal: false,
    watermarkOn: false,
    watermarkText: 'SCUBA HOLIC',
    exporting: false,
    exportCancelled: false,
    exportError: '',
    exportResult: null,
    exportW: 0, exportH: 0,
    exportStream: null,
    composeCanvas: null,
    composeCtx: null,
    wmLayer: null,
    recorder: null,
    recMime: '',
    chunks: [],
    audioAttached: false,
    exportMode: '',            // '' | 'recorder' | 'encoder' (v7 offline frame-by-frame VideoEncoder + mp4-muxer)
    exportEncoder: null,
    exportInfo: null,          // last offline encoder export details (engine, codec, frames, size)
    lastVideoTime: -1,
    needsRedraw: false,
    seekDragging: false,
    videoWarming: false,       // silent first-frame warm-up decode in progress (iOS Safari)
    videoPlayRequested: false, // user pressed Play (or export started) — warm-up must not pause
    metaFallbackTimer: 0,      // 2.5s (video/quicktime) / 3.5s timer → re-read the picker File into a video/mp4 Blob if metadata stalls (iOS Safari)
    metaDataTimer: 0,          // 6.5s timer → second fallback via FileReader data: URL (≤30MB), bypasses WebKit's blob: media loader
    metaGiveUpTimer: 0,        // 15s final timeout → clear error instead of hanging on '영상을 불러오는 중…'
    metaZeroTimer: 0           // 2s grace after metadata with videoWidth === 0 (wait for resize/loadeddata/canplay)
  };

  var canvas, stage;
  var gl = null, prog = null, glBuf = null, glTex = null;
  var loc = {};
  var ctx2d = null;
  var rendererKind = 'none';
  var maxTexSize = 4096;
  var audioGraph = { ctx: null, src: null, dest: null };

  /* -------------------------------------------------------- WebGL shaders */
  var VERT_SRC = [
    'attribute vec2 a_pos;',
    'varying vec2 v_uv;',
    'void main() {',
    '  v_uv = a_pos * 0.5 + 0.5;',
    '  gl_Position = vec4(a_pos, 0.0, 1.0);',
    '}'
  ].join('\n');

  var FRAG_SRC = [
    'precision highp float;',
    'varying vec2 v_uv;',
    'uniform sampler2D u_tex;',
    'uniform float u_strength;',
    'uniform float u_redBoost;',
    'uniform float u_tint;',
    'uniform float u_blueSuppress;',
    'uniform float u_contrast;',
    'uniform float u_saturation;',
    'uniform float u_dehaze;',
    'uniform float u_split;',
    'uniform float u_showOriginal;',
    'uniform vec3 u_gains;',
    'uniform vec3 u_haze;',
    'uniform float u_mode;',
    'uniform vec2 u_step;',
    '',
    'float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }',
    '',
    'vec3 softClip(vec3 x) {',
    '  vec3 k = vec3(0.86);',
    '  vec3 lo = min(x, k);',
    '  vec3 over = max(x - k, vec3(0.0));',
    '  return lo + 0.14 * (1.0 - exp(-over / 0.14));',
    '}',
    '',
    'void main() {',
    '  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);',
    '  vec3 orig = clamp(texture2D(u_tex, uv).rgb, 0.0, 1.0);',
    '',
    '  vec3 c = orig;',
    '  if (u_mode > 0.5) {',
    '    // ================= v9 🤿 고프로 Dive (GoPro Quik Dive filter feel, retuned for teal/emerald water) =================',
    '    // 0) 4-tap local detail: open water is smooth, sunlit reef/algae tips are textured -> keep them as subject',
    '    float Y0 = luma(orig);',
    '    float R0 = orig.r, G0 = orig.g, B0 = orig.b;',
    '    vec2 ddx = vec2(u_step.x, 0.0);',
    '    vec2 ddy = vec2(0.0, u_step.y);',
    '    float Yn = luma(clamp(texture2D(u_tex, uv + ddy).rgb, 0.0, 1.0));',
    '    float Ys = luma(clamp(texture2D(u_tex, uv - ddy).rgb, 0.0, 1.0));',
    '    float Yw = luma(clamp(texture2D(u_tex, uv - ddx).rgb, 0.0, 1.0));',
    '    float Ye = luma(clamp(texture2D(u_tex, uv + ddx).rgb, 0.0, 1.0));',
    '    float detail = (abs(Yn - Y0) + abs(Ys - Y0) + abs(Yw - Y0) + abs(Ye - Y0)) * 0.25;',
    '    detail = detail / max((Yn + Ys + Yw + Ye) * 0.25, 0.05);',
    '    float gate = 1.0 - smoothstep(0.04, 0.11, detail);',
    '    // 1) water mask: bright + low-red (teal G>=B water counts) OR very bright surface glare',
    '    float lowRed = (G0 + B0) * 0.5 - R0;',
    '    float notRed = max(1.0 - smoothstep(0.18, 0.30, R0 / max(G0, 0.02)), smoothstep(1.06, 1.13, G0 / max(B0, 0.02)));',
    '    float waterA = smoothstep(0.22, 0.34, lowRed) * smoothstep(0.24, 0.38, Y0) * notRed;',
    '    float waterB = smoothstep(0.58, 0.78, Y0);',
    '    float waterW = max(waterA, waterB) * gate;',
    '    float op = clamp(u_strength, 0.0, 1.0);',
    '    float bs = u_blueSuppress;',
    '    float extraBlue = max(-bs, 0.0);',
    '    float cutBlue = max(bs, 0.0);',
    '    float tintS = clamp(u_tint, -1.0, 1.0);',
    '    // 2) water: bright cyan/teal -> GoPro sapphire gradient driven by luma (B ramps to 255, G *0.95, R via exp ratio)',
    '    float targetB = (0.42 + 0.58 * smoothstep(0.14, 0.56, Y0)) * (1.0 + 0.06 * extraBlue) * (1.0 - 0.30 * cutBlue);',
    '    float Bw = min(max(B0, targetB), 1.0);',
    '    float Gw = G0 * (0.95 - 0.04 * extraBlue) * (1.0 - 0.08 * tintS);',
    '    float rRatio = clamp(0.15 * exp((Y0 - 0.55) * 4.3), 0.0, 0.86);',
    '    float Rw = clamp(Bw * rRatio + 0.05 * max(tintS, 0.0), 0.0, 1.0);',
    '    // 3) subject: quadratic black crush + cool reef ratios + warm rust accent only where original red survived (coral/kelp)',
    '    float cr = clamp(u_contrast, 0.7, 1.8);',
    '    float e = 1.0 + 5.5 * (cr - 1.0);',
    '    float kg = 1.0 + 3.54 * (cr - 1.0);',
    '    float Yt = kg * pow(max(Y0, 0.0), e);',
    '    // soft knee: lit reef highlights never exceed ~0.42 (GoPro Dive keeps the reef heavy)',
    '    Yt = Yt <= 0.42 ? Yt : 0.42 + 0.14 * (1.0 - exp(-(Yt - 0.42) / 0.14));',
    '    float rb = clamp(u_redBoost, 0.0, 1.5);',
    '    float warm = smoothstep(0.48, 0.80, R0 / max(G0, 0.02)) * (1.0 - smoothstep(0.42, 0.62, Y0));',
    '    float wAmt = warm * clamp(rb / 1.10, 0.0, 1.0);',
    '    float rRcool = 0.42 + 0.40 * smoothstep(0.05, 0.42, Yt);',
    '    float rBcool = 1.25 - 0.17 * smoothstep(0.10, 0.40, Yt);',
    '    float rR = mix(rRcool, 1.30 + 0.12 * tintS, wAmt * 0.85);',
    '    float rB = mix(rBcool, 0.86, wAmt * 0.85);',
    '    float denom = 0.2126 * rR + 0.7152 + 0.0722 * rB;',
    '    float Gs = Yt / denom;',
    '    vec3 subj = vec3(rR * Gs, Gs, rB * Gs);',
    '    c = mix(subj, vec3(Rw, Gw, Bw), waterW);',
    '    // 4) saturation around luma + soft clip',
    '    float dh = clamp(u_dehaze, 0.0, 1.0);',
    '    float satE = u_saturation * (0.85 + 0.30 * dh);',
    '    float l2 = luma(c);',
    '    c = mix(vec3(l2), c, satE);',
    '    c = softClip(max(c, vec3(0.0)));',
    '    c = mix(orig, c, op);',
    '  } else {',
    '  // ================= v5 classic pipeline (auto / shallow / deep / green) =================',
    '  float s = clamp(u_strength, 0.0, 1.5);',
    '',
    '  // 1) dehaze first: subtract the water-coloured veil estimated from the darkest pixels',
    '  float d = clamp(u_dehaze * s, 0.0, 1.0);',
    '  vec3 veil = clamp(u_haze, vec3(0.0), vec3(0.55)) * d;',
    '  c = (c - veil) / max(vec3(1.0) - veil, vec3(0.25));',
    '  c = max(c, vec3(0.0));',
    '',
    '  // 2) per-channel restoration gains (red is absorbed first in water)',
    '  c *= pow(max(u_gains, vec3(0.05)), vec3(s));',
    '',
    '  // 3) green cast removal (tint > 0 = magenta): strong only where green exceeds blue',
    '  float t = u_tint * min(s, 1.25);',
    '  float tp = max(t, 0.0);',
    '  float gOverB = max(c.g - c.b, 0.0);',
    '  float tintW = 0.10 + 0.90 * smoothstep(0.0, 0.07, gOverB);',
    '  float gExcess = max(c.g - max(c.r, c.b), 0.0);',
    '  c.g -= gExcess * 0.55 * tp;',
    '  c.r *= 1.0 + 0.16 * t * tintW;',
    '  c.b *= 1.0 + 0.06 * t * tintW;',
    '  c.g *= 1.0 - 0.16 * t * tintW;',
    '  c.b += gOverB * 0.45 * tp * tintW;',
    '',
    '  // 4) blue suppression / boost',
    '  float bs = u_blueSuppress * min(s, 1.25);',
    '  float bsp = max(bs, 0.0);',
    '  float bExcess = max(c.b - max(c.r, c.g), 0.0);',
    '  c.b -= bExcess * 0.40 * bsp;',
    '  c.b *= 1.0 - 0.15 * bs;',
    '  c.b *= 1.0 - 0.08 * min(bs, 0.0);',
    '  c.r *= 1.0 + 0.05 * bsp;',
    '',
    '  // 5) red reconstruction from the green/blue balance: warm brown on dark rock/coral,',
    '  //    neutral-cool misty blue in bright open water (never violet)',
    '  float l = luma(c);',
    '  float rb = max(u_redBoost * min(s, 1.35), 0.0);',
    '  float gWarm = c.g - c.b;',
    '  float warmW = smoothstep(-0.012, 0.028, gWarm) * (1.0 - smoothstep(0.32, 0.46, l));',
    '  float coolRatio = 0.42 + 0.52 * smoothstep(0.38, 0.62, l);',
    '  float targetR = c.g * mix(coolRatio, 1.45, warmW);',
    '  c.r = mix(c.r, max(c.r, targetR), rb);',
    '',
    '  // 6) contrast around a midtone pivot (with a soft S-curve) and saturation',
    '  c = min(c, vec3(1.4));',
    '  c = (c - 0.42) * u_contrast + 0.42;',
    '  float k = 0.22 * max(clamp(u_contrast - 1.0, -0.5, 0.8), 0.0);',
    '  vec3 sc = clamp(c, 0.0, 1.0);',
    '  sc = sc * sc * (3.0 - 2.0 * sc);',
    '  c = mix(c, sc, vec3(k));',
    '  c = max(c, vec3(0.0));',
    '  float l2 = luma(c);',
    '  c = mix(vec3(l2), c, u_saturation);',
    '',
    '  // 7) magenta guard: bright cyan-blue open water keeps blue at or above red',
    '  float wasWater = smoothstep(0.02, 0.10, orig.b - orig.r) * smoothstep(0.45, 0.70, l);',
    '  float capR = max(c.g, c.b) * 0.97;',
    '  c.r = mix(c.r, min(c.r, capR), wasWater);',
    '  c.b = mix(c.b, max(c.b, c.r * 1.03), wasWater);',
    '',
    '  // 8) highlight protection and soft clip',
    '  c = softClip(max(c, vec3(0.0)));',
    '  }',
    '',
    '  vec3 outc = c;',
    '  if (u_showOriginal > 0.5 || v_uv.x < u_split) {',
    '    outc = orig;',
    '  }',
    '',
    '  // divider hairline drawn in-shader (matches the DOM handle)',
    '  if (u_showOriginal < 0.5 && u_split > 0.0005 && u_split < 0.9995) {',
    '    float edge = 1.0 - smoothstep(0.0, 0.0016, abs(v_uv.x - u_split));',
    '    outc = mix(outc, vec3(1.0), edge * 0.85);',
    '  }',
    '',
    '  gl_FragColor = vec4(clamp(outc, 0.0, 1.0), 1.0);',
    '}'
  ].join('\n');

  /* ------------------------------------------------------------- renderer */
  function compileShader(type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      var log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error('shader compile failed: ' + log);
    }
    return sh;
  }

  function setupGL() {
    gl = canvas.getContext('webgl', {
      alpha: false, antialias: false, depth: false, stencil: false,
      preserveDrawingBuffer: false, powerPreference: 'high-performance'
    }) || canvas.getContext('experimental-webgl', { alpha: false, antialias: false });
    if (!gl) return false;
    var vs = compileShader(gl.VERTEX_SHADER, VERT_SRC);
    var fs = compileShader(gl.FRAGMENT_SHADER, FRAG_SRC);
    var p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error('program link failed: ' + gl.getProgramInfoLog(p));
    }
    prog = p;
    gl.useProgram(prog);

    glBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, glBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    var aPos = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    var names = ['u_tex', 'u_strength', 'u_redBoost', 'u_tint', 'u_blueSuppress', 'u_contrast', 'u_saturation', 'u_dehaze', 'u_split', 'u_showOriginal', 'u_gains', 'u_haze', 'u_mode', 'u_step'];
    for (var i = 0; i < names.length; i++) loc[names[i]] = gl.getUniformLocation(prog, names[i]);

    glTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, glTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    return true;
  }

  function initRenderer() {
    canvas = $('preview');
    stage = $('stage');
    try {
      if (setupGL()) {
        rendererKind = 'webgl';
        maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
        canvas.addEventListener('webglcontextlost', function (e) { e.preventDefault(); }, false);
        canvas.addEventListener('webglcontextrestored', function () {
          try {
            if (setupGL()) {
              if (state.mediaType === 'image' && state.textureSource) uploadTexture(state.textureSource);
              state.needsRedraw = true;
            }
          } catch (err) { /* stay silent */ }
        }, false);
        return;
      }
    } catch (e) {
      gl = null;
    }
    try {
      ctx2d = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx2d) rendererKind = 'canvas2d';
    } catch (e2) { ctx2d = null; }
    if (rendererKind === 'none') console.warn('DiveColor: no canvas renderer available');
  }

  function uploadTexture(source) {
    if (!gl || !glTex || !source) return;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, glTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  function drawGL(override) {
    if (!gl || !prog) return;
    var p = state.params;
    var split = (override && typeof override.split === 'number') ? override.split : (state.splitMode ? state.split : 0);
    var showOrig = (override && typeof override.showOriginal === 'number') ? override.showOriginal : (state.holdOriginal ? 1 : 0);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, glTex);
    gl.uniform1i(loc.u_tex, 0);
    gl.uniform1f(loc.u_strength, p.strength);
    gl.uniform1f(loc.u_redBoost, p.redBoost);
    gl.uniform1f(loc.u_tint, p.tint);
    gl.uniform1f(loc.u_blueSuppress, p.blueSuppress);
    gl.uniform1f(loc.u_contrast, p.contrast);
    gl.uniform1f(loc.u_saturation, p.saturation);
    gl.uniform1f(loc.u_dehaze, p.dehaze);
    gl.uniform1f(loc.u_split, split);
    gl.uniform1f(loc.u_showOriginal, showOrig);
    gl.uniform3f(loc.u_gains, p.gains[0], p.gains[1], p.gains[2]);
    gl.uniform3f(loc.u_haze, p.haze[0], p.haze[1], p.haze[2]);
    gl.uniform1f(loc.u_mode, p.mode ? 1 : 0);
    // v9: detail-tap step in uv, identical to the Canvas2D fallback (rx = max(1, round(w * 0.0032)) px)
    var cw = Math.max(1, canvas.width), ch = Math.max(1, canvas.height);
    gl.uniform2f(loc.u_step, Math.max(1, Math.round(cw * 0.0032)) / cw, Math.max(1, Math.round(ch * 0.0032)) / ch);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /* ------------------------------------- CPU fallback (mirrors the shader) */
  function softClipJS(x) {
    if (x <= 0.86) return x;
    return 0.86 + 0.14 * (1 - Math.exp(-(x - 0.86) / 0.14));
  }

  /* v9: 🤿 고프로 Dive (mode 1) Canvas2D fallback — mirrors the shader u_mode branch */
  function processRGBAGoPro(data, w, h, p, opt) {
    var op = clamp(p.strength, 0, 1.0);
    var rbRaw = clamp(p.redBoost, 0.0, 1.5);
    var bs = p.blueSuppress;
    var extraBlue = Math.max(-bs, 0), cutBlue = Math.max(bs, 0);
    var tintS = clamp(p.tint, -1.0, 1.0);
    var cr = clamp(p.contrast, 0.7, 1.8);
    var e = 1.0 + 5.5 * (cr - 1.0);
    var kg = 1.0 + 3.54 * (cr - 1.0);
    var dh = clamp(p.dehaze, 0.0, 1.0);
    var satE = p.saturation * (0.85 + 0.30 * dh);
    var wCap = clamp(rbRaw / 1.10, 0.0, 1.0);
    var split = opt.split, showOrig = opt.showOriginal, line = opt.line;
    var whiteBlend = 0.85;
    var rx = Math.max(1, Math.round(w * 0.0032));
    var ry = Math.max(1, Math.round(h * 0.0032));
    var src = new Uint8ClampedArray(data); // neighbor taps read the untouched source
    function lumAt(idx) {
      return (0.2126 * src[idx] + 0.7152 * src[idx + 1] + 0.0722 * src[idx + 2]) / 255;
    }
    for (var y = 0; y < h; y++) {
      var yn = Math.max(0, y - ry), ys = Math.min(h - 1, y + ry);
      for (var x = 0; x < w; x++) {
        var i = (y * w + x) * 4;
        var or = src[i] / 255, og = src[i + 1] / 255, ob = src[i + 2] / 255;
        var mixedX = (x + 0.5) / w;
        if (showOrig > 0.5 || mixedX < split) {
          data[i] = or * 255; data[i + 1] = og * 255; data[i + 2] = ob * 255;
          continue;
        }
        var xw = Math.max(0, x - rx), xe = Math.min(w - 1, x + rx);
        // 0) 4-tap local detail: open water is smooth, sunlit reef/algae tips are textured
        var Y0 = 0.2126 * or + 0.7152 * og + 0.0722 * ob;
        var Yn = lumAt((yn * w + x) * 4), Ys = lumAt((ys * w + x) * 4);
        var Yw = lumAt((y * w + xw) * 4), Ye = lumAt((y * w + xe) * 4);
        var detail = (Math.abs(Yn - Y0) + Math.abs(Ys - Y0) + Math.abs(Yw - Y0) + Math.abs(Ye - Y0)) * 0.25;
        detail = detail / Math.max((Yn + Ys + Yw + Ye) * 0.25, 0.05);
        var gate = 1 - smoothstep(0.04, 0.11, detail);
        // 1) water mask: bright + low-red (teal G>=B water counts) OR very bright surface glare
        var lowRed = (og + ob) * 0.5 - or;
        var rgO = or / Math.max(og, 0.02), gbO = og / Math.max(ob, 0.02);
        var notRed = Math.max(1 - smoothstep(0.18, 0.30, rgO), smoothstep(1.06, 1.13, gbO));
        var waterA = smoothstep(0.22, 0.34, lowRed) * smoothstep(0.24, 0.38, Y0) * notRed;
        var waterB = smoothstep(0.58, 0.78, Y0);
        var waterW = Math.max(waterA, waterB) * gate;
        // 2) water: bright cyan/teal -> GoPro sapphire gradient driven by luma
        var targetB = (0.42 + 0.58 * smoothstep(0.14, 0.56, Y0)) * (1 + 0.06 * extraBlue) * (1 - 0.30 * cutBlue);
        var Bw = Math.min(Math.max(ob, targetB), 1);
        var Gw = og * (0.95 - 0.04 * extraBlue) * (1 - 0.08 * tintS);
        var rRatio = clamp(0.15 * Math.exp((Y0 - 0.55) * 4.3), 0, 0.86);
        var Rw = clamp(Bw * rRatio + 0.05 * Math.max(tintS, 0), 0, 1);
        // 3) subject: quadratic black crush + cool reef ratios + warm rust accent (coral/kelp only)
        var Yt = kg * Math.pow(Math.max(Y0, 0), e);
        // soft knee: lit reef highlights never exceed ~0.42 (GoPro Dive keeps the reef heavy)
        if (Yt > 0.42) Yt = 0.42 + 0.14 * (1 - Math.exp(-(Yt - 0.42) / 0.14));
        var warm = smoothstep(0.48, 0.80, rgO) * (1 - smoothstep(0.42, 0.62, Y0));
        var wAmt = warm * wCap;
        var rRcool = 0.42 + 0.40 * smoothstep(0.05, 0.42, Yt);
        var rBcool = 1.25 - 0.17 * smoothstep(0.10, 0.40, Yt);
        var rR = rRcool + ((1.30 + 0.12 * tintS) - rRcool) * (wAmt * 0.85);
        var rB = rBcool + (0.86 - rBcool) * (wAmt * 0.85);
        var denom = 0.2126 * rR + 0.7152 + 0.0722 * rB;
        var Gs = Yt / denom;
        var Rs = rR * Gs, Bs = rB * Gs;
        var r = Rs + (Rw - Rs) * waterW;
        var g = Gs + (Gw - Gs) * waterW;
        var b = Bs + (Bw - Bs) * waterW;
        // 4) saturation around luma + soft clip
        var l2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = l2 + (r - l2) * satE;
        g = l2 + (g - l2) * satE;
        b = l2 + (b - l2) * satE;
        r = softClipJS(Math.max(r, 0));
        g = softClipJS(Math.max(g, 0));
        b = softClipJS(Math.max(b, 0));
        r = or + (r - or) * op;
        g = og + (g - og) * op;
        b = ob + (b - ob) * op;
        if (line && Math.abs(mixedX - split) < 0.0016) {
          r = r + (1 - r) * whiteBlend;
          g = g + (1 - g) * whiteBlend;
          b = b + (1 - b) * whiteBlend;
        }
        data[i] = clamp(r * 255, 0, 255);
        data[i + 1] = clamp(g * 255, 0, 255);
        data[i + 2] = clamp(b * 255, 0, 255);
      }
    }
  }

  function processRGBA(data, w, h, p, opt) {
    if (p.mode === 1) { processRGBAGoPro(data, w, h, p, opt); return; }
    var strength = clamp(p.strength, 0, 1.5);
    var gR = Math.pow(Math.max(p.gains[0], 0.05), strength);
    var gG = Math.pow(Math.max(p.gains[1], 0.05), strength);
    var gB = Math.pow(Math.max(p.gains[2], 0.05), strength);
    var rb = Math.max(p.redBoost * Math.min(strength, 1.35), 0);
    var tTint = p.tint * Math.min(strength, 1.25);
    var tp = Math.max(tTint, 0);
    var tBlue = p.blueSuppress * Math.min(strength, 1.25);
    var d = clamp(p.dehaze * strength, 0, 1);
    var veilR = clamp(p.haze[0], 0, 0.55) * d;
    var veilG = clamp(p.haze[1], 0, 0.55) * d;
    var veilB = clamp(p.haze[2], 0, 0.55) * d;
    var invR = 1 / Math.max(1 - veilR, 0.25);
    var invG = 1 / Math.max(1 - veilG, 0.25);
    var invB = 1 / Math.max(1 - veilB, 0.25);
    var contrast = p.contrast;
    var sat = p.saturation;
    var sK = 0.22 * Math.max(clamp(contrast - 1.0, -0.5, 0.8), 0);
    var tintPos = Math.max(tTint, 0);
    var bluePos = Math.max(tBlue, 0);
    var blueNeg = Math.min(tBlue, 0);
    var split = opt.split, showOrig = opt.showOriginal, line = opt.line;
    var whiteBlend = 0.85;

    for (var y = 0; y < h; y++) {
      var nx = (y + 0.5) / h;
      for (var x = 0; x < w; x++) {
        var i = (y * w + x) * 4;
        var or = data[i] / 255, og = data[i + 1] / 255, ob = data[i + 2] / 255;
        var mixedX = (x + 0.5) / w;
        var useOrig = showOrig > 0.5 || mixedX < split;
        if (useOrig) {
          data[i] = or * 255; data[i + 1] = og * 255; data[i + 2] = ob * 255;
          continue;
        }
        // 1) dehaze first: subtract the water-coloured veil (black point)
        var r = Math.max((or - veilR) * invR, 0);
        var g = Math.max((og - veilG) * invG, 0);
        var b = Math.max((ob - veilB) * invB, 0);
        // 2) per-channel restoration gains
        r *= gR; g *= gG; b *= gB;
        // 3) green cast removal (tint > 0 = magenta), strong only where green exceeds blue
        var gOverB = Math.max(g - b, 0);
        var tintW = 0.10 + 0.90 * smoothstep(0.0, 0.07, gOverB);
        var gEx = Math.max(g - Math.max(r, b), 0);
        g -= gEx * 0.55 * tintPos;
        r *= 1 + 0.16 * tTint * tintW;
        b *= 1 + 0.06 * tTint * tintW;
        g *= 1 - 0.16 * tTint * tintW;
        b += gOverB * 0.45 * tintPos * tintW;
        // 4) blue suppression / boost
        var bEx = Math.max(b - Math.max(r, g), 0);
        b -= bEx * 0.40 * bluePos;
        b *= 1 - 0.15 * tBlue;
        b *= 1 - 0.08 * blueNeg;
        r *= 1 + 0.05 * bluePos;
        // 5) red reconstruction from the green/blue balance: warm brown on dark rock/coral,
        //    neutral-cool misty blue in bright open water (never violet)
        var l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        var gWarm = g - b;
        var warmW = smoothstep(-0.012, 0.028, gWarm) * (1 - smoothstep(0.32, 0.46, l));
        var coolRatio = 0.42 + 0.52 * smoothstep(0.38, 0.62, l);
        var targetR = g * (coolRatio * (1 - warmW) + 1.45 * warmW);
        r = r + (Math.max(r, targetR) - r) * rb;
        // 6) contrast + S-curve
        r = Math.min(r, 1.4); g = Math.min(g, 1.4); b = Math.min(b, 1.4);
        r = (r - 0.42) * contrast + 0.42;
        g = (g - 0.42) * contrast + 0.42;
        b = (b - 0.42) * contrast + 0.42;
        if (sK > 0) {
          var cr = clamp(r, 0, 1), cg = clamp(g, 0, 1), cb = clamp(b, 0, 1);
          r = r + (cr * cr * (3 - 2 * cr) - r) * sK;
          g = g + (cg * cg * (3 - 2 * cg) - g) * sK;
          b = b + (cb * cb * (3 - 2 * cb) - b) * sK;
        }
        r = Math.max(r, 0); g = Math.max(g, 0); b = Math.max(b, 0);
        // saturation
        var l2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = l2 + (r - l2) * sat;
        g = l2 + (g - l2) * sat;
        b = l2 + (b - l2) * sat;
        // 7) magenta guard: bright cyan-blue open water keeps blue at or above red
        var origL = 0.2126 * or + 0.7152 * og + 0.0722 * ob;
        var wasWater = smoothstep(0.02, 0.10, ob - or) * smoothstep(0.45, 0.70, l);
        var capR = Math.max(g, b) * 0.97;
        r = r + (Math.min(r, capR) - r) * wasWater;
        b = b + (Math.max(b, r * 1.03) - b) * wasWater;
        // 8) soft clip
        r = softClipJS(Math.max(r, 0));
        g = softClipJS(Math.max(g, 0));
        b = softClipJS(Math.max(b, 0));
        // hairline
        if (line && Math.abs(mixedX - split) < 0.0016) {
          r = r + (1 - r) * whiteBlend;
          g = g + (1 - g) * whiteBlend;
          b = b + (1 - b) * whiteBlend;
        }
        data[i] = clamp(r * 255, 0, 255);
        data[i + 1] = clamp(g * 255, 0, 255);
        data[i + 2] = clamp(b * 255, 0, 255);
      }
    }
  }

  function drawCPU(override) {
    if (!ctx2d) return;
    var src = state.mediaType === 'video' ? (state.videoEl && (state.videoEl.frameSource || state.videoEl)) : state.imgSource;
    if (!src) return;
    var w = canvas.width, h = canvas.height;
    ctx2d.setTransform(1, 0, 0, 1, 0, 0);
    ctx2d.clearRect(0, 0, w, h);
    try { ctx2d.drawImage(src, 0, 0, w, h); } catch (e) { return; }
    var img;
    try { img = ctx2d.getImageData(0, 0, w, h); } catch (e) { return; }
    var split = (override && typeof override.split === 'number') ? override.split : (state.splitMode ? state.split : 0);
    var showOrig = (override && typeof override.showOriginal === 'number') ? override.showOriginal : (state.holdOriginal ? 1 : 0);
    var line = showOrig < 0.5 && split > 0.0005 && split < 0.9995;
    processRGBA(img.data, w, h, state.params, { split: split, showOriginal: showOrig, line: line });
    ctx2d.putImageData(img, 0, 0);
  }

  function renderInternal(exportMode) {
    if (!state.mediaType) return;
    var override = exportMode ? { split: 0, showOriginal: 0 } : null;
    if (rendererKind === 'webgl') drawGL(override);
    else if (rendererKind === 'canvas2d') drawCPU(override);
  }

  function requestRender() {
    if (!state.mediaType) return;
    if (state.mediaType === 'image') renderInternal(false);
    else state.needsRedraw = true;
  }

  /* ------------------------------------------------------ frame analysis */
  var probeCanvas = document.createElement('canvas');
  var probeCtx = null;
  function getProbeCtx() {
    if (!probeCtx) probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
    return probeCtx;
  }
  function percentileFromHist(hist, total, p) {
    var target = total * p, acc = 0;
    for (var i = 0; i < 256; i++) { acc += hist[i]; if (acc >= target) return i / 255; }
    return 1;
  }

  function analyzeFrame(source, sw, sh) {
    var pc = getProbeCtx();
    if (!pc) return null;
    var MAX = 160;
    var scale = Math.min(1, MAX / Math.max(sw, sh, 1));
    var w = Math.max(8, Math.round(sw * scale));
    var h = Math.max(8, Math.round(sh * scale));
    probeCanvas.width = w; probeCanvas.height = h;
    pc.clearRect(0, 0, w, h);
    pc.drawImage(source, 0, 0, w, h);
    var img = pc.getImageData(0, 0, w, h);
    var d = img.data, n = w * h;
    var hR = new Uint32Array(256), hG = new Uint32Array(256), hB = new Uint32Array(256), hL = new Uint32Array(256);
    for (var i = 0, k = 0; i < n; i++, k += 4) {
      var r = d[k], g = d[k + 1], b = d[k + 2];
      hR[r]++; hG[g]++; hB[b]++;
      hL[Math.min(255, Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b))]++;
    }
    var sumR = 0, sumG = 0, sumB = 0;
    for (var v = 0; v < 256; v++) { sumR += v * hR[v]; sumG += v * hG[v]; sumB += v * hB[v]; }
    var meanR = sumR / (n * 255), meanG = sumG / (n * 255), meanB = sumB / (n * 255);
    var r95 = percentileFromHist(hR, n, 0.95);
    var g95 = percentileFromHist(hG, n, 0.95);
    var b95 = percentileFromHist(hB, n, 0.95);
    var l5 = percentileFromHist(hL, n, 0.05);
    var l95 = percentileFromHist(hL, n, 0.95);
    var darkThreshold = Math.round(percentileFromHist(hL, n, 0.04) * 255);
    var dr = 0, dg = 0, db = 0, dc = 0;
    for (var j = 0, kk = 0; j < n; j++, kk += 4) {
      var rr = d[kk], gg = d[kk + 1], bb = d[kk + 2];
      var lum = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb;
      if (lum <= darkThreshold + 1) { dr += rr; dg += gg; db += bb; dc++; }
    }
    if (!dc) { dr = 16; dg = 48; db = 70; dc = 1; }
    var haze = [
      clamp(dr / dc / 255, 0.02, 0.5),
      clamp(dg / dc / 255, 0.04, 0.5),
      clamp(db / dc / 255, 0.06, 0.5)
    ];

    var redDeficit = Math.max(0, (meanG + meanB) / 2 - meanR);   // 0..1
    var greenCast = meanG - meanB;                                // + means green dominates
    var blueCast = meanB - meanR;
    var range = Math.max(0.05, l95 - l5);
    var darkLum = percentileFromHist(hL, n, 0.04);

    // v5: veil removal first, then per-channel gains derived from the de-veiled 95th percentiles
    // (matches how Dive+ levels the water out: bright cyan water goes neutral-cool, never violet).
    var strength = clamp(0.65 + redDeficit * 1.30, 0.5, 1.0);
    var dehaze = clamp(0.30 + redDeficit * 1.15, 0.20, 0.72);
    var dEst = clamp(dehaze * strength, 0, 1);
    var veilR = haze[0] * dEst, veilG = haze[1] * dEst, veilB = haze[2] * dEst;
    var r95p = Math.max((r95 - veilR) / Math.max(1 - veilR, 0.25), 0.03);
    var g95p = Math.max((g95 - veilG) / Math.max(1 - veilG, 0.25), 0.03);
    var b95p = Math.max((b95 - veilB) / Math.max(1 - veilB, 0.25), 0.03);
    var top = Math.max(g95p, b95p);
    var gainR = clamp((top * 0.90) / r95p, 1.0, 1.5);
    var gainG = clamp((top * 0.96) / g95p, 0.82, 1.25);
    var gainB = clamp((top * 1.00) / b95p, 0.85, 1.15);

    // redBoost now drives the missing-red reconstruction from green/blue balance
    var redBoost = clamp(0.10 + redDeficit * 2.0, 0.15, 1.0);
    var tint = greenCast > 0
      ? clamp(0.18 + greenCast * 2.6, 0.05, 0.80)
      : clamp(0.08 + greenCast * 1.0, 0.02, 0.25);
    var blueSuppress = clamp(blueCast * 0.25 - 0.05, 0.0, 0.35);
    var contrast = clamp(1.0 + (1 - range) * 0.06, 1.0, 1.05);
    var saturation = clamp(0.84 + redDeficit * 0.10, 0.85, 1.0);

    return {
      params: {
        strength: strength, redBoost: redBoost, tint: tint, blueSuppress: blueSuppress,
        contrast: contrast, saturation: saturation, dehaze: dehaze,
        gains: [gainR, gainG, gainB], haze: haze
      },
      stats: {
        meanR: +meanR.toFixed(4), meanG: +meanG.toFixed(4), meanB: +meanB.toFixed(4),
        r95: +r95.toFixed(4), g95: +g95.toFixed(4), b95: +b95.toFixed(4),
        redDeficit: +redDeficit.toFixed(4), greenCast: +greenCast.toFixed(4), blueCast: +blueCast.toFixed(4),
        darkLum: +darkLum.toFixed(4), range: +range.toFixed(4), haze: haze
      }
    };
  }

  function analyzeCurrentFrame() {
    try {
      if (state.mediaType === 'image' && state.imgSource) {
        return analyzeFrame(state.imgSource, state.sourceW, state.sourceH);
      }
      if (state.mediaType === 'video' && state.videoEl && state.videoEl.readyState >= 2) {
        var vsrc = state.videoEl.frameSource || state.videoEl;
        if (!vsrc) return null;
        return analyzeFrame(vsrc, state.videoEl.videoWidth || state.sourceW, state.videoEl.videoHeight || state.sourceH);
      }
    } catch (e) { console.warn('DiveColor analyze failed', e); }
    return null;
  }

  /* -------------------------------------------------- params / sliders UI */
  function pctFmt(v) { return Math.round(v * 100) + '%'; }
  function signedFmt(v) { var r = Math.round(v * 100); return (r > 0 ? '+' : '') + r; }

  var SLIDERS = [
    { key: 'strength', id: 'sl-strength', label: '전체 강도', min: 0, max: 1.5, step: 0.01, fmt: pctFmt, ends: ['0%', '150%'] },
    { key: 'redBoost', id: 'sl-redBoost', label: '붉은빛 복원', min: 0, max: 1.5, step: 0.01, fmt: pctFmt, ends: ['적게', '강하게'] },
    { key: 'tint', id: 'sl-tint', label: '초록/마젠타 밸런스', min: -1, max: 1, step: 0.01, fmt: signedFmt, ends: ['초록 쪽', '마젠타 쪽'] },
    { key: 'blueSuppress', id: 'sl-blueSuppress', label: '파란빛 조절', min: -1, max: 1, step: 0.01, fmt: signedFmt, ends: ['파란기 더하기', '파란기 줄이기'] },
    { key: 'contrast', id: 'sl-contrast', label: '대비', min: 0.5, max: 1.8, step: 0.01, fmt: function (v) { return v.toFixed(2) + '×'; } },
    { key: 'dehaze', id: 'sl-dehaze', label: '선명도 (안개 제거)', min: 0, max: 1, step: 0.01, fmt: pctFmt, ends: ['흐리게', '맑게'] },
    { key: 'saturation', id: 'sl-saturation', label: '채도', min: 0, max: 2, step: 0.01, fmt: pctFmt, ends: ['0%', '200%'] }
  ];

  function buildSliders() {
    var host = $('sliderList');
    var frag = document.createDocumentFragment();
    SLIDERS.forEach(function (cfg) {
      var row = document.createElement('div');
      row.className = 'slider-row';
      var top = document.createElement('div');
      top.className = 'slider-top';
      var lab = document.createElement('label');
      lab.className = 'slider-name';
      lab.htmlFor = cfg.id;
      lab.textContent = cfg.label;
      var out = document.createElement('output');
      out.className = 'slider-val';
      out.id = 'val-' + cfg.key;
      out.htmlFor = cfg.id;
      top.appendChild(lab);
      top.appendChild(out);
      var inp = document.createElement('input');
      inp.type = 'range';
      inp.className = 'slider';
      inp.id = cfg.id;
      inp.min = cfg.min;
      inp.max = cfg.max;
      inp.step = cfg.step;
      inp.setAttribute('data-key', cfg.key);
      inp.setAttribute('aria-label', cfg.label);
      inp.addEventListener('input', function () { onSliderInput(cfg, inp); });
      row.appendChild(top);
      row.appendChild(inp);
      if (cfg.ends) {
        var e = document.createElement('div');
        e.className = 'slider-ends';
        var a = document.createElement('span'); a.textContent = cfg.ends[0];
        var b = document.createElement('span'); b.textContent = cfg.ends[1];
        e.appendChild(a); e.appendChild(b);
        row.appendChild(e);
      }
      frag.appendChild(row);
    });
    host.appendChild(frag);
  }

  function updateSliderUI(cfg, v) {
    var inp = $(cfg.id);
    var pct = ((v - cfg.min) / (cfg.max - cfg.min)) * 100;
    inp.style.setProperty('--p', clamp(pct, 0, 100).toFixed(1) + '%');
    var out = $('val-' + cfg.key);
    if (out) out.textContent = cfg.fmt(v);
  }

  function syncSlidersFromParams() {
    SLIDERS.forEach(function (cfg) {
      var v = state.params[cfg.key];
      var inp = $(cfg.id);
      if (!inp) return;
      inp.value = v;
      updateSliderUI(cfg, v);
    });
  }

  function onSliderInput(cfg, inp) {
    if (!state.mediaType) return;
    var v = parseFloat(inp.value);
    if (isNaN(v)) return;
    state.params[cfg.key] = v;
    state.isCustom = true;
    updateSliderUI(cfg, v);
    updatePresetUI();
    updatePresetLabel();
    requestRender();
  }

  function round2(v) { return Math.round(v * 100) / 100; }

  function setParams(p) {
    // snap slider-backed values to the 0.01 step so the UI and shader stay exactly in sync
    state.params = {
      strength: clamp(round2(p.strength), 0, 1.5),
      redBoost: clamp(round2(p.redBoost), 0, 1.5),
      tint: clamp(round2(p.tint), -1, 1),
      blueSuppress: clamp(round2(p.blueSuppress), -1, 1),
      contrast: clamp(round2(p.contrast), 0.5, 1.8),
      saturation: clamp(round2(p.saturation), 0, 2),
      dehaze: clamp(round2(p.dehaze), 0, 1),
      gains: p.gains ? p.gains.slice(0, 3) : [1, 1, 1],
      haze: p.haze ? p.haze.slice(0, 3) : [0.05, 0.2, 0.3],
      mode: p.mode ? 1 : 0
    };
  }

  function applyPreset(name) {
    if (name !== 'auto' && !PRESETS[name]) return;
    if (name === 'auto') {
      var res = state.mediaType ? analyzeCurrentFrame() : null;
      if (res) { setParams(res.params); state.analysis = res.stats; }
      else { setParams(PRESETS.deep); state.analysis = null; }
      state.preset = 'auto'; state.basePreset = 'auto'; state.isCustom = false;
    } else {
      setParams(PRESETS[name]);
      state.preset = name; state.basePreset = name; state.isCustom = false;
    }
    syncSlidersFromParams();
    updatePresetUI();
    updatePresetLabel();
    requestRender();
  }

  function updatePresetUI() {
    var chips = document.querySelectorAll('#presetRow .chip');
    for (var i = 0; i < chips.length; i++) {
      var c = chips[i];
      var active = !state.isCustom && c.getAttribute('data-preset') === state.preset;
      c.classList.toggle('is-active', active);
      c.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function updatePresetLabel() {
    var el = $('presetLabel');
    if (!state.mediaType) { el.textContent = '사진·영상을 불러오면 자동 분석해요'; return; }
    if (state.isCustom) { el.textContent = '사용자 조정'; return; }
    if (state.preset === 'auto') {
      var p = state.params;
      el.textContent = '자동 보정 · R×' + p.gains[0].toFixed(2) + ' G×' + p.gains[1].toFixed(2) + ' B×' + p.gains[2].toFixed(2);
      return;
    }
    if (state.preset === 'gopro-dive') { el.textContent = '🤿 고프로 Dive · 사파이어 물빛 + 묵직한 암부·러스트'; return; }
    var pr = PRESETS[state.preset];
    el.textContent = pr ? pr.label : '';
  }

  /* --------------------------------------------------------- media loading */
  function clearMetaTimers() {
    if (state.metaFallbackTimer) { clearTimeout(state.metaFallbackTimer); state.metaFallbackTimer = 0; }
    if (state.metaDataTimer) { clearTimeout(state.metaDataTimer); state.metaDataTimer = 0; }
    if (state.metaGiveUpTimer) { clearTimeout(state.metaGiveUpTimer); state.metaGiveUpTimer = 0; }
    if (state.metaZeroTimer) { clearTimeout(state.metaZeroTimer); state.metaZeroTimer = 0; }
  }

  var wcLoadSeq = 0; // v6: cancels a still-pending WebCodecs fallback decode when new media is picked

  function disposeMedia() {
    clearMetaTimers();
    wcLoadSeq++;
    if (state.videoEl) {
      var oldV = state.videoEl;
      state.videoEl = null;
      if (typeof oldV.dispose === 'function') { try { oldV.dispose(); } catch (e0) {} }
      try { oldV.pause(); } catch (e) {}
      try { oldV.removeAttribute('src'); oldV.load(); } catch (e2) {}
      try { if (oldV.parentNode) oldV.parentNode.removeChild(oldV); } catch (e3) {}
    }
    state.videoEngine = null;
    state.videoWarming = false;
    state.videoPlayRequested = false;
    if (state.videoURL) { try { URL.revokeObjectURL(state.videoURL); } catch (e3) {} state.videoURL = null; }
    if (state.imgURL) { try { URL.revokeObjectURL(state.imgURL); } catch (e4) {} state.imgURL = null; }
    if (state.imgSource && typeof ImageBitmap !== 'undefined' && state.imgSource instanceof ImageBitmap) {
      try { state.imgSource.close(); } catch (e5) {}
    }
    if (audioGraph.ctx) {
      try { audioGraph.src.disconnect(); } catch (e6) {}
      try { audioGraph.ctx.close(); } catch (e7) {}
      audioGraph = { ctx: null, src: null, dest: null };
    }
    if (state.exportResult && state.exportResult.blob) {
      state.exportResult = null;
    }
    state.imgSource = null;
    state.textureSource = null;
    state.mediaType = null;
    state.lastVideoTime = -1;
    state.needsRedraw = false;
  }

  function computePreviewSize(sw, sh) {
    var MAX = 1280;
    var sc = Math.min(1, MAX / Math.max(sw, sh, 1));
    return { w: Math.max(2, Math.round(sw * sc)), h: Math.max(2, Math.round(sh * sc)) };
  }

  function showMediaUI(has) {
    $('stageEmpty').hidden = has;
    $('canvasWrap').hidden = !has;
    $('compareBar').hidden = !has;
    $('videoBar').hidden = !(has && state.mediaType === 'video');
    updateSplitUI();
    if (has) updateWatermarkPreview();
  }

  function setPhotoSource(source, sw, sh, name) {
    disposeMedia();
    state.mediaType = 'image';
    state.mediaName = name || '';
    state.imgSource = source;
    state.sourceW = sw;
    state.sourceH = sh;
    var pv = computePreviewSize(sw, sh);
    state.previewW = pv.w; state.previewH = pv.h;
    canvas.width = pv.w; canvas.height = pv.h;
    state.textureSource = source;
    if (rendererKind === 'webgl') {
      if (Math.max(sw, sh) > maxTexSize) {
        var ts = Math.min(1, maxTexSize / Math.max(sw, sh));
        var tc = document.createElement('canvas');
        tc.width = Math.max(2, Math.round(sw * ts));
        tc.height = Math.max(2, Math.round(sh * ts));
        tc.getContext('2d').drawImage(source, 0, 0, tc.width, tc.height);
        state.textureSource = tc;
      }
      uploadTexture(state.textureSource);
    }
    state.split = 0.5;
    state.splitMode = true;
    state.holdOriginal = false;
    $('origBadge').hidden = true;
    $('btnHold').classList.remove('is-holding');
    showMediaUI(true);
    updateWatermarkPreview();
    applyPreset('auto');
    updateExportUI();
    clearMediaError();
  }

  async function decodeImageFile(file) {
    if (typeof createImageBitmap === 'function') {
      try {
        var bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
        if (bmp && bmp.width && bmp.height) return { source: bmp, w: bmp.width, h: bmp.height };
      } catch (e) { /* fall through */ }
      try {
        var bmp2 = await createImageBitmap(file);
        if (bmp2 && bmp2.width && bmp2.height) return { source: bmp2, w: bmp2.width, h: bmp2.height };
      } catch (e2) { /* fall through */ }
    }
    return await new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () { resolve({ source: img, w: img.naturalWidth, h: img.naturalHeight, url: url }); };
      img.onerror = function () { try { URL.revokeObjectURL(url); } catch (e) {} reject(new Error('이미지를 읽을 수 없어요.')); };
      img.src = url;
    });
  }

  async function loadImageFile(file) {
    try {
      setExportHint('사진을 불러오는 중…', '');
      var dec = await decodeImageFile(file);
      state.imgURL = dec.url || null;
      setPhotoSource(dec.source, dec.w, dec.h, file && file.name ? file.name : '사진');
      setExportHint('', ''); // v8: clear the '사진을 불러오는 중…' banner once the photo is on screen
    } catch (e) {
      showMediaError('사진을 불러오지 못했어요. 다른 사진으로 시도해 주세요.');
    }
  }

  // iOS Safari only decodes frames from a <video> that is attached to the document and is NOT
  // display:none / visibility:hidden. WebKit's power-saving heuristics on iOS 17/18 can also
  // suspend a <video> that sits behind the page (z-index:-1) or is nearly invisible (opacity
  // 0.001). Keep it as a tiny but genuinely on-screen, visible fixed layer: 16x16, opacity 0.02,
  // z-index 0 (never -1).
  var HIDDEN_VIDEO_CSS = 'position:fixed;top:0;left:0;width:16px;height:16px;opacity:0.02;margin:0;padding:0;border:0;pointer-events:none;z-index:0;';

  function attachHiddenVideo(v) {
    v.style.cssText = HIDDEN_VIDEO_CSS;
    v.setAttribute('aria-hidden', 'true');
    v.setAttribute('tabindex', '-1');
    (document.body || document.documentElement).appendChild(v);
  }

  function loadVideoFile(file) {
    // v6: ?wc=1 (or window.__DIVECOLOR_FORCE_WC) skips the <video> fast path and decodes with
    // the self-hosted MP4Box + WebCodecs decoder directly (tests / debugging).
    var forceWC = false;
    try { forceWC = /(?:\?|&)wc=1(?:&|$)/.test(location.search) || window.__DIVECOLOR_FORCE_WC === true; } catch (eF) {}
    if (forceWC && window.DiveColorWC && window.DiveColorWC.supported() && file && file.size > 0) {
      loadVideoFileWebCodecs(file, '');
      return;
    }
    var url;
    try { url = URL.createObjectURL(file); } catch (e) { showMediaError('영상을 열지 못했어요.'); return; }
    disposeMedia();
    showMediaUI(false);
    updateExportUI();
    setExportHint('영상을 불러오는 중…', '');
    state.videoURL = url;
    var v = document.createElement('video');
    // These must be in place BEFORE v.src: iOS Safari needs muted + playsinline to decode/play.
    v.muted = true;
    v.defaultMuted = true;
    v.setAttribute('muted', '');
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.setAttribute('disablepictureinpicture', '');
    v.preload = 'auto';
    v.controls = false;
    v.loop = false;
    attachHiddenVideo(v);
    v.src = url;
    state.videoEl = v;
    var metaDone = false;
    var warmTimer = 0;
    var fileTypeLabel = (file && (file.type || file.name)) || '알 수 없는 형식';
    var fileType = ((file && file.type) || '').toLowerCase();
    var fileName = (file && file.name) || '';
    // iPhone Photos gives video/quicktime (.MOV): WebKit's blob: media loader often stalls on it.
    var isQuickTime = fileType === 'video/quicktime' || /\.mov$/i.test(fileName);
    var fileSize = (file && file.size) || 0;
    // Source stages, in order of attempt:
    //   'initial'  → blob: URL straight from the picker File
    //   'mp4blob'  → file.arrayBuffer() → Blob forced to video/mp4 (≤150MB)
    //   'dataurl'  → FileReader data: URL with quicktime prefix rewritten to video/mp4 (≤30MB)
    var stage = 'initial';

    function clearWarmTimer() {
      if (warmTimer) { clearTimeout(warmTimer); warmTimer = 0; }
    }

    // Compact diagnostics for the final timeout so a stubborn device tells us what failed.
    function diag() {
      return 'rs=' + v.readyState + ', ns=' + v.networkState + ', ' + (fileSize ? (fileSize / 1048576).toFixed(1) : '?') + 'MB';
    }

    // Ends the '영상을 불러오는 중…' wait with a clear error and full cleanup.
    function failMeta(msg) {
      if (metaDone) return;
      metaDone = true;
      clearWarmTimer();
      clearMetaTimers();
      state.videoWarming = false;
      showMediaError(msg);
      disposeMedia();
      showMediaUI(false);
      updateExportUI();
    }

    // Swap the <video> source while keeping the same element (and its listeners).
    function swapVideoSource(newSrc, newObjectURL) {
      var oldURL = state.videoURL;
      state.videoURL = newObjectURL || null;
      state.videoWarming = true;
      try { v.src = newSrc; } catch (e) {}
      if (oldURL && oldURL !== newObjectURL) { try { URL.revokeObjectURL(oldURL); } catch (e1) {} }
      try { v.load(); } catch (e2) {}
      try {
        var wpf = v.play();
        if (wpf && wpf.catch) wpf.catch(function () {});
      } catch (e3) {}
    }

    // Fallback 1: re-read the picker File and rebuild a Blob with MIME forced to video/mp4
    // (for video/quicktime). Returns true when the fallback was started.
    function runArrayBufferFallback() {
      if (metaDone || stage !== 'initial' || state.videoEl !== v) return false;
      if (!(file && fileSize > 0 && fileSize <= 150 * 1024 * 1024 && typeof file.arrayBuffer === 'function')) return false;
      stage = 'mp4blob';
      setExportHint('영상을 변환해 불러오는 중…', '');
      try {
        file.arrayBuffer().then(function (buf) {
          if (metaDone || state.videoEl !== v || stage !== 'mp4blob') return;
          try {
            var blobType = isQuickTime ? 'video/mp4' : (fileType || 'video/mp4');
            var newBlob = new Blob([buf], { type: blobType });
            var newURL = URL.createObjectURL(newBlob);
            swapVideoSource(newURL, newURL);
          } catch (e4) { /* final timeout reports the failure */ }
        }).catch(function () { /* keep waiting for the data: URL / give-up timers */ });
      } catch (e5) {}
      return true;
    }

    // Fallback 2: FileReader data: URL (≤30MB) skips WebKit's blob: media loader entirely;
    // rewrite a data:video/quicktime; prefix to data:video/mp4;. Returns true when started.
    function runDataUrlFallback() {
      if (metaDone || stage === 'dataurl' || state.videoEl !== v) return false;
      if (!(file && fileSize > 0 && fileSize <= 30 * 1024 * 1024 && typeof FileReader !== 'undefined')) return false;
      stage = 'dataurl';
      setExportHint('영상을 변환해 불러오는 중…', '');
      try {
        var fr = new FileReader();
        fr.onload = function () {
          if (metaDone || state.videoEl !== v || stage !== 'dataurl') return;
          try {
            var dataUrl = String(fr.result || '');
            dataUrl = dataUrl.replace(/^data:video\/quicktime;/i, 'data:video/mp4;');
            if (isQuickTime && /^data:[^;,]*;/i.test(dataUrl) && !/^data:video\/mp4;/i.test(dataUrl)) dataUrl = dataUrl.replace(/^data:[^;,]*;/i, 'data:video/mp4;');
            swapVideoSource(dataUrl, null);
          } catch (e6) { /* final timeout reports the failure */ }
        };
        fr.onerror = function () { /* keep waiting for the give-up timer */ };
        fr.readAsDataURL(file);
      } catch (e7) {}
      return true;
    }

    function fallbackGiveUpMsg() {
      return '영상을 불러오지 못했어요 (' + fileTypeLabel + ', ' + diag() + '). 아이폰 사진 앱에서 영상을 살짝 잘라 저장하거나 다른 영상으로 시도해 주세요.';
    }

    // Fallback 1b (v6): hand the file to the self-hosted MP4Box + WebCodecs decoder.
    // iOS Safari's <video> can reject or stall blob: URLs for QuickTime .MOV forever.
    function runWebCodecsFallback(failMsg) {
      if (metaDone || state.videoEl !== v) return false;
      if (!window.DiveColorWC || !window.DiveColorWC.supported()) return false;
      if (!(file && fileSize > 0)) return false;
      metaDone = true;
      clearWarmTimer();
      clearMetaTimers();
      state.videoWarming = false;
      try { v.pause(); } catch (e0) {}
      try { v.removeAttribute('src'); v.load(); } catch (e1) {}
      try { if (v.parentNode) v.parentNode.removeChild(v); } catch (e2) {}
      state.videoEl = null;
      if (state.videoURL) { try { URL.revokeObjectURL(state.videoURL); } catch (e3) {} state.videoURL = null; }
      loadVideoFileWebCodecs(file, isQuickTime ? '아이폰 영상(.MOV)을 직접 디코딩해 불러오는 중…' : '영상을 직접 디코딩해 불러오는 중…', failMsg || '');
      return true;
    }

    function onMeta() {
      if (metaDone || state.videoEl !== v) return;
      // iOS can fire loadedmetadata before the dimensions are decoded (videoWidth === 0).
      // Wait for resize / loadeddata / canplay for up to 2s before calling it unplayable.
      if (!v.videoWidth || !v.videoHeight) {
        if (!state.metaZeroTimer) {
          state.metaZeroTimer = setTimeout(function () {
            state.metaZeroTimer = 0;
            if (metaDone || state.videoEl !== v) return;
            failMeta('이 영상은 브라우저에서 재생할 수 없는 형식이에요. 아이폰에서 찍은 MP4/MOV를 권장해요.');
          }, 2000);
        }
        return;
      }
      metaDone = true;
      clearWarmTimer();
      clearMetaTimers();
      state.mediaType = 'video';
      state.videoEngine = 'element';
      state.mediaName = file && file.name ? file.name : '영상';
      state.sourceW = v.videoWidth;
      state.sourceH = v.videoHeight;
      var pv = computePreviewSize(state.sourceW, state.sourceH);
      state.previewW = pv.w; state.previewH = pv.h;
      canvas.width = pv.w; canvas.height = pv.h;
      state.split = 0.5;
      state.splitMode = true;
      state.holdOriginal = false;
      state.lastVideoTime = -1;
      state.needsRedraw = true;
      showMediaUI(true);
      updateWatermarkPreview();
      updateVideoTimeUI();
      $('longNote').hidden = !(isFinite(v.duration) && v.duration > 60);
      setPlayIcon(false);

      var analysed = false;
      function startAnalysis() {
        if (state.mediaType !== 'video' || state.videoEl !== v) return;
        if (analysed || v.readyState < 2) return;
        analysed = true;
        try {
          if (rendererKind === 'webgl') updateVideoTexture(v);
          if (rendererKind === 'canvas2d') renderInternal(false);
          applyPreset('auto');
          state.needsRedraw = true;
        } catch (e) {
          applyPreset('deep');
        }
      }

      // ---- silent first-frame warm-up decode (iOS Safari) ----
      // preload="auto" alone never decodes a frame on iPhone; a muted play() does.
      function finishWarmup() {
        clearWarmTimer();
        v.removeEventListener('loadeddata', onWarmFrame);
        v.removeEventListener('canplay', onWarmFrame);
        v.removeEventListener('playing', onWarmFrame);
        v.removeEventListener('seeked', onWarmFrame);
        state.videoWarming = false;
        if (state.mediaType !== 'video' || state.videoEl !== v) return;
        var userPlaying = state.videoPlayRequested || state.exporting;
        if (!userPlaying) {
          try { if (!v.paused && !v.ended) v.pause(); } catch (e1) {}
          if (v.currentTime > 0.01) {
            try { v.currentTime = 0; } catch (e2) {}
          }
          setPlayIcon(false);
        }
        startAnalysis();
        state.needsRedraw = true;
        updateVideoTimeUI();
      }
      function onWarmFrame() {
        if (v.readyState >= 2) finishWarmup();
      }
      function beginWarmup() {
        if (v.readyState >= 2) { startAnalysis(); return; }
        state.videoWarming = true;
        v.addEventListener('loadeddata', onWarmFrame);
        v.addEventListener('canplay', onWarmFrame);
        v.addEventListener('playing', onWarmFrame);
        v.addEventListener('seeked', onWarmFrame);
        // Safety net: if play() produced no frame (blocked), a seek also makes Safari decode one.
        warmTimer = setTimeout(function () {
          if (state.mediaType !== 'video' || state.videoEl !== v) return;
          if (v.readyState >= 2) { finishWarmup(); return; }
          try { v.currentTime = Math.min(0.05, (isFinite(v.duration) ? v.duration : 1) / 2); } catch (e) {}
        }, 1200);
        try {
          var pr = v.play();
          if (pr && pr.catch) pr.catch(function () {
            // Muted autoplay was blocked: fall back to a seek, which forces a decode too.
            try { v.currentTime = Math.min(0.05, (isFinite(v.duration) ? v.duration : 1) / 2); } catch (e) {}
          });
        } catch (e) {
          try { v.currentTime = 0.01; } catch (e2) {}
        }
      }

      if (v.readyState >= 2) finishWarmup();
      else beginWarmup();
      // Fallbacks in case loadeddata was missed (cached metadata, background tab)
      v.addEventListener('loadeddata', startAnalysis);
      v.addEventListener('canplay', startAnalysis);
      v.addEventListener('seeked', startAnalysis);

      updateExportUI();
      clearMediaError();
      setExportHint('', ''); // v6: also clear the loading text mirrored on the top banner
    }

    v.addEventListener('loadedmetadata', onMeta);
    v.addEventListener('loadeddata', onMeta);
    v.addEventListener('canplay', onMeta);
    v.addEventListener('resize', onMeta);
    v.addEventListener('durationchange', onMeta);
    v.addEventListener('error', function () {
      if (metaDone || state.videoEl !== v) return;
      // v6: QuickTime .MOV → decode directly with WebCodecs first (the <video> blob: path is unreliable on iOS).
      if (isQuickTime && runWebCodecsFallback(fallbackGiveUpMsg())) return;
      // The initial blob: errored (or a fallback errored) → try the next fallback before giving up.
      if (runArrayBufferFallback()) return;
      if (runDataUrlFallback()) return;
      if (runWebCodecsFallback(fallbackGiveUpMsg())) return;
      failMeta(fallbackGiveUpMsg());
    });
    v.addEventListener('play', function () {
      if (state.videoEl !== v) return;
      // The silent warm-up play() must not flip the button to ⏸.
      if (!state.videoWarming || state.videoPlayRequested) setPlayIcon(true);
    });
    v.addEventListener('pause', function () {
      if (state.videoEl !== v) return;
      if (!state.videoWarming) setPlayIcon(false);
    });
    v.addEventListener('seeked', function () {
      if (state.videoEl !== v) return;
      state.needsRedraw = true;
      if (!state.exporting) updateVideoTimeUI();
    });
    v.addEventListener('ended', function () {
      if (state.videoEl !== v) return;
      handleVideoEnded();
    });
    v.addEventListener('timeupdate', function () {
      if (state.videoEl !== v) return;
      if (!state.exporting) updateVideoTimeUI();
    });
    // ---- v4: iOS Safari can stall a lazy Photos-picker File blob (and video/quicktime blobs) ----
    // Kick loading/decoding right away: the muted play() call (still inside the file-picker
    // gesture) nudges WebKit's media loader to actually read the blob: URL.
    state.videoWarming = true;
    try { v.load(); } catch (e) {}

    // Fallback 1 timer: video/quicktime stalls early (3s) → WebCodecs direct decode (v6),
    // or the older arrayBuffer→video/mp4 Blob retry when WebCodecs is unavailable.
    // Other video types keep 3.5s before the arrayBuffer retry.
    if (isQuickTime) {
      state.metaFallbackTimer = setTimeout(function () {
        state.metaFallbackTimer = 0;
        if (metaDone || state.videoEl !== v) return;
        if (runWebCodecsFallback(fallbackGiveUpMsg())) return;
        runArrayBufferFallback();
      }, 3000);
    } else if (file && fileSize > 0 && fileSize <= 150 * 1024 * 1024 && typeof file.arrayBuffer === 'function') {
      state.metaFallbackTimer = setTimeout(function () {
        state.metaFallbackTimer = 0;
        if (metaDone || state.videoEl !== v) return;
        runArrayBufferFallback();
      }, 3500);
    }

    // Fallback 2 timer: 6.5s — FileReader data: URL for files up to 30MB.
    if (file && fileSize > 0 && fileSize <= 30 * 1024 * 1024 && typeof FileReader !== 'undefined') {
      state.metaDataTimer = setTimeout(function () {
        state.metaDataTimer = 0;
        if (metaDone || state.videoEl !== v) return;
        runDataUrlFallback();
      }, 6500);
    }

    // 15s: never hang forever on '영상을 불러오는 중…' — try WebCodecs direct decode, then report a clear error.
    state.metaGiveUpTimer = setTimeout(function () {
      state.metaGiveUpTimer = 0;
      if (metaDone || state.videoEl !== v) return;
      if (runWebCodecsFallback(fallbackGiveUpMsg())) return;
      failMeta(fallbackGiveUpMsg());
    }, 15000);

    try {
      var wp = v.play();
      if (wp && wp.catch) wp.catch(function () {});
    } catch (e) {}
  }

  function handleVideoEnded() {
    state.videoPlayRequested = false;
    setPlayIcon(false);
    if (state.exporting && state.recorder) {
      setExportBadge('마무리 중…');
      try { if (state.recorder.state !== 'inactive') state.recorder.stop(); } catch (e) {}
    }
  }

  /* ------------------------------------------- WebCodecs direct .MOV decode
   * v6: iOS Safari's <video> cannot reliably open blob: QuickTime .MOV files.
   * When the <video> fast path stalls (3s) or errors, app.js hands the File to
   * window.DiveColorWC (vendor/mp4box.all.min.js + VideoDecoder). The returned
   * WCVideo mimics the HTMLVideoElement subset used below and draws decoded
   * frames to its own 2D canvas (frameSource). */
  function loadVideoFileWebCodecs(file, loadingText, failMsg) {
    disposeMedia();
    showMediaUI(false);
    updateExportUI();
    setExportHint(loadingText || '영상을 불러오는 중…', '');
    var name = (file && file.name) ? file.name : '영상';
    var loadId = ++wcLoadSeq;
    var WC = window.DiveColorWC;
    if (!WC || !WC.supported()) {
      showMediaError('이 브라우저에서는 아이폰 MOV 영상을 직접 디코딩할 수 없어요. iOS 16.4 이상 Safari에서 열어 주세요.');
      return;
    }
    WC.create(file, function (msg) {
      if (loadId !== wcLoadSeq || state.exporting) return;
      setExportHint(msg, '');
    }).then(function (wc) {
      if (loadId !== wcLoadSeq || state.exporting) { try { wc.dispose(); } catch (e0) {} return; }
      wc.mediaName = name;
      state.videoEl = wc;
      state.videoEngine = 'webcodecs';
      activateWebCodecsVideo(wc, name);
    }).catch(function (err) {
      if (loadId !== wcLoadSeq) return;
      if (state.videoEl && typeof state.videoEl.dispose === 'function') { try { state.videoEl.dispose(); } catch (e1) {} }
      state.videoEl = null;
      state.videoEngine = null;
      state.mediaType = null;
      state.mediaName = '';
      showMediaUI(false);
      updateExportUI();
      var msg;
      if (err && err.unsupported) {
        msg = '이 영상의 코덱(' + (err.codec || 'HEVC·H.265 등') + ')은 이 브라우저에서 직접 디코딩을 지원하지 않아요. 아이폰 사파리(iOS 16.4 이상)에서 다시 시도해 주세요.';
      } else {
        var label = (file && (file.type || file.name)) || '알 수 없는 형식';
        msg = failMsg || ('영상을 불러오지 못했어요 (' + label + '). 다른 영상으로 시도해 주세요.');
      }
      showMediaError(msg);
    });
  }

  function activateWebCodecsVideo(wc, name) {
    state.mediaType = 'video';
    state.mediaName = name || '영상';
    state.sourceW = wc.videoWidth;
    state.sourceH = wc.videoHeight;
    var pv = computePreviewSize(state.sourceW, state.sourceH);
    state.previewW = pv.w; state.previewH = pv.h;
    canvas.width = pv.w; canvas.height = pv.h;
    state.split = 0.5;
    state.splitMode = true;
    state.holdOriginal = false;
    state.lastVideoTime = -1;
    state.needsRedraw = true;
    state.videoWarming = false;
    state.videoPlayRequested = false;
    showMediaUI(true);
    updateWatermarkPreview();
    updateVideoTimeUI();
    $('longNote').hidden = !(isFinite(wc.duration) && wc.duration > 60);
    setPlayIcon(false);

    wc.addEventListener('play', function () { if (state.videoEl === wc) setPlayIcon(true); });
    wc.addEventListener('pause', function () { if (state.videoEl === wc) setPlayIcon(false); });
    wc.addEventListener('seeked', function () {
      if (state.videoEl !== wc) return;
      state.needsRedraw = true;
      if (!state.exporting) updateVideoTimeUI();
    });
    wc.addEventListener('timeupdate', function () {
      if (state.videoEl !== wc) return;
      if (!state.exporting) updateVideoTimeUI();
    });
    wc.addEventListener('ended', function () {
      if (state.videoEl !== wc) return;
      handleVideoEnded();
    });

    try {
      if (rendererKind === 'webgl') updateVideoTexture(wc);
      if (rendererKind === 'canvas2d') renderInternal(false);
      applyPreset('auto');
      state.needsRedraw = true;
    } catch (e) {
      applyPreset('deep');
    }
    updateExportUI();
    clearMediaError();
    setExportHint('', '');
    updateVideoTimeUI();
    setBanner('영상을 불러왔어요 · 아이폰 영상(.MOV)을 직접 디코딩해 보정해요', 'is-ok');
  }

  function updateVideoTexture(v) {
    if (rendererKind !== 'webgl') return;
    if (!v || v.readyState < 2) return;
    var src = v.frameSource || v;
    if (!src) return;
    try { uploadTexture(src); } catch (e) { /* transient frame error */ }
  }

  function setPlayIcon(playing) {
    var b = $('btnPlay');
    if (!b) return;
    b.textContent = playing ? '⏸' : '▶';
    b.setAttribute('aria-label', playing ? '영상 일시정지' : '영상 재생');
  }

  function updateVideoTimeUI() {
    var v = state.videoEl;
    if (!v) return;
    var dur = isFinite(v.duration) ? v.duration : 0;
    $('videoTime').textContent = fmtTime(v.currentTime) + ' / ' + fmtTime(dur);
    if (!state.seekDragging) {
      var val = dur > 0 ? clamp(v.currentTime / dur, 0, 1) * 1000 : 0;
      var seek = $('videoSeek');
      seek.value = String(Math.round(val));
      seek.style.setProperty('--p', (val / 10).toFixed(1) + '%');
    }
  }

  function onFileChosen(ev) {
    var file = ev.target.files && ev.target.files[0];
    try { ev.target.value = ''; } catch (e) {}
    if (!file || state.exporting) return;
    var type = file.type || '';
    if (type.indexOf('video/') === 0) { loadVideoFile(file); return; }
    if (type.indexOf('image/') === 0) { loadImageFile(file); return; }
    if (/\.(mp4|mov|m4v|webm|ogv|3gp|mkv)$/i.test(file.name || '')) loadVideoFile(file);
    else loadImageFile(file);
  }

  function showMediaError(msg) { setExportHint(msg, 'is-error'); }
  function clearMediaError() { if ($('exportHint').classList.contains('is-error')) setExportHint('', ''); }

  /* v6: prominent status/error banner directly under the stage action buttons,
   * so loading progress and errors are visible without scrolling to the export card. */
  var bannerTimer = 0;
  function setBanner(text, cls) {
    var el = $('topBanner');
    if (!el) return;
    if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = 0; }
    var txt = $('topBannerText');
    if (txt) txt.textContent = text || '';
    el.classList.remove('is-error', 'is-ok');
    if (cls) el.classList.add(cls);
    el.hidden = !text;
    if (!text) return;
    if (cls === 'is-error' || cls === 'is-ok') el.setAttribute('role', 'alert');
    else el.setAttribute('role', 'status');
    try {
      var r = el.getBoundingClientRect();
      if (r.top < 0 || r.bottom > (window.innerHeight || 0)) {
        if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
      }
    } catch (e) {}
    if (cls === 'is-ok') {
      bannerTimer = setTimeout(function () { bannerTimer = 0; el.hidden = true; }, 4500);
    }
  }

  function setExportHint(text, cls) {
    var el = $('exportHint');
    el.textContent = text;
    el.classList.remove('is-ok', 'is-error');
    if (cls) el.classList.add(cls);
    setBanner(text, cls);
  }

  /* -------------------------------------------------- demo sample scene */
  function rr(ctx, x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function hexToRgb(hex) {
    var h = hex.replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    var n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function mixColor(c1, c2, t) {
    var a = hexToRgb(c1), b = hexToRgb(c2);
    return 'rgb(' + Math.round(a[0] + (b[0] - a[0]) * t) + ',' + Math.round(a[1] + (b[1] - a[1]) * t) + ',' + Math.round(a[2] + (b[2] - a[2]) * t) + ')';
  }

  function drawBranchCoral(ctx, x, y, len, ang, width, depth, c1, c2) {
    var x2 = x + Math.cos(ang) * len, y2 = y + Math.sin(ang) * len;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x2, y2);
    ctx.lineWidth = Math.max(2, width);
    ctx.lineCap = 'round';
    ctx.strokeStyle = depth <= 0 ? c2 : mixColor(c1, c2, 0.15 + (3 - Math.min(depth, 3)) * 0.12);
    ctx.stroke();
    if (depth <= 0) {
      ctx.beginPath();
      ctx.arc(x2, y2, Math.max(2, width * 0.9), 0, Math.PI * 2);
      ctx.fillStyle = c2;
      ctx.fill();
      return;
    }
    var n = depth > 2 ? 2 : 3;
    for (var i = 0; i < n; i++) {
      var spread = (i - (n - 1) / 2) * 0.62 + Math.sin(x * 0.05 + depth * 1.7 + i * 2.1) * 0.14;
      drawBranchCoral(ctx, x2, y2, len * 0.74, ang + spread, width * 0.7, depth - 1, c1, c2);
    }
  }

  function drawFish(ctx, x, y, len, dir, color, accent, stripe) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(dir, 1);
    // tail
    ctx.beginPath();
    ctx.moveTo(-len * 0.44, 0);
    ctx.lineTo(-len * 0.8, -len * 0.34);
    ctx.lineTo(-len * 0.68, 0);
    ctx.lineTo(-len * 0.8, len * 0.34);
    ctx.closePath();
    ctx.fillStyle = accent;
    ctx.fill();
    // dorsal fin
    ctx.beginPath();
    ctx.moveTo(-len * 0.18, -len * 0.24);
    ctx.quadraticCurveTo(len * 0.0, -len * 0.56, len * 0.2, -len * 0.22);
    ctx.closePath();
    ctx.fillStyle = accent;
    ctx.fill();
    // body
    ctx.beginPath();
    ctx.ellipse(0, 0, len * 0.5, len * 0.29, 0, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    // stripes clipped to body
    if (stripe) {
      ctx.save();
      ctx.beginPath();
      ctx.ellipse(0, 0, len * 0.5, len * 0.29, 0, 0, Math.PI * 2);
      ctx.clip();
      ctx.fillStyle = stripe;
      ctx.fillRect(-len * 0.16, -len * 0.32, len * 0.09, len * 0.64);
      ctx.fillRect(len * 0.02, -len * 0.32, len * 0.09, len * 0.64);
      ctx.restore();
    }
    // pectoral fin
    ctx.beginPath();
    ctx.ellipse(len * 0.06, len * 0.12, len * 0.14, len * 0.07, 0.5, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();
    // eye
    ctx.beginPath();
    ctx.arc(len * 0.3, -len * 0.05, Math.max(1.5, len * 0.055), 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(len * 0.31, -len * 0.05, Math.max(1, len * 0.028), 0, Math.PI * 2);
    ctx.fillStyle = '#0b1f33';
    ctx.fill();
    ctx.restore();
  }

  function drawDiver(ctx, x, y) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-0.1);
    // fins (behind)
    ctx.save();
    ctx.translate(112, -22); ctx.rotate(-0.2);
    rr(ctx, 0, 0, 118, 20, 10); ctx.fillStyle = '#ffd60a'; ctx.fill();
    ctx.restore();
    ctx.save();
    ctx.translate(112, 6); ctx.rotate(0.16);
    rr(ctx, 0, 0, 118, 20, 10); ctx.fillStyle = '#ffcc00'; ctx.fill();
    ctx.restore();
    // tank
    rr(ctx, 4, -50, 98, 32, 16); ctx.fillStyle = '#f5c518'; ctx.fill();
    rr(ctx, 4, -50, 98, 10, 5); ctx.fillStyle = '#ffe082'; ctx.fill();
    rr(ctx, -10, -44, 20, 16, 5); ctx.fillStyle = '#cfd8dc'; ctx.fill();
    // legs / hips
    rr(ctx, 40, -16, 96, 26, 13); ctx.fillStyle = '#101b30'; ctx.fill();
    // torso
    rr(ctx, -58, -34, 112, 62, 28); ctx.fillStyle = '#131f38'; ctx.fill();
    rr(ctx, -40, -34, 10, 62, 5); ctx.fillStyle = '#f5c518'; ctx.fill();
    rr(ctx, 8, -34, 10, 62, 5); ctx.fillStyle = '#f5c518'; ctx.fill();
    // rear arm
    ctx.beginPath(); ctx.moveTo(-36, 2); ctx.quadraticCurveTo(-66, 18, -96, 12);
    ctx.strokeStyle = '#0d1729'; ctx.lineWidth = 16; ctx.lineCap = 'round'; ctx.stroke();
    // camera housing
    rr(ctx, -128, -16, 40, 34, 7); ctx.fillStyle = '#2b2d42'; ctx.fill();
    ctx.beginPath(); ctx.arc(-108, 0, 10, 0, Math.PI * 2); ctx.fillStyle = '#7dd3fc'; ctx.fill();
    ctx.beginPath(); ctx.arc(-111, -4, 3.5, 0, Math.PI * 2); ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.fill();
    // front arm
    ctx.beginPath(); ctx.moveTo(-34, -12); ctx.quadraticCurveTo(-66, -8, -92, -4);
    ctx.strokeStyle = '#131f38'; ctx.lineWidth = 16; ctx.lineCap = 'round'; ctx.stroke();
    // head
    ctx.beginPath(); ctx.arc(-72, -20, 25, 0, Math.PI * 2); ctx.fillStyle = '#f1c27d'; ctx.fill();
    // hood over the top of the head
    ctx.beginPath(); ctx.arc(-72, -20, 26, Math.PI * 1.02, Math.PI * 1.92); ctx.lineTo(-72, -20); ctx.closePath(); ctx.fillStyle = '#131f38'; ctx.fill();
    // mask
    rr(ctx, -101, -35, 46, 26, 10); ctx.fillStyle = '#0b2a45'; ctx.fill();
    rr(ctx, -101, -35, 46, 26, 10); ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 4; ctx.stroke();
    rr(ctx, -95, -30, 14, 16, 5); ctx.fillStyle = 'rgba(186,230,253,.75)'; ctx.fill();
    // snorkel
    ctx.beginPath(); ctx.moveTo(-84, -38); ctx.quadraticCurveTo(-80, -66, -64, -70);
    ctx.strokeStyle = '#ffd60a'; ctx.lineWidth = 6; ctx.lineCap = 'round'; ctx.stroke();
    // regulator hose
    ctx.beginPath(); ctx.moveTo(-60, -10); ctx.quadraticCurveTo(-34, 6, -8, -22);
    ctx.strokeStyle = '#2b2d42'; ctx.lineWidth = 6; ctx.stroke();
    ctx.restore();
  }

  function buildDemoPhoto() {
    var W = 1280, H = 960;
    var scene = document.createElement('canvas');
    scene.width = W; scene.height = H;
    var c = scene.getContext('2d');

    // water background
    var g = c.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#2fa6c9');
    g.addColorStop(0.38, '#1a86b0');
    g.addColorStop(0.72, '#0f5a86');
    g.addColorStop(1, '#0a3b60');
    c.fillStyle = g;
    c.fillRect(0, 0, W, H);

    // sun rays
    c.save();
    for (var i = 0; i < 7; i++) {
      var ang = -0.62 + i * 0.21;
      var spread = 0.05 + (i % 3) * 0.015;
      var x1 = W * 0.5 + Math.tan(ang - spread) * H * 1.1;
      var x2 = W * 0.5 + Math.tan(ang + spread) * H * 1.1;
      var rg = c.createLinearGradient(W * 0.5, 0, (x1 + x2) / 2, H * 0.9);
      rg.addColorStop(0, 'rgba(255,255,255,0.34)');
      rg.addColorStop(1, 'rgba(255,255,255,0)');
      c.fillStyle = rg;
      c.beginPath();
      c.moveTo(W * 0.5 - 30, -20);
      c.lineTo(x1, H * 0.92);
      c.lineTo(x2, H * 0.92);
      c.lineTo(W * 0.5 + 30, -20);
      c.closePath();
      c.fill();
    }
    c.restore();

    // surface shimmer
    c.save();
    c.strokeStyle = 'rgba(255,255,255,0.28)';
    c.lineWidth = 5;
    for (var s = 0; s < 5; s++) {
      c.beginPath();
      var yy = 26 + s * 14;
      for (var sx = 0; sx <= W; sx += 40) {
        var wy = yy + Math.sin(sx * 0.015 + s * 1.3) * 7;
        if (sx === 0) c.moveTo(sx, wy); else c.lineTo(sx, wy);
      }
      c.stroke();
    }
    c.restore();

    // distant reef silhouettes
    c.fillStyle = 'rgba(10, 58, 92, 0.85)';
    c.beginPath();
    c.moveTo(0, 640);
    c.bezierCurveTo(140, 560, 260, 600, 380, 590);
    c.bezierCurveTo(520, 575, 610, 520, 720, 560);
    c.bezierCurveTo(840, 600, 990, 545, 1130, 585);
    c.bezierCurveTo(1210, 605, 1250, 610, 1280, 600);
    c.lineTo(1280, 780); c.lineTo(0, 780); c.closePath();
    c.fill();

    // sandy seafloor
    var sand = c.createLinearGradient(0, 700, 0, H);
    sand.addColorStop(0, '#e6c98a');
    sand.addColorStop(1, '#c39a5c');
    c.fillStyle = sand;
    c.beginPath();
    c.moveTo(0, 780);
    c.bezierCurveTo(220, 745, 430, 790, 640, 768);
    c.bezierCurveTo(860, 745, 1080, 792, 1280, 760);
    c.lineTo(1280, H); c.lineTo(0, H); c.closePath();
    c.fill();
    // sand ripples
    c.save();
    c.strokeStyle = 'rgba(160, 120, 70, 0.45)';
    c.lineWidth = 4;
    for (var r = 0; r < 5; r++) {
      c.beginPath();
      var ry = 812 + r * 30;
      for (var rx = 0; rx <= W; rx += 30) {
        var ryy = ry + Math.sin(rx * 0.012 + r * 1.1) * 9;
        if (rx === 0) c.moveTo(rx, ryy); else c.lineTo(rx, ryy);
      }
      c.stroke();
    }
    c.restore();

    // far rocks
    c.fillStyle = '#1b4e6b';
    c.beginPath(); c.ellipse(120, 770, 150, 78, -0.08, Math.PI, Math.PI * 2); c.fill();
    c.beginPath(); c.ellipse(1180, 775, 170, 88, 0.06, Math.PI, Math.PI * 2); c.fill();
    c.fillStyle = '#2a6484';
    c.beginPath(); c.ellipse(560, 790, 120, 48, 0, Math.PI, Math.PI * 2); c.fill();

    // ---------- corals ----------
    // orange branching coral (left)
    drawBranchCoral(c, 250, 790, 86, -Math.PI / 2 - 0.08, 20, 3, '#e8552f', '#ffb703');
    drawBranchCoral(c, 380, 800, 66, -Math.PI / 2 + 0.25, 15, 3, '#f25c3a', '#ffd166');
    // red/pink branching coral (right)
    drawBranchCoral(c, 1010, 800, 88, -Math.PI / 2 + 0.05, 20, 3, '#d6335c', '#ff8fab');
    // brain coral (center-left)
    c.save();
    c.fillStyle = '#f0616d';
    c.beginPath(); c.ellipse(470, 822, 96, 58, 0, 0, Math.PI * 2); c.fill();
    c.strokeStyle = 'rgba(170, 40, 60, 0.6)';
    c.lineWidth = 5;
    for (var b = 0; b < 4; b++) {
      c.beginPath();
      c.ellipse(470, 824, 86 - b * 18, 50 - b * 10, 0, Math.PI * 0.08, Math.PI * 1.1);
      c.stroke();
    }
    c.restore();
    // yellow tube coral cluster (center-right)
    var tubes = [[700, 800, 34, 70], [738, 812, 30, 58], [664, 814, 28, 52], [770, 824, 26, 44]];
    for (var t = 0; t < tubes.length; t++) {
      var tx = tubes[t][0], ty = tubes[t][1], tw = tubes[t][2], th = tubes[t][3];
      rr(c, tx, ty - th, tw, th, tw / 2); c.fillStyle = t % 2 ? '#f7b733' : '#ffcb47'; c.fill();
      c.beginPath(); c.ellipse(tx + tw / 2, ty - th + 3, tw * 0.34, tw * 0.17, 0, 0, Math.PI * 2); c.fillStyle = '#a85d16'; c.fill();
    }
    // purple sea fan (far right)
    drawBranchCoral(c, 1200, 800, 74, -Math.PI / 2 - 0.12, 11, 3, '#7b4fc9', '#c8a2f0');
    // pink anemone (far left)
    c.save();
    c.strokeStyle = '#ff6fa3'; c.lineCap = 'round';
    for (var a = 0; a < 12; a++) {
      var aa = -Math.PI * 0.86 + a * (Math.PI * 0.72 / 11);
      var lenA = 62 + (a % 3) * 12;
      c.lineWidth = 9;
      c.beginPath();
      c.moveTo(132, 820);
      c.quadraticCurveTo(132 + Math.cos(aa) * lenA * 0.6, 820 + Math.sin(aa) * lenA * 0.8 - 14, 132 + Math.cos(aa) * lenA, 820 + Math.sin(aa) * lenA);
      c.stroke();
      c.beginPath(); c.arc(132 + Math.cos(aa) * lenA, 820 + Math.sin(aa) * lenA, 7, 0, Math.PI * 2); c.fillStyle = '#ffd1e0'; c.fill();
    }
    c.restore();
    // green seaweed
    c.save();
    c.strokeStyle = '#37b26c'; c.lineWidth = 12; c.lineCap = 'round';
    for (var sw = 0; sw < 4; sw++) {
      var bx = 600 + sw * 18;
      c.beginPath(); c.moveTo(bx, 800); c.quadraticCurveTo(bx - 26 + sw * 14, 730, bx + 6 - sw * 10, 670 + (sw % 2) * 24); c.stroke();
    }
    c.restore();

    // ---------- fish ----------
    drawFish(c, 330, 430, 126, 1, '#ffd166', '#ff9f1c', '#1d2a3a');
    drawFish(c, 520, 520, 92, 1, '#ff8c42', '#ffd166', null);
    drawFish(c, 610, 360, 76, 1, '#ef476f', '#ffd166', null);
    drawFish(c, 1060, 470, 110, -1, '#ffd166', '#ff7b00', '#203040');
    drawFish(c, 1130, 615, 82, -1, '#ff5d8f', '#ffd166', null);

    // ---------- diver ----------
    drawDiver(c, 830, 400);
    // bubbles from the diver rising
    c.save();
    var bubs = [[790, 330, 10], [770, 292, 14], [800, 250, 9], [760, 212, 17], [792, 168, 12], [752, 118, 8], [780, 84, 15]];
    for (var bi = 0; bi < bubs.length; bi++) {
      var bx2 = bubs[bi][0], by2 = bubs[bi][1], br = bubs[bi][2];
      c.beginPath(); c.arc(bx2, by2, br, 0, Math.PI * 2);
      c.fillStyle = 'rgba(255,255,255,0.20)'; c.fill();
      c.strokeStyle = 'rgba(255,255,255,0.75)'; c.lineWidth = 2.5; c.stroke();
      c.beginPath(); c.arc(bx2 - br * 0.3, by2 - br * 0.35, br * 0.22, 0, Math.PI * 2); c.fillStyle = 'rgba(255,255,255,0.9)'; c.fill();
    }
    c.restore();

    // particles / plankton
    for (var pi = 0; pi < 90; pi++) {
      var px = (Math.sin(pi * 12.9898) * 43758.5453) % 1; px = Math.abs(px);
      var py = (Math.sin(pi * 78.233) * 12543.21) % 1; py = Math.abs(py);
      c.beginPath();
      c.arc(px * W, py * H * 0.82, 1.5 + (pi % 3), 0, Math.PI * 2);
      c.fillStyle = 'rgba(255,255,255,0.16)';
      c.fill();
    }

    // ---------- apply the blue-green underwater cast ----------
    var out = document.createElement('canvas');
    out.width = W; out.height = H;
    var o = out.getContext('2d', { willReadFrequently: true });
    o.drawImage(scene, 0, 0);
    var img = o.getImageData(0, 0, W, H);
    var d = img.data;
    for (var yy = 0; yy < H; yy++) {
      var depth = yy / (H - 1);
      var rK = 0.40 - 0.14 * depth;
      var gK = 0.76 - 0.12 * depth;
      var bK = 0.88 - 0.04 * depth;
      var rAdd = 4;
      var gAdd = 12 + 14 * depth;
      var bAdd = 30 + 30 * depth;
      for (var xx = 0; xx < W; xx++) {
        var idx = (yy * W + xx) * 4;
        d[idx] = clamp(d[idx] * rK + rAdd, 0, 255);
        d[idx + 1] = clamp(d[idx + 1] * gK + gAdd, 0, 255);
        d[idx + 2] = clamp(d[idx + 2] * bK + bAdd, 0, 255);
      }
    }
    o.putImageData(img, 0, 0);
    return out;
  }

  function loadSample() {
    if (state.exporting) return;
    try {
      var sample = buildDemoPhoto();
      setPhotoSource(sample, sample.width, sample.height, '샘플 사진');
    } catch (e) {
      showMediaError('샘플 사진을 만들지 못했어요. 기기의 WebGL을 확인해 주세요.');
    }
  }

  /* ---------------------------------------------------------- watermark */
  function wmDisplayText() {
    var t = (state.watermarkText || '').trim();
    return t || 'SCUBA HOLIC';
  }

  function drawMaskGlyph(ctx, x, y, s, stroke, accent) {
    var u = s / 30;
    ctx.save();
    ctx.translate(x, y);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    rr(ctx, 3 * u, 3 * u, 24 * u, 15 * u, 7 * u);
    ctx.lineWidth = Math.max(1.5, 2.3 * u);
    ctx.strokeStyle = stroke;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(10.3 * u, 10.5 * u, 3.1 * u, 0, Math.PI * 2);
    ctx.lineWidth = Math.max(1.2, 2.0 * u);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(19.7 * u, 10.5 * u, 3.1 * u, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(5.5 * u, 23.6 * u);
    ctx.bezierCurveTo(7.1 * u, 25 * u, 8.7 * u, 25 * u, 10.3 * u, 23.6 * u);
    ctx.bezierCurveTo(11.9 * u, 22.2 * u, 13.5 * u, 22.2 * u, 15.1 * u, 23.6 * u);
    ctx.bezierCurveTo(16.7 * u, 25 * u, 18.3 * u, 25 * u, 19.9 * u, 23.6 * u);
    ctx.bezierCurveTo(21.5 * u, 22.2 * u, 23.1 * u, 22.2 * u, 24.5 * u, 23.3 * u);
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(1.4, 2.2 * u);
    ctx.stroke();
    ctx.restore();
  }

  function drawWatermark(ctx, W, H, text) {
    text = (text || '').trim() || 'SCUBA HOLIC';
    var fs = Math.max(14, Math.round(Math.min(W, H) * 0.042));
    var markW = fs * 1.5;
    var gap = fs * 0.36;
    var margin = Math.round(Math.min(W, H) * 0.035);
    ctx.save();
    ctx.font = '800 ' + fs + 'px -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Noto Sans KR", Arial, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    var tw = ctx.measureText(text).width;
    var totalW = markW + gap + tw;
    var x = Math.max(margin, W - margin - totalW);
    var cy = H - margin - fs * 0.56;
    var gy = cy - markW * (14 / 30);
    var white = 'rgba(255, 255, 255, 0.96)';
    var accent = 'rgba(125, 211, 252, 0.98)';
    // soft shadow pass, then crisp pass
    for (var pass = 0; pass < 2; pass++) {
      if (pass === 0) {
        ctx.shadowColor = 'rgba(2, 10, 20, 0.78)';
        ctx.shadowBlur = fs * 0.42;
        ctx.shadowOffsetY = Math.max(1, fs * 0.06);
      } else {
        ctx.shadowColor = 'transparent';
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
      }
      drawMaskGlyph(ctx, x, gy, markW, white, accent);
      ctx.fillStyle = white;
      ctx.fillText(text, x + markW + gap, cy + fs * 0.05);
    }
    ctx.restore();
  }

  function updateWatermarkPreview() {
    var el = $('wmPreview');
    if (!el) return;
    $('wmText').textContent = wmDisplayText();
    if (el.hidden) return;
    var r = canvas.getBoundingClientRect();
    var fs = clamp(Math.round((r.width || 360) * 0.034), 10, 26);
    el.style.fontSize = fs + 'px';
  }

  function setWatermark(on) {
    if (state.exporting) return;
    state.watermarkOn = !!on;
    $('wmNone').classList.toggle('is-active', !on);
    $('wmNone').setAttribute('aria-checked', String(!on));
    $('wmOn').classList.toggle('is-active', !!on);
    $('wmOn').setAttribute('aria-checked', String(!!on));
    $('wmCustom').hidden = !on;
    $('wmHint').textContent = on ? wmDisplayText() + ' 표시' : '깔끔하게 없음';
    $('wmPreview').hidden = !(on && state.mediaType);
    updateWatermarkPreview();
  }

  function buildWatermarkLayer(w, h, text) {
    var layer = document.createElement('canvas');
    layer.width = w; layer.height = h;
    drawWatermark(layer.getContext('2d'), w, h, text);
    return layer;
  }

  /* ------------------------------------------------------ compare / split */
  function updateSplitUI() {
    var h = $('splitHandle');
    h.style.left = (state.split * 100) + '%';
    h.setAttribute('aria-valuenow', String(Math.round(state.split * 100)));
    var has = !!state.mediaType;
    stage.classList.toggle('mode-split', state.splitMode && has);
    stage.classList.toggle('mode-result', !state.splitMode && has);
    stage.classList.toggle('is-original', state.holdOriginal);
    $('splitHandle').hidden = !(state.splitMode && has);
    $('btnSplit').classList.toggle('is-active', state.splitMode);
    $('btnResult').classList.toggle('is-active', !state.splitMode);
    $('btnSplit').setAttribute('aria-pressed', state.splitMode ? 'true' : 'false');
    $('btnResult').setAttribute('aria-pressed', state.splitMode ? 'false' : 'true');
  }

  var drag = { active: false, pointerId: null };

  function splitFromClientX(clientX) {
    var rect = canvas.getBoundingClientRect();
    if (!rect.width) return state.split;
    return clamp((clientX - rect.left) / rect.width, 0.02, 0.98);
  }

  function setHold(on) {
    on = !!on;
    if (state.holdOriginal === on) return;
    state.holdOriginal = on;
    $('btnHold').classList.toggle('is-holding', on);
    $('origBadge').hidden = !on;
    stage.classList.toggle('is-original', on);
    requestRender();
  }

  /* ------------------------------------------------------- photo export */
  function setStatus(el, text, cls) {
    el.textContent = text || '';
    el.classList.remove('is-ok', 'is-error');
    if (cls) el.classList.add(cls);
  }

  function setExportBadge(text) {
    var b = $('exportBadge');
    b.textContent = text || '';
    b.hidden = !text;
  }

  function setExportBusy(on, text) {
    document.body.classList.toggle('is-exporting', !!on);
    if (on) {
      setExportBadge(text || '처리 중…');
    } else if (!state.exporting) {
      setExportBadge('');
    }
  }

  function canvasToBlob(cv, type, quality) {
    return new Promise(function (resolve) {
      if (cv.toBlob) {
        cv.toBlob(function (blob) { resolve(blob); }, type, quality);
      } else {
        try {
          var dataUrl = cv.toDataURL(type, quality);
          var bin = atob(dataUrl.split(',')[1]);
          var len = bin.length;
          var arr = new Uint8Array(len);
          for (var i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
          resolve(new Blob([arr], { type: type }));
        } catch (e) { resolve(null); }
      }
    });
  }

  function triggerDownload(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { try { a.remove(); } catch (e) {} }, 1000);
    setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e2) {} }, 60000);
  }

  function shareSupported() {
    return typeof navigator.share === 'function' && typeof navigator.canShare === 'function';
  }

  function updateShareButton(btn) {
    if (!btn) return;
    btn.hidden = !shareSupported();
  }

  async function shareBlob(blob, filename, title) {
    var file;
    try { file = new File([blob], filename, { type: blob.type || 'application/octet-stream' }); }
    catch (e) { return 'unsupported'; }
    if (!shareSupported()) return 'unsupported';
    var can = false;
    try { can = navigator.canShare({ files: [file] }); } catch (e2) { can = false; }
    if (!can) return 'unsupported';
    try { await navigator.share({ files: [file], title: title || filename }); return 'shared'; }
    catch (err) {
      if (err && err.name === 'AbortError') return 'cancelled';
      throw err;
    }
  }

  async function composePhotoBlob() {
    if (state.mediaType !== 'image' || !state.imgSource) return null;
    var src = state.imgSource;
    var maxDim = Math.min(4096, rendererKind === 'webgl' ? maxTexSize : 4096);
    var sc = Math.min(1, maxDim / Math.max(state.sourceW, state.sourceH, 1));
    var ew = Math.max(1, Math.round(state.sourceW * sc));
    var eh = Math.max(1, Math.round(state.sourceH * sc));
    var out = document.createElement('canvas');
    out.width = ew; out.height = eh;
    var octx = out.getContext('2d');
    var prevW = state.previewW, prevH = state.previewH;

    canvas.width = ew; canvas.height = eh;
    if (rendererKind === 'webgl') {
      var texSrc = state.textureSource;
      if (Math.max(state.sourceW, state.sourceH) > maxTexSize) {
        var rs = document.createElement('canvas');
        rs.width = ew; rs.height = eh;
        rs.getContext('2d').drawImage(src, 0, 0, ew, eh);
        texSrc = rs;
      }
      uploadTexture(texSrc);
      drawGL({ split: 0, showOriginal: 0 });
      octx.drawImage(canvas, 0, 0);
      canvas.width = prevW; canvas.height = prevH;
      uploadTexture(state.textureSource);
      renderInternal(false);
    } else {
      drawCPU({ split: 0, showOriginal: 0 });
      octx.drawImage(canvas, 0, 0);
      canvas.width = prevW; canvas.height = prevH;
      renderInternal(false);
    }
    if (state.watermarkOn) drawWatermark(octx, ew, eh, state.watermarkText);
    var blob = await canvasToBlob(out, 'image/jpeg', 0.92);
    return { blob: blob, w: ew, h: eh };
  }

  async function doPhotoExport(action) {
    if (state.mediaType !== 'image' || state.exporting) return;
    state.exporting = true;
    setExportBusy(true, '사진 보정 중…');
    setStatus($('photoStatus'), '');
    await nextFrame();
    try {
      var res = await composePhotoBlob();
      if (!res || !res.blob) throw new Error('사진을 만들지 못했어요');
      var filename = 'divecolor_' + nowStamp() + '.jpg';
      if (action === 'share') {
        var shared = await shareBlob(res.blob, filename, 'DiveColor 보정 사진');
        if (shared === 'unsupported') {
          setStatus($('photoStatus'), '이 브라우저는 공유 API를 지원하지 않아요. "고화질 사진 저장"을 눌러 주세요.', 'is-error');
        } else if (shared === 'cancelled') {
          setStatus($('photoStatus'), '공유를 취소했어요.', '');
        } else {
          setStatus($('photoStatus'), '사진첩에 저장하거나 공유할 수 있어요 · ' + res.w + '×' + res.h + ' JPG', 'is-ok');
        }
      } else {
        triggerDownload(res.blob, filename);
        setStatus($('photoStatus'), '고화질 사진을 저장했어요 · ' + res.w + '×' + res.h + ' JPG (' + fmtBytes(res.blob.size) + ')', 'is-ok');
      }
    } catch (e) {
      setStatus($('photoStatus'), '사진을 내보내지 못했어요: ' + (e && e.message ? e.message : e), 'is-error');
    } finally {
      state.exporting = false;
      setExportBusy(false);
    }
  }

  /* ------------------------------------------------------- video export */
  function isSafariLike() {
    var ua = navigator.userAgent || '';
    var iOS = /iP(hone|ad|od)/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (iOS || /Safari\//.test(ua)) return !/Chrome|Chromium|CriOS|FxiOS|Android|OPR|Edg\//.test(ua);
    return false;
  }

  function recorderCandidates(hasAudio) {
    if (typeof MediaRecorder === 'undefined') return [];
    var mp4 = hasAudio ? [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=avc1.4D401F,mp4a.40.2',
      'video/mp4;codecs=avc1,mp4a.40.2',
      'video/mp4'
    ] : [
      'video/mp4;codecs=avc1.42E01E',
      'video/mp4;codecs=avc1.4D401F',
      'video/mp4;codecs=avc1',
      'video/mp4'
    ];
    var webm = hasAudio
      ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
      : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    var order = isSafariLike() ? mp4.concat(webm) : webm.concat(mp4);
    var out = [];
    for (var i = 0; i < order.length; i++) {
      try { if (MediaRecorder.isTypeSupported(order[i])) out.push(order[i]); } catch (e) {}
    }
    return out;
  }

  function createRecorder(stream, bitrate) {
    var hasAudio = false;
    try { hasAudio = stream.getAudioTracks().length > 0; } catch (e0) {}
    var list = recorderCandidates(hasAudio);
    for (var i = 0; i < list.length; i++) {
      try {
        var opts = { mimeType: list[i], videoBitsPerSecond: bitrate };
        if (hasAudio) opts.audioBitsPerSecond = 128000;
        return { rec: new MediaRecorder(stream, opts), mime: list[i] };
      } catch (e1) {
        try { return { rec: new MediaRecorder(stream, { mimeType: list[i] }), mime: list[i] }; } catch (e2) {}
      }
    }
    try { return { rec: new MediaRecorder(stream), mime: '' }; } catch (e3) { return null; }
  }

  function seekVideo(v, t) {
    return new Promise(function (resolve) {
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        v.removeEventListener('seeked', finish);
        resolve();
      }
      v.addEventListener('seeked', finish);
      try { v.currentTime = t; } catch (e) { finish(); }
      setTimeout(finish, 1500);
    });
  }

  async function attachAudioToStream(v, stream) {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    try {
      if (!audioGraph.ctx) {
        audioGraph.ctx = new AC();
        audioGraph.src = audioGraph.ctx.createMediaElementSource(v);
        audioGraph.dest = audioGraph.ctx.createMediaStreamDestination();
        audioGraph.src.connect(audioGraph.dest);
        audioGraph.src.connect(audioGraph.ctx.destination);
      }
      if (audioGraph.ctx.state === 'suspended') {
        // Do not await: on iOS a resume() outside a direct gesture can stay pending forever.
        try {
          var rp = audioGraph.ctx.resume();
          if (rp && rp.catch) rp.catch(function () {});
        } catch (e) {}
      }
      var tracks = audioGraph.dest.stream.getAudioTracks();
      if (tracks && tracks.length) {
        stream.addTrack(tracks[0]);
        return true;
      }
    } catch (err) {
      console.warn('DiveColor: audio attach failed', err);
    }
    return false;
  }

  function setProgress(pct, dur, label, cur) {
    pct = clamp(pct, 0, 100);
    $('progressFill').style.width = pct.toFixed(1) + '%';
    $('progressTrack').setAttribute('aria-valuenow', String(Math.round(pct)));
    var txt;
    if (label) txt = label + ' ' + Math.round(pct) + '%';
    else txt = '내보내는 중… ' + Math.round(pct) + '%' + (dur ? ' · ' + fmtTime(cur || 0) + ' / ' + fmtTime(dur) : '');
    $('progressText').textContent = txt;
  }

  function updateExportProgress() {
    var v = state.videoEl;
    if (!v) return;
    var dur = v.duration || 0;
    var t = Math.min(v.currentTime || 0, dur || 0);
    var pct = dur > 0 ? clamp((t / dur) * 100, 0, 100) : 0;
    if (v.ended) pct = 100;
    setProgress(pct, dur, null, t);
  }

  function composeExportFrame() {
    var cctx = state.composeCtx;
    if (!cctx) return;
    try { cctx.drawImage(canvas, 0, 0); } catch (e) { return; }
    if (state.wmLayer) { try { cctx.drawImage(state.wmLayer, 0, 0); } catch (e2) {} }
  }

  function cleanupAfterVideoExport() {
    var v = state.videoEl;
    if (v) {
      try { v.pause(); } catch (e) {}
      try { v.muted = false; } catch (e2) {}
      try { v.currentTime = 0; } catch (e3) {}
    }
    if (state.exportStream) {
      try {
        var vts = state.exportStream.getVideoTracks();
        for (var i = 0; i < vts.length; i++) { try { vts[i].stop(); } catch (e4) {} }
      } catch (e5) {}
      state.exportStream = null;
    }
    state.recorder = null;
    state.composeCanvas = null;
    state.composeCtx = null;
    state.wmLayer = null;
    state.chunks = [];
    state.exportMode = '';
    state.exportEncoder = null;
    state.exporting = false;
    state.exportCancelled = false;
    state.exportError = '';
    state.videoPlayRequested = false;
    $('progressPanel').hidden = true;
    document.body.classList.remove('is-exporting');
    setExportBadge('');
    if (state.mediaType === 'video') {
      canvas.width = state.previewW;
      canvas.height = state.previewH;
      state.lastVideoTime = -1;
      state.needsRedraw = true;
      updateVideoTimeUI();
    }
  }

  function onRecorderStopped() {
    var mime = state.recMime || (state.recorder && state.recorder.mimeType) || '';
    var chunksLocal = state.chunks || [];
    var cancelled = state.exportCancelled;
    var err = state.exportError;
    var duration = 0;
    try { duration = state.videoEl && isFinite(state.videoEl.duration) ? state.videoEl.duration : 0; } catch (e) { duration = 0; }
    var ew = state.exportW, eh = state.exportH;
    cleanupAfterVideoExport();
    if (cancelled) { setStatus($('videoStatus'), '내보내기를 취소했어요.', ''); return; }
    if (err) { setStatus($('videoStatus'), '영상 내보내기에 실패했어요: ' + err, 'is-error'); setBanner('영상 내보내기에 실패했어요: ' + err, 'is-error'); return; }
    var blobType = mime.split(';')[0] || 'video/webm';
    var blob = new Blob(chunksLocal, { type: blobType });
    if (!blob.size) {
      setStatus($('videoStatus'), '내보낸 영상이 비어 있어요. 다시 시도해 주세요.', 'is-error');
      return;
    }
    var ext = /mp4/i.test(mime) ? 'mp4' : 'webm';
    var filename = 'divecolor_' + nowStamp() + '.' + ext;
    state.exportResult = { blob: blob, filename: filename, mime: mime, size: blob.size, duration: duration, width: ew, height: eh };
    $('videoResult').hidden = false;
    updateShareButton($('btnVideoShare'));
    setStatus($('videoStatus'), '영상 내보내기 완료! ' + ext.toUpperCase() + ' · ' + fmtBytes(blob.size) + ' · ' + fmtTime(duration) + ' · ' + ew + '×' + eh + ' — 아래에서 저장하거나 공유하세요.', 'is-ok');
    $('videoResult').scrollIntoView({ block: 'nearest' });
  }

  function failVideoExport(msg) {
    state.exportError = msg || '알 수 없는 오류';
    var rec = state.recorder;
    if (rec && rec.state !== 'inactive') {
      try { rec.stop(); } catch (e) {}
    } else {
      state.recorder = null;
      cleanupAfterVideoExport();
      setStatus($('videoStatus'), state.exportError, 'is-error');
      setBanner(state.exportError, 'is-error');
    }
  }

  function cancelVideoExport() {
    if (!state.exporting) return;
    state.exportCancelled = true;
    var v = state.videoEl;
    if (state.exportMode === 'encoder') {
      // v7 offline encoder: the export loop stops at the next frame boundary,
      // closes VideoEncoder and resets the UI itself.
      if (v) { try { v.pause(); } catch (eE) {} }
      return;
    }
    if (v) { try { v.pause(); } catch (e) {} }
    var rec = state.recorder;
    if (rec && rec.state !== 'inactive') {
      try { rec.stop(); } catch (e2) {}
    } else {
      cleanupAfterVideoExport();
      setStatus($('videoStatus'), '내보내기를 취소했어요.', '');
    }
  }

  /* ------------------------------------------- v7 offline encoder export
   * Frame-by-frame WebCodecs VideoEncoder + self-hosted mp4-muxer:
   *  - WebCodecs .MOV engine: WCVideo.iterateFrames() decodes every sample in
   *    presentation order with its own VideoDecoder;
   *  - <video> engine: seek currentTime at 30 fps steps and await 'seeked'.
   * Each frame is color-corrected on the export canvas, wrapped in a VideoFrame
   * and encoded one at a time (never real-time captureStream), so nothing is
   * dropped or stuttered on iPhone. Output is a clean H.264 .mp4 with fastStart.
   * MediaRecorder remains the fallback only when VideoEncoder/mp4-muxer is
   * unavailable or no H.264 config is supported. */
  var ENCODER_CODECS = ['avc1.4d002a', 'avc1.42001f', 'avc1.42E01E', 'avc1.640028'];
  var EXPORT_FPS = 30;

  function encoderExportSupported() {
    return typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined' &&
      typeof Mp4Muxer !== 'undefined' && !!Mp4Muxer &&
      typeof Mp4Muxer.Muxer === 'function' && typeof Mp4Muxer.ArrayBufferTarget === 'function';
  }

  async function pickEncoderConfig(width, height) {
    if (!encoderExportSupported()) return null;
    var bitrate = Math.round(clamp(width * height * EXPORT_FPS * 0.09, 2500000, 14000000));
    var hws = ['prefer-hardware', 'no-preference'];
    for (var h = 0; h < hws.length; h++) {
      for (var i = 0; i < ENCODER_CODECS.length; i++) {
        var cfg = {
          codec: ENCODER_CODECS[i],
          width: width,
          height: height,
          bitrate: bitrate,
          framerate: EXPORT_FPS,
          hardwareAcceleration: hws[h],
          avc: { format: 'avc' }
        };
        try {
          var res = await VideoEncoder.isConfigSupported(cfg);
          if (res && res.supported) return cfg;
        } catch (e) { /* try the next codec / acceleration mode */ }
      }
    }
    return null;
  }

  function yieldUI() {
    return new Promise(function (resolve) {
      var done = false;
      function fin() { if (done) return; done = true; resolve(); }
      try { requestAnimationFrame(fin); } catch (e) { fin(); }
      setTimeout(fin, 80);
    });
  }

  function seekElementFrame(v, t) {
    return new Promise(function (resolve) {
      if (Math.abs((v.currentTime || 0) - t) < 1e-4 && v.readyState >= 2) { resolve(); return; }
      var done = false;
      function finish() {
        if (done) return;
        done = true;
        v.removeEventListener('seeked', finish);
        resolve();
      }
      v.addEventListener('seeked', finish);
      try { v.currentTime = t; } catch (e) { finish(); return; }
      setTimeout(finish, 1200);
    });
  }

  /* Returns true when the offline encoder handled the export (success, cancel or
   * error). Returns false only when no H.264 encoder config is available so the
   * caller can fall back to MediaRecorder. */
  async function exportVideoWithEncoder(v) {
    if (!encoderExportSupported()) return false;
    var ew = state.exportW, eh = state.exportH;
    state.exportMode = 'encoder';
    var cfg = await pickEncoderConfig(ew, eh);
    if (!cfg) { state.exportMode = ''; return false; }
    if (state.exportCancelled) {
      state.exportMode = '';
      cleanupAfterVideoExport();
      setStatus($('videoStatus'), '내보내기를 취소했어요.', '');
      return true;
    }

    setExportBadge('영상 내보내는 중…');
    canvas.width = ew; canvas.height = eh;
    var comp = document.createElement('canvas');
    comp.width = ew; comp.height = eh;
    var cctx = comp.getContext('2d');
    state.composeCanvas = comp;
    state.composeCtx = cctx;
    state.wmLayer = state.watermarkOn ? buildWatermarkLayer(ew, eh, state.watermarkText) : null;

    var muxer = null;
    var encoder = null;
    var encErr = null;
    try {
      muxer = new Mp4Muxer.Muxer({
        target: new Mp4Muxer.ArrayBufferTarget(),
        video: { codec: 'avc', width: ew, height: eh },
        fastStart: 'in-memory'
      });
      encoder = new VideoEncoder({
        output: function (chunk, meta) {
          try { muxer.addVideoChunk(chunk, meta); }
          catch (eOut) { encErr = encErr || eOut; }
        },
        error: function (eEnc) { encErr = encErr || eEnc || new Error('VideoEncoder error'); }
      });
      encoder.configure(cfg);
    } catch (eMake) {
      try { if (encoder && encoder.state !== 'closed') encoder.close(); } catch (eClose0) {}
      // Let the legacy MediaRecorder path try instead.
      state.composeCanvas = null;
      state.composeCtx = null;
      state.wmLayer = null;
      state.exportMode = '';
      state.exportEncoder = null;
      canvas.width = state.previewW;
      canvas.height = state.previewH;
      return false;
    }
    state.exportEncoder = encoder;
    state.exportInfo = {
      engine: state.videoEngine || (v.isWebCodecs ? 'webcodecs' : 'element'),
      mode: 'encoder', codec: cfg.codec, hardwareAcceleration: cfg.hardwareAcceleration,
      width: ew, height: eh, frames: 0
    };

    var duration = isFinite(v.duration) ? v.duration : 0;
    function shouldStop() { return state.exportCancelled || !!encErr || state.videoEl !== v; }

    async function encodeFrame(tsUs, durUs, index, totalFrames) {
      if (shouldStop()) return;
      if (rendererKind === 'webgl') updateVideoTexture(v);
      renderInternal(true);
      composeExportFrame();
      var vf = new VideoFrame(comp, { timestamp: tsUs, duration: durUs });
      try {
        encoder.encode(vf, { keyFrame: index % EXPORT_FPS === 0 });
      } finally {
        try { vf.close(); } catch (eCl) {}
      }
      // Backpressure: never let the encoder queue grow large on mobile.
      while (encoder.encodeQueueSize > 4 && !shouldStop()) {
        await new Promise(function (r) { setTimeout(r, 4); });
      }
      setProgress(((index + 1) / totalFrames) * 100, duration, null, Math.min((index + 1) / EXPORT_FPS, duration));
      await yieldUI();
    }

    try {
      if (v.isWebCodecs && typeof v.iterateFrames === 'function') {
        var iterRes = await v.iterateFrames(async function (src, tsUs, durUs, index, totalFrames) {
          await encodeFrame(tsUs, durUs, index, totalFrames);
        }, shouldStop);
        state.exportInfo.frames = iterRes.frames;
        state.exportInfo.total = iterRes.total;
      } else {
        var total = Math.max(1, Math.round((v.duration || 0) * EXPORT_FPS));
        state.exportInfo.frames = total;
        state.exportInfo.total = total;
        var lastT = Math.max(0, (v.duration || 0) - 0.001);
        for (var i = 0; i < total; i++) {
          if (shouldStop()) break;
          var t = Math.min(i / EXPORT_FPS, lastT);
          await seekElementFrame(v, t);
          if (shouldStop()) break;
          var tsUs = Math.round(i * 1000000 / EXPORT_FPS);
          var durUs = Math.round((i + 1) * 1000000 / EXPORT_FPS) - tsUs;
          await encodeFrame(tsUs, durUs, i, total);
        }
      }
    } catch (eIter) {
      if (!state.exportCancelled && state.videoEl === v) encErr = encErr || eIter;
    }

    if (state.exportCancelled) {
      try { if (encoder.state !== 'closed') encoder.close(); } catch (eC1) {}
      state.exportEncoder = null;
      state.exportError = '';
      cleanupAfterVideoExport();
      setStatus($('videoStatus'), '내보내기를 취소했어요.', '');
      return true;
    }
    if (encErr) {
      try { if (encoder.state !== 'closed') encoder.close(); } catch (eC2) {}
      state.exportEncoder = null;
      var emsg = '영상 내보내기에 실패했어요: ' + (encErr && encErr.message ? encErr.message : encErr);
      cleanupAfterVideoExport();
      setStatus($('videoStatus'), emsg, 'is-error');
      setBanner(emsg, 'is-error');
      return true;
    }

    setExportBadge('영상 마무리 중…');
    setProgress(100, duration, '마무리 중…');
    var muxErr = null;
    try {
      await encoder.flush();
      if (encoder.state !== 'closed') encoder.close();
      muxer.finalize();
    } catch (eFin) {
      muxErr = eFin;
      try { if (encoder.state !== 'closed') encoder.close(); } catch (eC3) {}
    }
    state.exportEncoder = null;
    if (muxErr) {
      var fmsg = '영상 파일을 마무리하지 못했어요: ' + (muxErr && muxErr.message ? muxErr.message : muxErr);
      cleanupAfterVideoExport();
      setStatus($('videoStatus'), fmsg, 'is-error');
      setBanner(fmsg, 'is-error');
      return true;
    }

    var outBuf = muxer.target.buffer;
    var blob = new Blob([outBuf], { type: 'video/mp4' });
    var info = state.exportInfo;
    cleanupAfterVideoExport();
    if (!blob.size) {
      setStatus($('videoStatus'), '내보낸 영상이 비어 있어요. 다시 시도해 주세요.', 'is-error');
      return true;
    }
    var filename = 'divecolor_' + nowStamp() + '.mp4';
    state.exportResult = {
      blob: blob, filename: filename, mime: 'video/mp4', size: blob.size,
      duration: duration, width: info.width, height: info.height,
      codec: info.codec, frames: info.frames, mode: 'encoder'
    };
    $('videoResult').hidden = false;
    updateShareButton($('btnVideoShare'));
    setStatus($('videoStatus'), '영상 내보내기 완료! MP4 · ' + fmtBytes(blob.size) + ' · ' + fmtTime(duration) + ' · ' + info.width + '×' + info.height + ' · ' + info.frames + '프레임 — 아래에서 저장하거나 공유하세요.', 'is-ok');
    $('videoResult').scrollIntoView({ block: 'nearest' });
    return true;
  }

  async function startVideoExport() {
    if (state.mediaType !== 'video' || state.exporting) return;
    var v = state.videoEl;
    if (!v) return;

    setStatus($('videoStatus'), '');
    setBanner('', '');
    state.exportResult = null;
    $('videoResult').hidden = true;

    if (!encoderExportSupported() && (typeof MediaRecorder === 'undefined' || typeof canvas.captureStream !== 'function')) {
      setStatus($('videoStatus'), '이 브라우저에서는 영상 내보내기를 지원하지 않아요. 사진 저장은 그대로 쓸 수 있어요.', 'is-error');
      return;
    }
    if (!isFinite(v.duration) || v.duration <= 0) {
      setStatus($('videoStatus'), '영상 길이를 확인할 수 없어 내보낼 수 없어요. 영상을 다시 불러와 주세요.', 'is-error');
      return;
    }

    state.exporting = true;
    state.exportCancelled = false;
    state.exportError = '';
    state.videoPlayRequested = true;
    document.body.classList.add('is-exporting');
    setExportBadge('영상 준비 중…');
    $('progressPanel').hidden = false;
    setProgress(0, v.duration, '준비 중…');
    try { $('progressPanel').scrollIntoView({ block: 'nearest' }); } catch (e0) {}

    // export resolution (cap 1920 for mobile memory safety; H.264 needs even dimensions)
    var sc = Math.min(1, 1920 / Math.max(state.sourceW, state.sourceH, 1));
    var ew = Math.max(2, Math.round(state.sourceW * sc));
    var eh = Math.max(2, Math.round(state.sourceH * sc));
    ew -= ew % 2; eh -= eh % 2;
    if (ew < 2) ew = 2;
    if (eh < 2) eh = 2;
    state.exportW = ew; state.exportH = eh;

    try { v.pause(); } catch (e1) {}
    if (v.currentTime > 0.01) {
      await seekVideo(v, 0);
    }

    // v7: offline frame-by-frame VideoEncoder + mp4-muxer (preferred)
    if (encoderExportSupported()) {
      var encHandled = false;
      try {
        encHandled = await exportVideoWithEncoder(v);
      } catch (eEnc0) {
        if (state.exportMode === 'encoder') {
          try { if (state.exportEncoder && state.exportEncoder.state !== 'closed') state.exportEncoder.close(); } catch (eEnc1) {}
          state.exportEncoder = null;
          var emsg0 = '영상 내보내기에 실패했어요: ' + (eEnc0 && eEnc0.message ? eEnc0.message : eEnc0);
          cleanupAfterVideoExport();
          setStatus($('videoStatus'), emsg0, 'is-error');
          setBanner(emsg0, 'is-error');
          return;
        }
        encHandled = false;
      }
      if (encHandled) return;
      // No supported H.264 encoder config -> MediaRecorder fallback below.
      if (typeof MediaRecorder === 'undefined' || typeof canvas.captureStream !== 'function') {
        cleanupAfterVideoExport();
        setStatus($('videoStatus'), '이 브라우저에서는 영상 내보내기를 지원하지 않아요. 사진 저장은 그대로 쓸 수 있어요.', 'is-error');
        return;
      }
      $('progressPanel').hidden = false;
      setExportBadge('영상 준비 중…');
      setProgress(0, v.duration, '준비 중…');
    }

    canvas.width = ew; canvas.height = eh;
    var comp = document.createElement('canvas');
    comp.width = ew; comp.height = eh;
    var cctx = comp.getContext('2d');
    state.composeCanvas = comp;
    state.composeCtx = cctx;
    state.wmLayer = state.watermarkOn ? buildWatermarkLayer(ew, eh, state.watermarkText) : null;

    // first frame before the recorder starts
    if (rendererKind === 'webgl') updateVideoTexture(v);
    renderInternal(true);
    composeExportFrame();

    var stream;
    try { stream = comp.captureStream(30); } catch (e2) { stream = null; }
    if (!stream) { failVideoExport('이 브라우저에서는 영상 캡처를 지원하지 않아요.'); return; }
    state.exportStream = stream;

    var audioAttached = false;
    if (v && v.isWebCodecs) {
      // WebCodecs frames come from a VideoDecoder, not a media element: WebAudio has no element to tap.
      // (Preview and export stay silent on this fallback path.)
      audioAttached = false;
    } else {
      try { audioAttached = await attachAudioToStream(v, stream); } catch (e3) { audioAttached = false; }
    }
    state.audioAttached = audioAttached;

    var bitrate = Math.round(clamp(ew * eh * 30 * 0.09, 2500000, 14000000));
    var created = createRecorder(stream, bitrate);
    if (!created) { failVideoExport('이 브라우저에서 지원하는 영상 저장 형식이 없어요.'); return; }
    var rec = created.rec;
    state.recorder = rec;
    state.exportMode = 'recorder';
    state.exportInfo = { engine: state.videoEngine || (v.isWebCodecs ? 'webcodecs' : 'element'), mode: 'recorder', codec: created.mime || '', width: ew, height: eh, frames: 0 };
    state.recMime = created.mime || rec.mimeType || '';
    state.chunks = [];
    var chunksLocal = state.chunks;

    rec.ondataavailable = function (e) { if (e.data && e.data.size > 0) chunksLocal.push(e.data); };
    rec.onerror = function (ev) {
      state.exportError = (ev && ev.error && ev.error.message) || '녹화 중 오류가 났어요';
      try { if (rec.state !== 'inactive') rec.stop(); } catch (e4) {}
    };
    rec.onstop = onRecorderStopped;

    try { rec.start(500); }
    catch (e5) {
      try { rec.start(); }
      catch (e6) { failVideoExport('녹화를 시작하지 못했어요: ' + (e6 && e6.message ? e6.message : e6)); return; }
    }

    setExportBadge('영상 내보내는 중…');
    // Audio needs the element unmuted (the element was muted for the iOS warm-up decode).
    try { v.muted = false; } catch (eU) {}
    try {
      await v.play();
    } catch (ePlay) {
      // iOS may block audible playback outside a direct gesture: retry muted so the video still exports.
      try { v.muted = true; await v.play(); }
      catch (ePlay2) { failVideoExport('영상 재생을 시작하지 못했어요. 다시 시도해 주세요.'); return; }
    }
  }

  /* ------------------------------------------------------------- main loop */
  function loop() {
    requestAnimationFrame(loop);
    if (!state.mediaType) return;
    if (state.mediaType === 'video') {
      var v = state.videoEl;
      if (!v || v.readyState < 2) return;
      if (state.exporting) {
        if (state.exportMode === 'encoder') {
          // v7 offline encoder export drives its own per-frame rendering and progress.
        } else {
          if (rendererKind === 'webgl') updateVideoTexture(v);
          renderInternal(true);
          composeExportFrame();
          updateExportProgress();
        }
      } else {
        var t = v.currentTime;
        // Redraw on every playing/seeking frame, on seek/first-frame requests, and when the time changes.
        if (!v.paused || v.seeking || state.needsRedraw || t !== state.lastVideoTime) {
          state.lastVideoTime = t;
          state.needsRedraw = false;
          if (rendererKind === 'webgl') updateVideoTexture(v);
          renderInternal(false);
        }
      }
    }
  }

  /* ----------------------------------------------------------- export UI */
  function updateExportUI() {
    var has = !!state.mediaType;
    $('exportHint').hidden = has;
    $('photoExport').hidden = state.mediaType !== 'image';
    $('videoExport').hidden = state.mediaType !== 'video';
    if (state.mediaType === 'image') updateShareButton($('btnPhotoShare'));
    if (state.mediaType === 'video') updateShareButton($('btnVideoShare'));
  }

  /* --------------------------------------------------------------- events */
  function bindEvents() {
    $('fileInput').addEventListener('change', onFileChosen);
    $('btnSample').addEventListener('click', loadSample);

    // preset chips
    var chips = document.querySelectorAll('#presetRow .chip');
    for (var i = 0; i < chips.length; i++) {
      (function (chip) {
        chip.addEventListener('click', function () {
          if (state.exporting) return;
          if (!state.mediaType) {
            // allow choosing a preset before loading: remember for later
            loadSample();
            setTimeout(function () { applyPreset(chip.getAttribute('data-preset')); }, 0);
            return;
          }
          applyPreset(chip.getAttribute('data-preset'));
        });
      })(chips[i]);
    }

    $('adjustToggle').addEventListener('click', function () {
      var open = $('adjustToggle').getAttribute('aria-expanded') !== 'false';
      $('adjustToggle').setAttribute('aria-expanded', open ? 'false' : 'true');
      $('adjustBody').hidden = open;
    });
    $('btnReanalyze').addEventListener('click', function () {
      if (state.exporting || !state.mediaType) return;
      applyPreset('auto');
    });
    $('btnResetAdjust').addEventListener('click', function () {
      if (state.exporting || !state.mediaType) return;
      applyPreset(state.basePreset || 'auto');
    });

    // watermark
    $('wmNone').addEventListener('click', function () { setWatermark(false); });
    $('wmOn').addEventListener('click', function () { setWatermark(true); });
    $('wmInput').addEventListener('input', function () {
      var inp = $('wmInput');
      state.watermarkText = inp.value;
      $('wmHint').textContent = state.watermarkOn ? wmDisplayText() + ' 표시' : '깔끔하게 없음';
      updateWatermarkPreview();
    });

    // compare mode
    $('btnSplit').addEventListener('click', function () {
      if (state.exporting) return;
      state.splitMode = true;
      updateSplitUI();
      requestRender();
    });
    $('btnResult').addEventListener('click', function () {
      if (state.exporting) return;
      state.splitMode = false;
      updateSplitUI();
      requestRender();
    });

    // hold to view original
    var holdBtn = $('btnHold');
    holdBtn.addEventListener('pointerdown', function (ev) {
      if (state.exporting || !state.mediaType) return;
      ev.preventDefault();
      try { holdBtn.setPointerCapture(ev.pointerId); } catch (e) {}
      setHold(true);
    });
    holdBtn.addEventListener('pointerup', function () { setHold(false); });
    holdBtn.addEventListener('pointercancel', function () { setHold(false); });
    holdBtn.addEventListener('lostpointercapture', function () { setHold(false); });
    holdBtn.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });
    holdBtn.addEventListener('keydown', function (ev) {
      if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); setHold(true); }
    });
    holdBtn.addEventListener('keyup', function (ev) {
      if (ev.key === ' ' || ev.key === 'Enter') { setHold(false); }
    });
    holdBtn.addEventListener('blur', function () { setHold(false); });

    // split divider dragging (whole stage acts as a track in split mode)
    stage.addEventListener('pointerdown', function (ev) {
      if (!state.mediaType || !state.splitMode || state.exporting) return;
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      drag.active = true;
      drag.pointerId = ev.pointerId;
      try { stage.setPointerCapture(ev.pointerId); } catch (e) {}
      state.split = splitFromClientX(ev.clientX);
      updateSplitUI();
      requestRender();
      ev.preventDefault();
    });
    stage.addEventListener('pointermove', function (ev) {
      if (!drag.active || ev.pointerId !== drag.pointerId) return;
      state.split = splitFromClientX(ev.clientX);
      updateSplitUI();
      requestRender();
      ev.preventDefault();
    });
    function endDrag(ev) {
      if (!drag.active) return;
      if (ev && ev.pointerId !== undefined && ev.pointerId !== drag.pointerId) return;
      drag.active = false;
    }
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);
    stage.addEventListener('lostpointercapture', function () { drag.active = false; });

    $('splitHandle').addEventListener('keydown', function (ev) {
      if (!state.mediaType || !state.splitMode) return;
      if (ev.key === 'ArrowLeft') { state.split = clamp(state.split - 0.03, 0.02, 0.98); updateSplitUI(); requestRender(); ev.preventDefault(); }
      else if (ev.key === 'ArrowRight') { state.split = clamp(state.split + 0.03, 0.02, 0.98); updateSplitUI(); requestRender(); ev.preventDefault(); }
    });

    // video bar
    $('btnPlay').addEventListener('click', function () {
      var v = state.videoEl;
      if (!v || state.exporting) return;
      if (audioGraph.ctx && audioGraph.ctx.state === 'suspended') { try { audioGraph.ctx.resume(); } catch (e) {} }
      if (v.paused || state.videoWarming) {
        state.videoPlayRequested = true;
        state.videoWarming = false;
        if (v.ended) { try { v.currentTime = 0; } catch (e2) {} }
        // Playback starts muted only for the warm-up decode; unmute inside this user gesture.
        try { v.muted = false; } catch (e3) {}
        var pr = null;
        try { pr = v.play(); } catch (e4) {}
        var onPlayFail = function (err) {
          if (state.videoEl !== v) return;
          if (err && err.name === 'NotAllowedError') {
            // iOS refused audible playback: retry muted so playback & canvas redraw still work.
            try { v.muted = true; } catch (e5) {}
            var pr2 = null;
            try { pr2 = v.play(); } catch (e6) {}
            if (pr2 && pr2.then) pr2.then(function () { if (state.videoEl === v) setPlayIcon(true); }).catch(function () {});
          }
        };
        if (pr && pr.then) pr.then(function () { if (state.videoEl === v) setPlayIcon(true); }).catch(onPlayFail);
        else if (!v.paused) setPlayIcon(true);
      } else {
        state.videoPlayRequested = false;
        v.pause();
      }
    });
    var seek = $('videoSeek');
    seek.addEventListener('pointerdown', function () { state.seekDragging = true; });
    seek.addEventListener('touchstart', function () { state.seekDragging = true; }, { passive: true });
    seek.addEventListener('input', function () {
      var v = state.videoEl;
      if (!v || !isFinite(v.duration) || state.exporting) return;
      var t = (parseFloat(seek.value) / 1000) * v.duration;
      try { v.currentTime = t; } catch (e) {}
      $('videoTime').textContent = fmtTime(t) + ' / ' + fmtTime(v.duration);
      seek.style.setProperty('--p', (parseFloat(seek.value) / 10).toFixed(1) + '%');
      state.needsRedraw = true;
    });
    function endSeekDrag() { state.seekDragging = false; }
    seek.addEventListener('pointerup', endSeekDrag);
    seek.addEventListener('pointercancel', endSeekDrag);
    seek.addEventListener('change', endSeekDrag);
    seek.addEventListener('touchend', endSeekDrag);
    seek.addEventListener('blur', endSeekDrag);

    // export buttons
    $('btnPhotoSave').addEventListener('click', function () { doPhotoExport('download'); });
    $('btnPhotoShare').addEventListener('click', function () { doPhotoExport('share'); });
    $('btnVideoExport').addEventListener('click', function () { startVideoExport(); });
    $('btnCancelExport').addEventListener('click', cancelVideoExport);
    $('btnVideoSave').addEventListener('click', function () {
      var r = state.exportResult;
      if (!r) return;
      triggerDownload(r.blob, r.filename);
      setStatus($('videoStatus'), '영상 파일을 저장했어요 · ' + r.filename + ' (' + fmtBytes(r.size) + ')', 'is-ok');
    });
    $('btnVideoShare').addEventListener('click', async function () {
      var r = state.exportResult;
      if (!r) return;
      try {
        var shared = await shareBlob(r.blob, r.filename, 'DiveColor 보정 영상');
        if (shared === 'unsupported') setStatus($('videoStatus'), '이 브라우저는 공유 API를 지원하지 않아요. "영상 저장"을 눌러 주세요.', 'is-error');
        else if (shared === 'cancelled') setStatus($('videoStatus'), '공유를 취소했어요.', '');
        else setStatus($('videoStatus'), '공유 창을 열었어요.', 'is-ok');
      } catch (e) {
        setStatus($('videoStatus'), '공유하지 못했어요: ' + (e && e.message ? e.message : e), 'is-error');
      }
    });

    // resume audio graph after a user gesture (iOS policy)
    document.addEventListener('pointerdown', function () {
      if (audioGraph.ctx && audioGraph.ctx.state === 'suspended') {
        try { audioGraph.ctx.resume(); } catch (e) {}
      }
    }, true);

    // keep the DOM watermark proportional to the displayed canvas
    var resizeTimer = 0;
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(updateWatermarkPreview, 100);
    });
    window.addEventListener('orientationchange', function () {
      setTimeout(updateWatermarkPreview, 250);
    });
  }

  /* ------------------------------------------------------------ debug API */
  function avgBytes(px) {
    var sr = 0, sg = 0, sb = 0, n = px.length / 4;
    for (var i = 0; i < px.length; i += 4) { sr += px[i]; sg += px[i + 1]; sb += px[i + 2]; }
    var r = sr / n, g = sg / n, b = sb / n;
    return { r: +r.toFixed(2), g: +g.toFixed(2), b: +b.toFixed(2), lum: +(0.2126 * r + 0.7152 * g + 0.0722 * b).toFixed(2) };
  }

  function canvasAverages(forceOpts) {
    if (!state.mediaType) return null;
    var w = canvas.width, h = canvas.height;
    if (rendererKind === 'webgl') {
      if (state.mediaType === 'video') updateVideoTexture(state.videoEl);
      drawGL(forceOpts || null);
      var px = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      var res = avgBytes(px);
      if (forceOpts) requestRender();
      return res;
    }
    drawCPU(forceOpts || null);
    try {
      var img = ctx2d.getImageData(0, 0, w, h);
      var res2 = avgBytes(img.data);
      if (forceOpts) requestRender();
      return res2;
    } catch (e) { return null; }
  }

  function exposeDebug() {
    window.__divecolor = {
      version: '1.0.0',
      getState: function () {
        return {
          mediaType: state.mediaType, mediaName: state.mediaName,
          sourceW: state.sourceW, sourceH: state.sourceH,
          previewW: state.previewW, previewH: state.previewH,
          canvasW: canvas ? canvas.width : 0, canvasH: canvas ? canvas.height : 0,
          preset: state.preset, basePreset: state.basePreset, isCustom: state.isCustom,
          params: cloneParams(state.params), analysis: state.analysis,
          split: state.split, splitMode: state.splitMode, holdOriginal: state.holdOriginal,
          watermarkOn: state.watermarkOn, watermarkText: state.watermarkText,
          exporting: state.exporting, renderer: rendererKind, maxTexSize: maxTexSize,
          audioAttached: state.audioAttached,
          exportMode: state.exportMode,
          exportInfo: state.exportInfo,
          encoderExportSupported: encoderExportSupported(),
          exportResult: state.exportResult ? {
            filename: state.exportResult.filename, size: state.exportResult.size,
            mime: state.exportResult.mime, duration: state.exportResult.duration,
            width: state.exportResult.width, height: state.exportResult.height,
            codec: state.exportResult.codec || '', frames: state.exportResult.frames || 0,
            mode: state.exportResult.mode || ''
          } : null,
          videoTime: state.videoEl ? state.videoEl.currentTime : null,
          videoDuration: state.videoEl ? state.videoEl.duration : null,
          videoPaused: state.videoEl ? state.videoEl.paused : null,
          videoEngine: state.videoEngine,
          videoCodec: state.videoEl && state.videoEl.codec ? state.videoEl.codec : '',
          videoFrames: state.videoEl && typeof state.videoEl.framesDrawn === 'number' ? state.videoEl.framesDrawn : null,
          videoFramePts: state.videoEl && typeof state.videoEl.lastFramePts === 'number' ? state.videoEl.lastFramePts : null,
          videoDbg: state.videoEl && typeof state.videoEl.chunksFed === 'number' ? { fed: state.videoEl.chunksFed, out: state.videoEl.framesOut, q: state.videoEl._stream ? state.videoEl._stream.length : -1, next: state.videoEl._nextIndex, total: state.videoEl._samples ? state.videoEl._samples.length : -1, decState: state.videoEl._decoder ? state.videoEl._decoder.state : null, feedErr: state.videoEl._feedErr || '', t: state.videoEl._t } : null
        };
      },
      averages: canvasAverages,
      wmDisplayText: wmDisplayText,
      applyPreset: applyPreset,
      shareSupported: shareSupported
    };
  }

  /* ----------------------------------------------------------------- init */
  function init() {
    initRenderer();
    buildSliders();
    state.params = cloneParams(PRESETS.deep);
    syncSlidersFromParams();
    setWatermark(false);
    showMediaUI(false);
    updatePresetUI();
    updatePresetLabel();
    updateExportUI();
    bindEvents();
    exposeDebug();
    requestAnimationFrame(loop);

    if ('serviceWorker' in navigator) {
      // v6: an active Service Worker fetch handler can break iOS Safari's blob: media loading
      // (AVFoundation). Remove every previously registered worker and never register again.
      try {
        navigator.serviceWorker.getRegistrations().then(function (regs) {
          for (var i = 0; i < regs.length; i++) {
            try { regs[i].unregister(); } catch (e1) {}
          }
        }).catch(function () {});
      } catch (e) {}
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
