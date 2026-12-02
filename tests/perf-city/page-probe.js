(() => {
  const capacity = 32;
  const maxPendingMs = 5000;
  const raf = window.requestAnimationFrame.bind(window);
  const getContext = HTMLCanvasElement.prototype.getContext;
  const frames = [];
  const longTasks = [];
  const viewports = [];
  const free = [];
  const pending = [];
  const pool = new Set();
  let gl, ext, canvas, last, active;
  let recording = true;
  let lost = 0;
  let disjointEvents = 0;

  const viewport = () =>
    viewports.push({
      atMs: performance.now(),
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio,
      hidden: document.hidden,
    });
  window.addEventListener('resize', viewport);
  document.addEventListener('visibilitychange', viewport);
  viewport();

  let observer;
  if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
    const record = (entries) => {
      for (const { startTime, duration } of entries) longTasks.push({ startTime, duration });
    };
    observer = new PerformanceObserver((list) => record(list.getEntries()));
    observer.observe({ type: 'longtask', buffered: true });
    observer.flush = () => record(observer.takeRecords());
  }

  function discard(reason) {
    for (const { query, callback } of pending) {
      callback.gpuStatus = reason;
      callback.gpuMs = null;
      gl?.deleteQuery(query);
      pool.delete(query);
    }
    pending.length = 0;
  }

  function forgetContext() {
    discard('contextLost');
    if (active) {
      active.callback.gpuStatus = 'contextLost';
      active.callback.gpuMs = null;
      active = undefined;
    }
    for (const query of free) gl?.deleteQuery(query);
    free.length = 0;
    pool.clear();
    gl = ext = undefined;
    lost++;
  }

  function useContext(next) {
    if (gl && gl !== next) forgetContext();
    gl = next;
    ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  }

  HTMLCanvasElement.prototype.getContext = function (...args) {
    const context = getContext.apply(this, args);
    if (this.id === 'world' && args[0] === 'webgl2' && context) {
      if (canvas !== this) {
        canvas = this;
        this.addEventListener('webglcontextlost', () => {
          if (canvas === this && gl) forgetContext();
        });
        this.addEventListener('webglcontextrestored', () => {
          if (canvas === this && !gl) useContext(context);
        });
      }
      if (!gl) useContext(context);
    }
    return context;
  };

  function poll(now) {
    if (!gl) return;
    if (gl.isContextLost()) {
      forgetContext();
      return;
    }
    if (!ext) return;
    if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
      disjointEvents++;
      discard('disjoint');
      return;
    }
    // Query commands are ordered by WebGL. Don't read RESULT until AVAILABLE.
    while (pending.length) {
      const { query, callback } = pending[0];
      if (gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) {
        const ns = gl.getQueryParameter(query, gl.QUERY_RESULT);
        const valid = Number.isFinite(ns) && ns >= 0;
        callback.gpuMs = valid ? ns / 1e6 : null;
        callback.gpuStatus = valid ? 'valid' : 'invalid';
        free.push(query);
      } else {
        if (now - callback.startMs < maxPendingMs) break;
        callback.gpuStatus = 'expired';
        gl.deleteQuery(query);
        pool.delete(query);
      }
      pending.shift();
    }
  }

  function begin(callback) {
    if (!gl || !ext) {
      callback.gpuStatus = gl ? 'unsupported' : 'noContext';
      return;
    }
    const query = free.pop() ?? (pool.size < capacity ? gl.createQuery() : null);
    if (!query) return;
    pool.add(query);
    gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    if (gl.getQuery(ext.TIME_ELAPSED_EXT, gl.CURRENT_QUERY) !== query) {
      callback.gpuStatus = 'queryConflict';
      free.push(query);
      return;
    }
    active = { query, callback };
  }

  window.requestAnimationFrame = (callback) => {
    if (typeof callback !== 'function') return raf(callback);
    return raf(function (timestamp) {
      if (recording || pending.length) poll(performance.now());
      if (!recording) return callback.call(this, timestamp);
      if (last?.timestamp !== timestamp) {
        last = { timestamp, callbacks: [] };
        frames.push(last);
      }
      const row = { startMs: 0, endMs: 0, gpuMs: null, gpuStatus: 'notIssued' };
      begin(row);
      row.startMs = performance.now();
      try {
        return callback.call(this, timestamp);
      } finally {
        row.endMs = performance.now();
        last.callbacks.push(row);
        if (active) {
          gl.endQuery(ext.TIME_ELAPSED_EXT);
          pending.push(active);
          active = undefined;
        }
      }
    });
  };

  window.__SU_PERF_CITY__ = {
    nextFrame: () => new Promise((resolve) => raf(resolve)),
    stop: () => {
      recording = false;
    },
    pending: () => pending.length,
    snapshot: () => {
      discard('pendingAtEnd');
      for (const query of free) gl?.deleteQuery(query);
      free.length = 0;
      pool.clear();
      observer?.flush();
      observer?.disconnect();
      return {
        frames,
        longTasks: observer ? longTasks : null,
        viewports,
        lost,
        disjointEvents,
        buffer: gl ? { width: gl.drawingBufferWidth, height: gl.drawingBufferHeight } : null,
      };
    },
  };
})();
