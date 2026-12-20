/* ============================================================================
 * DiveColor · WebCodecs direct video decoder (iOS Safari .MOV / .MP4 fallback)
 * ----------------------------------------------------------------------------
 * Self-hosted, zero external network at runtime:
 *   - vendor/mp4box.all.min.js (GPAC MP4Box.js) demuxes the file in memory
 *   - the browser's VideoDecoder (WebCodecs, iOS Safari 16.4+) decodes frames
 *   - frames are drawn onto a reused 2D canvas ("frameSource") so the rest of
 *     the app (WebGL texImage2D, Canvas2D drawImage, frame analysis) works
 *     unchanged and VideoFrames are closed immediately (no iOS memory leaks).
 *
 * Exposes window.DiveColorWC = { supported(), create(file, onStatus) }.
 * create() resolves with a WCVideo object that mimics the small subset of
 * HTMLVideoElement that app.js relies on (duration, currentTime, paused,
 * ended, seeking, readyState, videoWidth/videoHeight, play(), pause(),
 * addEventListener/removeEventListener, frameSource, dispose()).
 * ========================================================================== */
(function (global) {
  'use strict';

  var US = 1000000;

  function clampNum(v, a, b) { return v < a ? a : (v > b ? b : v); }

  function supported() {
    return !!(global.VideoDecoder && global.EncodedVideoChunk && global.VideoFrame &&
      global.MP4Box && typeof global.MP4Box.createFile === 'function' && typeof global.Promise !== 'undefined');
  }

  /* Serialize an MP4 codec configuration box (avcC / hvcC / av1C) to raw bytes,
   * stripping the 8-byte box header (size + 4cc) that VideoDecoder does not want. */
  function boxBytes(box) {
    if (!box) return null;
    try {
      var DS = (global.MP4Box && global.MP4Box.DataStream) || global.DataStream;
      if (!DS) return null;
      var ds = new DS(undefined, 0, DS.BIG_ENDIAN);
      box.write(ds);
      var full = new Uint8Array(ds.buffer);
      if (full.byteLength <= 8) return null;
      return full.slice(8);
    } catch (e) {
      return null;
    }
  }

  function findStsdEntry(mp4, trackId) {
    try {
      var traks = (mp4 && mp4.moov && mp4.moov.traks) || [];
      for (var i = 0; i < traks.length; i++) {
        var trak = traks[i];
        if (trak && trak.tkhd && trak.tkhd.track_id === trackId) {
          var stbl = trak.mdia && trak.mdia.minf && trak.mdia.minf.stbl;
          var entries = stbl && stbl.stsd && stbl.stsd.entries;
          if (entries && entries.length) return entries[0];
        }
      }
    } catch (e) {}
    return null;
  }

  /* Track display transform from the tkhd matrix (handles iPhone portrait rotation).
   * MP4 matrix [a b u c d v x y w] maps media (X,Y) to display (aX + cY + x, bX + dY + y). */
  function buildTransform(matrix, w, h) {
    var m = matrix && matrix.length === 9 ? matrix : [65536, 0, 0, 0, 65536, 0, 0, 0, 1];
    var a = m[0] / 65536, b = m[1] / 65536, c = m[3] / 65536, d = m[4] / 65536;
    var tx = m[6] / 65536, ty = m[7] / 65536;
    if (Math.abs(a - 1) < 1e-4 && Math.abs(b) < 1e-4 && Math.abs(c) < 1e-4 && Math.abs(d - 1) < 1e-4) {
      return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, w: w, h: h };
    }
    var pts = [[0, 0], [w, 0], [0, h], [w, h]];
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (var i = 0; i < pts.length; i++) {
      var X = pts[i][0], Y = pts[i][1];
      var px = a * X + c * Y + tx;
      var py = b * X + d * Y + ty;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    var ow = Math.max(1, Math.round(maxX - minX));
    var oh = Math.max(1, Math.round(maxY - minY));
    // Guard against non-uniform scale / weird matrices: only accept pure rotation/flip (|a|,|b|,|c|,|d| ~ 1)
    var ok = Math.abs(a) <= 1.001 && Math.abs(b) <= 1.001 && Math.abs(c) <= 1.001 && Math.abs(d) <= 1.001;
    if (!ok) return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, w: w, h: h };
    return { a: a, b: b, c: c, d: d, e: tx - minX, f: ty - minY, w: ow, h: oh };
  }

  /* ------------------------------------------------------------- WCVideo */
  function WCVideo() {
    this.isWebCodecs = true;
    this.mediaName = '';
    this.codec = '';
    this.muted = true;
    this.defaultMuted = true;
    this.playsInline = true;
    this.preload = 'auto';
    this.controls = false;
    this.loop = false;
    this.parentNode = null;

    this.videoWidth = 0;
    this.videoHeight = 0;
    this.duration = 0;

    this._t = 0;
    this._paused = true;
    this._ended = false;
    this._seeking = false;
    this._disposed = false;
    this._infoReady = false;
    this._hasFrame = false;
    this._frameCanvas = null;
    this._transform = null;
    this._codedW = 0;
    this._codedH = 0;
    this._frameDur = 1 / 30;

    this._samples = null;     // decode order
    this._decoder = null;
    this._config = null;
    this._nextIndex = 0;      // next sample index to feed while playing
    this._decodeToken = 0;
    this._expect = null;      // active seek expectation { token, target, best, done }
    this._stream = [];        // VideoFrames decoded ahead while playing
    this._listeners = {};

    this._iterating = false;  // offscreen sequential decode (offline VideoEncoder export) in progress
    this._playToken = 0;
    this._raf = 0;
    this._clockBase = 0;
    this._timeBase = 0;
    this._lastTimeUpdate = 0;
    this._mp4 = null;
    this.framesDrawn = 0;   // diagnostics (exposed via __divecolor.getState().videoFrames)
    this.lastFramePts = -1;
    this.chunksFed = 0;
    this.framesOut = 0;
  }

  Object.defineProperty(WCVideo.prototype, 'readyState', {
    get: function () {
      if (this._hasFrame) return 2;
      return this._infoReady ? 1 : 0;
    }
  });
  Object.defineProperty(WCVideo.prototype, 'paused', {
    get: function () { return this._paused; }
  });
  Object.defineProperty(WCVideo.prototype, 'ended', {
    get: function () { return this._ended; }
  });
  Object.defineProperty(WCVideo.prototype, 'seeking', {
    get: function () { return this._seeking; }
  });
  Object.defineProperty(WCVideo.prototype, 'currentTime', {
    get: function () { return this._t; },
    set: function (value) {
      var t = Number(value);
      if (!isFinite(t)) return;
      t = clampNum(t, 0, Math.max(0, this.duration - 1e-4));
      if (this._disposed || !this._samples) { this._t = t; return; }
      if (!this._paused) {
        // seek while playing: stop the clock, re-prime the decoder from the keyframe <= t, resume
        this._stopClock();
        this._clearStream();
        this._t = t;
        this._ended = false;
        var self = this;
        var token = ++this._playToken;
        if (this._primeForPlayback(t)) {
          this._timeBase = t;
          this._clockBase = (global.performance && performance.now) ? performance.now() : Date.now();
          this._lastTimeUpdate = 0;
          this._tick();
        } else {
          this._paused = true;
          this._emit('pause');
        }
      } else {
        this._t = t;
        if (t !== this._lastSeekTarget || !this._hasFrame) this.seekDecode(t);
      }
    }
  });
  /* The canvas image the app uploads to its WebGL texture / draws in CPU mode. */
  Object.defineProperty(WCVideo.prototype, 'frameSource', {
    get: function () { return this._hasFrame ? this._frameCanvas : null; }
  });

  /* --- tiny event emitter (same shape as DOM addEventListener) --- */
  WCVideo.prototype.addEventListener = function (type, fn) {
    if (!this._listeners[type]) this._listeners[type] = [];
    this._listeners[type].push(fn);
  };
  WCVideo.prototype.removeEventListener = function (type, fn) {
    var ls = this._listeners[type];
    if (!ls) return;
    for (var i = ls.length - 1; i >= 0; i--) if (ls[i] === fn) ls.splice(i, 1);
  };
  WCVideo.prototype._emit = function (type) {
    var ls = this._listeners[type];
    if (!ls || !ls.length) return;
    ls = ls.slice();
    for (var i = 0; i < ls.length; i++) {
      try { ls[i].call(this, { type: type, target: this }); } catch (e) { /* listener error must not break decoding */ }
    }
  };

  /* --- no-op DOM element stubs so app.js cleanup code can call them --- */
  WCVideo.prototype.load = function () {};
  WCVideo.prototype.removeAttribute = function () {};
  WCVideo.prototype.setAttribute = function () {};

  /* --- sample helpers --- */
  WCVideo.prototype._ptsOf = function (sample) { return sample.cts / sample.timescale; };
  WCVideo.prototype._dtsOf = function (sample) { return sample.dts / sample.timescale; };

  /* --- decoder lifecycle --- */
  WCVideo.prototype._makeDecoder = function () {
    var self = this;
    var dec = new global.VideoDecoder({
      output: function (frame) { self._onOutput(frame); },
      error: function (err) { self._onDecoderError(err); }
    });
    dec.configure(this._config);
    return dec;
  };

  WCVideo.prototype._onDecoderError = function (err) {
    var ex = this._expect;
    if (ex && !ex.done) {
      ex.done = true;
      ex.error = err || new Error('decoder error');
      if (ex.reject) { try { ex.reject(ex.error); } catch (e) {} }
    }
  };

  WCVideo.prototype._onOutput = function (frame) {
    this.framesOut++;
    var ex = this._expect;
    if (ex && !ex.done) {
      if (ex.token !== this._decodeToken) { try { frame.close(); } catch (e) {} return; }
      var pts = frame.timestamp / US;
      if (pts <= ex.target + 0.0005) {
        if (ex.best) { try { ex.best.close(); } catch (e2) {} }
        ex.best = frame;
      } else {
        if (!ex.best) ex.best = frame;
        else { try { frame.close(); } catch (e3) {} }
        ex.done = true;
      }
      return;
    }
    if (this._disposed || this._paused) { try { frame.close(); } catch (e4) {} return; }
    this._stream.push(frame);
  };

  WCVideo.prototype._drawFrame = function (frame) {
    var cv = this._frameCanvas;
    if (!cv || !frame) return;
    var ctx = cv.getContext('2d');
    if (!ctx) return;
    var tr = this._transform;
    try {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cv.width, cv.height);
      ctx.setTransform(tr.a, tr.b, tr.c, tr.d, tr.e, tr.f);
      ctx.drawImage(frame, 0, 0, this._codedW, this._codedH);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      this._hasFrame = true;
      this.framesDrawn++;
      this.lastFramePts = frame.timestamp / US;
    } catch (e) { /* ignore a bad frame */ }
  };

  WCVideo.prototype._clearStream = function () {
    var q = this._stream;
    if (!q) return;
    for (var i = 0; i < q.length; i++) { try { q[i].close(); } catch (e) {} }
    q.length = 0;
  };

  WCVideo.prototype._findKeyframeIndex = function (t) {
    var samples = this._samples;
    var best = 0;
    for (var i = 0; i < samples.length; i++) {
      var s = samples[i];
      if (this._ptsOf(s) <= t + 1e-5) {
        if (s.is_sync) best = i;
      }
    }
    return best;
  };

  WCVideo.prototype._feed = function (dec, sample) {
    var isKey = !!sample.is_sync;
    var chunk = new global.EncodedVideoChunk({
      type: isKey ? 'key' : 'delta',
      timestamp: Math.round(sample.cts / sample.timescale * US),
      duration: Math.round(sample.duration / sample.timescale * US),
      data: sample.data
    });
    dec.decode(chunk);
    this.chunksFed++;
  };

  /* Return a configured VideoDecoder ready for a fresh decode sequence.
   * VideoDecoder.reset() drops the configuration (state → 'unconfigured') per spec,
   * so it must be configured again before decode()/flush(). */
  WCVideo.prototype._resetDecoder = function () {
    var dec = this._decoder;
    if (!dec || dec.state === 'closed') {
      try { dec = this._decoder = this._makeDecoder(); } catch (e) { return null; }
      return dec;
    }
    if (dec.state === 'configured') {
      try { dec.reset(); } catch (e2) {}
    }
    if (dec.state === 'unconfigured') {
      try { dec.configure(this._config); } catch (e3) {
        try { dec.close(); } catch (e4) {}
        try { dec = this._decoder = this._makeDecoder(); } catch (e5) { return null; }
      }
    }
    return dec;
  };

  /* Decode the frame that should be shown at time t (keyframe seek + decode forward).
   * Resolves with true when a frame is on the frameSource canvas. */
  WCVideo.prototype.seekDecode = function (t) {
    var self = this;
    if (this._disposed || !this._samples || !this._samples.length) return Promise.resolve(false);
    t = clampNum(t, 0, Math.max(0, this.duration - 1e-4));
    var token = ++this._decodeToken;
    this._clearStream();
    this._seeking = true;
    this._lastSeekTarget = t;

    var dec = this._resetDecoder();
    if (!dec) { this._seeking = false; return Promise.resolve(false); }

    var samples = this._samples;
    var start = this._findKeyframeIndex(t);
    var ex = { token: token, target: t, best: null, done: false, error: null, reject: null };
    this._expect = ex;

    var afterTarget = 0;
    var lastIdx = start;
    for (var i = start; i < samples.length; i++) {
      var s = samples[i];
      var pts = this._ptsOf(s);
      var dts = this._dtsOf(s);
      try { this._feed(dec, s); } catch (e5) { break; }
      lastIdx = i;
      if (pts >= t - 1e-4) {
        afterTarget++;
        // keep decoding past the target for a few samples so B-frame reordering is covered
        if (dts >= t - 1e-4 || afterTarget > 6) break;
      }
      if (i - start > 240) break; // safety cap for very long GOPs
    }
    this._nextIndex = lastIdx + 1;

    return new Promise(function (resolve, reject) {
      ex.reject = reject;
      var flushed;
      try { flushed = dec.flush(); } catch (e6) {
        if (ex.token === self._decodeToken) { self._seeking = false; self._expect = null; }
        resolve(false);
        return;
      }
      flushed.then(function () {
        if (ex.token !== self._decodeToken || self._disposed) {
          if (ex.best) { try { ex.best.close(); } catch (e7) {} }
          resolve(false);
          return;
        }
        self._expect = null;
        self._seeking = false;
        if (ex.best) {
          self._drawFrame(ex.best);
          try { ex.best.close(); } catch (e8) {}
          self._t = t;
          self._emit('seeked');
          self._emit('timeupdate');
          resolve(true);
        } else {
          resolve(false);
        }
      }).catch(function (err) {
        if (ex.best) { try { ex.best.close(); } catch (e9) {} }
        if (ex.token !== self._decodeToken) { resolve(false); return; } // superseded by a newer seek
        self._expect = null; self._seeking = false;
        reject(err || ex.error || new Error('decode failed'));
      });
    });
  };

  WCVideo.prototype._drainStream = function (t) {
    var q = this._stream;
    if (!q || !q.length) return;
    var guard = 0;
    while (q.length && guard < 60) {
      guard++;
      var f = q[0];
      var pts = f.timestamp / US;
      if (pts <= t + 0.001) {
        q.shift();
        this._drawFrame(f);
        try { f.close(); } catch (e) {}
      } else break;
    }
    // never hold more than a handful of frames (bounded memory on iOS)
    while (q.length > 10) { try { q.shift().close(); } catch (e2) {} }
  };

  WCVideo.prototype._stopClock = function () {
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
  };

  WCVideo.prototype._tick = function () {
    var self = this;
    if (this._paused || this._disposed) return;
    var now = (global.performance && performance.now) ? performance.now() : Date.now();
    var t = this._timeBase + (now - this._clockBase) / 1000;
    if (t >= this.duration) t = this.duration;
    this._t = t;
    this._drainStream(t);

    // feed samples up to a small lead ahead of the clock
    var dec = this._decoder;
    var samples = this._samples;
    if (dec && dec.state === 'configured' && samples) {
      var lead = t + 0.06;
      var guard = 0;
      while (this._nextIndex < samples.length && guard < 30) {
        guard++;
        var s = samples[this._nextIndex];
        if (this._ptsOf(s) > lead && this._dtsOf(s) > lead) break;
        try { this._feed(dec, s); } catch (e) { this._feedErr = String(e); break; }
        this._nextIndex++;
      }
    }
    if (now - this._lastTimeUpdate > 200) {
      this._lastTimeUpdate = now;
      this._emit('timeupdate');
    }
    if (t >= this.duration - 1e-4) {
      this._finishPlayback();
      return;
    }
    this._raf = requestAnimationFrame(function () { self._tick(); });
  };

  WCVideo.prototype._finishPlayback = function () {
    this._stopClock();
    var q = this._stream;
    if (q && q.length) {
      // show the last decoded frame before ending
      var last = q[q.length - 1];
      this._drawFrame(last);
    }
    this._clearStream();
    this._t = this.duration;
    this._paused = true;
    this._ended = true;
    this._playToken++;
    this._emit('timeupdate');
    this._emit('ended');
  };

  /* Prepare the decoder for streaming playback starting at t.
   * flush() leaves a VideoDecoder requiring a key chunk; so we reset + reconfigure and
   * feed from the sync sample <= t through t. Outputs arrive asynchronously into _stream. */
  WCVideo.prototype._primeForPlayback = function (t) {
    var dec = this._resetDecoder();
    if (!dec || !this._samples || !this._samples.length) return false;
    var samples = this._samples;
    this._decodeToken++;
    this._expect = null;
    this._clearStream();
    var start = this._findKeyframeIndex(t);
    var i = start, n = 0;
    var lead = t + 0.03;
    while (i < samples.length && n < 240) {
      var s = samples[i];
      if (i > start && this._ptsOf(s) > lead && this._dtsOf(s) > lead) break;
      try { this._feed(dec, s); } catch (e) { this._feedErr = String(e); break; }
      i++; n++;
    }
    this._nextIndex = i;
    return true;
  };

  WCVideo.prototype.play = function () {
    var self = this;
    if (this._disposed) return Promise.reject(new Error('disposed'));
    if (!this._paused) return Promise.resolve();
    this._paused = false;
    this._ended = false;
    if (this._t >= this.duration - 1e-3) { this._t = 0; }
    var token = ++this._playToken;
    var startT = this._t;
    this._emit('play');
    if (!this._primeForPlayback(startT)) {
      this._paused = true;
      this._emit('pause');
      return Promise.reject(new Error('decoder unavailable'));
    }
    this._timeBase = startT;
    this._clockBase = (global.performance && performance.now) ? performance.now() : Date.now();
    this._lastTimeUpdate = 0;
    return Promise.resolve().then(function () {
      if (token === self._playToken && !self._paused && !self._disposed) self._tick();
    });
  };

  WCVideo.prototype.pause = function () {
    if (this._paused) return;
    this._paused = true;
    this._playToken++;
    this._stopClock();
    this._clearStream();
    if (this._decoder && this._decoder.state === 'configured') {
      try { this._decoder.reset(); } catch (e) {}
    } else if (this._decoder && this._decoder.state !== 'closed') {
      try { this._decoder.close(); } catch (e2) {}
      this._decoder = null;
    }
    this._emit('pause');
  };

  WCVideo.prototype.dispose = function () {
    if (this._disposed) return;
    this._disposed = true;
    this._paused = true;
    this._playToken++;
    this._decodeToken++;
    this._stopClock();
    this._clearStream();
    this._expect = null;
    if (this._decoder) {
      try { if (this._decoder.state !== 'closed') this._decoder.close(); } catch (e) {}
      this._decoder = null;
    }
    this._samples = null;
    this._mp4 = null;
    this._hasFrame = false;
    this._listeners = {};
  };

  /* ------------------------------------------ sequential frame iteration
   * v7 offline export support: decode every sample in presentation order with
   * a dedicated VideoDecoder (the playback decoder is left untouched) and hand
   * the frames to onFrame() one at a time. Chunks are fed with a small lookahead
   * window and outputs are keyed by presentation timestamp, so B-frame reorders
   * are emitted in the right order while iOS memory stays bounded.
   *
   *   onFrame(frameSource, timestampUs, durationUs, index, total)  (may return a Promise)
   *   shouldCancel()                                               polled before every frame
   *
   * Each VideoFrame is drawn onto the reusable frameSource canvas and closed as
   * soon as onFrame() resolves. Resolves with { frames, total, cancelled }. */
  WCVideo.prototype.iterateFrames = function (onFrame, shouldCancel) {
    var self = this;
    var US = 1000000;
    if (this._disposed || !this._samples || !this._samples.length) {
      return Promise.reject(new Error('video is not ready'));
    }
    if (typeof onFrame !== 'function') return Promise.reject(new Error('onFrame is required'));
    if (this._iterating) return Promise.reject(new Error('frame iteration already in progress'));
    this._iterating = true;

    var cancelFn = typeof shouldCancel === 'function' ? shouldCancel : function () { return false; };
    var samples = this._samples;
    var total = samples.length;

    // Presentation order (cts ascending), each with its own duration.
    // MP4Box keeps the container's edit-list/start offset in cts (e.g. the
    // iPhone .MOV first frame starts at 0.0667s), so timestamps are normalised
    // to start at 0 — muxers (mp4-muxer) require the first frame at timestamp 0.
    var pts = [];
    for (var i = 0; i < total; i++) {
      var s = samples[i];
      var ts = Math.round(s.cts / s.timescale * US);
      var du = Math.round(s.duration / s.timescale * US);
      if (!(du > 0)) du = Math.round(self._frameDur * US);
      pts.push({ raw: ts, ts: ts, dur: du });
    }
    pts.sort(function (a, b) { return a.raw - b.raw; });
    var baseTs = pts.length ? pts[0].raw : 0;
    if (baseTs !== 0) {
      for (var pi = 0; pi < pts.length; pi++) pts[pi].ts = pts[pi].raw - baseTs;
    }

    var fed = 0;
    var out = 0;
    var cancelled = false;
    var frameMap = {};       // timestamp string -> decoded VideoFrame waiting to be shown
    var decErr = null;
    var wake = null;
    var flushed = false;
    var LOOKAHEAD = 12;      // samples fed ahead of the one being handed out

    function notify() { if (wake) { var w = wake; wake = null; w(); } }

    var dec;
    try {
      dec = new global.VideoDecoder({
        output: function (frame) {
          var key = String(frame.timestamp);
          if (frameMap[key]) { try { frameMap[key].close(); } catch (e0) {} }
          frameMap[key] = frame;
          notify();
        },
        error: function (err) { decErr = err || new Error('decoder error'); notify(); }
      });
      dec.configure(this._config);
    } catch (eCfg) {
      this._iterating = false;
      return Promise.reject(eCfg || new Error('decoder unavailable'));
    }

    function waitOutput(ms) {
      return new Promise(function (resolve) {
        var done = false;
        function fin() { if (done) return; done = true; if (wake === fin) wake = null; resolve(); }
        wake = fin;
        setTimeout(fin, ms || 60);
      });
    }

    function closeRemaining() {
      for (var k in frameMap) {
        if (Object.prototype.hasOwnProperty.call(frameMap, k)) {
          try { frameMap[k].close(); } catch (eCl) {}
        }
      }
      frameMap = {};
    }

    function step() {
      if (decErr) return Promise.reject(decErr);
      if (cancelFn() || self._disposed) { cancelled = true; return Promise.resolve(); }
      if (out >= total) return Promise.resolve();

      // Feed ahead only a small window so iOS memory stays low
      while (fed < total && (fed - out) < LOOKAHEAD && dec.decodeQueueSize < 4) {
        try { self._feed(dec, samples[fed]); } catch (eFeed) { return Promise.reject(eFeed); }
        fed++;
      }

      var want = pts[out];
      var key = String(want.raw);
      var frame = frameMap[key];
      if (frame) {
        delete frameMap[key];
        var idx = out;
        out++;
        self._drawFrame(frame);
        var res;
        try {
          res = onFrame(self._frameCanvas, want.ts, want.dur, idx, total);
        } catch (eCb) {
          try { frame.close(); } catch (eCl2) {}
          return Promise.reject(eCb);
        }
        return Promise.resolve(res).then(function () {
          try { frame.close(); } catch (eCl3) {}
          if (decErr) return Promise.reject(decErr);
          if (cancelFn() || self._disposed) { cancelled = true; return Promise.resolve(); }
          return step();
        }, function (errCb) {
          try { frame.close(); } catch (eCl4) {}
          throw errCb;
        });
      }

      if (fed >= total) {
        if (!flushed) {
          flushed = true;
          var fl;
          try { fl = dec.flush(); } catch (eFl) { return Promise.reject(eFl); }
          return Promise.resolve(fl).then(function () {
            if (decErr) return Promise.reject(decErr);
            return step();
          }, function (errFl) { return Promise.reject(errFl); });
        }
        return Promise.reject(new Error('decoder did not output frame ' + out));
      }
      return waitOutput(60).then(step);
    }

    function cleanup() {
      try { if (dec && dec.state !== 'closed') dec.close(); } catch (eClose) {}
      closeRemaining();
      self._iterating = false;
    }

    return step().then(function () {
      cleanup();
      return { frames: out, total: total, cancelled: cancelled };
    }, function (err) {
      cleanup();
      if (cancelled) return { frames: out, total: total, cancelled: true };
      throw err;
    });
  };

  /* ------------------------------------------------- create(file, onStatus) */
  function create(file, onStatus) {
    var status = typeof onStatus === 'function' ? onStatus : function () {};
    return new Promise(function (resolve, reject) {
      if (!supported()) { reject(new Error('WebCodecs is not available in this browser')); return; }
      if (!file || typeof file.arrayBuffer !== 'function') { reject(new Error('file cannot be read')); return; }

      var buf;
      file.arrayBuffer().then(function (b) { buf = b; parseBuffer(file, buf, status, resolve, reject); })
        .catch(function (err) { reject(err || new Error('file read failed')); });
    });
  }

  function parseBuffer(file, buffer, status, resolve, reject) {
    var MP4Box = global.MP4Box;
    // Silence MP4Box's own box-level log noise (e.g. AAC 'wave' atoms it skips inside moov).
    try { if (global.Log && global.Log.setLogLevel) global.Log.setLogLevel(999); } catch (eLog) {}
    var mp4 = MP4Box.createFile();
    var info = null;
    var gotSamples = [];
    var settled = false;

    function fail(msg) {
      if (settled) return;
      settled = true;
      try { mp4.flush(); } catch (e) {}
      reject(new Error(msg));
    }

    mp4.onError = function (e) { fail('MP4 parse error: ' + (e && e.message ? e.message : e)); };

    mp4.onSamples = function (id, user, samples) {
      if (!samples) return;
      for (var i = 0; i < samples.length; i++) gotSamples.push(samples[i]);
    };

    mp4.onReady = function (mi) {
      info = mi;
      var vtracks = (mi && mi.videoTracks) || [];
      if (!vtracks.length) { fail('no video track found'); return; }
      var track = vtracks[0];
      try {
        mp4.setExtractionOptions(track.id, null, { nbSamples: 1000 });
        mp4.start();
      } catch (e) { fail('sample extraction failed: ' + e); }
    };

    try {
      buffer.fileStart = 0;
      mp4.appendBuffer(buffer);
      mp4.flush();
    } catch (e) {
      fail('MP4 parse threw: ' + e);
      return;
    }
    if (!info) { fail('movie header (moov) not found'); return; }

    var track = info.videoTracks[0];
    var total = track.nb_samples || 0;
    if (gotSamples.length < total) {
      // moov at the end: drive the extractor once more over the buffered data
      try { mp4.start(); mp4.flush(); } catch (e2) {}
    }
    if (gotSamples.length && gotSamples.length < total) {
      try { mp4.flush(); } catch (e3) {}
    }
    if (!gotSamples.length) { fail('no video samples could be extracted'); return; }

    // Codec configuration (avcC / hvcC / av1C) from the sample description entry
    var entry = findStsdEntry(mp4, track.id);
    var desc = null;
    if (entry) {
      if (entry.avcC) desc = boxBytes(entry.avcC);
      else if (entry.hvcC) desc = boxBytes(entry.hvcC);
      else if (entry.av1C) desc = boxBytes(entry.av1C);
      else if (entry.vpcC) desc = boxBytes(entry.vpcC);
    }

    var codec = track.codec || '';
    var codedW = (track.video && track.video.width) || track.track_width || 0;
    var codedH = (track.video && track.video.height) || track.track_height || 0;
    if (!codedW || !codedH) { fail('video dimensions missing'); return; }

    // Duration: prefer the movie/track header, fall back to the sample table
    var timescale = info.timescale || track.timescale || 1000;
    var duration = (info.duration && isFinite(info.duration)) ? info.duration / timescale : 0;
    if (!(duration > 0)) duration = (track.movie_duration || 0) / (track.movie_timescale || 1000);
    var maxPts = 0, totalDur = 0;
    for (var i = 0; i < gotSamples.length; i++) {
      var s = gotSamples[i];
      var p = (s.cts + s.duration) / s.timescale;
      if (p > maxPts) maxPts = p;
      totalDur += s.duration / s.timescale;
    }
    if (!(duration > 0.01) || Math.abs(duration - maxPts) > Math.max(1, maxPts * 0.2)) duration = maxPts;
    if (!(duration > 0)) duration = totalDur;
    if (!(duration > 0)) { fail('video duration unknown'); return; }

    // Average frame duration
    var frameDur = gotSamples.length ? (duration / gotSamples.length) : (1 / 30);
    if (!(frameDur > 0.001)) frameDur = 1 / 30;

    var config = {
      codec: codec,
      codedWidth: codedW,
      codedHeight: codedH,
      optimizeForLatency: true
    };
    if (desc && desc.byteLength) config.description = desc;

    status('코덱 확인 중… (' + codec + ')');

    var check;
    try {
      check = global.VideoDecoder.isConfigSupported(config);
    } catch (e4) {
      var uerr = new Error('unsupported codec: ' + codec);
      uerr.unsupported = true;
      uerr.codec = codec;
      reject(uerr);
      return;
    }
    check.then(function (res) {
      if (!res || !res.supported) {
        var uerr2 = new Error('unsupported codec: ' + codec);
        uerr2.unsupported = true;
        uerr2.codec = codec;
        reject(uerr2);
        return;
      }
      var wc = new WCVideo();
      wc.mediaName = (file && file.name) || '';
      wc.codec = codec;
      wc.duration = duration;
      wc._samples = gotSamples;
      wc._config = config;
      wc._codedW = codedW;
      wc._codedH = codedH;
      wc._frameDur = frameDur;
      wc._mp4 = mp4;
      var tr = buildTransform(track.matrix, codedW, codedH);
      wc._transform = tr;
      wc.videoWidth = tr.w;
      wc.videoHeight = tr.h;
      wc._frameCanvas = document.createElement('canvas');
      wc._frameCanvas.width = tr.w;
      wc._frameCanvas.height = tr.h;
      wc._infoReady = true;

      status('첫 프레임 디코딩 중…');
      wc.seekDecode(0).then(function (ok) {
        if (!ok || !wc._hasFrame) {
          wc.dispose();
          reject(new Error('first frame could not be decoded'));
          return;
        }
        settled = true;
        resolve(wc);
      }).catch(function (err) {
        wc.dispose();
        reject(err || new Error('first frame decode failed'));
      });
    }).catch(function (err5) {
      reject(err5 || new Error('codec support check failed'));
    });
  }

  global.DiveColorWC = {
    supported: supported,
    create: create
  };
})(typeof window !== 'undefined' ? window : this);
