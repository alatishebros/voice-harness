/**
 * Voice Harness — On-Device TinyASR WebAssembly Streaming Engine
 *
 * Runs Telegram's Apache-2.0 TinyASR (INT4 Zipformer + Silero VAD) completely
 * on-device inside a dedicated Web Worker (~34 MB cached once in CacheStorage).
 * Zero cloud audio uploads; works across Safari, Chrome, Edge, Firefox & Desktop WebView.
 */
(() => {
  const CACHE_NAME = "vh-tinyasr-v1";
  const MODEL_FILE = "en-es-it-pt.tzf.gz";
  const VAD_FILE = "silero_vad.onnx.gz";
  const WASM_FILE = "tinyasr.wasm";
  const WASM_RELAXED_FILE = "tinyasr-relaxed.wasm";

  const WORKER_SRC = `
let x = null;
let MEM = null;
let M = 0;
let S = 0;
const BEAM = 1;
const mem = () => new Uint8Array(MEM.buffer);
const str = (p) => {
  if (!p) return "";
  const m = mem();
  let e = p;
  while (m[e]) e++;
  return new TextDecoder().decode(m.slice(p, e));
};
const put = (b) => {
  const p = x.tinyasr_alloc(b.length);
  mem().set(b, p);
  return [p, b.length];
};
const cstr = (s) => put(new TextEncoder().encode((s || "") + "\\0"));
const free = ([p, n]) => x.tinyasr_dealloc(p, n);
const withPcm = (a, f) => {
  const p = x.tinyasr_alloc(a.length * 4);
  new Float32Array(MEM.buffer, p, a.length).set(a);
  try { return f(p); } finally { x.tinyasr_dealloc(p, a.length * 4); }
};
const finishSession = () => {
  if (!S) return [];
  const raw = str(x.tinyasr_session_finish(S));
  x.tinyasr_session_free(S);
  S = 0;
  return raw ? JSON.parse(raw) : [];
};
onmessage = (ev) => {
  const m = ev.data || {};
  try {
    if (m.type === "init") {
      const mod = new WebAssembly.Module(m.wasm);
      const inst = new WebAssembly.Instance(mod, { env: { now: () => performance.now() / 1000 } });
      x = inst.exports;
      MEM = x.memory;
      const a = put(new Uint8Array(m.model));
      const v = put(new Uint8Array(m.vad));
      const err = x.tinyasr_alloc(256);
      mem()[err] = 0;
      M = x.tinyasr_load(a[0], a[1], v[0], v[1], err, 256);
      free(a);
      free(v);
      const eMsg = str(err);
      x.tinyasr_dealloc(err, 256);
      if (!M) throw new Error(eMsg || "Failed to load TinyASR model");
      postMessage({ type: "ready" });
    } else if (m.type === "start") {
      if (S) { try { x.tinyasr_session_free(S); } catch (_) {} S = 0; }
      const l = cstr(m.lang || "en");
      const err = x.tinyasr_alloc(512);
      mem()[err] = 0;
      S = x.tinyasr_session_new(M, l[0], x.tinyasr_clock(), BEAM, 0, err, 512);
      const eMsg = str(err);
      free(l);
      x.tinyasr_dealloc(err, 512);
      if (!S) throw new Error(eMsg || "Failed to start TinyASR session");
      postMessage({ type: "started" });
    } else if (m.type === "audio") {
      if (!S) return;
      const raw = str(withPcm(m.pcm, (p) => x.tinyasr_session_push(S, p, m.pcm.length)));
      if (raw) postMessage({ type: "events", ev: JSON.parse(raw) });
    } else if (m.type === "stop") {
      const evs = finishSession();
      postMessage({ type: "stopped", ev: evs });
    }
  } catch (err) {
    postMessage({ type: "error", message: String(err && err.message ? err.message : err) });
  }
};
`;

  const WORKLET_SRC = `
class VhResample16k extends AudioWorkletProcessor {
  constructor() {
    super();
    this.r = sampleRate / 16000;
    this.t = 0;
    this.p = 0;
    this.q = 0;
    this.o = [];
  }
  process(inputs) {
    const ch = inputs && inputs[0] && inputs[0][0];
    if (!ch) return true;
    const r = this.r, n = ch.length;
    const x = new Float32Array(n);
    for (let j = 0; j < n; j++) {
      const a = j > 0 ? ch[j - 1] : this.p;
      const b = ch[j];
      const d = j + 1 < n ? ch[j + 1] : ch[j];
      x[j] = r >= 2 ? (a + b + d) / 3 : b;
    }
    let t = this.t;
    while (t < n - 1) {
      const k = Math.floor(t);
      const f = t - k;
      const a = k < 0 ? this.q : x[k];
      this.o.push(a + (x[k + 1] - a) * f);
      t += r;
    }
    this.t = t - n;
    this.p = ch[n - 1];
    this.q = x[n - 1];
    if (this.o.length >= 640) {
      const out = Float32Array.from(this.o);
      this.o = [];
      this.port.postMessage(out, [out.buffer]);
    }
    return true;
  }
}
registerProcessor("vh-resample-16k", VhResample16k);
`;

  function wordsToText(ws) {
    if (!Array.isArray(ws) || !ws.length) return "";
    let out = "";
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i];
      const txt = String(w && w.text ? w.text : "");
      if (!txt) continue;
      if (txt === "\n" || txt === "\n\n") { out += " "; continue; }
      out += (out && !w.join ? " " : "") + txt;
    }
    return out.replace(/\s+/g, " ").trim();
  }

  async function gunzip(buf) {
    if (typeof DecompressionStream === "function") {
      const ds = new DecompressionStream("gzip");
      const stream = new Blob([buf]).stream().pipeThrough(ds);
      return new Response(stream).arrayBuffer();
    }
    throw new Error("This browser does not support DecompressionStream for TinyASR.");
  }

  function isSupported() {
    return (
      typeof WebAssembly === "object" &&
      typeof Worker === "function" &&
      typeof DecompressionStream === "function" &&
      Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)
    );
  }

  let basePath = "/tinyasr/";
  let worker = null;
  let ready = false;
  let bootPromise = null;
  let activeSession = null;
  let stopResolver = null;

  let committedWords = [];
  let openWords = [];
  let tailWords = [];

  async function fetchCached(file, onChunk) {
    const url = basePath + file;
    if ("caches" in window) {
      try {
        const cache = await caches.open(CACHE_NAME);
        const hit = await cache.match(url);
        if (hit) {
          const buf = await hit.arrayBuffer();
          if (onChunk) onChunk(buf.byteLength, buf.byteLength);
          return buf;
        }
      } catch (_) {}
    }
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`TinyASR download failed (${file}: HTTP ${resp.status})`);
    const total = Number(resp.headers.get("Content-Length") || 0);
    let buf;
    if (resp.body && typeof resp.body.getReader === "function") {
      const reader = resp.body.getReader();
      const parts = [];
      let loaded = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        loaded += value.byteLength;
        if (onChunk) onChunk(loaded, total || loaded);
      }
      buf = await new Blob(parts).arrayBuffer();
    } else {
      buf = await resp.arrayBuffer();
      if (onChunk) onChunk(buf.byteLength, buf.byteLength);
    }
    if ("caches" in window) {
      try {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(url, new Response(buf.slice(0), { headers: { "Content-Type": "application/octet-stream" } }));
      } catch (_) {}
    }
    return buf;
  }

  async function isCached() {
    if (!("caches" in window)) return false;
    try {
      const cache = await caches.open(CACHE_NAME);
      const [m, v, w] = await Promise.all([
        cache.match(basePath + MODEL_FILE),
        cache.match(basePath + VAD_FILE),
        cache.match(basePath + WASM_FILE),
      ]);
      return Boolean(m && v && w);
    } catch (_) {
      return false;
    }
  }

  async function clearCache() {
    ready = false;
    bootPromise = null;
    if (worker) { try { worker.terminate(); } catch (_) {} worker = null; }
    if ("caches" in window) {
      try { await caches.delete(CACHE_NAME); } catch (_) {}
    }
  }

  function applyEvents(evs) {
    if (!Array.isArray(evs)) return;
    for (const e of evs) {
      if (e.type === "commit" && Array.isArray(e.words)) {
        committedWords.push(...e.words);
        openWords = [];
        tailWords = [];
      } else if (e.type === "replace" && Array.isArray(e.words)) {
        committedWords = [...e.words];
        openWords = [];
        tailWords = [];
      } else if (e.type === "partial") {
        openWords = Array.isArray(e.open) ? e.open : [];
        tailWords = Array.isArray(e.tail) ? e.tail : [];
      }
    }
  }

  function currentTexts() {
    const finalText = wordsToText(committedWords);
    const interimText = wordsToText([...openWords, ...tailWords]);
    return { finalText, interimText };
  }

  async function ensureReady(onProgress) {
    if (ready && worker) return true;
    if (bootPromise) return bootPromise;
    if (!isSupported()) throw new Error("On-device TinyASR requires WebAssembly + Web Workers.");

    bootPromise = (async () => {
      const report = (stage, loaded, total) => {
        if (typeof onProgress === "function") {
          const pct = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
          onProgress({
            stage,
            pct,
            loadedMb: (loaded / (1024 * 1024)).toFixed(1),
            totalMb: (total / (1024 * 1024)).toFixed(1),
          });
        }
      };

      const estTotal = 35_024_000;
      let bWasm = 0, bVad = 0, bModel = 0;
      const pushProg = (stage) => report(stage, bWasm + bVad + bModel, estTotal);

      let wasmBuf = null;
      try {
        const relaxed = await fetchCached(WASM_RELAXED_FILE, (l) => { bWasm = l; pushProg("Downloading engine…"); });
        if (WebAssembly.validate(relaxed)) wasmBuf = relaxed;
      } catch (_) {}
      if (!wasmBuf) {
        wasmBuf = await fetchCached(WASM_FILE, (l) => { bWasm = l; pushProg("Downloading engine…"); });
      }

      const [vadGz, modelGz] = await Promise.all([
        fetchCached(VAD_FILE, (l) => { bVad = l; pushProg("Downloading Silero VAD…"); }),
        fetchCached(MODEL_FILE, (l) => { bModel = l; pushProg("Downloading speech model…"); }),
      ]);

      report("Loading model into memory…", estTotal, estTotal);
      const [vadBuf, modelBuf] = await Promise.all([gunzip(vadGz), gunzip(modelGz)]);

      const wBlob = new Blob([WORKER_SRC], { type: "application/javascript" });
      const wUrl = URL.createObjectURL(wBlob);
      const w = new Worker(wUrl);
      URL.revokeObjectURL(wUrl);

      await new Promise((resolve, reject) => {
        w.onmessage = (ev) => {
          const msg = ev.data || {};
          if (msg.type === "ready") {
            ready = true;
            resolve(true);
          } else if (msg.type === "events") {
            applyEvents(msg.ev);
            if (activeSession && typeof activeSession.onResult === "function") {
              const { finalText, interimText } = currentTexts();
              activeSession.onResult(finalText, interimText);
            }
          } else if (msg.type === "stopped") {
            applyEvents(msg.ev);
            const { finalText, interimText } = currentTexts();
            const full = [finalText, interimText].filter(Boolean).join(" ").trim();
            if (stopResolver) {
              const r = stopResolver;
              stopResolver = null;
              r(full);
            }
          } else if (msg.type === "error") {
            const err = new Error(msg.message || "TinyASR worker error");
            if (!ready) reject(err);
            else if (activeSession && typeof activeSession.onError === "function") activeSession.onError(err);
            if (stopResolver) {
              const r = stopResolver;
              stopResolver = null;
              r(currentTexts().finalText);
            }
          }
        };
        w.onerror = (e) => {
          const err = new Error(e?.message || "TinyASR worker crashed");
          if (!ready) reject(err);
          else if (activeSession && typeof activeSession.onError === "function") activeSession.onError(err);
        };
        w.postMessage({ type: "init", wasm: wasmBuf, vad: vadBuf, model: modelBuf }, [wasmBuf, vadBuf, modelBuf]);
      });

      worker = w;
      if (typeof onProgress === "function") {
        onProgress({ stage: "Ready · On-Device", pct: 100, loadedMb: "34.0", totalMb: "34.0" });
      }
      return true;
    })().catch((err) => {
      bootPromise = null;
      ready = false;
      throw err;
    });

    return bootPromise;
  }

  async function startListening(opts = {}) {
    await ensureReady(opts.onProgress);
    if (activeSession) await stopListening();

    committedWords = [];
    openWords = [];
    tailWords = [];

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    if (ctx.state === "suspended") await ctx.resume();

    const onChunk = (pcm16k) => {
      if (!activeSession || !worker) return;
      if (typeof opts.onLevel === "function") {
        let sum = 0;
        for (let i = 0; i < pcm16k.length; i++) sum += pcm16k[i] * pcm16k[i];
        const rms = Math.sqrt(sum / Math.max(1, pcm16k.length));
        opts.onLevel(Math.min(1, rms * 4.5));
      }
      worker.postMessage({ type: "audio", pcm: pcm16k }, [pcm16k.buffer]);
    };

    const src = ctx.createMediaStreamSource(stream);
    let node = null;

    if (ctx.audioWorklet && typeof AudioWorkletNode === "function") {
      try {
        const modUrl = URL.createObjectURL(new Blob([WORKLET_SRC], { type: "application/javascript" }));
        await ctx.audioWorklet.addModule(modUrl);
        URL.revokeObjectURL(modUrl);
        node = new AudioWorkletNode(ctx, "vh-resample-16k");
        node.port.onmessage = (ev) => onChunk(ev.data);
        src.connect(node);
      } catch (_) {
        node = null;
      }
    }

    if (!node) {
      // Fallback for older browsers without AudioWorklet
      const ratio = ctx.sampleRate / 16000;
      const sp = ctx.createScriptProcessor(4096, 1, 1);
      let acc = [];
      sp.onaudioprocess = (e) => {
        const ch = e.inputBuffer.getChannelData(0);
        for (let t = 0; t < ch.length - 1; t += ratio) {
          const k = Math.floor(t);
          const f = t - k;
          acc.push(ch[k] + (ch[k + 1] - ch[k]) * f);
        }
        if (acc.length >= 640) {
          const out = Float32Array.from(acc);
          acc = [];
          onChunk(out);
        }
      };
      src.connect(sp);
      sp.connect(ctx.destination);
      node = sp;
    }

    activeSession = {
      stream,
      ctx,
      src,
      node,
      onResult: opts.onResult,
      onError: opts.onError,
    };

    worker.postMessage({ type: "start", lang: opts.lang || "en" });
    return activeSession;
  }

  async function stopListening() {
    const sess = activeSession;
    activeSession = null;
    if (sess) {
      try { sess.node?.disconnect(); } catch (_) {}
      try { sess.src?.disconnect(); } catch (_) {}
      try { sess.stream?.getTracks().forEach((t) => t.stop()); } catch (_) {}
      try { await sess.ctx?.close(); } catch (_) {}
    }
    if (!worker || !ready) return currentTexts().finalText;
    return new Promise((resolve) => {
      stopResolver = resolve;
      const guard = setTimeout(() => {
        if (stopResolver === resolve) {
          stopResolver = null;
          const { finalText, interimText } = currentTexts();
          resolve([finalText, interimText].filter(Boolean).join(" ").trim());
        }
      }, 2500);
      const origResolve = resolve;
      stopResolver = (txt) => {
        clearTimeout(guard);
        origResolve(txt);
      };
      worker.postMessage({ type: "stop" });
    });
  }

  window.VoiceHarnessTinyASR = {
    setBasePath(p) { basePath = p.endsWith("/") ? p : p + "/"; },
    isSupported,
    isReady: () => Boolean(ready && worker),
    isCached,
    ensureReady,
    startListening,
    stopListening,
    clearCache,
  };
})();
