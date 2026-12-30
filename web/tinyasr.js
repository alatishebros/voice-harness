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

  // Detect script base directory ("/static/" on mic.voiceharness.ai, "/" on Desktop WebView)
  const SCRIPT_DIR = (() => {
    try {
      const cur = document.currentScript && document.currentScript.src;
      if (cur) return new URL(".", cur).pathname;
    } catch (_) {}
    return "/static/";
  })();

  const WORKER_FALLBACK_SRC = `
let x=null,MEM=null,M=0,S=0;const BEAM=1;
const mem=()=>new Uint8Array(MEM.buffer);
const str=(p)=>{if(!p)return"";const m=mem();let e=p;while(m[e])e++;return new TextDecoder().decode(m.slice(p,e));};
const put=(b)=>{const p=x.tinyasr_alloc(b.length);mem().set(b,p);return[p,b.length];};
const cstr=(s)=>put(new TextEncoder().encode((s||"")+"\\0"));
const free=([p,n])=>x.tinyasr_dealloc(p,n);
const withPcm=(a,f)=>{const p=x.tinyasr_alloc(a.length*4);new Float32Array(MEM.buffer,p,a.length).set(a);try{return f(p);}finally{x.tinyasr_dealloc(p,a.length*4);}};
const finishSession=()=>{if(!S)return[];const raw=str(x.tinyasr_session_finish(S));x.tinyasr_session_free(S);S=0;return raw?JSON.parse(raw):[];};
onmessage=(ev)=>{const m=ev.data||{};try{
if(m.type==="init"){const mod=new WebAssembly.Module(m.wasm);const inst=new WebAssembly.Instance(mod,{env:{now:()=>performance.now()/1000}});x=inst.exports;MEM=x.memory;const a=put(new Uint8Array(m.model)),v=put(new Uint8Array(m.vad)),err=x.tinyasr_alloc(256);mem()[err]=0;M=x.tinyasr_load(a[0],a[1],v[0],v[1],err,256);free(a);free(v);const eMsg=str(err);x.tinyasr_dealloc(err,256);if(!M)throw new Error(eMsg||"Failed to load TinyASR model");postMessage({type:"ready"});}
else if(m.type==="start"){if(S){try{x.tinyasr_session_free(S);}catch(_){}S=0;}const l=cstr(m.lang||"en"),err=x.tinyasr_alloc(512);mem()[err]=0;S=x.tinyasr_session_new(M,l[0],x.tinyasr_clock(),BEAM,0,err,512);const eMsg=str(err);free(l);x.tinyasr_dealloc(err,512);if(!S)throw new Error(eMsg||"Failed to start TinyASR session");postMessage({type:"started"});}
else if(m.type==="audio"){if(!S)return;const pcm=m.pcm instanceof Float32Array?m.pcm:new Float32Array(m.pcm);const raw=str(withPcm(pcm,(p)=>x.tinyasr_session_push(S,p,pcm.length)));if(raw&&raw!=="[]")postMessage({type:"events",ev:JSON.parse(raw)});}
else if(m.type==="stop"){postMessage({type:"stopped",ev:finishSession()});}
else if(m.type==="abort"){if(S){try{x.tinyasr_session_free(S);}catch(_){}S=0;}postMessage({type:"aborted"});}
}catch(err){postMessage({type:"error",message:String(err&&err.message?err.message:err)});}};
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
    const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
    // Already decompressed (e.g., Content-Encoding auto-decoded by browser/proxy)
    if (head.length < 2 || head[0] !== 0x1f || head[1] !== 0x8b) return buf;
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
  let workerUrl = SCRIPT_DIR + "tinyasr-worker.js";
  let workletUrl = SCRIPT_DIR + "tinyasr-worklet.js";
  let worker = null;
  let ready = false;
  let bootPromise = null;
  let activeSession = null;
  let stopResolver = null;
  let sessionSeq = 0;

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
          if (buf.byteLength > 0) {
            if (onChunk) onChunk(buf.byteLength, buf.byteLength);
            return buf;
          }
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
    if ("caches" in window && buf.byteLength > 0) {
      try {
        const cache = await caches.open(CACHE_NAME);
        await cache.put(
          url,
          new Response(buf.slice(0), { headers: { "Content-Type": "application/octet-stream" } })
        );
      } catch (_) {}
    }
    return buf;
  }

  async function isCached() {
    if (!("caches" in window)) return false;
    try {
      const cache = await caches.open(CACHE_NAME);
      const [m, v, w1, w2] = await Promise.all([
        cache.match(basePath + MODEL_FILE),
        cache.match(basePath + VAD_FILE),
        cache.match(basePath + WASM_RELAXED_FILE),
        cache.match(basePath + WASM_FILE),
      ]);
      return Boolean(m && v && (w1 || w2));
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

  function createWorkerInstance() {
    // Prefer real same-origin worker script (100% CSP 'self' compliant across Safari/Chrome/WebView)
    try {
      return { w: new Worker(workerUrl), revoke: null };
    } catch (_) {
      const blobUrl = URL.createObjectURL(new Blob([WORKER_FALLBACK_SRC], { type: "application/javascript" }));
      const w = new Worker(blobUrl);
      // WebKit/Safari needs the blob URL alive until after first message or error
      const revoke = () => { try { URL.revokeObjectURL(blobUrl); } catch (_) {} };
      w.addEventListener("message", revoke, { once: true });
      w.addEventListener("error", revoke, { once: true });
      return { w, revoke };
    }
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

      const { w } = createWorkerInstance();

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
              const { finalText, interimText } = currentTexts();
              r([finalText, interimText].filter(Boolean).join(" ").trim());
            }
          }
        };
        w.onerror = (e) => {
          const err = new Error(e?.message || "TinyASR worker failed to start");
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

  function releaseAudio(sess) {
    if (!sess) return;
    try { sess.node?.disconnect(); } catch (_) {}
    try { sess.silentGain?.disconnect(); } catch (_) {}
    try { sess.src?.disconnect(); } catch (_) {}
    try { sess.stream?.getTracks().forEach((t) => t.stop()); } catch (_) {}
    try { sess.ctx?.close?.(); } catch (_) {}
    sess.node = null;
    sess.silentGain = null;
    sess.src = null;
    sess.stream = null;
    sess.ctx = null;
  }

  async function startListening(opts = {}) {
    if (activeSession) {
      await stopListening({ cancel: true });
    }

    const mySeq = ++sessionSeq;
    committedWords = [];
    openWords = [];
    tailWords = [];

    const sess = {
      seq: mySeq,
      lang: opts.lang || "en",
      stream: null,
      ctx: null,
      src: null,
      node: null,
      silentGain: null,
      onResult: opts.onResult,
      onError: opts.onError,
      workerStarted: false,
      stopped: false,
      cancelled: false,
      pendingChunks: [],
      booting: null,
    };
    activeSession = sess;

    // 1. Kick off model boot in parallel immediately (does NOT block user gesture!)
    const readyProm = ensureReady(opts.onProgress);
    sess.booting = readyProm;

    // 2. Acquire mic & AudioContext IMMEDIATELY inside user tap/hold gesture (critical for Safari/iOS!)
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    sess.ctx = ctx;
    // Start resume synchronously inside user gesture
    const resumeProm = ctx.state === "suspended" ? ctx.resume().catch(() => {}) : Promise.resolve();

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e1) {
      // Fallback to unconstrained audio if device rejects constraints
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    }

    await resumeProm;
    if (sess.cancelled || sess.seq !== sessionSeq) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      releaseAudio(sess);
      return null;
    }

    sess.stream = stream;
    if (ctx.state === "suspended") {
      try { await ctx.resume(); } catch (_) {}
    }

    const onChunk = (pcm16k) => {
      if (sess.stopped || sess.cancelled || sess.seq !== sessionSeq) return;
      if (typeof opts.onLevel === "function") {
        let sum = 0;
        for (let i = 0; i < pcm16k.length; i++) sum += pcm16k[i] * pcm16k[i];
        const rms = Math.sqrt(sum / Math.max(1, pcm16k.length));
        opts.onLevel(Math.min(1, rms * 4.5));
      }
      if (sess.workerStarted && worker && ready) {
        worker.postMessage({ type: "audio", pcm: pcm16k }, [pcm16k.buffer]);
      } else {
        // Buffer audio while WASM finishes warming up (~0-1s on cold load) so ZERO speech is lost!
        sess.pendingChunks.push(pcm16k);
      }
    };

    const src = ctx.createMediaStreamSource(stream);
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(ctx.destination);
    sess.src = src;
    sess.silentGain = silentGain;

    let node = null;
    if (ctx.audioWorklet && typeof AudioWorkletNode === "function") {
      try {
        // Load real same-origin worklet script (never blocked by script-src 'self' CSP!)
        await ctx.audioWorklet.addModule(workletUrl);
        if (sess.cancelled || sess.seq !== sessionSeq) {
          releaseAudio(sess);
          return null;
        }
        node = new AudioWorkletNode(ctx, "vh-resample-16k");
        node.port.onmessage = (ev) => onChunk(ev.data);
        src.connect(node);
        node.connect(silentGain);
      } catch (e) {
        console.warn("[TinyASR] AudioWorklet fallback to ScriptProcessor:", e);
        node = null;
      }
    }

    if (!node) {
      const ratio = ctx.sampleRate / 16000;
      const sp = ctx.createScriptProcessor(4096, 1, 1);
      let acc = [];
      let pos = 0;
      let prev = 0;
      sp.onaudioprocess = (e) => {
        const ch = e.inputBuffer.getChannelData(0);
        const n = ch.length;
        let t = pos;
        while (t < n - 1) {
          const k = Math.floor(t);
          const f = t - k;
          const a = k < 0 ? prev : ch[k];
          acc.push(a + (ch[k + 1] - a) * f);
          t += ratio;
        }
        pos = t - n;
        prev = ch[n - 1];
        if (acc.length >= 640) {
          const out = Float32Array.from(acc);
          acc = [];
          onChunk(out);
        }
      };
      src.connect(sp);
      sp.connect(silentGain);
      node = sp;
    }
    sess.node = node;

    // 3. Wait for WASM worker (instant if pre-warmed!), then start session & flush buffered PCM
    await readyProm;
    if (sess.cancelled || sess.seq !== sessionSeq) {
      releaseAudio(sess);
      return null;
    }
    // If stopListening(cancel=false) was ALREADY called while model was still warming up,
    // stopListening handles flushing pendingChunks itself!
    if (sess.stopped) {
      return sess;
    }

    worker.postMessage({ type: "start", lang: sess.lang });
    sess.workerStarted = true;
    while (sess.pendingChunks.length) {
      const ch = sess.pendingChunks.shift();
      worker.postMessage({ type: "audio", pcm: ch }, [ch.buffer]);
    }
    return sess;
  }

  async function stopListening(opts = {}) {
    const cancel = Boolean(opts && opts.cancel);
    const sess = activeSession;
    activeSession = null;
    sessionSeq++;

    if (sess) {
      sess.stopped = true;
      sess.cancelled = cancel;
      releaseAudio(sess);
    }

    if (cancel) {
      if (stopResolver) {
        const r = stopResolver;
        stopResolver = null;
        r("");
      }
      if (worker && ready) {
        try { worker.postMessage({ type: "abort" }); } catch (_) {}
      }
      return "";
    }

    // If user spoke & released BEFORE model finished warming up, wait for boot and decode buffered PCM!
    if (sess && !sess.workerStarted && sess.pendingChunks.length > 0 && sess.booting) {
      try {
        await sess.booting;
        if (worker && ready) {
          worker.postMessage({ type: "start", lang: sess.lang || "en" });
          sess.workerStarted = true;
          while (sess.pendingChunks.length) {
            const ch = sess.pendingChunks.shift();
            worker.postMessage({ type: "audio", pcm: ch }, [ch.buffer]);
          }
        }
      } catch (_) {
        return "";
      }
    }

    if (!worker || !ready || (sess && !sess.workerStarted)) {
      const { finalText, interimText } = currentTexts();
      return [finalText, interimText].filter(Boolean).join(" ").trim();
    }

    return new Promise((resolve) => {
      const guard = setTimeout(() => {
        if (stopResolver === finish) {
          stopResolver = null;
          const { finalText, interimText } = currentTexts();
          resolve([finalText, interimText].filter(Boolean).join(" ").trim());
        }
      }, 3000);
      const finish = (txt) => {
        clearTimeout(guard);
        resolve(txt);
      };
      stopResolver = finish;
      worker.postMessage({ type: "stop" });
    });
  }

  window.VoiceHarnessTinyASR = {
    setBasePath(p) { basePath = p.endsWith("/") ? p : p + "/"; },
    setScriptDir(d) {
      const dir = d.endsWith("/") ? d : d + "/";
      workerUrl = dir + "tinyasr-worker.js";
      workletUrl = dir + "tinyasr-worklet.js";
    },
    isSupported,
    isReady: () => Boolean(ready && worker),
    isCached,
    ensureReady,
    startListening,
    stopListening,
    clearCache,
  };
})();
