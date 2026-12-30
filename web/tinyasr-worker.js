/**
 * Voice Harness — On-Device TinyASR WebAssembly Worker
 * Runs Telegram's Apache-2.0 TinyASR (INT4 Zipformer + Silero VAD) off the main thread.
 */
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
const cstr = (s) => put(new TextEncoder().encode((s || "") + "\0"));
const free = ([p, n]) => x.tinyasr_dealloc(p, n);
const withPcm = (a, f) => {
  const p = x.tinyasr_alloc(a.length * 4);
  new Float32Array(MEM.buffer, p, a.length).set(a);
  try {
    return f(p);
  } finally {
    x.tinyasr_dealloc(p, a.length * 4);
  }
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
      if (S) {
        try { x.tinyasr_session_free(S); } catch (_) {}
        S = 0;
      }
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
      const pcm = m.pcm instanceof Float32Array ? m.pcm : new Float32Array(m.pcm);
      const raw = str(withPcm(pcm, (p) => x.tinyasr_session_push(S, p, pcm.length)));
      if (raw && raw !== "[]") postMessage({ type: "events", ev: JSON.parse(raw) });
    } else if (m.type === "stop") {
      const evs = finishSession();
      postMessage({ type: "stopped", ev: evs });
    } else if (m.type === "abort") {
      if (S) {
        try { x.tinyasr_session_free(S); } catch (_) {}
        S = 0;
      }
      postMessage({ type: "aborted" });
    }
  } catch (err) {
    postMessage({ type: "error", message: String(err && err.message ? err.message : err) });
  }
};
