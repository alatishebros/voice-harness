(() => {
  const $ = (id) => document.getElementById(id);
  let mode = "direct";
  let state = null;
  let ws = null;
  let autoSpeak = localStorage.getItem("vh_autospeak") !== "0";
  // Always-On Voice Wake starts OFF by default; Auto-Send on Silence respects user's saved choice (default OFF)
  let handsFree = localStorage.getItem("vh_handsfree") === "1";
  let autoCorrect = localStorage.getItem("vh_autocorrect") !== "0";
  let autoWakeUp = false;
  try {
    localStorage.setItem("vh_autowake", "0");
  } catch (_) {}
  const savedAgentRaw = (localStorage.getItem("vh_agent_name") || "").trim();
  const initialAgentName = !savedAgentRaw || savedAgentRaw.toLowerCase() === "big mic" ? "Mic" : savedAgentRaw;
  if (savedAgentRaw.toLowerCase() === "big mic") localStorage.setItem("vh_agent_name", "Mic");
  let userProfile = {
    agent_name: initialAgentName,
    user_name: localStorage.getItem("vh_user_name") || "",
    wake_words: localStorage.getItem("vh_wake_words") || "",
  };
  let voiceGender = localStorage.getItem("vh_voice_gender") === "male" ? "male" : "female";
  let voiceTone = localStorage.getItem("vh_voice_tone") === "upbeat" ? "upbeat" : "calm";
  let voiceLang = localStorage.getItem("vh_voice_lang") || "en-US";
  let srForceEn = false;
  const safeSrLang = (l) => (srForceEn || !l || l === "en-NG" || l === "yo-NG") ? "en-US" : l;
  let historySearchQuery = "";
  // No-teleprompt Signals & Pretexts view by default; toggleable to Delayed Deep-Correct Teleprompt in Settings
  let showTeleprompt = localStorage.getItem("vh_teleprompt") === "live";
  let processingModeActive = false;
  let pretextCycleTimer = null;
  let pretextHasRealStep = false;
  let voiceSignalOverride = null;
  let voiceSignalTimer = null;
  let activeListenPlaceholder = "Go ahead — I'm listening…";
  let activeHearingPretext = "Listening closely…";
  let srReceivedResultInTurn = false;
  let iosPreferMediaRecorder = false;
  let isFollowUpWindow = false;
  let followUpIdleTimer = null;
  let postReplyListenTimer = null;
  let wsPingInterval = null;
  let wsPongWatchdog = null;
  let wsConnGen = 0;
  let wsReconnectAttempts = 0;
  let wsPongResolvers = [];
  let cachedCryptoKeyId = "";
  let cachedPinHash = "";
  let lastWsRxAt = 0;
  let lastDeliveredTurnId = "";
  let inFlightClientReqId = "";
  let inFlightPromptText = "";
  let inFlightPromptSource = "voice";
  let inFlightSentAt = 0;
  let activeRunStartedAt = 0;
  let activeRunLastProgressAt = 0;
  let relayConnectResolvers = [];
  let autoGoCueTimer = null;
  let voiceBankClips = {};
  let voiceBankLoadedKey = "";
  let voiceBankFetchingKey = "";
  const voiceBankLastIdx = {};
  let suggestionRotatorTimer = null;
  let suggestionCursor = 0;
  let wakeRec = null;
  let wakeRestartTimer = null;
  let wakeIdleAckTimer = null;
  let srHealthTimer = null;
  let srZombieTimer = null;
  let srStartDelayTimer = null;
  let cancelStageCloseTimer = null;
  let reqAckWatchdogTimer = null;
  let reqStallWatchdogTimer = null;
  let lastDeepRefineAt = 0;
  let wakeRetryCount = 0;
  let lastSrStopTs = 0;
  let lastAudioStopAt = 0;
  let lastSrResultLen = 0;
  let lastRawSlotIdx = -1;
  let lastRawSlotLen = 0;
  let wakeRecHeardResult = false;
  let iosInterimCmdTimer = null;
  let pendingStopSafetyTimer = null;
  let needsIosMicPrime = false;
  let sharedAudioCtx = null;
  let activeAudioSource = null;
  let audioPlaybackGen = 0;
  const spokenTurnIds = new Set();
  let pendingReplySpeechTimer = null;
  let pendingReplySpeechTurnId = "";
  const IS_IOS = /iPad|iPhone|iPod/i.test(navigator.userAgent || "") || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const IS_ANDROID = /Android/i.test(navigator.userAgent || "");
  const APP_BUILD = "v75";
  let lastSrDiag = "idle";

  function recordSrDiag(tag) {
    lastSrDiag = `${tag}@${new Date().toLocaleTimeString([], { hour12: false, minute: "2-digit", second: "2-digit" })}`;
    const el = $("vh-voice-diag");
    if (el) {
      const acState = sharedAudioCtx ? sharedAudioCtx.state : "none";
      el.textContent = `${APP_BUILD} · ${IS_IOS ? "iOS" : (IS_ANDROID ? "Android" : "Web")} · SR:${lastSrDiag} · AC:${acState} · wake:${wakeRec ? "on" : "off"} · cmd:${speechRec ? "on" : "off"}`;
    }
  }

  function getClientUid() {
    try {
      let uid = (localStorage.getItem("vh_client_uid") || "").trim();
      if (!uid || uid.length < 8) {
        uid = "web_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
        localStorage.setItem("vh_client_uid", uid);
      }
      return uid;
    } catch (_) {
      return "web_ephemeral";
    }
  }

  // Clean-exit helper: abort() immediately frees Android/desktop SpeechRecognizer for back-to-back taps;
  // on iOS Safari, stop() cleanly flushes SFSpeechAudioBufferRecognitionRequest.endAudio() without
  // starting a spurious session or locking SFSpeechRecognizer for 60s.
  function safeStopRec(rec) {
    if (!rec) return;
    lastSrStopTs = Date.now();
    try {
      rec.onstart = null;
      rec.onaudiostart = null;
      rec.onspeechstart = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      if (IS_IOS) {
        rec.stop();
      } else if (typeof rec.abort === "function") {
        rec.abort();
      } else {
        rec.stop();
      }
    } catch (_) {
      try { rec.stop(); } catch (__) {}
    }
  }

  // Synchronously release audio playback focus before binding the microphone.
  // On iOS Safari, NEVER suspend or close sharedAudioCtx: keeping the gesture-unlocked WebAudio
  // context running allows async WebSocket TTS replies to play via AudioBufferSourceNode without
  // ever falling back to HTML5 <audio> (which locks iOS AVAudioSession out of recording).
  function releaseAudioOutputForMic() {
    try {
      // Keep the gesture-unlocked context alive on iOS and Android so the ack/reply
      // can start after SpeechRecognition without needing a second tap.
      if (!IS_IOS && !IS_ANDROID && sharedAudioCtx && sharedAudioCtx.state === "running") {
        sharedAudioCtx.suspend().catch(() => {});
      }
    } catch (_) {}
    try {
      if (ttsAudioEl && !ttsAudioEl.paused) {
        ttsAudioEl.pause();
        ttsAudioEl.currentTime = 0;
      }
    } catch (_) {}
  }

  // Force iOS Safari AVAudioSession out of playback/zombie lock back into recording mode
  async function primeIosMicSession() {
    if (!IS_IOS || !navigator.mediaDevices?.getUserMedia) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      await new Promise((r) => setTimeout(r, 190));
      needsIosMicPrime = false;
    } catch (_) {}
  }

  function getSharedAudioCtx() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!sharedAudioCtx) {
      try { sharedAudioCtx = new AC(); } catch (_) { return null; }
    }
    if (sharedAudioCtx.state === "suspended" || sharedAudioCtx.state === "interrupted") {
      sharedAudioCtx.resume().catch(() => {});
    }
    return sharedAudioCtx;
  }

  async function ensureAudioCtxRunning() {
    const ctx = getSharedAudioCtx();
    if (!ctx) return null;
    if (ctx.state !== "running") {
      try {
        await Promise.race([
          ctx.resume().catch(() => {}),
          new Promise((r) => setTimeout(r, 450)),
        ]);
      } catch (_) {}
    }
    if (ctx.state !== "running") {
      try {
        await Promise.race([
          ctx.resume().catch(() => {}),
          new Promise((r) => setTimeout(r, 450)),
        ]);
      } catch (_) {}
    }
    return ctx;
  }

  async function waitForAndroidPlaybackSlot() {
    if (!IS_ANDROID) return;
    const waitMs = 240 - (Date.now() - lastSrStopTs);
    if (waitMs > 0 && waitMs <= 240) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  let handsFreeResumeTimer = null;
  let vadSpeechDetected = false;
  let vadSilenceSince = 0;
  let token = localStorage.getItem("vh_token") || "";
  let currentDevice = null;
  let e2eeKey = null;
  let relayUsesE2ee = false;
  let pendingReqs = new Map();
  let mediaRecorder = null;
  let audioChunks = [];
  let speechRec = null;
  let previewRec = null;
  let recording = false;
  let voiceCancelled = false;
  let activeAudio = null;
  let relayReconnectTimer = null;
  let relayManualClose = false;
  let lastScreenPngB64 = "";
  let lastScreenMime = "image/png";
  let lastScreenCaption = "PC Desktop";
  let screenPeekGen = 0;
  let lastDiffRawText = "";
  let deviceLookupSeq = 0;
  let typingOpen = false;
  let menuPinned = false;
  let idleMinutes = (() => {
    const raw = localStorage.getItem("vh_idle_mins");
    const n = raw === null ? 10 : Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 10;
  })();
  let lastActivityAt = Date.now();
  let autoArchivedInitial = false;
  let activeArchiveId = null;

  // Live audio visualizer & timer handles
  let audioCtx = null;
  let analyser = null;
  let vizRaf = null;
  let voiceTimerIv = null;
  let voiceStartTs = 0;
  let lastTranscriptKey = "";
  let voiceFinalBuf = "";
  let voiceInterimBuf = "";
  let draftHistory = [];
  let voiceHoldMode = false;
  let voiceFromWake = false;
  let voiceSubmitted = false;
  let pendingSubmitOnEnd = false;
  let lastMicSubmitAt = 0;
  let relayHostOnline = false;
  let pendingOptimisticTurnId = null;
  let signOffTimer = null;
  let silenceAutoTimer = null;
  let ledFlashTimer = null;
  let replyModeActive = false;
  let lastReplyText = "";
  let lastReplyAudio = null;
  let lastReplyBuffer = null;
  let activeRunTurnId = null;
  let lastInterruptTs = 0;
  const cancelledTurnIds = new Set();
  let milestoneTimer1 = null;
  let milestoneTimer2 = null;
  let milestoneSpokenCount = 0;
  let lastMilestoneStep = "";
  let qrCamStream = null;
  let qrScanRaf = null;
  let wakeLockSentinel = null;
  let autoSpeakOnConnect = false;
  let orbHoldTimer = null;
  let orbPushToTalk = false;
  let orbLastPttReleaseAt = 0;
  let lastSpeechPulseAt = 0;
  let srRestartTimer = null;
  let liveRefineTimer = null;
  let refineSeq = 0;
  let lastRefinedSource = "";
  let lastRefinedOutput = "";
  let liveCorrection = null;

  function applyLiveCorrection(raw) {
    let s = quickLocalCorrect(raw);
    if (liveCorrection && s.toLowerCase().startsWith(liveCorrection.raw.toLowerCase())) {
      s = liveCorrection.refined + s.slice(liveCorrection.raw.length);
    }
    return s;
  }

  const QUICK_CORRECTIONS = [
    [/\bvoice\s+(?:honest|harnest|harnis|harnes|artists?)\b/gi, "Voice Harness"],
    [/\bget\s+(status|diff|commit|push|pull|log|branch|checkout|stash|reset|merge|rebase)\b/gi, "git $1"],
    [/\bpie\s*test\b/gi, "pytest"],
    [/\bread\s+me\b/gi, "README"],
    [/\bnode\s+jay\s*ess\b/gi, "Node.js"],
    [/\bcloud\s+flare\b/gi, "Cloudflare"],
    [/\bhey\s+mike\b/gi, "Hey Mic"],
  ];

  // Collapse repeated thinking stutters ("then then then" -> "then", "and and" -> "and")
  function dedupConsecutiveWords(raw) {
    return String(raw || "")
      .replace(/\b([a-zA-Z]{2,})(?:[\s,]+\1\b)+/gi, "$1")
      .replace(/\s+/g, " ")
      .trim();
  }

  // Collapse Android Chrome repeated multi-word progressive phrases inside a single string
  // e.g. "are you are you connect are you connected to the computer are you connected to the home computer" -> "are you connected to the home computer"
  function dedupRepeatedPhrases(raw) {
    let words = String(raw || "").replace(/\s+/g, " ").trim().split(/\s+/).filter(Boolean);
    if (words.length < 4) return words.join(" ");
    const normWord = (w) => w.toLowerCase().replace(/^[^\w']+|[^\w']+$/g, "");
    const wordMatch = (a, b, allowPrefix) => {
      if (!a || !b) return false;
      if (a === b) return true;
      return allowPrefix && a.length >= 3 && b.length >= 3 && (b.startsWith(a) || a.startsWith(b));
    };
    let changed = true;
    let guard = 0;
    while (changed && guard++ < 24) {
      changed = false;
      const norms = words.map(normWord);
      outer: for (let i = 0; i < words.length - 3; i++) {
        if (!norms[i] || !norms[i + 1]) continue;
        const maxJ = Math.min(words.length - 2, i + 16);
        for (let j = i + 2; j <= maxJ; j++) {
          // Require identical 2-word anchor at the start of both spans
          if (norms[j] !== norms[i] || norms[j + 1] !== norms[i + 1]) continue;
          const span = j - i;
          // Check if earlier span [i..j-1] is an earlier partial/revised copy of [j..j+span+3]
          const searchEnd = Math.min(words.length, j + span + 4);
          let matched = 2;
          let bPos = j + 2;
          for (let aPos = i + 2; aPos < j && bPos < searchEnd; aPos++) {
            const isLast = aPos === j - 1;
            let found = -1;
            for (let scan = bPos; scan < searchEnd; scan++) {
              if (wordMatch(norms[aPos], norms[scan], isLast || span >= 4)) {
                found = scan;
                break;
              }
            }
            if (found >= 0) {
              matched++;
              bPos = found + 1;
            }
          }
          const needed = span <= 3 ? span : Math.ceil(span * 0.8);
          if (matched >= needed) {
            words.splice(i, span);
            changed = true;
            break outer;
          }
        }
      }
    }
    return words.join(" ");
  }

  // Strip conversational sentence starters ("so ...", "ok ...", "okay ...") when starting a command
  function stripLeadingCommandFillers(raw) {
    return String(raw || "")
      .replace(/^(?:(?:so|ok(?:ay)?)[,\s]+)+(?=\S)/i, "")
      .trim();
  }

  function quickLocalCorrect(raw) {
    let s = dedupRepeatedPhrases(dedupConsecutiveWords(String(raw || "")));
    s = stripLeadingCommandFillers(s);
    for (const [re, rep] of QUICK_CORRECTIONS) {
      s = s.replace(re, rep);
    }
    return dedupRepeatedPhrases(s).replace(/\s+/g, " ").trim();
  }

  // --- Agent Persona & Dynamic Wake-Up Phrase Engine ---
  function getAgentName() {
    return (userProfile.agent_name || "Mic").trim() || "Mic";
  }

  function getShortAgentName(name = getAgentName()) {
    const parts = String(name || "Mic").trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 2 && /^(big|lil|little|my|hey|the|mr|ms|dr)$/i.test(parts[0])) {
      return parts[parts.length - 1];
    }
    return parts.join(" ") || "Mic";
  }

  function expandPhoneticVariants(phrase) {
    const clean = String(phrase || "").trim().replace(/\s+/g, " ");
    if (!clean) return [];
    const out = new Set([clean]);
    if (/\bmic\b/i.test(clean)) {
      out.add(clean.replace(/\bmic\b/gi, "mike"));
      out.add(clean.replace(/\bmic\b/gi, "mick"));
      out.add(clean.replace(/\bmic\b/gi, "mac"));
      out.add(clean.replace(/\bmic\b/gi, "myke"));
      out.add(clean.replace(/\bmic\b/gi, "mark"));
    }
    if (/\bmike\b/i.test(clean)) {
      out.add(clean.replace(/\bmike\b/gi, "mic"));
    }
    if (/^hey\s+/i.test(clean)) {
      out.add(clean.replace(/^hey\s+/i, "hi "));
      out.add(clean.replace(/^hey\s+/i, "a "));
    }
    return Array.from(out);
  }

  function getActiveWakePhrases() {
    const customRaw = String(userProfile.wake_words || "").trim();
    const base = [];
    if (customRaw) {
      customRaw.split(/[,;\n]+/).forEach((p) => {
        const s = p.trim();
        if (s.length >= 2) base.push(s);
      });
    } else {
      const full = getAgentName();
      const short = getShortAgentName(full);
      base.push(`Hey ${short}`, `My ${short}`);
      if (short.toLowerCase() !== full.toLowerCase()) {
        base.push(`Hey ${full}`, `My ${full}`);
      }
    }
    const expanded = [];
    const seen = new Set();
    const matchBase = [...base];
    if (!customRaw && getShortAgentName(getAgentName()).toLowerCase() === "mic") {
      matchBase.push("Hey Big Mic", "My Big Mic");
    }
    matchBase.forEach((p) => {
      expandPhoneticVariants(p).forEach((v) => {
        const key = v.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          expanded.push(v);
        }
      });
    });
    // Match longest phrases first so "Hey Big Mic" matches before "Hey Mic"
    expanded.sort((a, b) => b.length - a.length);
    return { display: base.slice(0, 4), matchers: expanded };
  }

  function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function matchWakePhrase(transcript) {
    const raw = String(transcript || "");
    if (!raw.trim()) return { matched: false, phrase: "", remainder: raw.trim(), consumedLen: 0 };
    const { matchers } = getActiveWakePhrases();
    let best = null;
    for (const phrase of matchers) {
      const pat = phrase.split(/\s+/).map(escapeRegex).join("[\\s,.-]+");
      const re = new RegExp(`(?:^|[\\s,;.!?-])(${pat})(?=$|[\\s,;.!?-]+)`, "gi");
      let m;
      while ((m = re.exec(raw)) !== null) {
        const endIdx = m.index + m[0].length;
        // Prefer the latest wake phrase in cumulative transcripts; tie-break by longest matched phrase
        if (
          !best ||
          endIdx > best.endIdx ||
          (endIdx === best.endIdx && m[1].length > best.phrase.length)
        ) {
          best = { phrase: m[1].trim(), endIdx };
        }
        if (re.lastIndex === m.index) re.lastIndex++;
      }
    }
    if (best) {
      const afterSlice = raw.slice(best.endIdx);
      const leadSep = afterSlice.match(/^[\s,;.!?-]+/)?.[0]?.length || 0;
      const consumedLen = best.endIdx + leadSep;
      const remainder = raw.slice(consumedLen).trim();
      return { matched: true, phrase: best.phrase, remainder, consumedLen };
    }
    return { matched: false, phrase: "", remainder: raw.trim(), consumedLen: 0 };
  }

  // Revision-tolerant prefix slicer for cumulative non-final iOS SpeechRecognition slots
  function sliceAfterConsumedWakePrefix(rawSlot, approxConsumedLen, fromWake = true) {
    const raw = String(rawSlot || "");
    if (!raw || approxConsumedLen <= 0) return { text: raw.trim(), nextConsumedLen: approxConsumedLen };
    if (fromWake) {
      const windowStr = raw.slice(0, Math.min(raw.length, approxConsumedLen + 22));
      const wm = matchWakePhrase(windowStr);
      if (wm.matched) {
        const afterSlice = raw.slice(wm.consumedLen);
        const leadSep = afterSlice.match(/^[\s,;.!?-]+/)?.[0]?.length || 0;
        const nextLen = wm.consumedLen + leadSep;
        return { text: raw.slice(nextLen).trim(), nextConsumedLen: nextLen };
      }
    }
    const clamped = Math.min(raw.length, approxConsumedLen);
    return { text: raw.slice(clamped).replace(/^[\s,;.!?-]+/, "").trim(), nextConsumedLen: approxConsumedLen };
  }

  function stripLeadingWakePhrase(text) {
    const clean = String(text || "").trim();
    if (!clean) return { stripped: false, phrase: "", text: "" };
    const { matchers } = getActiveWakePhrases();
    for (const phrase of matchers) {
      const pat = phrase.split(/\s+/).map(escapeRegex).join("[\\s,.-]+");
      const re = new RegExp(`^(${pat})(?:$|[\\s,;.!?-]+)`, "i");
      const m = clean.match(re);
      if (m) {
        return { stripped: true, phrase: m[1].trim(), text: clean.slice(m[0].length).trim() };
      }
    }
    return { stripped: false, phrase: "", text: clean };
  }

  function playWakeChime() {
    // On iOS Safari, NEVER disturb AVAudioSession with chime audio while SpeechRecognition is active
    if (IS_IOS) return;
    try {
      const ctx = getSharedAudioCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      [587.33, 880].forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + idx * 0.085);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.085);
        gain.gain.exponentialRampToValueAtTime(0.08, now + idx * 0.085 + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.085 + 0.14);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + idx * 0.085);
        osc.stop(now + idx * 0.085 + 0.15);
      });
    } catch (_) {}
  }

  function applyProfileUi() {
    const aname = getAgentName();
    if (promptInput) promptInput.placeholder = `Message ${aname}…`;
    const { display } = getActiveWakePhrases();
    const sample = display.slice(0, 2).map((p) => `"${p}"`).join(" / ") || `"Hey ${getShortAgentName(aname)}"`;
    const wakeDesc = $("wake-toggle-desc");
    if (wakeDesc) wakeDesc.textContent = `Summon with ${sample}`;
    const wakeArmedText = $("wake-armed-text");
    if (wakeArmedText) wakeArmedText.textContent = `Listening for ${sample}`;
    const uInp = $("user-name-input");
    if (uInp && document.activeElement !== uInp) uInp.value = userProfile.user_name || "";
    const aInp = $("agent-name-input");
    if (aInp && document.activeElement !== aInp) aInp.value = aname;
    const wInp = $("wake-words-input");
    if (wInp && document.activeElement !== wInp) wInp.value = userProfile.wake_words || "";
  }

  // --- Spoken Command, Pause/Hold, Edit & Sign-Off Engine ---
  const NUMBER_WORDS = {
    a: 1, one: 1, won: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4,
    five: 5, six: 6, seven: 7, eight: 8, ate: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
    sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  };

  function parseSpokenCount(tok) {
    const clean = String(tok || "").trim().toLowerCase();
    if (!clean) return 1;
    if (/^\d+$/.test(clean)) return Math.max(1, Math.min(20, parseInt(clean, 10)));
    return NUMBER_WORDS[clean] || 1;
  }

  function levenshtein(a, b) {
    const s = a.toLowerCase();
    const t = b.toLowerCase();
    const m = s.length, n = t.length;
    if (!m) return n;
    if (!n) return m;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i++) dp[i][0] = i;
    for (let j = 0; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        dp[i][j] = s[i - 1] === t[j - 1]
          ? dp[i - 1][j - 1]
          : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
      }
    }
    return dp[m][n];
  }

  function replaceWordOrPhraseInDraft(draft, targetRaw, replacementRaw) {
    const target = String(targetRaw || "").trim();
    const rep = String(replacementRaw || "").trim();
    if (!draft || !target || !rep) return { ok: false, draft, matched: "" };

    // 1) Exact case-insensitive phrase/word match (prefer most recent occurrence from the right)
    const exactRe = new RegExp(`\\b${escapeRegex(target)}\\b`, "gi");
    let lastMatch = null;
    let m;
    while ((m = exactRe.exec(draft)) !== null) lastMatch = m;
    if (lastMatch) {
      const next = (draft.slice(0, lastMatch.index) + rep + draft.slice(lastMatch.index + lastMatch[0].length)).replace(/\s+/g, " ").trim();
      return { ok: true, draft: next, matched: lastMatch[0] };
    }

    // 2) Fuzzy single-word match (handles STT misspelling of the word being corrected)
    const words = draft.split(/\s+/);
    const targetWords = target.split(/\s+/);
    if (targetWords.length === 1) {
      let bestIdx = -1;
      let bestDist = Infinity;
      const maxDist = target.length <= 4 ? 1 : Math.max(2, Math.floor(target.length * 0.4));
      for (let i = words.length - 1; i >= 0; i--) {
        const bare = words[i].replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, "");
        if (!bare) continue;
        const d = levenshtein(bare, target);
        if (d <= maxDist && d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        const orig = words[bestIdx];
        const lead = orig.match(/^[^a-z0-9]+/i)?.[0] || "";
        const trail = orig.match(/[^a-z0-9]+$/i)?.[0] || "";
        words[bestIdx] = `${lead}${rep}${trail}`;
        return { ok: true, draft: words.join(" ").trim(), matched: orig };
      }
    }
    return { ok: false, draft, matched: "" };
  }

  function deleteLastNWords(draft, count) {
    const words = String(draft || "").trim().split(/\s+/).filter(Boolean);
    if (!words.length) return "";
    const n = Math.max(1, Math.min(words.length, count));
    return words.slice(0, words.length - n).join(" ").trim();
  }

  // Homophone, near-homophone & oronym equivalence groups + lightweight phonetic matcher
  const HOMOPHONE_GROUPS = [
    ["there", "their", "they're", "theyre"],
    ["piece", "peace", "peas"],
    ["write", "right", "rite", "wright"],
    ["to", "two", "too"],
    ["hear", "here"],
    ["know", "no"],
    ["buy", "by", "bye"],
    ["new", "knew"],
    ["see", "sea"],
    ["break", "brake"],
    ["weather", "whether"],
    ["loose", "lose"],
    ["affect", "effect"],
    ["then", "than"],
    ["your", "you're", "youre"],
    ["its", "it's"],
    ["accept", "except"],
    ["bare", "bear"],
    ["cite", "site", "sight"],
    ["complement", "compliment"],
    ["desert", "dessert"],
    ["die", "dye"],
    ["elicit", "illicit"],
    ["fair", "fare"],
    ["forth", "fourth"],
    ["hole", "whole"],
    ["idle", "idol"],
    ["lead", "led"],
    ["mail", "male"],
    ["meet", "meat"],
    ["minor", "miner"],
    ["morning", "mourning"],
    ["pair", "pear", "pare"],
    ["passed", "past"],
    ["patience", "patients"],
    ["plain", "plane"],
    ["principal", "principle"],
    ["quiet", "quite"],
    ["rain", "reign", "rein"],
    ["raise", "raze"],
    ["role", "roll"],
    ["root", "route"],
    ["sail", "sale"],
    ["scene", "seen"],
    ["sense", "since"],
    ["stationary", "stationery"],
    ["steal", "steel"],
    ["tail", "tale"],
    ["wait", "weight"],
    ["waste", "waist"],
    ["weak", "week"],
    ["wear", "where", "ware"],
    ["wood", "would"],
    ["allowed", "aloud"],
    ["board", "bored"],
    ["cell", "sell"],
    ["cent", "sent", "scent"],
    ["check", "cheque"],
    ["course", "coarse"],
    ["dear", "deer"],
    ["flour", "flower"],
    ["for", "four", "fore"],
    ["heal", "heel"],
    ["hour", "our"],
    ["knight", "night"],
    ["made", "maid"],
    ["one", "won"],
    ["peak", "peek", "pique"],
    ["pray", "prey"],
    ["read", "red"],
    ["road", "rode"],
    ["son", "sun"],
    ["some", "sum"],
    ["stair", "stare"],
    ["threw", "through"],
    ["way", "weigh"],
    ["which", "witch"],
    ["whose", "who's", "whos"],
  ];
  const HOMOPHONE_MAP = new Map();
  HOMOPHONE_GROUPS.forEach((grp, idx) => grp.forEach((w) => HOMOPHONE_MAP.set(w, idx)));

  function cleanWordToken(w) {
    return String(w || "").toLowerCase().replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, "");
  }

  function phoneticKey(raw) {
    const tokens = String(raw || "")
      .toLowerCase()
      .split(/\s+/)
      .map((w) => cleanWordToken(w).replace(/'/g, "").replace(/ce$/, "s").replace(/([a-z]{2,})e$/, "$1"))
      .filter(Boolean);
    let s = tokens.join("");
    if (!s) return "";
    s = s
      .replace(/^kn/, "n")
      .replace(/^wr/, "r")
      .replace(/^wh/, "w")
      .replace(/ph/g, "f")
      .replace(/gh(?=[aeiou]|$)/g, "")
      .replace(/ck|q/g, "k")
      .replace(/c(?=[eiy]|$)/g, "s")
      .replace(/c/g, "k")
      .replace(/x/g, "ks")
      .replace(/([a-z])\1+/g, "$1")
      .replace(/[aeiouy]+/g, "a");
    return s;
  }

  function areSoundAlikes(aRaw, bRaw) {
    const a = cleanWordToken(aRaw);
    const b = cleanWordToken(bRaw);
    if (!a || !b) return false;
    if (a === b) return true;
    const ga = HOMOPHONE_MAP.get(a);
    if (ga !== undefined && ga === HOMOPHONE_MAP.get(b)) return true;
    const pa = phoneticKey(a);
    const pb = phoneticKey(b);
    if (pa && pa === pb) return true;
    if (a.length >= 4 && b.length >= 4 && levenshtein(a, b) <= 1) return true;
    return false;
  }

  function collapseCumulativeOverlap(prevDraft, nextChunk) {
    const prev = dedupRepeatedPhrases(String(prevDraft || "").replace(/\s+/g, " ").trim());
    const next = dedupRepeatedPhrases(String(nextChunk || "").replace(/\s+/g, " ").trim());
    if (!prev || !next) return null;
    // Compare using filler-stripped normalized strings so stripping "so "/"ok " never breaks Android overlap detection
    const prevCmp = stripLeadingCommandFillers(prev) || prev;
    const nextCmp = stripLeadingCommandFillers(next) || next;
    const pLow = prevCmp.toLowerCase();
    const nLow = nextCmp.toLowerCase();
    // 1) Exact duplicate or Android Chrome cumulative extension ("are you connect" -> "are you connected to...")
    if (nLow === pLow) return { merged: prev, replaced: true, unchanged: true };
    if (nLow.startsWith(pLow)) return { merged: nextCmp, replaced: true, unchanged: false };
    // 2) Android Chrome brief backward flicker ("are you connected" -> "are you connect")
    if (pLow.startsWith(nLow) && pLow.length - nLow.length <= 28) {
      return { merged: prev, replaced: true, unchanged: true };
    }
    const pWords = prevCmp.split(/\s+/);
    const nWords = nextCmp.split(/\s+/);
    const pNorm = pWords.map((w) => w.toLowerCase().replace(/^[^\w']+|[^\w']+$/g, ""));
    const nNorm = nWords.map((w) => w.toLowerCase().replace(/^[^\w']+|[^\w']+$/g, ""));
    // 2b) Normalized punctuation-free equality or prefix match ("Open notepad." vs "open notepad and write...")
    const pJoined = pNorm.join(" ");
    const nJoined = nNorm.join(" ");
    if (pJoined && nJoined) {
      if (nJoined === pJoined) return { merged: prev, replaced: true, unchanged: true };
      if (nJoined.startsWith(pJoined)) return { merged: nextCmp, replaced: true, unchanged: false };
      if (pJoined.startsWith(nJoined) && pJoined.length - nJoined.length <= 28) {
        return { merged: prev, replaced: true, unchanged: true };
      }
      // 2c) Contained near start (e.g. a filler word was prepended in the new hypothesis)
      if (pNorm.length >= 2) {
        const subIdx = nJoined.indexOf(pJoined);
        if (subIdx > 0 && subIdx <= 14) {
          return { merged: nextCmp, replaced: true, unchanged: false };
        }
      }
    }
    // 3) Same-utterance prefix revision ("are you connected to the computer" -> "are you connected to the home computer")
    let commonPrefix = 0;
    const minLen = Math.min(pNorm.length, nNorm.length);
    while (commonPrefix < minLen && pNorm[commonPrefix] && pNorm[commonPrefix] === nNorm[commonPrefix]) {
      commonPrefix++;
    }
    if (commonPrefix >= 2 && commonPrefix >= Math.ceil(pNorm.length * 0.5)) {
      return { merged: nextCmp, replaced: true, unchanged: false };
    }
    if (
      commonPrefix >= 1 &&
      pNorm.length === commonPrefix + 1 &&
      nNorm.length >= pNorm.length &&
      (nNorm[commonPrefix].startsWith(pNorm[commonPrefix]) || pNorm[commonPrefix].startsWith(nNorm[commonPrefix]))
    ) {
      return { merged: nextCmp, replaced: true, unchanged: false };
    }
    // 3b) Android in-order word revision (e.g. 1 word changed mid-sentence while extending the same utterance)
    if (pNorm.length >= 3 && nNorm.length >= pNorm.length) {
      let matched = 0;
      let j = 0;
      for (let i = 0; i < pNorm.length && j < nNorm.length; i++) {
        const pw = pNorm[i];
        while (j < nNorm.length) {
          const nw = nNorm[j++];
          if (pw === nw || (pw.length >= 3 && nw.length >= 3 && (nw.startsWith(pw) || pw.startsWith(nw)))) {
            matched++;
            break;
          }
        }
      }
      if (matched >= Math.ceil(pNorm.length * 0.75) && j <= pNorm.length + 2) {
        return { merged: nextCmp, replaced: true, unchanged: false };
      }
    }
    // 4) Tail-of-prev overlaps prefix-of-next (multi-sentence buffer + cumulative second sentence)
    const maxK = Math.min(pNorm.length, nNorm.length);
    for (let k = maxK; k >= 2; k--) {
      let ok = true;
      for (let j = 0; j < k; j++) {
        const pw = pNorm[pNorm.length - k + j];
        const nw = nNorm[j];
        const isLast = j === k - 1;
        if (pw === nw) continue;
        if (isLast && pw && nw && (nw.startsWith(pw) || pw.startsWith(nw))) continue;
        ok = false;
        break;
      }
      if (ok) {
        return { merged: dedupRepeatedPhrases([...pWords.slice(0, pWords.length - k), ...nWords].join(" ")).trim(), replaced: true, unchanged: false };
      }
    }
    return null;
  }

  function mergeTranscriptSegments(baseText, nextText) {
    const a = dedupRepeatedPhrases(String(baseText || "").replace(/\s+/g, " ").trim());
    const b = dedupRepeatedPhrases(String(nextText || "").replace(/\s+/g, " ").trim());
    if (!a) return b;
    if (!b) return a;
    const cum = collapseCumulativeOverlap(a, b);
    if (cum) return dedupRepeatedPhrases(cum.merged);
    return dedupRepeatedPhrases(`${a} ${b}`.replace(/\s+/g, " ").trim());
  }

  function collapseHomophoneOverlap(prevDraft, nextChunk, afterBuzzHold = false) {
    const prev = String(prevDraft || "").trim();
    const next = String(nextChunk || "").trim();
    if (!prev || !next) return { merged: `${prev} ${next}`.trim(), replaced: false };
    const cum = collapseCumulativeOverlap(prev, next);
    if (cum) return cum;
    const pWords = prev.split(/\s+/);
    const nWords = next.split(/\s+/);
    // Check 2-word oronym overlap (e.g. "I scream" -> "ice cream", "an aim" -> "a name")
    if (afterBuzzHold && pWords.length >= 2 && nWords.length >= 2) {
      const p2 = phoneticKey(pWords.slice(-2).join(" "));
      const n2 = phoneticKey(nWords.slice(0, 2).join(" "));
      if (p2 && p2 === n2) {
        return { merged: [...pWords.slice(0, -2), ...nWords].join(" ").trim(), replaced: true };
      }
    }
    // Check 2-word vs 1-word oronym (e.g. "all together" <-> "altogether")
    if (afterBuzzHold && pWords.length >= 2) {
      const p2 = phoneticKey(pWords.slice(-2).join(" "));
      if (p2 && p2 === phoneticKey(nWords[0])) {
        return { merged: [...pWords.slice(0, -2), ...nWords].join(" ").trim(), replaced: true };
      }
    }
    if (afterBuzzHold && nWords.length >= 2) {
      const n2 = phoneticKey(nWords.slice(0, 2).join(" "));
      if (n2 && n2 === phoneticKey(pWords[pWords.length - 1])) {
        return { merged: [...pWords.slice(0, -1), ...nWords].join(" ").trim(), replaced: true };
      }
    }
    // Single-word sound-alike replacement (post-buzzword or exact/homophone stutter back-to-back)
    const pLast = pWords[pWords.length - 1];
    const nFirst = nWords[0];
    if (afterBuzzHold && areSoundAlikes(pLast, nFirst)) {
      return { merged: [...pWords.slice(0, -1), ...nWords].join(" ").trim(), replaced: true };
    }
    // Even without a pause, collapse immediate back-to-back homophone correction stutters (e.g. "their there")
    const pClean = cleanWordToken(pLast);
    const nClean = cleanWordToken(nFirst);
    const pg = HOMOPHONE_MAP.get(pClean);
    if (pg !== undefined && pg === HOMOPHONE_MAP.get(nClean) && pClean !== nClean) {
      return { merged: [...pWords.slice(0, -1), ...nWords].join(" ").trim(), replaced: true };
    }
    return { merged: `${prev} ${next}`.replace(/\s+/g, " ").trim(), replaced: false };
  }

  // Buzz-word regexes — NEVER logged into transcript text or shown on screen
  const ABORT_CMD_RE = /(?:^|[\s,;.!?-]+)(cancel(?:\s+cancel)+|stop(?:\s+stop)+|stop everything|stop all|cancel everything|cancel the request|cancel this request|cancel request|cancel this|cancel all|cancel|abort|stand down)[\s,.!?]*$/i;
  const CONTINUE_CMD_RE = /(?:^|[\s,;.!?-]+)(ok(?:ay)?\s+continue|ok(?:ay)?\s+keep\s+going|continue|keep\s+going|resume|go\s+on|carry\s+on)[\s,.!?]*$/i;
  const CLEAR_CMD_RE = /(?:^|[\s,;.!?-]+)(no\s+delete\s+all|delete\s+everything|delete\s+all|let'?s\s+start\s+again|lets\s+start\s+again|let'?s\s+restart|lets\s+restart|clear\s+everything|clear\s+all|erase\s+everything|wipe\s+everything|clear\s+that|start\s+over|reset)[\s,.!?]*$/i;
  const HOLD_EMPHATIC_RE = /(?:^|[\s,;.!?-]+)(wait\s+don'?t\s+send\s+yet|no\s+don'?t\s+send\s+yet|don'?t\s+send\s+yet|no\s+don'?t\s+send|wait\s+don'?t\s+send|hold\s+on\s+don'?t\s+send|don'?t\s+send|no\s+i\s+mean|i\s+mean|wrong\s+word|wrong(?:\s+wrong)+|wait wait wait|wait wait|wait a second|wait a sec|hold on|hold up|hold everything|no no no|no no|oh wait|oh no|oh stop|mistake(?:\s+mistake)+|error(?:\s+error)+)[\s,.!?]*$/i;
  const HOLD_SOFT_RE = /(?:^|[\s,;.!?-]+)(stop|wait|pause|mistake|error|wrong)[\s,.!?]*$/i;
  const NOUN_GUARD_BEFORE_ERR_RE = /\b(?:a|an|the|this|that|my|your|syntax|type|runtime|build|compile|network|server|api|http|fatal|critical|small|big|huge)\s*$/i;
  const NOUN_GUARD_BEFORE_WRONG_RE = /\b(?:is|was|are|were|what'?s|whats|went|something|anything|nothing|everything|feel|feels|look|looks|sound|sounds|seem|seems|go|going|gone|got|get|getting|the|a|an|this|that|my|your|very|so|completely|totally)\s*$/i;
  const SCRATCH_CMD_RE = /(?:^|[\s,;.!?-]+)(scratch that|undo that|take that back)[\s,.!?]*$/i;
  const NUM_WORD_PAT = "(a|one|won|two|to|too|three|four|for|five|six|seven|eight|ate|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|\\d+)";
  const DELETE_WORDS_CMD_RE = new RegExp(
    `(?:^|[\\s,;.!?-]+)(?:(?:delete|remove|undo|erase)\\s+(?:the\\s+)?last\\s+(?:${NUM_WORD_PAT}\\s+)?words?|(?:go\\s+)?back\\s+${NUM_WORD_PAT}\\s+words?|no\\s+go\\s+back|no\\s+back|go\\s+back|back\\s+back|no\\s+delete|(?:delete|remove|erase)\\s+(?:that\\s+|the\\s+)?word|backspace)[\\s,.!?]*$`,
    "i"
  );
  const BARE_BACK_RE = /^(?:no\s+)?(?:go\s+)?back[\s,.!?]*$/i;
  const REPLACE_CMD_RE = /(?:^|[\s,;.!?-]+)(?:correct|change|replace)\s+(?:(?:the|this|that)\s+word\s+)?(.+?)\s+(?:to|with|into)\s+(.+?)[\s,.!?]*$/i;
  // Walkie-talkie & instant send commands ("go", "send", "send it", "run it", "go ahead", etc.)
  const SIGN_OFF_RE = /(?:^|[\s,;.!?-]+)(over and out|roger that|copy that|go ahead|go do it|that'?s all|that is all|that'?s it|that is it|run it|send it|process it|process that|submit it|execute it|send|go)[\s,.!?]*$/i;

  // Thinking-filler & incomplete-thought patience (distinct from buzz words like "stop" / "i mean")
  const THINKING_FILLER_RE = /(?:^|[\s,;.!?-]+)(?:h+m+|u+m+|u+h+|e+r+|a+h+|let me think|let'?s see|one sec|one second|give me a sec|well|actually|basically|you know|um+ like|so+|like)[\s,.!?]*$/i;
  const TRAILING_CONNECTOR_RE = /(?:^|[\s,;.!?-]+)(?:and|but|or|so|because|with|to|for|in|on|at|of|the|a|an|my|your|our|is|are|was|were|can|could|would|should|will|about|from|into|that|which|if|when|while|then|what|how|where|who|why|hey|hi|mic|mike)[\s,.!?]*$/i;
  const PURE_FILLER_STRIP_RE = /\b(?:h+m+|u+m+|u+h+|e+r+)\b[\s,]*/gi;

  function isUserThinking(text) {
    const clean = String(text || "").trim();
    if (!clean) return false;
    return THINKING_FILLER_RE.test(clean) || TRAILING_CONNECTOR_RE.test(clean);
  }

  function stripThinkingFillers(text) {
    return String(text || "")
      .replace(PURE_FILLER_STRIP_RE, " ")
      .replace(/\s+/g, " ")
      .replace(/^[\s,;.!?-]+|[\s,;]+$/g, "")
      .trim();
  }

  function parseBuzzCommand(chunkText, inHold = false) {
    const text = String(chunkText || "").trim();
    if (!text) return null;

    let m;
    if ((m = text.match(ABORT_CMD_RE))) {
      return { kind: "abort", trigger: m[1].toLowerCase(), before: text.slice(0, m.index).trim() };
    }
    if ((m = text.match(CLEAR_CMD_RE))) {
      return { kind: "clear", trigger: m[1].toLowerCase(), before: "" };
    }
    if ((m = text.match(HOLD_EMPHATIC_RE))) {
      return { kind: "hold", emphatic: true, trigger: m[1].toLowerCase(), before: text.slice(0, m.index).replace(/[\s,;.!?-]+$/, "").trim() };
    }
    if ((m = text.match(HOLD_SOFT_RE))) {
      const trig = m[1].toLowerCase();
      const beforeRaw = text.slice(0, m.index);
      // Allow single "mistake"/"error"/"wrong" as buzzword unless part of a normal phrase ("fix the syntax error", "what's wrong")
      if ((trig === "mistake" || trig === "error") && NOUN_GUARD_BEFORE_ERR_RE.test(beforeRaw)) {
        // Not a buzzword; fall through to normal speech
      } else if (trig === "wrong" && NOUN_GUARD_BEFORE_WRONG_RE.test(beforeRaw)) {
        // Not a buzzword; fall through to normal speech
      } else {
        return { kind: "hold", emphatic: false, trigger: trig, before: beforeRaw.replace(/[\s,;.!?-]+$/, "").trim() };
      }
    }
    if ((m = text.match(DELETE_WORDS_CMD_RE))) {
      const numTok = m[1] || m[2] || "";
      const isDoubleBack = /\bback\s+back\b/i.test(m[0] || "");
      const count = numTok ? parseSpokenCount(numTok) : (isDoubleBack ? 2 : 1);
      return { kind: "delete_words", count, trigger: m[0].trim(), before: text.slice(0, m.index).replace(/[\s,;.!?-]+$/, "").trim() };
    }
    if (inHold && BARE_BACK_RE.test(text)) {
      return { kind: "delete_words", count: 1, trigger: text.toLowerCase(), before: "" };
    }
    if ((m = text.match(SCRATCH_CMD_RE))) {
      return { kind: "scratch", trigger: m[1].toLowerCase(), before: text.slice(0, m.index).replace(/[\s,;.!?-]+$/, "").trim() };
    }
    if ((m = text.match(REPLACE_CMD_RE))) {
      const from = (m[1] || "").trim();
      const to = (m[2] || "").trim();
      if (from && to && from.split(/\s+/).length <= 4 && to.split(/\s+/).length <= 5) {
        return { kind: "replace", from, to, trigger: m[0].trim(), before: text.slice(0, m.index).replace(/[\s,;.!?-]+$/, "").trim() };
      }
    }
    return null;
  }

  function stripTrailingBuzzPreview(interimText) {
    const text = String(interimText || "").trim();
    if (!text) return { display: "", previewHud: null };
    const cmd = parseBuzzCommand(text);
    if (cmd) {
      const hudLabel =
        cmd.kind === "hold" ? `HOLD · "${cmd.trigger}"`
        : cmd.kind === "abort" ? `CANCEL · "${cmd.trigger}"`
        : cmd.kind === "clear" ? `CLEAR · "${cmd.trigger}"`
        : cmd.kind === "scratch" ? `SCRATCH · "${cmd.trigger}"`
        : cmd.kind === "delete_words" ? `DELETE LAST ${cmd.count} WORD${cmd.count > 1 ? "S" : ""}`
        : cmd.kind === "replace" ? `CORRECT "${cmd.from}" → "${cmd.to}"`
        : cmd.trigger;
      const hudKind = cmd.kind === "hold" ? "hold" : cmd.kind === "abort" ? "cancel" : "edit";
      return { display: cmd.before, previewHud: { text: hudLabel, kind: hudKind, cmd } };
    }
    const so = parseSignOff(text);
    if (so.matched) {
      return { display: so.prompt, previewHud: { text: `SENDING · "${so.trigger}"`, kind: "send", cmd: { kind: "signoff", trigger: so.trigger } } };
    }
    return { display: text, previewHud: null };
  }

  function clearLedClasses() {
    ["led-speaking", "led-hold", "led-edit", "led-send", "led-cancel", "led-autogo"].forEach((c) => {
      voiceStage?.classList.remove(c);
      btnMic?.classList.remove(c);
    });
  }

  let currentLedKind = "";
  let ledPersistUntil = 0;

  // Unified Hardware Light Engine across Tap-to-Speak, Speak-to-Summon (Hey Mic), Follow-Up & MediaRecorder
  function flashLed(kind = "edit", persistMs = 900) {
    const now = Date.now();
    // Never let a soft "speaking" pulse overwrite an active transient edit/cancel/send/hold flash
    if (kind === "speaking" && currentLedKind && currentLedKind !== "speaking" && now < ledPersistUntil) {
      return;
    }
    if (ledFlashTimer) {
      clearTimeout(ledFlashTimer);
      ledFlashTimer = null;
    }
    clearLedClasses();
    const cls =
      kind === "speaking" || kind === "wake" ? "led-speaking"
      : kind === "hold" ? "led-hold"
      : kind === "autogo" ? "led-autogo"
      : kind === "cancel" ? "led-cancel"
      : kind === "send" ? "led-send"
      : "led-edit";
    currentLedKind = kind;
    ledPersistUntil = persistMs > 0 ? now + persistMs : 0;
    voiceStage?.classList.add(cls);
    btnMic?.classList.add(cls);
    if (persistMs > 0) {
      ledFlashTimer = setTimeout(() => {
        ledFlashTimer = null;
        currentLedKind = "";
        ledPersistUntil = 0;
        if (!voiceHoldMode) clearLedClasses();
      }, persistMs);
    }
  }

  function pulseSpeakingLight() {
    if (!recording || voiceHoldMode || signOffTimer) return;
    lastSpeechPulseAt = Date.now();
    if (isFollowUpWindow) {
      clearFollowUpIdleTimer();
      isFollowUpWindow = false;
      voiceStage?.classList.remove("follow-up-mode");
      voiceStageLabel.textContent = handsFree ? "HANDS-FREE · LISTENING" : "LISTENING";
      setVoiceCmdHint('Say <b>"Go"</b>, <b>"Send"</b>, or <b>"Cancel"</b>…');
    }
    flashLed("speaking", 750);
  }

  function clearFollowUpIdleTimer() {
    if (followUpIdleTimer) {
      clearTimeout(followUpIdleTimer);
      followUpIdleTimer = null;
    }
  }

  function cancelPostReplyListenWindow() {
    if (postReplyListenTimer) {
      clearTimeout(postReplyListenTimer);
      postReplyListenTimer = null;
    }
    clearFollowUpIdleTimer();
    isFollowUpWindow = false;
  }

  function schedulePostReplyListenWindow(delayMs = 380) {
    cancelPostReplyListenWindow();
    // On iOS Safari, calling SpeechRecognition.start() from an async setTimeout after TTS (no user gesture)
    // opens a deaf recognizer that misses speech and closes 5s later. Leave the reply cleanly on screen instead.
    if (IS_IOS) return;
    if (recording || state?.running || typingOpen) return;
    if (document.querySelector(".modal:not(.hidden)")) return;
    postReplyListenTimer = setTimeout(() => {
      postReplyListenTimer = null;
      if (recording || state?.running || typingOpen) return;
      if (document.querySelector(".modal:not(.hidden)")) return;
      if (activeAudio || ("speechSynthesis" in window && window.speechSynthesis.speaking)) return;
      startVoice({ followUpWindow: true });
    }, delayMs);
  }

  function clearSilenceAutoTimer() {
    if (silenceAutoTimer) {
      clearTimeout(silenceAutoTimer);
      silenceAutoTimer = null;
    }
    if (autoGoCueTimer) {
      clearTimeout(autoGoCueTimer);
      autoGoCueTimer = null;
    }
    voiceStage?.classList.remove("led-autogo");
    btnMic?.classList.remove("led-autogo");
  }

  function scheduleSilenceAutoSend() {
    clearSilenceAutoTimer();
    // Respect Auto-Send on Silence toggle strictly: when OFF, NEVER auto-send on silence!
    if (!handsFree) return;
    // Never auto-send while user is holding push-to-talk, in Hold mode, or already armed
    if (!recording || voiceCancelled || voiceSubmitted || voiceHoldMode || signOffTimer || orbPushToTalk) return;
    const combined = getCombinedVoiceText();
    if (!combined) return;
    const meaningful = stripThinkingFillers(combined);
    const thinking = isUserThinking(combined);
    if (meaningful.length < 2) {
      if (thinking) flashLed("hold", 2000);
      return;
    }
    // Mode-aware greeting patience: in Press-to-Speak, standalone "Hey Mic" submits quickly so Mic acknowledges!
    const onlyGreeting = /^(?:hey|hi|yo|hello|ok|okay)\s+(?:mic|mike|mick)$/i.test(meaningful);
    const isPausing = thinking && !onlyGreeting;
    if (isPausing) {
      flashLed("hold", 0);
      if (!showTeleprompt) showVoiceSignal("Take your time — still listening…", "hold", 2000);
    } else if (!voiceHoldMode) {
      // Only arm the amber-gold Auto-Go halo after a brief quiet beat so active speaking lights stay visible
      autoGoCueTimer = setTimeout(() => {
        autoGoCueTimer = null;
        if (!recording || voiceCancelled || voiceSubmitted || voiceHoldMode || signOffTimer || orbPushToTalk) return;
        const cur = getCombinedVoiceText();
        if (stripThinkingFillers(cur).length >= 2 && (!isUserThinking(cur) || /^(?:hey|hi|yo|hello)\s+(?:mic|mike)$/i.test(stripThinkingFillers(cur)))) {
          flashLed("autogo", 0);
          if (!showTeleprompt) showVoiceSignal("Wrapping up — sending shortly…", "autogo", 0);
        }
      }, onlyGreeting ? 650 : 950);
    }
    const delayMs = onlyGreeting ? 1100 : (isPausing ? 5200 : 2000);
    silenceAutoTimer = setTimeout(() => {
      silenceAutoTimer = null;
      if (!recording || voiceCancelled || voiceSubmitted || voiceHoldMode || signOffTimer || orbPushToTalk) return;
      // Guard: if speech arrived very recently, reschedule instead of cutting the user off mid-word
      const quietFor = Date.now() - lastSpeechPulseAt;
      if (quietFor < (onlyGreeting ? 900 : (isPausing ? 4200 : 1400))) {
        scheduleSilenceAutoSend();
        return;
      }
      const latest = getCombinedVoiceText();
      if (stripThinkingFillers(latest).length >= 2) {
        flashLed("send", 800);
        finalizeAndSendVoice(latest);
      }
    }, delayMs);
  }

  function setHoldMode(on) {
    voiceHoldMode = Boolean(on);
    voiceStage?.classList.toggle("hold-mode", voiceHoldMode);
    if (voiceHoldMode) {
      clearSignOffTimer();
      clearSilenceAutoTimer();
      voiceStageLabel.textContent = showTeleprompt ? "STOPPED · EDIT OR CONTINUE" : "PAUSED · TAKE YOUR TIME";
      setVoiceCmdHint('Say <b>"Continue"</b>, <b>"Go"</b>, or <b>"Restart"</b>…');
      flashLed("hold", 0);
      if (showTeleprompt && voiceEditBox) {
        voiceEditBox.value = voiceFinalBuf;
        voiceEditBox.classList.remove("hidden");
        voiceTranscript.classList.add("hidden");
      } else {
        showVoiceSignal("Paused — take your time, keep talking or say 'continue'", "hold", 0);
      }
      btnSendVoice?.classList.toggle("hidden", !voiceFinalBuf.trim());
    } else {
      clearLedClasses();
      clearVoiceSignal();
      if (voiceEditBox && !voiceEditBox.classList.contains("hidden")) {
        voiceFinalBuf = voiceEditBox.value.replace(/\s+/g, " ").trim();
        voiceEditBox.classList.add("hidden");
        voiceTranscript.classList.remove("hidden");
        renderLiveTranscript(voiceFinalBuf, voiceInterimBuf);
      }
      if (recording && !signOffTimer) {
        voiceStageLabel.textContent = handsFree ? "HANDS-FREE · LISTENING" : "LISTENING";
        setVoiceCmdHint('Say <b>"Go"</b>, <b>"Send"</b>, or <b>"Cancel"</b>…');
        if (!showTeleprompt) renderLiveTranscript(voiceFinalBuf, voiceInterimBuf);
      }
    }
  }

  function clearLiveRefineTimer() {
    if (liveRefineTimer) {
      clearTimeout(liveRefineTimer);
      liveRefineTimer = null;
    }
  }

  async function requestContextualRefine(text, timeoutMs = 2800) {
    const quick = quickLocalCorrect(text).trim();
    if (!autoCorrect || quick.split(/\s+/).length < 2) return quick;
    if (quick === lastRefinedSource && lastRefinedOutput) return lastRefinedOutput;
    try {
      let data;
      if (mode === "relay") {
        if (!ws || ws.readyState !== WebSocket.OPEN) return quick;
        data = await wsRpc({ type: "refine_transcript", text: quick }, timeoutMs);
      } else {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const res = await api("/api/refine", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text: quick }),
            signal: ctrl.signal,
          });
          data = await res.json();
        } finally {
          clearTimeout(t);
        }
      }
      if (data && data.ok && data.text) {
        lastRefinedSource = quick;
        lastRefinedOutput = String(data.text).trim();
        return lastRefinedOutput;
      }
    } catch (_) {}
    return quick;
  }

  function parseSignOff(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return { matched: false, trigger: "", prompt: "" };
    const m = text.match(SIGN_OFF_RE);
    if (!m) return { matched: false, trigger: "", prompt: text };
    const trig = m[1].toLowerCase();
    const before = text.slice(0, m.index).replace(/[\s,;.!?-]+$/, "").trim();
    // Guard bare "go" / "send": only treat as Send command if there is already spoken prompt text
    if ((trig === "go" || trig === "send") && !before && !voiceFinalBuf.trim()) {
      return { matched: false, trigger: "", prompt: text };
    }
    return { matched: true, trigger: trig, prompt: before };
  }

  function clearSignOffTimer() {
    if (signOffTimer) {
      clearTimeout(signOffTimer);
      signOffTimer = null;
    }
    clearSilenceAutoTimer();
    voiceStage?.classList.remove("signoff-armed");
  }

  function clearSrRestartTimer() {
    if (srRestartTimer) {
      clearTimeout(srRestartTimer);
      srRestartTimer = null;
    }
  }

  function getCombinedVoiceText() {
    return mergeTranscriptSegments(voiceFinalBuf, voiceInterimBuf);
  }

  const turnScreenshots = new Map();

  const connDot = $("conn-dot");
  const homeConnPill = $("home-conn-pill");
  const connLabel = $("conn-label");
  const btnBrandHome = $("btn-brand-home");
  const btnNewSession = $("btn-new-session");
  const menuRoller = $("menu-roller");
  const btnMenuToggle = $("btn-menu-toggle");
  const feed = $("feed");
  const emptyState = $("empty-state");
  const voiceStage = $("voice-stage");
  const voiceStageLabel = $("voice-stage-label");
  const voiceCmdHint = $("voice-cmd-hint");
  const voiceTimer = $("voice-timer");
  const voiceTranscript = $("voice-transcript");
  const voiceVisualizer = $("voice-visualizer");
  const typeDrawer = $("type-drawer");
  const btnToggleType = $("btn-toggle-type");
  const btnDockMute = $("btn-dock-mute");
  const btnDockScreen = $("btn-dock-screen");
  const btnCancelVoice = $("btn-cancel-voice");
  const btnSendVoice = $("btn-send-voice");
  const btnDockWake = $("btn-dock-wake");
  const btnRespeakReply = $("btn-respeak-reply");
  const btnDismissReply = $("btn-dismiss-reply");
  const voiceEditBox = $("voice-edit-box");
  const promptInput = $("prompt-input");
  const btnMic = $("btn-mic");
  const btnSend = $("btn-send");
  const voiceStatus = $("voice-status");
  const actionBanner = $("action-banner");
  const actionBannerText = $("action-banner-text");
  const btnApprove = $("btn-approve");
  const btnDeny = $("btn-deny");
  const btnStop = $("btn-stop");
  const btnSpeakToggle = $("btn-speak-toggle");
  const btnHandsFreeToggle = $("btn-handsfree-toggle");
  const btnAutoCorrectToggle = $("btn-autocorrect-toggle");
  const btnWakeToggle = $("btn-wake-toggle");
  const btnDevices = $("btn-devices");

  const SVG = {
    mic: '<svg class="prompt-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>',
    kbd: '<svg class="prompt-ico is-text" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>',
    retry: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
    zoom: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" x2="16.65" y1="21" y2="16.65"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" x2="6" y1="6" y2="18"/><line x1="6" x2="18" y1="6" y2="18"/></svg>',
  };

  if ("serviceWorker" in navigator) {
    const hadSwController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).then((reg) => {
      try { reg.update(); } catch (_) {}
    }).catch(() => {});
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadSwController) return;
      try {
        if (sessionStorage.getItem("vh_sw_reload") === "v75") return;
        sessionStorage.setItem("vh_sw_reload", "v75");
      } catch (_) {}
      location.reload();
    });
  }

  if (!document.getElementById("btn-dock-screen") || !document.getElementById("btn-workspace-quick")) {
    try {
      if (sessionStorage.getItem("vh_shell_recover") !== "v75") {
        sessionStorage.setItem("vh_shell_recover", "v75");
        const fresh = new URL(location.href);
        fresh.searchParams.set("vh", String(Date.now()));
        location.replace(fresh.toString());
      }
    } catch (_) {}
  }

  // --- Theme ---
  function applyTheme(theme) {
    const t = theme === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", t);
    localStorage.setItem("vh_theme", t);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute("content", t === "light" ? "#ffffff" : "#000000");
    $("btn-theme-dark")?.classList.toggle("active", t === "dark");
    $("btn-theme-light")?.classList.toggle("active", t === "light");
  }
  applyTheme(localStorage.getItem("vh_theme") || "dark");

  // --- Roll-out Floating Menu ---
  function setMenuOpen(open, fromToggle = false) {
    menuPinned = Boolean(open);
    menuRoller.classList.toggle("open", menuPinned);
    menuRoller.classList.toggle("force-closed", !menuPinned && fromToggle);
    btnMenuToggle.setAttribute("aria-expanded", String(menuPinned));
    btnMenuToggle.querySelector(".ico-menu-dots")?.classList.toggle("hidden", menuPinned);
    btnMenuToggle.querySelector(".ico-menu-close")?.classList.toggle("hidden", !menuPinned);
  }
  btnMenuToggle.onclick = (e) => {
    e.stopPropagation();
    setMenuOpen(!menuPinned, true);
  };
  menuRoller.addEventListener("mouseleave", () => {
    menuRoller.classList.remove("force-closed");
  });
  document.addEventListener("click", (e) => {
    if (menuPinned && !menuRoller.contains(e.target)) setMenuOpen(false);
  });

  // --- Manual Typing Toggle ---
  function setTypingOpen(open) {
    typingOpen = Boolean(open);
    typeDrawer.classList.toggle("hidden", !typingOpen);
    btnToggleType.classList.toggle("active", typingOpen);
    btnToggleType.setAttribute("aria-expanded", String(typingOpen));
    btnToggleType.querySelector(".ico-kbd")?.classList.toggle("hidden", typingOpen);
    btnToggleType.querySelector(".ico-kbd-close")?.classList.toggle("hidden", !typingOpen);
    if (typingOpen) {
      dismissReplyTeleprompter();
      stopWakeListener();
      setTimeout(() => promptInput.focus(), 40);
    } else {
      syncWakeListener();
    }
  }
  btnToggleType.onclick = () => setTypingOpen(!typingOpen);

  function formatDeviceId(raw) {
    const d = String(raw || "").replace(/\D/g, "").slice(0, 9);
    if (d.length <= 3) return d;
    if (d.length <= 6) return `${d.slice(0, 3)}-${d.slice(3)}`;
    return `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`;
  }

  function getSavedDevices() {
    try { return JSON.parse(localStorage.getItem("vh_saved_pcs") || "[]"); } catch { return []; }
  }
  function saveDevice(dev) {
    const list = getSavedDevices().filter((x) => x.device_id !== dev.device_id);
    list.unshift({ device_id: dev.device_id, pin: dev.pin, device_name: dev.device_name || dev.device_id });
    localStorage.setItem("vh_saved_pcs", JSON.stringify(list.slice(0, 12)));
  }
  function removeSavedDevice(did) {
    const list = getSavedDevices().filter((x) => x.device_id !== did);
    localStorage.setItem("vh_saved_pcs", JSON.stringify(list));
  }

  function authHeaders(extra = {}) {
    const h = { ...extra };
    if (token) h["X-VoiceHarness-Token"] = token;
    return h;
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      credentials: "same-origin",
      headers: authHeaders(opts.headers || {}),
    });
    if (res.status === 401 && mode === "direct") {
      $("auth-modal").classList.remove("hidden");
      throw new Error("Unauthorized");
    }
    return res;
  }

  function bytesToB64(u8) {
    let bin = "";
    const chunk = 0x8000;
    for (let i = 0; i < u8.length; i += chunk) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function b64ToBytes(b64) {
    const bin = atob(b64 || "");
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function sha256Hex(str) {
    if (!window.crypto?.subtle) return "";
    const buf = await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  async function deriveE2eeKey(device_id, pin) {
    if (!window.crypto?.subtle) return null;
    const enc = new TextEncoder();
    const baseKey = await window.crypto.subtle.importKey(
      "raw",
      enc.encode(String(pin || "").trim()),
      "PBKDF2",
      false,
      ["deriveKey"]
    );
    return window.crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: enc.encode(`vh-e2ee-v1:${device_id.trim()}`),
        iterations: 100000,
        hash: "SHA-256",
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  async function encryptRelayPayload(payload) {
    if (!e2eeKey || !relayUsesE2ee || !window.crypto?.subtle) return payload;
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const pt = new TextEncoder().encode(JSON.stringify(payload));
    const ctBuf = await window.crypto.subtle.encrypt({ name: "AES-GCM", iv }, e2eeKey, pt);
    return {
      type: "e2ee",
      v: 1,
      iv: bytesToB64(iv),
      ct: bytesToB64(new Uint8Array(ctBuf)),
    };
  }

  async function decryptRelayEnvelope(msg) {
    if (msg?.type !== "e2ee" || !e2eeKey || !window.crypto?.subtle) return msg;
    const iv = b64ToBytes(msg.iv);
    const ct = b64ToBytes(msg.ct);
    const ptBuf = await window.crypto.subtle.decrypt({ name: "AES-GCM", iv }, e2eeKey, ct);
    return JSON.parse(new TextDecoder().decode(ptBuf));
  }

  async function relaySend(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    const wire = await encryptRelayPayload(payload);
    ws.send(JSON.stringify(wire));
    return true;
  }

  function wsRpc(payload, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new Error("Not connected to PC"));
      const req_id = "r_" + Math.random().toString(36).slice(2, 10);
      const timer = setTimeout(() => {
        pendingReqs.delete(req_id);
        reject(new Error("PC request timed out"));
      }, timeoutMs);
      pendingReqs.set(req_id, (data) => {
        clearTimeout(timer);
        resolve(data);
      });
      relaySend({ ...payload, req_id }).catch((err) => {
        clearTimeout(timer);
        pendingReqs.delete(req_id);
        reject(err);
      });
    });
  }

  function setStatusDot(m) {
    const st = m === "on" ? "on" : m === "busy" ? "busy" : "off";
    if (connDot) connDot.className = "dot dot-" + st;
    if (homeConnPill) {
      homeConnPill.classList.remove("is-on", "is-busy", "is-off");
      homeConnPill.classList.add("is-" + st);
    }
    if (connLabel) {
      connLabel.textContent = st === "on" ? "Online" : st === "busy" ? "Working" : "Offline";
    }
    if (btnBrandHome) {
      btnBrandHome.classList.remove("is-on", "is-busy", "is-off");
      btnBrandHome.classList.add("is-" + st);
    }
    btnMic.classList.toggle("thinking", st === "busy" && !recording);
  }

  function setVoiceCmdHint(htmlText = "") {
    if (!voiceCmdHint) return;
    if (!htmlText) {
      voiceCmdHint.classList.add("hidden");
      return;
    }
    voiceCmdHint.innerHTML = htmlText;
    voiceCmdHint.classList.remove("hidden");
  }

  // Catchy rotating non-clickable voice prompt suggestions on Home screen
  const HOME_SUGGESTIONS = [
    "Is my BTC algo still running?",
    "Open Notepad and take a quick note",
    "Take a screenshot of my PC",
    "Play Yeezus on YouTube",
    "What's open on my desktop right now?",
    "Stop my running coding agents",
    "Check my git status",
    "Summarize what's on my screen",
    "Open Chrome and check my tabs",
  ];

  function renderRotatingSuggestions() {
    const chipsEl = $("quick-chips");
    if (!chipsEl) return;
    const picks = [];
    for (let i = 0; i < 3; i++) {
      picks.push(HOME_SUGGESTIONS[(suggestionCursor + i) % HOME_SUGGESTIONS.length]);
    }
    suggestionCursor = (suggestionCursor + 3) % HOME_SUGGESTIONS.length;
    chipsEl.innerHTML = picks
      .map((s, idx) => `<span class="suggestion-pill" style="animation-delay:${idx * 70}ms">“${escapeHtml(s)}”</span>`)
      .join("");
  }

  function startSuggestionRotator() {
    renderRotatingSuggestions();
    if (suggestionRotatorTimer) clearInterval(suggestionRotatorTimer);
    suggestionRotatorTimer = setInterval(() => {
      if (!emptyState || emptyState.classList.contains("hidden")) return;
      renderRotatingSuggestions();
    }, 4600);
  }
  startSuggestionRotator();

  // --- IndexedDB 6-Category Cached Gemini HD Voice Bank (0ms playback, works offline, zero robotic OS speech!) ---
  const VB_DB_NAME = "vh_voice_bank_db";
  const VB_STORE = "banks";

  function openVoiceBankDb() {
    return new Promise((resolve) => {
      if (!("indexedDB" in window)) return resolve(null);
      try {
        const req = indexedDB.open(VB_DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(VB_STORE)) db.createObjectStore(VB_STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function idbGetVoiceBank(key) {
    const db = await openVoiceBankDb();
    if (!db) return null;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(VB_STORE, "readonly");
        const r = tx.objectStore(VB_STORE).get(key);
        r.onsuccess = () => resolve(r.result || null);
        r.onerror = () => resolve(null);
      } catch (_) { resolve(null); }
    });
  }

  async function idbPutVoiceBank(key, val) {
    const db = await openVoiceBankDb();
    if (!db) return;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(VB_STORE, "readwrite");
        tx.objectStore(VB_STORE).put(val, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) { resolve(); }
    });
  }

  function currentVoiceBankPrefKey() {
    return `${voiceGender}_${voiceTone}_v1`;
  }

  const VOICE_BANK_CATS = ["ack", "stop", "wake_idle", "checkin", "approval", "offline", "timeout"];

  async function ensureGeminiVoiceBank(forceFetch = false) {
    const prefKey = currentVoiceBankPrefKey();
    const isComplete = (clips) =>
      clips && VOICE_BANK_CATS.every((c) => Array.isArray(clips[c]) && clips[c].length > 0);

    if (!forceFetch && voiceBankLoadedKey === prefKey && isComplete(voiceBankClips)) return;
    // 1) Try instant local IndexedDB cache first (works even when PC is offline!)
    if (!forceFetch) {
      const local = await idbGetVoiceBank(prefKey);
      if (local && local.clips) {
        voiceBankClips = { ...voiceBankClips, ...local.clips };
        voiceBankLoadedKey = prefKey;
        if (isComplete(voiceBankClips)) return;
      }
    }
    // 2) Fetch missing categories ONE AT A TIME in the background so every WS frame stays tiny (<250 KB)!
    if (voiceBankFetchingKey === prefKey) return;
    if (mode === "relay" && (!ws || ws.readyState !== WebSocket.OPEN || !relayHostOnline)) return;
    voiceBankFetchingKey = prefKey;
    try {
      const merged = voiceBankLoadedKey === prefKey ? { ...voiceBankClips } : {};
      for (const cat of VOICE_BANK_CATS) {
        if (!forceFetch && Array.isArray(merged[cat]) && merged[cat].length > 0) continue;
        if (mode === "relay" && (!ws || ws.readyState !== WebSocket.OPEN || !relayHostOnline)) break;
        let data = null;
        try {
          if (mode === "relay") {
            data = await wsRpc({ type: "get_voice_bank", gender: voiceGender, tone: voiceTone, category: cat }, 20000);
          } else {
            const res = await api("/api/voice-bank", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ gender: voiceGender, tone: voiceTone, category: cat }),
            });
            data = await res.json();
          }
        } catch (_) {
          continue;
        }
        if (data && data.ok && data.clips && Array.isArray(data.clips[cat]) && data.clips[cat].length > 0) {
          merged[cat] = data.clips[cat];
          voiceBankClips = { ...merged };
          voiceBankLoadedKey = prefKey;
          await idbPutVoiceBank(prefKey, { bank_key: data.bank_key || prefKey, clips: voiceBankClips, ts: Date.now() });
        }
      }
    } catch (_) {
    } finally {
      if (voiceBankFetchingKey === prefKey) voiceBankFetchingKey = "";
    }
  }

  async function playVoiceBankClip(category, opts = {}) {
    if (!autoSpeak) return false;
    const prefKey = currentVoiceBankPrefKey();
    if (voiceBankLoadedKey !== prefKey) {
      const local = await idbGetVoiceBank(prefKey);
      if (local && local.clips) {
        voiceBankClips = local.clips;
        voiceBankLoadedKey = prefKey;
      }
    }
    const list = voiceBankClips?.[category];
    if (!Array.isArray(list) || !list.length) return false;
    let idx = Math.floor(Math.random() * list.length);
    if (list.length > 1 && idx === voiceBankLastIdx[category]) {
      idx = (idx + 1) % list.length;
    }
    voiceBankLastIdx[category] = idx;
    const clip = list[idx];
    if (!clip || !clip.audio_b64) return false;

    let doneFired = false;
    let clipSafetyTimer = null;
    const onDone = () => {
      if (doneFired) return;
      doneFired = true;
      if (clipSafetyTimer) { clearTimeout(clipSafetyTimer); clipSafetyTimer = null; }
      activeAudio = null;
      activeAudioSource = null;
      if (typeof opts.onDone === "function") opts.onDone();
    };
    stopAudioPlayback();
    const myGen = audioPlaybackGen;
    try {
      await waitForAndroidPlaybackSlot();
      if (myGen !== audioPlaybackGen) return false;
      const ctx = await ensureAudioCtxRunning();
      if (ctx) {
        if (myGen !== audioPlaybackGen) return false;
        if (ctx.state === "running") {
          const rawBytes = b64ToBytes(clip.audio_b64);
          const audioBuf = await ctx.decodeAudioData(rawBytes.buffer.slice(0));
          if (myGen !== audioPlaybackGen) return false;
          const src = ctx.createBufferSource();
          src.buffer = audioBuf;
          src.connect(ctx.destination);
          src.onended = onDone;
          activeAudioSource = src;
          activeAudio = { pause: () => { try { src.stop(); } catch (_) {} }, currentTime: 0 };
          clipSafetyTimer = setTimeout(onDone, Math.max(3500, Math.ceil((audioBuf.duration || 2.5) * 1000) + 1500));
          src.start(0);
          return true;
        }
      }
      if (myGen !== audioPlaybackGen) return false;
      ttsAudioEl.muted = false;
      ttsAudioEl.src = `data:${clip.mime_type || "audio/wav"};base64,${clip.audio_b64}`;
      ttsAudioEl.onended = onDone;
      ttsAudioEl.onerror = onDone;
      activeAudio = ttsAudioEl;
      clipSafetyTimer = setTimeout(onDone, 6500);
      await ttsAudioEl.play();
      return true;
    } catch (_) {
      if (clipSafetyTimer) { clearTimeout(clipSafetyTimer); clipSafetyTimer = null; }
      activeAudio = null;
      activeAudioSource = null;
      return false;
    }
  }

  // Persist unsent/failed prompts in localStorage so page reloads NEVER lose a saved prompt!
  const FAILED_STORAGE_KEY = "vh_failed_prompts_v1";

  function loadPersistedFailedTurns() {
    try {
      const raw = JSON.parse(localStorage.getItem(FAILED_STORAGE_KEY) || "[]");
      return Array.isArray(raw) ? raw.filter((r) => r && r.turn_id && r.prompt) : [];
    } catch (_) { return []; }
  }

  function savePersistedFailedTurns() {
    try {
      const list = (state?.history || [])
        .filter((r) => r && r.status === "error" && r.prompt && (String(r.turn_id || "").startsWith("err_") || String(r.turn_id || "").startsWith("pending_")))
        .slice(-10)
        .map((r) => ({
          turn_id: r.turn_id,
          ts: r.ts || Math.floor(Date.now() / 1000),
          harness: r.harness || "gemini_agent",
          harness_label: "Voice Harness",
          prompt: r.prompt,
          raw_output: "",
          summary: r.summary || "Connection error — tap Retry.",
          status: "error",
          step_status: "",
          source: r.source || "voice",
        }));
      localStorage.setItem(FAILED_STORAGE_KEY, JSON.stringify(list));
    } catch (_) {}
  }

  function dismissFailedTurn(turnId) {
    document.querySelector(`.turn-card[data-turn="${turnId}"]`)?.remove();
    if (state && Array.isArray(state.history)) {
      state.history = state.history.filter((r) => r.turn_id !== turnId);
    }
    savePersistedFailedTurns();
    if (!state?.history?.length) emptyState?.classList.remove("hidden");
    updateSessionChrome();
  }

  function updateSendButtonState() {
    btnSend.classList.toggle("is-empty", !promptInput.value.trim());
  }
  updateSendButtonState();

  function updateSpeakButton() {
    btnSpeakToggle.classList.toggle("active", autoSpeak);
    btnSpeakToggle.querySelector(".ico-sound-on")?.classList.toggle("hidden", !autoSpeak);
    btnSpeakToggle.querySelector(".ico-sound-off")?.classList.toggle("hidden", autoSpeak);
    const pill = $("speak-pill");
    if (pill) {
      pill.textContent = autoSpeak ? "ON" : "OFF";
      pill.classList.toggle("on", autoSpeak);
    }
    if (btnDockMute) {
      btnDockMute.classList.toggle("is-muted", !autoSpeak);
      btnDockMute.querySelector(".ico-dock-vol-on")?.classList.toggle("hidden", !autoSpeak);
      btnDockMute.querySelector(".ico-dock-vol-off")?.classList.toggle("hidden", autoSpeak);
      btnDockMute.title = autoSpeak ? "AI Voice ON — tap to mute" : "AI Voice MUTED — tap to unmute";
    }
  }
  updateSpeakButton();

  function updateHandsFreeButton() {
    if (!btnHandsFreeToggle) return;
    btnHandsFreeToggle.classList.toggle("active", handsFree);
    const pill = $("handsfree-pill");
    if (pill) {
      pill.textContent = handsFree ? "ON" : "OFF";
      pill.classList.toggle("on", handsFree);
    }
  }
  updateHandsFreeButton();

  function updateAutoCorrectButton() {
    if (!btnAutoCorrectToggle) return;
    btnAutoCorrectToggle.classList.toggle("active", autoCorrect);
    const pill = $("autocorrect-pill");
    if (pill) {
      pill.textContent = autoCorrect ? "ON" : "OFF";
      pill.classList.toggle("on", autoCorrect);
    }
  }
  updateAutoCorrectButton();

  async function syncWakeLock() {
    if (!("wakeLock" in navigator)) return;
    const shouldHold = (recording || autoWakeUp) && document.visibilityState === "visible";
    if (shouldHold && !wakeLockSentinel) {
      try {
        wakeLockSentinel = await navigator.wakeLock.request("screen");
        wakeLockSentinel.addEventListener("release", () => { wakeLockSentinel = null; });
      } catch (_) {}
    } else if (!shouldHold && wakeLockSentinel) {
      try { await wakeLockSentinel.release(); } catch (_) {}
      wakeLockSentinel = null;
    }
  }

  function updateWakeButton() {
    if (btnWakeToggle) {
      btnWakeToggle.classList.toggle("active", autoWakeUp);
      const pill = $("wake-pill");
      if (pill) {
        pill.textContent = autoWakeUp ? "ON" : "OFF";
        pill.classList.toggle("on", autoWakeUp);
      }
    }
    if (btnDockWake) {
      btnDockWake.classList.toggle("wake-on", autoWakeUp);
      btnDockWake.setAttribute("aria-pressed", String(autoWakeUp));
      btnDockWake.title = autoWakeUp ? "Voice Wake ON — tap to turn off" : "Toggle Voice Wake";
    }
    $("wake-armed-chip")?.classList.toggle("hidden", !autoWakeUp);
    syncWakeLock();
  }
  updateWakeButton();
  applyProfileUi();

  function stopWakeListener() {
    if (wakeRestartTimer) {
      clearTimeout(wakeRestartTimer);
      wakeRestartTimer = null;
    }
    if (wakeRec) {
      safeStopRec(wakeRec);
      wakeRec = null;
    }
    wakeRecHeardResult = false;
  }

  function canRunWakeListener() {
    if (!autoWakeUp || recording || typingOpen || activeAudio) return false;
    if ("speechSynthesis" in window && window.speechSynthesis.speaking) return false;
    if (document.querySelector(".modal:not(.hidden)")) return false;
    return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  function scheduleWakeRestart(delayMs = 180) {
    if (wakeRestartTimer) clearTimeout(wakeRestartTimer);
    if (!canRunWakeListener()) return;
    wakeRestartTimer = setTimeout(() => {
      wakeRestartTimer = null;
      syncWakeListener();
    }, delayMs);
  }

  function bindWakeHandlers(rec, startIdx = 0, opts = {}) {
    let wakeFloorIdx = startIdx;
    let wakeConsumedSlotIdx = typeof opts.consumedSlotIdx === "number" ? opts.consumedSlotIdx : -1;
    let wakeConsumedChars = typeof opts.consumedChars === "number" ? opts.consumedChars : 0;
    wakeRec = rec;
    wakeRecHeardResult = Boolean(opts.alreadyLive);
    rec.onstart = () => {
      wakeRetryCount = 0;
      recordSrDiag("wake:start");
    };
    rec.onresult = (ev) => {
      if (!canRunWakeListener() || wakeRec !== rec) return;
      wakeRecHeardResult = true;
      lastSrResultLen = ev.results.length;
      if (ev.results.length > 0) {
        lastRawSlotIdx = ev.results.length - 1;
        lastRawSlotLen = String(ev.results[lastRawSlotIdx][0].transcript || "").length;
      }
      recordSrDiag(`wake:res(${ev.results.length})`);
      const fromIdx = Math.max(wakeFloorIdx, ev.results.length - 4);
      let recent = "";
      for (let i = fromIdx; i < ev.results.length; i++) {
        let seg = String(ev.results[i][0].transcript || "");
        if (i === wakeConsumedSlotIdx && wakeConsumedChars > 0) {
          seg = seg.slice(Math.min(seg.length, wakeConsumedChars));
        }
        if (seg.trim()) recent += seg + " ";
      }
      // Allow "stop" / "stop stop" / "stop stop stop" buzz words to interrupt an active run cleanly
      if (state?.running) {
        if (/(?:^|[\s,;.!?-]+)(stop(?:\s+stop)+|stop everything|stop all|stop)[\s,.!?]*$/i.test(recent.trim())) {
          const lastIdx = ev.results.length - 1;
          const lastRes = ev.results[lastIdx];
          if (lastRes && !lastRes.isFinal) {
            wakeFloorIdx = lastIdx;
            wakeConsumedSlotIdx = lastIdx;
            wakeConsumedChars = String(lastRes[0].transcript || "").length;
          } else {
            wakeFloorIdx = ev.results.length;
            wakeConsumedSlotIdx = -1;
            wakeConsumedChars = 0;
          }
          performPolishedInterrupt();
        }
        return;
      }
      const m = matchWakePhrase(recent);
      if (m.matched) {
        dismissReplyTeleprompter();
        playWakeChime();
        flashLed("wake", 900);
        // UNIFIED LIVE HANDOFF: Promote this live continuous recognition session directly into command mode!
        // Zero stop/start teardown on iOS Safari -> preserves user-gesture session across "Hey Mic" -> command -> "Go"/"Cancel"!
        const liveRec = rec;
        wakeRec = null;
        wakeRecHeardResult = false;
        if (wakeRestartTimer) { clearTimeout(wakeRestartTimer); wakeRestartTimer = null; }
        const lastIdx = ev.results.length - 1;
        const lastRes = ev.results[lastIdx];
        const lastRaw = lastRes ? String(lastRes[0].transcript || "") : "";
        const slotWake = lastRes && !lastRes.isFinal ? matchWakePhrase(lastRaw) : null;
        const nextIdx = lastRes && !lastRes.isFinal ? lastIdx : ev.results.length;
        startVoice({
          reuseRec: liveRec,
          startIdx: nextIdx,
          wakePhrase: m.phrase,
          wakeSlotIdx: lastRes && !lastRes.isFinal ? lastIdx : -1,
          wakeConsumedChars: slotWake && slotWake.matched ? slotWake.consumedLen : (lastRes && !lastRes.isFinal ? lastRaw.length : 0),
          initialRemainder: lastRes && !lastRes.isFinal ? "" : m.remainder,
          initialInterim: lastRes && !lastRes.isFinal ? (slotWake && slotWake.matched ? slotWake.remainder : (m.remainder || "")) : "",
        });
      }
    };
    rec.onerror = (e) => {
      if (wakeRec !== rec) return;
      recordSrDiag(`wake:err(${e.error || "?"})`);
      if (e.error === "not-allowed") {
        autoWakeUp = false;
        localStorage.setItem("vh_autowake", "0");
        updateWakeButton();
        stopWakeListener();
        showVoiceStatus("Microphone permission needed for Voice Wake", 3200, "error");
        return;
      }
      safeStopRec(rec);
      wakeRec = null;
      wakeRecHeardResult = false;
      wakeRetryCount = Math.min(wakeRetryCount + 1, 5);
      // On iOS Safari, if a non-gesture post-TTS restart hits service-not-allowed, wait quietly for the next user tap/click
      if (IS_IOS && e.error === "service-not-allowed" && wakeRetryCount >= 2) {
        return;
      }
      const delay = e.error === "service-not-allowed" ? (700 + wakeRetryCount * 450) : (250 + wakeRetryCount * 250);
      scheduleWakeRestart(delay);
    };
    rec.onend = () => {
      if (wakeRec !== rec) return;
      wakeRec = null;
      wakeRecHeardResult = false;
      recordSrDiag("wake:end");
      if (canRunWakeListener()) {
        scheduleWakeRestart(IS_IOS ? 320 : 160);
      }
    };
  }

  function syncWakeListener() {
    if (!canRunWakeListener()) {
      stopWakeListener();
      return;
    }
    if (wakeRec || wakeRestartTimer) return;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return;
    try {
      const rec = new SR();
      rec.lang = "en-US";
      // Keep continuous=true on ALL platforms (including iOS Safari!) so a promoted "Hey Mic" session
      // stays alive across pauses for the user's command, "Go", and "Cancel" without a gesture-less restart!
      rec.continuous = true;
      rec.interimResults = true;
      lastSrResultLen = 0;
      bindWakeHandlers(rec, 0);
      rec.start();
      recordSrDiag("wake:arm");
    } catch (_) {
      wakeRec = null;
      wakeRetryCount = Math.min(wakeRetryCount + 1, 5);
      if (!IS_IOS && wakeRetryCount <= 4) {
        scheduleWakeRestart(600 + wakeRetryCount * 400);
      }
    }
  }

  // Watchdog (non-iOS) + user-gesture re-arm (click/touchend for WebKit transient user activation on iOS!)
  setInterval(() => {
    if (!IS_IOS && autoWakeUp && !wakeRec && !wakeRestartTimer && canRunWakeListener()) {
      wakeRetryCount = 0;
      syncWakeListener();
    }
  }, 1500);
  const rearmWakeOnUserGesture = (e) => {
    const t = e && e.target;
    if (t && (btnMic?.contains(t) || btnDockWake?.contains(t) || btnWakeToggle?.contains(t) || btnCancelVoice?.contains(t) || btnSendVoice?.contains(t) || btnToggleType?.contains(t))) {
      return;
    }
    if (autoWakeUp && !wakeRec && canRunWakeListener()) {
      wakeRetryCount = 0;
      if (wakeRestartTimer) { clearTimeout(wakeRestartTimer); wakeRestartTimer = null; }
      syncWakeListener();
    }
  };
  document.addEventListener("click", rearmWakeOnUserGesture, { passive: true });
  document.addEventListener("touchend", rearmWakeOnUserGesture, { passive: true });

  function cancelHandsFreeResume() {
    if (handsFreeResumeTimer) {
      clearTimeout(handsFreeResumeTimer);
      handsFreeResumeTimer = null;
    }
  }

  function scheduleHandsFreeResume() {
    cancelHandsFreeResume();
    if (!handsFree || recording || state?.running) return;
    if (document.querySelector(".modal:not(.hidden)")) return;
    handsFreeResumeTimer = setTimeout(() => {
      handsFreeResumeTimer = null;
      if (handsFree && !recording && !state?.running && !document.querySelector(".modal:not(.hidden)")) {
        startVoice();
      }
    }, 500);
  }

  function shortPath(p) {
    if (!p) return "";
    const parts = p.split(/[\\/]/).filter(Boolean);
    return parts.length <= 2 ? p : "…/" + parts.slice(-2).join("/");
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (m) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[m]));
  }

  function formatSummaryHtml(text) {
    let safe = escapeHtml(text || "");
    safe = safe.replace(/`([^`\n]+)`/g, "<code>$1</code>");
    safe = safe.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    safe = safe.replace(/\n/g, "<br>");
    return safe;
  }

  function renderColorizedDiff(raw) {
    const lines = String(raw || "No output.").split("\n");
    return lines.map((line) => {
      const esc = escapeHtml(line);
      if (line.startsWith("## ") || line.startsWith("diff --git") || line.startsWith("@@")) return `<span class="diff-hdr">${esc}</span>`;
      if (line.startsWith("+") || line.startsWith("A ") || line.startsWith("??")) return `<span class="diff-add">${esc}</span>`;
      if (line.startsWith("-") || line.startsWith("D ") || line.startsWith(" D")) return `<span class="diff-del">${esc}</span>`;
      if (/^\s*[MRU]\s/.test(line)) return `<span class="diff-mod">${esc}</span>`;
      return esc;
    }).join("\n");
  }

  async function copyToClipboard(text, btnEl) {
    try {
      await navigator.clipboard.writeText(text || "");
      if (btnEl) {
        const orig = btnEl.innerHTML;
        btnEl.innerHTML = `${SVG.check}<span>Copied</span>`;
        setTimeout(() => { btnEl.innerHTML = orig; }, 1400);
      } else {
        showVoiceStatus("Copied", 1500);
      }
    } catch {
      showVoiceStatus("Copy failed", 1800, "error");
    }
  }

  function showVoiceStatus(msg, autoHideMs = 0, variant = "info") {
    voiceStatus.textContent = msg;
    voiceStatus.className = "voice-status" + (variant === "error" ? " status-error" : "");
    if (autoHideMs > 0) {
      setTimeout(() => {
        if (voiceStatus.textContent === msg) voiceStatus.classList.add("hidden");
      }, autoHideMs);
    }
  }

  // --- Live AI Assistant Voice Stage (Signals, Pretexts & Opt-in Deep Teleprompt) ---
  const LISTEN_PLACEHOLDERS = [
    "Go ahead — I'm listening…",
    "Listening… speak naturally",
    "I'm here — tell me what you need",
    "Ready when you are…",
  ];
  const HEARING_PRETEXTS = [
    "Listening closely…",
    "Hearing you — keep going…",
    "Got you — listening…",
  ];
  const WORKING_PRETEXTS = [
    "On it — connecting with your PC…",
    "Working on that right now…",
    "Checking things on your desktop…",
    "Looking into that for you…",
    "Pulling everything together…",
    "Almost ready with your answer…",
  ];

  function clearVoiceSignal() {
    if (voiceSignalTimer) {
      clearTimeout(voiceSignalTimer);
      voiceSignalTimer = null;
    }
    voiceSignalOverride = null;
  }

  function showVoiceSignal(text, kind = "listening", durationMs = 1500) {
    if (voiceSignalTimer) {
      clearTimeout(voiceSignalTimer);
      voiceSignalTimer = null;
    }
    voiceSignalOverride = { text, kind };
    lastTranscriptKey = "";
    if (!showTeleprompt || processingModeActive) {
      voiceTranscript.innerHTML = `<div class="vt-signal-row is-${escapeHtml(kind)}"><span class="vt-signal-dot"></span><span>${escapeHtml(text)}</span></div>`;
    }
    if (durationMs > 0) {
      voiceSignalTimer = setTimeout(() => {
        voiceSignalTimer = null;
        if (voiceSignalOverride && voiceSignalOverride.text === text) {
          voiceSignalOverride = null;
          if (recording && !showTeleprompt) {
            renderLiveTranscript(voiceFinalBuf, voiceInterimBuf);
          }
        }
      }, durationMs);
    }
  }

  function clearProcessingPretext(hideStage = false) {
    if (pretextCycleTimer) {
      clearTimeout(pretextCycleTimer);
      pretextCycleTimer = null;
    }
    pretextHasRealStep = false;
    processingModeActive = false;
    $("btn-stop-run")?.classList.add("hidden");
    voiceStage?.classList.remove("processing-mode");
    if (hideStage && !recording && !replyModeActive) {
      stopVisualizer();
      voiceStage?.classList.add("hidden");
    }
  }

  // Consistent, non-repeating processing stage shared identically across Press-to-Speak, Always-On & Follow-Up
  function showProcessingPretext(initialText = "", pillLabel = "") {
    if (recording) return;
    if (cancelStageCloseTimer) {
      clearTimeout(cancelStageCloseTimer);
      cancelStageCloseTimer = null;
    }
    clearVoiceSignal();
    clearProcessingPretext(false);
    replyModeActive = false;
    document.querySelectorAll(".turn-card.in-teleprompter").forEach((c) => c.classList.remove("in-teleprompter"));
    processingModeActive = true;
    pretextHasRealStep = false;
    lastTranscriptKey = "";
    hideScreenPeek();
    clearLedClasses();
    voiceEditBox?.classList.add("hidden");
    voiceTranscript.classList.remove("hidden");
    voiceStage.classList.remove("hidden", "speaking-mode", "transcribing", "signoff-armed", "hold-mode", "reply-mode", "follow-up-mode");
    // Message box glows GREEN while processing / sending
    voiceStage.classList.add("processing-mode");
    voiceStageLabel.textContent = pillLabel || "PROCESSING";
    setVoiceCmdHint("");
    voiceTimer.textContent = "";
    btnCancelVoice.classList.add("hidden");
    btnSendVoice?.classList.add("hidden");
    btnRespeakReply?.classList.add("hidden");
    btnDismissReply?.classList.add("hidden");
    $("btn-stop-speaking")?.classList.add("hidden");
    $("btn-stop-run")?.classList.remove("hidden");
    btnDockWake?.classList.remove("hidden");
    btnDockScreen?.classList.remove("hidden");

    const firstLine = (initialText || "").trim() || "Processing your request…";
    voiceTranscript.innerHTML = `<div class="vt-signal-row is-pretext"><span class="vt-signal-dot"></span><span>${escapeHtml(firstLine)}</span></div>`;
    startVisualizer(null);

    // Single gentle one-way check-in at 10s ONLY if no real host step arrived yet (NEVER loops or spams!)
    pretextCycleTimer = setTimeout(() => {
      pretextCycleTimer = null;
      if (!processingModeActive || recording || replyModeActive || pretextHasRealStep) return;
      voiceTranscript.innerHTML = `<div class="vt-signal-row is-pretext"><span class="vt-signal-dot"></span><span>Still working on your request…</span></div>`;
    }, 10000);
  }

  function updateProcessingPretext(text, pillLabel = "") {
    if (!processingModeActive || recording || replyModeActive) return;
    const clean = String(text || "").trim();
    if (pillLabel) voiceStageLabel.textContent = pillLabel;
    if (clean) {
      pretextHasRealStep = true;
      if (pretextCycleTimer) {
        clearTimeout(pretextCycleTimer);
        pretextCycleTimer = null;
      }
      voiceTranscript.innerHTML = `<div class="vt-signal-row is-pretext"><span class="vt-signal-dot"></span><span>${escapeHtml(clean)}</span></div>`;
    }
  }

  function renderLiveTranscript(finalStr, interimStr, placeholder = activeListenPlaceholder, opts = {}) {
    const cleanFinal = (finalStr || "").trim();
    const cleanInterim = (interimStr || "").trim();
    const forceShow = Boolean(opts.forceShow || (showTeleprompt && voiceHoldMode));

    // Default No-Teleprompt View: NEVER display raw spoken words; use light signals, placeholders & pretexts
    if (!forceShow && !showTeleprompt) {
      if (voiceSignalOverride) {
        updateMicGoUi();
        return;
      }
      const hasAny = Boolean(cleanFinal || cleanInterim);
      const siriKey = `SIG||${hasAny ? "1" : "0"}||${placeholder}`;
      if (siriKey === lastTranscriptKey) { updateMicGoUi(); return; }
      lastTranscriptKey = siriKey;
      if (hasAny) {
        voiceTranscript.innerHTML = `<div class="vt-signal-row is-listening"><span class="vt-signal-dot"></span><span>${escapeHtml(activeHearingPretext)}</span></div>`;
      } else {
        voiceTranscript.innerHTML = `<div class="vt-signal-row"><span class="vt-signal-dot"></span><span class="vt-placeholder">${escapeHtml(placeholder || activeListenPlaceholder)}</span></div>`;
      }
      updateMicGoUi();
      return;
    }

    // Opt-in Live Teleprompt mode: display clean deduplicated speech live while AI still refines before chat entry
    if (recording && !forceShow && showTeleprompt && !opts.rawPreview) {
      const mergedLive = mergeTranscriptSegments(cleanFinal, cleanInterim);
      const displayStr = mergedLive || "";
      const liveKey = `LIVE||${displayStr}`;
      if (liveKey === lastTranscriptKey) { updateMicGoUi(); return; }
      lastTranscriptKey = liveKey;
      if (!displayStr) {
        voiceTranscript.innerHTML = `<span class="vt-placeholder">${escapeHtml(placeholder)}</span><span class="vt-cursor"></span>`;
      } else {
        const parts = displayStr.split(/\s+/).map((w) => `<span class="vt-word">${escapeHtml(w)}</span>`);
        parts.push('<span class="vt-cursor"></span>');
        voiceTranscript.innerHTML = parts.join("");
        voiceTranscript.scrollTop = voiceTranscript.scrollHeight;
      }
      updateMicGoUi();
      return;
    }

    const mergedPreview = mergeTranscriptSegments(cleanFinal, cleanInterim);
    let displayFinal = cleanFinal;
    let displayInterim = cleanInterim;
    if (cleanFinal && cleanInterim) {
      if (mergedPreview.toLowerCase() === cleanFinal.toLowerCase()) {
        displayInterim = "";
      } else if (mergedPreview.toLowerCase().startsWith(cleanFinal.toLowerCase())) {
        displayInterim = mergedPreview.slice(cleanFinal.length).trim();
      } else {
        // Android revised/extended the whole hypothesis in interim — show cleanly without doubling
        displayFinal = "";
        displayInterim = mergedPreview;
      }
    }

    const key = `${displayFinal}||${displayInterim}`;
    if (key === lastTranscriptKey) return;
    lastTranscriptKey = key;

    if (!displayFinal && !displayInterim) {
      voiceTranscript.innerHTML = `<span class="vt-placeholder">${escapeHtml(placeholder)}</span><span class="vt-cursor"></span>`;
      updateMicGoUi();
      return;
    }

    const parts = [];
    if (displayFinal) {
      displayFinal.split(/\s+/).forEach((w) => {
        parts.push(`<span class="vt-word">${escapeHtml(w)}</span>`);
      });
    }
    if (displayInterim) {
      displayInterim.split(/\s+/).forEach((w) => {
        parts.push(`<span class="vt-word vt-interim">${escapeHtml(w)}</span>`);
      });
    }
    parts.push('<span class="vt-cursor"></span>');
    voiceTranscript.innerHTML = parts.join("");
    voiceTranscript.scrollTop = voiceTranscript.scrollHeight;
    updateMicGoUi();
  }

  function startVisualizer(stream) {
    stopVisualizer();
    const bars = Array.from(voiceVisualizer.querySelectorAll("i"));

    if (stream && (window.AudioContext || window.webkitAudioContext)) {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        audioCtx = new AC();
        const src = audioCtx.createMediaStreamSource(stream);
        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.72;
        src.connect(analyser);
      } catch {
        audioCtx = null;
        analyser = null;
      }
    }

    const freqData = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    vadSpeechDetected = false;
    vadSilenceSince = 0;
    const tick = (t) => {
      if (!recording && !processingModeActive && !voiceStage.classList.contains("transcribing")) return;
      if (analyser && freqData && recording) {
        analyser.getByteFrequencyData(freqData);
        let sum = 0;
        for (let i = 0; i < bars.length; i++) {
          const val = freqData[i + 1] || 0;
          sum += val;
          const h = Math.max(4, Math.round((val / 255) * 22));
          bars[i].style.height = `${h}px`;
        }
        const level = Math.min(1, (sum / (bars.length * 145)));
        btnMic.style.setProperty("--mic-level", level.toFixed(3));

        // Direct-audio VAD: unified light pulse + auto-stop & send after silence once real speech is detected
        if (recording && mediaRecorder && mediaRecorder.state === "recording") {
          const now = Date.now();
          if (level > 0.085) {
            vadSpeechDetected = true;
            vadSilenceSince = 0;
            pulseSpeakingLight();
            if (!showTeleprompt && !voiceSignalOverride) {
              const sigKey = "SIG||MR_HEAR";
              if (sigKey !== lastTranscriptKey) {
                lastTranscriptKey = sigKey;
                voiceTranscript.innerHTML = `<div class="vt-signal-row is-listening"><span class="vt-signal-dot"></span><span>${escapeHtml(activeHearingPretext)}</span></div>`;
              }
            }
            btnSendVoice?.classList.remove("hidden");
            btnMic.classList.add("has-speech");
            btnMic.querySelector(".ico-mic")?.classList.add("hidden");
            btnMic.querySelector(".ico-go")?.classList.remove("hidden");
            btnMic.querySelector(".orb-eq")?.classList.add("hidden");
          } else if (vadSpeechDetected && handsFree) {
            // Respect Auto-Send on Silence strictly: only auto-stop MediaRecorder on silence when handsFree is ON!
            if (!vadSilenceSince) vadSilenceSince = now;
            else if (now - vadSilenceSince >= 1350 && now - voiceStartTs >= 850 && !orbPushToTalk) {
              stopVoice(false);
              return;
            } else if (now - vadSilenceSince >= 750 && !showTeleprompt && !orbPushToTalk) {
              flashLed("autogo", 0);
              showVoiceSignal("Wrapping up — sending shortly…", "autogo", 0);
            }
          }
        }
      } else {
        const phase = t / 150;
        const recentSpeech = recording && (Date.now() - lastSpeechPulseAt < 650);
        const boost = recentSpeech ? 1.7 : 0.72;
        for (let i = 0; i < bars.length; i++) {
          const wave = (Math.sin(phase + i * 0.58) + 1) * 0.5;
          const centerWeight = 1 - Math.abs(i - (bars.length - 1) / 2) / (bars.length / 2);
          const h = Math.max(4, Math.min(24, Math.round(4 + wave * (7 + centerWeight * 10) * boost)));
          bars[i].style.height = `${h}px`;
        }
        btnMic.style.setProperty("--mic-level", recording ? (recentSpeech ? "0.62" : "0.24") : "0.12");
      }
      vizRaf = requestAnimationFrame(tick);
    };
    vizRaf = requestAnimationFrame(tick);
  }

  function stopVisualizer() {
    if (vizRaf) {
      cancelAnimationFrame(vizRaf);
      vizRaf = null;
    }
    if (audioCtx) {
      try { audioCtx.close(); } catch {}
      audioCtx = null;
      analyser = null;
    }
    btnMic.style.setProperty("--mic-level", "0");
  }

  function showReplyTeleprompter(summaryText, turnId = null, audioObj = null) {
    const clean = String(summaryText || "").trim();
    if (!clean || recording) return;
    clearProcessingPretext(false);
    clearVoiceSignal();
    stopVisualizer();
    replyModeActive = true;
    lastReplyText = clean;
    if (audioObj !== undefined) {
      lastReplyAudio = audioObj;
      lastReplyBuffer = null;
    }
    document.querySelectorAll(".turn-card.in-teleprompter").forEach((c) => c.classList.remove("in-teleprompter"));
    if (turnId) {
      document.querySelector(`.turn-card[data-turn="${turnId}"]`)?.classList.add("in-teleprompter");
    }
    clearLedClasses();
    voiceEditBox?.classList.add("hidden");
    voiceTranscript.classList.remove("hidden");
    voiceStage.classList.remove("hidden", "transcribing", "signoff-armed", "hold-mode");
    voiceStage.classList.add("reply-mode");
    voiceStageLabel.textContent = `${getAgentName().toUpperCase()} · REPLY`;
    setVoiceCmdHint("");
    voiceTimer.textContent = "";
    voiceTranscript.innerHTML = `<div class="vt-reply">${formatSummaryHtml(clean)}</div>`;
    voiceTranscript.scrollTop = 0;
    btnCancelVoice.classList.add("hidden");
    btnSendVoice?.classList.add("hidden");
    btnRespeakReply?.classList.remove("hidden");
    btnDismissReply?.classList.remove("hidden");
    $("btn-stop-run")?.classList.add("hidden");
    $("btn-stop-speaking")?.classList.add("hidden");
    prefetchReplyAudio(clean);
  }

  function prefetchReplyAudio(text) {
    if (!text || lastReplyAudio || !state) return;
    const useGender = voiceGender;
    const useTone = voiceTone;
    const req = mode === "relay"
      ? wsRpc({ type: "tts", text, gender: useGender, tone: useTone }, 15000)
      : api("/api/tts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, gender: useGender, tone: useTone }),
        }).then((res) => res.json());
    Promise.resolve(req).then((data) => {
      if (!data || !data.ok || !data.audio_b64) return;
      if (lastReplyText !== text) return;
      lastReplyAudio = { audio_b64: data.audio_b64, mime_type: data.mime_type || "audio/wav" };
      const ctx = getSharedAudioCtx();
      if (!ctx) return;
      try {
        const cacheBytes = b64ToBytes(data.audio_b64);
        ctx.decodeAudioData(cacheBytes.buffer.slice(0)).then((buf) => {
          if (buf && lastReplyText === text) lastReplyBuffer = buf;
        }).catch(() => {});
      } catch (_) {}
    }).catch(() => {});
  }

  function dismissReplyTeleprompter() {
    document.querySelectorAll(".turn-card.in-teleprompter").forEach((c) => c.classList.remove("in-teleprompter"));
    if (!replyModeActive) return;
    replyModeActive = false;
    voiceStage.classList.add("hidden");
    voiceStage.classList.remove("reply-mode");
    btnRespeakReply?.classList.add("hidden");
    btnDismissReply?.classList.add("hidden");
  }

  function openVoiceStage(label = "LISTENING", placeholder = "") {
    if (cancelStageCloseTimer) {
      clearTimeout(cancelStageCloseTimer);
      cancelStageCloseTimer = null;
    }
    clearProcessingPretext(false);
    clearVoiceSignal();
    replyModeActive = false;
    document.querySelectorAll(".turn-card.in-teleprompter").forEach((c) => c.classList.remove("in-teleprompter"));
    lastTranscriptKey = "";
    activeListenPlaceholder = placeholder || LISTEN_PLACEHOLDERS[Math.floor(Math.random() * LISTEN_PLACEHOLDERS.length)];
    activeHearingPretext = HEARING_PRETEXTS[Math.floor(Math.random() * HEARING_PRETEXTS.length)];
    clearLedClasses();
    voiceEditBox?.classList.add("hidden");
    voiceTranscript.classList.remove("hidden");
    hideScreenPeek();
    voiceStage.classList.remove("hidden", "transcribing", "signoff-armed", "reply-mode", "processing-mode", "follow-up-mode");
    // Message box & orb glow BLUE immediately while listening / speaking
    voiceStage.classList.add("speaking-mode");
    if (isFollowUpWindow) voiceStage.classList.add("follow-up-mode");
    btnMic?.classList.add("led-speaking");
    voiceStageLabel.textContent = label;
    setVoiceCmdHint(
      isFollowUpWindow
        ? ""
        : 'Say <b>"Go"</b>, <b>"Send"</b>, or <b>"Cancel"</b>…'
    );
    voiceTimer.textContent = "0:00";
    renderLiveTranscript("", "", activeListenPlaceholder);
    btnCancelVoice.classList.remove("hidden");
    btnSendVoice?.classList.add("hidden");
    btnRespeakReply?.classList.add("hidden");
    btnDismissReply?.classList.add("hidden");
    btnDockWake?.classList.add("hidden");
    btnDockScreen?.classList.add("hidden");

    voiceStartTs = Date.now();
    if (voiceTimerIv) clearInterval(voiceTimerIv);
    voiceTimerIv = setInterval(() => {
      const sec = Math.floor((Date.now() - voiceStartTs) / 1000);
      const m = Math.floor(sec / 60);
      const s = String(sec % 60).padStart(2, "0");
      voiceTimer.textContent = `${m}:${s}`;
    }, 250);
  }

  function closeVoiceStage(opts = {}) {
    clearSignOffTimer();
    clearSilenceAutoTimer();
    clearSrRestartTimer();
    clearLiveRefineTimer();
    if (!opts.keepCancelFlash) clearVoiceSignal();
    voiceHoldMode = false;
    if (!replyModeActive) {
      document.querySelectorAll(".turn-card.in-teleprompter").forEach((c) => c.classList.remove("in-teleprompter"));
    }
    if (!opts.keepCancelFlash) clearLedClasses();
    voiceEditBox?.classList.add("hidden");
    voiceTranscript.classList.remove("hidden");
    if (voiceTimerIv) {
      clearInterval(voiceTimerIv);
      voiceTimerIv = null;
    }
    voiceStage.classList.remove("speaking-mode", "transcribing", "signoff-armed", "hold-mode", "follow-up-mode");
    if (opts.keepCancelFlash) {
      stopVisualizer();
      voiceStage.classList.remove("processing-mode", "reply-mode", "hidden");
      voiceStage.classList.add("led-cancel");
      btnMic?.classList.add("led-cancel");
      voiceStageLabel.textContent = "CANCELLED";
      setVoiceCmdHint("");
      voiceTimer.textContent = "";
      voiceTranscript.innerHTML = `<div class="vt-signal-row is-cancel"><span class="vt-signal-dot"></span><span>Request cancelled</span></div>`;
      btnCancelVoice.classList.add("hidden");
      btnSendVoice?.classList.add("hidden");
      btnDockWake?.classList.remove("hidden");
      btnDockScreen?.classList.remove("hidden");
      if (cancelStageCloseTimer) clearTimeout(cancelStageCloseTimer);
      cancelStageCloseTimer = setTimeout(() => {
        cancelStageCloseTimer = null;
        if (!recording && !processingModeActive && !replyModeActive) {
          clearLedClasses();
          voiceStage.classList.add("hidden");
        }
      }, 520);
      syncWakeLock();
      setTimeout(syncWakeListener, 220);
      return;
    }
    if (!opts.keepProcessing) {
      clearProcessingPretext(false);
      stopVisualizer();
      if (!replyModeActive) {
        voiceStage.classList.add("hidden");
      }
    }
    btnCancelVoice.classList.add("hidden");
    btnSendVoice?.classList.add("hidden");
    btnDockWake?.classList.remove("hidden");
    btnDockScreen?.classList.remove("hidden");
    setVoiceCmdHint("");
    syncWakeLock();
    setTimeout(syncWakeListener, 220);
  }

  function updateMicGoUi() {
    const hasSpeech = recording && getCombinedVoiceText().length > 0;
    btnMic.classList.toggle("has-speech", hasSpeech);
    btnMic.querySelector(".ico-mic")?.classList.toggle("hidden", recording);
    btnMic.querySelector(".ico-go")?.classList.toggle("hidden", !hasSpeech);
    btnMic.querySelector(".orb-eq")?.classList.toggle("hidden", !recording || hasSpeech);
    const label = hasSpeech ? "Tap to send (GO)" : recording ? "Listening — tap to finish" : "Tap to speak";
    btnMic.setAttribute("aria-label", label);
    btnMic.title = label;
  }

  function setRecordingUi(isRec) {
    recording = isRec;
    btnMic.classList.toggle("recording", isRec);
    btnMic.classList.toggle("thinking", !isRec && Boolean(state?.running));
    updateMicGoUi();
  }

  // --- Conversation Feed (Frameless Minimalist Style) ---
  function isFeedNearBottom() {
    if (!feed) return true;
    return (feed.scrollHeight - feed.scrollTop - feed.clientHeight) < 110;
  }

  function renderTurnCard(rec) {
    const wasNearBottom = isFeedNearBottom();
    let card = document.querySelector(`.turn-card[data-turn="${rec.turn_id}"]`);
    const isNewCard = !card;
    if (!card) {
      emptyState.classList.add("hidden");
      card = document.createElement("article");
      card.className = "turn-card";
      card.dataset.turn = rec.turn_id;
      feed.appendChild(card);
    }

    const statusCls = rec.status === "ok" ? "ok" : rec.status === "error" ? "error" : "running";
    const statusLabel =
      rec.status === "running"
        ? "working…"
        : rec.status === "cancelled"
        ? "stopped"
        : rec.status === "ok"
        ? `${rec.duration_sec || 0}s`
        : `exit ${rec.exit_code} · ${rec.duration_sec || 0}s`;

    const prevSteps = (rec.step_trail || []).slice(-2);
    const trailHtml = prevSteps
      .map((s) => `<div class="step-done">${SVG.check}<span>${escapeHtml(s.replace(/…$/, ""))}</span></div>`)
      .join("");

    const isQuotaExceeded = Boolean(
      rec.quota_exceeded ||
      /free trial prompts|free prompt limit|used all (?:your|5) free/i.test(rec.summary || "")
    );
    const quotaCtaHtml = isQuotaExceeded
      ? `<div class="turn-actions-row" style="margin-top:8px"><button class="mini-pill-btn quota-signup-btn" type="button" style="background:rgba(52,211,153,.16);border-color:rgba(52,211,153,.42);color:#34d399;font-weight:600"><span>Sign Up Free (10/day) →</span></button></div>`
      : "";
    const isRetryable = rec.status === "error" && Boolean(rec.prompt || rec._retryAudioBlob);
    const bodyHtml = rec.summary
      ? `<div class="summary-text">${formatSummaryHtml(rec.summary)}</div>
         ${quotaCtaHtml}
         <div class="turn-actions-row">
           ${isRetryable ? `<button class="mini-pill-btn retry-btn" type="button">${SVG.retry}<span>Retry</span></button>` : ""}
           ${isRetryable ? `<button class="mini-pill-btn dismiss-err-btn" type="button">${SVG.close}<span>Dismiss</span></button>` : ""}
           <button class="mini-pill-btn play-btn" type="button">${SVG.play}<span>Speak</span></button>
           <button class="mini-pill-btn btn-copy-summary" type="button">${SVG.copy}<span>Copy</span></button>
         </div>`
      : rec.status === "running"
      ? `<div class="step-stack">
           ${trailHtml}
           <div class="step-pill"><span class="step-pulse-dot"></span><span class="step-text">${escapeHtml(rec.step_status || "Thinking…")}</span></div>
         </div>`
      : isRetryable
      ? `<div class="turn-actions-row"><button class="mini-pill-btn retry-btn" type="button">${SVG.retry}<span>Retry</span></button><button class="mini-pill-btn dismiss-err-btn" type="button">${SVG.close}<span>Dismiss</span></button></div>`
      : "";

    const shot = turnScreenshots.get(rec.turn_id);
    const shotHtml = shot
      ? `<div class="shot-thumb-wrap" data-shot-turn="${escapeHtml(rec.turn_id)}">
           <img class="shot-thumb" src="data:image/png;base64,${shot.png_b64}" alt="PC screen snapshot" />
           <span class="shot-caption">${SVG.zoom}<span>${escapeHtml(shot.active_window ? shot.active_window.slice(0, 26) : "Inspect")}</span></span>
         </div>`
      : "";

    const isVoice = rec.source === "voice";
    const rawLen = (rec.raw_output || "").length;
    // Unified teleprompt flow: every voice prompt is AI-refined before entering the chat box, so always display it cleanly!
    const savedPromptLabel = rec.prompt || (rec._retryAudioBlob ? "Saved voice recording (tap Retry to send)" : "Voice request");
    const userBubbleHtml = `<div class="prompt-bubble">${isVoice ? SVG.mic : SVG.kbd}<span>${escapeHtml(savedPromptLabel)}</span></div>`;

    card.innerHTML = `
      <div class="turn-user-row">
        ${userBubbleHtml}
      </div>
      <div class="turn-ai-block">
        <div class="turn-ai-head">
          <span class="ai-label"><span class="ai-dot ${statusCls}"></span><span>${escapeHtml(getAgentName())}</span></span>
          <span class="turn-status-meta ${statusCls}">${escapeHtml(statusLabel)}</span>
        </div>
        ${bodyHtml}
        ${shotHtml}
        ${rec.status !== "running" && rawLen > 0 ? `
        <details class="raw-details">
          <summary>
            <span class="raw-summary-left">${SVG.chevron}<span>Details</span></span>
          </summary>
          <pre class="terminal-pre">${escapeHtml(rec.raw_output)}</pre>
        </details>` : ""}
      </div>
    `;

    const quotaSignupBtn = card.querySelector(".quota-signup-btn");
    if (quotaSignupBtn) quotaSignupBtn.onclick = () => openAccountModal();
    const retryBtn = card.querySelector(".retry-btn");
    if (retryBtn) retryBtn.onclick = () => retryFailedTurn(rec.turn_id);
    const dismissErrBtn = card.querySelector(".dismiss-err-btn");
    if (dismissErrBtn) dismissErrBtn.onclick = () => dismissFailedTurn(rec.turn_id);
    const playBtn = card.querySelector(".play-btn");
    if (playBtn) playBtn.onclick = () => { ensureAudioCtxRunning(); speakText(rec.summary); };
    const copySumBtn = card.querySelector(".btn-copy-summary");
    if (copySumBtn) copySumBtn.onclick = () => copyToClipboard(rec.summary, copySumBtn);
    const shotWrap = card.querySelector(".shot-thumb-wrap");
    if (shotWrap && shot) {
      shotWrap.onclick = () => openScreenLightbox(shot.png_b64, shot.active_window || "Captured during run");
    }
    if (isNewCard || wasNearBottom) {
      feed.scrollTop = feed.scrollHeight;
    }
  }

  function formatRelativeTime(tsSec) {
    if (!tsSec) return "";
    const diff = Math.max(0, Math.floor(Date.now() / 1000 - tsSec));
    if (diff < 60) return "Just now";
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
  }

  function touchActivity() {
    lastActivityAt = Date.now();
  }

  function applyIdleSetting(mins) {
    idleMinutes = Math.max(0, Number(mins) || 0);
    localStorage.setItem("vh_idle_mins", String(idleMinutes));
    document.querySelectorAll("#idle-segmented .seg-btn").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.idle) === idleMinutes);
    });
    touchActivity();
  }
  applyIdleSetting(idleMinutes);

  function updateSessionChrome() {
    const hasTurns = Boolean(state && state.history && state.history.length > 0);
    btnNewSession?.classList.toggle("hidden", !hasTurns);
    // Home Screen shows Online/Offline pill top-left; Active Context Window shows connection-colored Mic Logo + Voice Harness!
    homeConnPill?.classList.toggle("hidden", hasTurns);
    btnBrandHome?.classList.toggle("hidden", !hasTurns);
    const archCount = (state?.archives || []).length;
    const pill = $("history-count-pill");
    if (pill) {
      pill.textContent = String(archCount);
      pill.classList.toggle("hidden", archCount === 0);
    }
  }

  async function startNewSession(reason = "manual") {
    if (state?.running) {
      showVoiceStatus("Stop Mic first before starting a new session", 2500, "error");
      return;
    }
    stopAudioPlayback();
    dismissReplyTeleprompter();
    if (recording) {
      try { stopVoice(true, { silentFollowUpEnd: true }); } catch (_) {}
    }
    if (!state || !state.history || !state.history.length) {
      emptyState.classList.remove("hidden");
      updateSessionChrome();
      return;
    }

    // +New must go to the Home screen immediately. Do not wait for the PC state_update.
    clearRequestWatchdogs();
    clearMilestoneTimers();
    clearProcessingPretext(false);
    pendingOptimisticTurnId = null;
    activeRunTurnId = null;
    inFlightClientReqId = "";
    inFlightPromptText = "";
    lastDeliveredTurnId = "";
    lastReplyText = "";
    lastReplyAudio = null;
    lastReplyBuffer = null;
    spokenTurnIds.clear();
    cancelledTurnIds.clear();
    turnScreenshots.clear();
    state.history = [];
    state.running = false;
    state.awaiting_approval = false;
    feed.querySelectorAll(".turn-card").forEach((n) => n.remove());
    emptyState.classList.remove("hidden");
    updateActionBanner(false, false, "");
    setStatusDot(relayHostOnline ? "on" : "off");
    savePersistedFailedTurns();
    updateSessionChrome();
    touchActivity();
    syncWakeListener();

    try {
      if (mode === "relay") {
        const socketStale = !ws || ws.readyState !== WebSocket.OPEN || !relayHostOnline || (Date.now() - lastWsRxAt > 18000);
        if (socketStale && currentDevice) await waitForRelayReady(4000);
        let sent = await relaySend({ type: "new_session" });
        if (!sent) {
          const ready = await waitForRelayReady(4000);
          if (ready) sent = await relaySend({ type: "new_session" });
        }
        if (!sent) throw new Error("PC unreachable — cleared this screen only");
        setTimeout(() => {
          if (state && (!state.history || !state.history.length)) {
            relaySend({ type: "get_state" }).catch(() => {});
          }
        }, 900);
      } else {
        await sendAction("new_session");
      }
      touchActivity();
      if (reason === "idle") {
        showVoiceStatus("Session archived to History", 2600);
      } else {
        showVoiceStatus("Started fresh session", 1600);
      }
    } catch (e) {
      if (reason === "manual") showVoiceStatus(e.message, 2500, "error");
    }
  }

  function extractHistorySnippet(arch, qLower) {
    const turns = arch.turns || [];
    for (const t of turns) {
      for (const [label, raw] of [["You", t.prompt], ["Reply", t.summary], ["Log", t.raw_output]]) {
        const text = String(raw || "");
        if (!text) continue;
        const idx = text.toLowerCase().indexOf(qLower);
        if (idx >= 0) {
          const start = Math.max(0, idx - 32);
          const end = Math.min(text.length, idx + qLower.length + 56);
          const prefix = start > 0 ? "…" : "";
          const suffix = end < text.length ? "…" : "";
          return `${label}: ${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
        }
      }
    }
    return "";
  }

  function renderHistoryModal() {
    const archives = state?.archives || [];
    const listEl = $("history-list");
    const detailEl = $("history-detail");
    const backBtn = $("btn-history-back");
    const clearAllBtn = $("btn-clear-archives");
    const titleEl = $("history-title");
    const subEl = $("history-sub");
    const searchWrap = $("history-search-wrap");

    if (activeArchiveId) {
      const arch = archives.find((a) => a.id === activeArchiveId);
      if (!arch) {
        activeArchiveId = null;
      } else {
        if (searchWrap) searchWrap.classList.add("hidden");
        listEl.classList.add("hidden");
        detailEl.classList.remove("hidden");
        backBtn.classList.remove("hidden");
        clearAllBtn.classList.add("hidden");
        titleEl.textContent = arch.title || "Archived Session";
        subEl.textContent = `${(arch.turns || []).length} turn${(arch.turns || []).length === 1 ? "" : "s"} · ${formatRelativeTime(arch.ts)}`;
        detailEl.innerHTML = "";
        (arch.turns || []).forEach((rec) => {
          const card = document.createElement("article");
          card.className = "turn-card";
          const isVoice = rec.source === "voice";
          const rawLen = (rec.raw_output || "").length;
          card.innerHTML = `
            <div class="turn-user-row">
              <div class="prompt-bubble">
                ${isVoice ? SVG.mic : SVG.kbd}
                <span>${escapeHtml(rec.prompt)}</span>
              </div>
            </div>
            <div class="turn-ai-block">
              <div class="turn-ai-head">
                <span class="ai-label"><span class="ai-dot ${rec.status === "error" ? "error" : "ok"}"></span><span>Voice</span></span>
                <span class="turn-status-meta">${escapeHtml(rec.duration_sec ? `${rec.duration_sec}s` : "")}</span>
              </div>
              ${rec.summary ? `
              <div class="summary-text">${formatSummaryHtml(rec.summary)}</div>
              <div class="turn-actions-row">
                <button class="mini-pill-btn play-btn" type="button">${SVG.play}<span>Speak</span></button>
                <button class="mini-pill-btn btn-copy-summary" type="button">${SVG.copy}<span>Copy</span></button>
              </div>` : ""}
              ${rawLen > 0 ? `
              <details class="raw-details">
                <summary>
                  <span class="raw-summary-left">${SVG.chevron}<span>Output log</span></span>
                  <span>${rawLen.toLocaleString()} chars</span>
                </summary>
                <pre class="terminal-pre">${escapeHtml(rec.raw_output)}</pre>
              </details>` : ""}
            </div>
          `;
          const pb = card.querySelector(".play-btn");
          if (pb) pb.onclick = () => { ensureAudioCtxRunning(); speakText(rec.summary); };
          const cb = card.querySelector(".btn-copy-summary");
          if (cb) cb.onclick = () => copyToClipboard(rec.summary, cb);
          detailEl.appendChild(card);
        });
        return;
      }
    }

    listEl.classList.remove("hidden");
    detailEl.classList.add("hidden");
    backBtn.classList.add("hidden");
    clearAllBtn.classList.toggle("hidden", archives.length === 0);
    titleEl.textContent = "History";
    if (searchWrap) searchWrap.classList.toggle("hidden", archives.length === 0);

    const q = (historySearchQuery || "").trim().toLowerCase();
    const filtered = q
      ? archives.filter((arch) => {
          if (String(arch.title || "").toLowerCase().includes(q)) return true;
          return (arch.turns || []).some((t) =>
            String(t.prompt || "").toLowerCase().includes(q) ||
            String(t.summary || "").toLowerCase().includes(q) ||
            String(t.raw_output || "").toLowerCase().includes(q)
          );
        })
      : archives;

    subEl.textContent = q
      ? `${filtered.length} of ${archives.length} matching session${filtered.length === 1 ? "" : "s"}`
      : archives.length
        ? `${archives.length} archived session${archives.length === 1 ? "" : "s"}`
        : "Archived Voice sessions";

    if (!archives.length) {
      listEl.innerHTML = '<div class="history-empty">No archived conversations yet.<br>Completed chats appear here when you start a new session or go idle.</div>';
      return;
    }

    if (!filtered.length) {
      listEl.innerHTML = `<div class="history-empty">No conversations or logs match “${escapeHtml(historySearchQuery.trim())}”.</div>`;
      return;
    }

    listEl.innerHTML = "";
    filtered.forEach((arch) => {
      const row = document.createElement("div");
      row.className = "history-row";
      const turnCount = (arch.turns || []).length;
      const snippet = q ? extractHistorySnippet(arch, q) : "";
      row.innerHTML = `
        <div class="history-row-main">
          <div class="history-row-title">${escapeHtml(arch.title || "Voice session")}</div>
          <div class="history-row-meta">${turnCount} turn${turnCount === 1 ? "" : "s"} · ${escapeHtml(formatRelativeTime(arch.ts))}</div>
          ${snippet ? `<div class="history-match-snippet">${escapeHtml(snippet)}</div>` : ""}
        </div>
        <button class="saved-del" title="Delete session" aria-label="Delete session" type="button">${SVG.close}</button>
      `;
      row.querySelector(".history-row-main").onclick = () => {
        activeArchiveId = arch.id;
        renderHistoryModal();
      };
      row.querySelector(".saved-del").onclick = async () => {
        await sendAction("delete_archive", { archive_id: arch.id });
      };
      listEl.appendChild(row);
    });
  }

  function cancelPendingReplySpeechWait() {
    if (pendingReplySpeechTimer) {
      clearTimeout(pendingReplySpeechTimer);
      pendingReplySpeechTimer = null;
    }
    pendingReplySpeechTurnId = "";
  }

  function scheduleRecoveredReplySpeech(rec) {
    if (!rec || !rec.summary) return;
    const turnId = rec.turn_id || "";
    cancelPendingReplySpeechWait();
    pendingReplySpeechTurnId = turnId;
    pendingReplySpeechTimer = setTimeout(() => {
      pendingReplySpeechTimer = null;
      pendingReplySpeechTurnId = "";
      if (turnId && spokenTurnIds.has(turnId)) return;
      if (recording || typingOpen) return;
      if (turnId) spokenTurnIds.add(turnId);
      speakText(rec.summary, { followUpAfter: rec.status === "ok" });
    }, 700);
  }

  function renderState(st) {
    if (!st || typeof st !== "object" || !Array.isArray(st.harnesses)) return;
    // Preserve any local failed/retryable turns that the PC host never received (e.g., offline connection errors)
    const prevLocalErrors = (state?.history || []).filter(
      (r) => String(r.turn_id || "").startsWith("err_") || (String(r.turn_id || "").startsWith("pending_") && r.status === "error")
    );
    const prevPending = pendingOptimisticTurnId
      ? (state?.history || []).find((r) => r.turn_id === pendingOptimisticTurnId)
      : null;
    const hadInFlight = Boolean(pendingOptimisticTurnId || activeRunTurnId || inFlightClientReqId);
    const expectedReqId = inFlightClientReqId;
    const expectedPrompt = inFlightPromptText;
    const expectedSentAt = inFlightSentAt;

    state = st;
    if (!Array.isArray(state.history)) state.history = [];

    // Reconcile any turn that reached the PC & ran/completed while the phone briefly dropped connection or woke from sleep!
    let recoveredRec = null;
    const recentLocalErrs = prevLocalErrors.filter((r) => r.prompt && (Date.now() - Number(r.ts || 0) * 1000) < 180000);
    if ((hadInFlight || recentLocalErrs.length > 0) && state.history.length) {
      recoveredRec = [...state.history].reverse().find((r) => {
        if (expectedReqId && r.client_req_id && r.client_req_id === expectedReqId) return true;
        if (activeRunTurnId && r.turn_id === activeRunTurnId) return true;
        if (expectedPrompt && r.prompt && r.prompt.trim().toLowerCase() === expectedPrompt.trim().toLowerCase() && (Number(r.ts || 0) * 1000) >= expectedSentAt - 15000) {
          return true;
        }
        // Also match against any recent local error card whose prompt actually succeeded on the PC!
        if (r.status === "ok" && r.turn_id !== lastDeliveredTurnId && r.prompt) {
          const rLow = r.prompt.trim().toLowerCase();
          const rMs = Number(r.ts || 0) * 1000;
          return recentLocalErrs.some((e) => e.prompt.trim().toLowerCase() === rLow && Math.abs(rMs - Number(e.ts || 0) * 1000) < 180000);
        }
        return false;
      }) || null;
    }

    if (recoveredRec) {
      if (recoveredRec.status === "running") {
        pendingOptimisticTurnId = null;
        activeRunTurnId = recoveredRec.turn_id;
        activeRunLastProgressAt = Date.now();
        armStallWatchdog(recoveredRec.turn_id);
        if (!recording && !processingModeActive) {
          showProcessingPretext(recoveredRec.step_status || "Working on your request…", `${getAgentName().toUpperCase()} · WORKING`);
        }
      } else if (recoveredRec.turn_id && recoveredRec.turn_id !== lastDeliveredTurnId) {
        // The PC completed the turn while we were reconnecting — deliver the missed response now!
        clearMilestoneTimers();
        clearRequestWatchdogs();
        pendingOptimisticTurnId = null;
        activeRunTurnId = null;
        inFlightClientReqId = "";
        inFlightPromptText = "";
        lastDeliveredTurnId = recoveredRec.turn_id;
        clearProcessingPretext(false);
      }
    } else if (prevPending && !(state.history || []).some((r) => r.turn_id === prevPending.turn_id)) {
      state.history = [...state.history, prevPending];
      state.running = true;
    }

    // Re-attach local & persisted retryable error turns unless they were already completed on the PC
    const persistedErrors = loadPersistedFailedTurns();
    const allLocalErrors = [...prevLocalErrors];
    for (const pe of persistedErrors) {
      if (!allLocalErrors.some((x) => x.turn_id === pe.turn_id)) allLocalErrors.push(pe);
    }
    for (const errRec of allLocalErrors) {
      const alreadyDoneOnPc = recoveredRec && recoveredRec.status === "ok" && errRec.prompt && recoveredRec.prompt === errRec.prompt;
      if (!alreadyDoneOnPc && !state.history.some((r) => r.turn_id === errRec.turn_id)) {
        state.history.push(errRec);
      }
    }
    savePersistedFailedTurns();
    if (st.agent_name) {
      const cleanedName = String(st.agent_name).trim();
      userProfile.agent_name = !cleanedName || cleanedName.toLowerCase() === "big mic" ? "Mic" : cleanedName;
      localStorage.setItem("vh_agent_name", userProfile.agent_name);
    }
    if (typeof st.user_name === "string") {
      userProfile.user_name = st.user_name.trim();
      localStorage.setItem("vh_user_name", userProfile.user_name);
    }
    if (typeof st.wake_words === "string") {
      userProfile.wake_words = st.wake_words.trim();
      localStorage.setItem("vh_wake_words", userProfile.wake_words);
    }
    if (st.tts_gender === "male" || st.tts_gender === "female") {
      voiceGender = st.tts_gender;
      localStorage.setItem("vh_voice_gender", voiceGender);
    }
    if (st.tts_tone === "calm" || st.tts_tone === "upbeat") {
      voiceTone = st.tts_tone;
      localStorage.setItem("vh_voice_tone", voiceTone);
    }
    if (typeof st.voice_lang === "string" && st.voice_lang.trim()) {
      voiceLang = st.voice_lang.trim();
      localStorage.setItem("vh_voice_lang", voiceLang);
    }
    if (typeof st.account_email === "string") {
      const em = st.account_email.trim();
      const desc = $("account-status-desc");
      const btn = $("btn-open-account");
      if (desc) desc.textContent = em ? `Signed in as ${em}` : "Sign up free for 10 prompts/day or upgrade to Pro";
      if (btn) btn.textContent = em ? "Manage" : "Sign In";
    }
    syncVoiceSettingsUi();
    // Keep Home screen suggestions rotating & non-clickable (never overwrite with clickable legacy chips!)
    applyProfileUi();
    setStatusDot(st.running ? "busy" : "on");
    updateActionBanner(st.running, st.awaiting_approval, "");
    syncWakeListener();

    // On initial load, auto-archive stale conversations older than the idle window
    if (!autoArchivedInitial && idleMinutes > 0 && !st.running && st.history && st.history.length) {
      const latestTs = Number(st.history[st.history.length - 1].ts || 0);
      if (latestTs > 0 && (Date.now() / 1000 - latestTs) >= idleMinutes * 60) {
        autoArchivedInitial = true;
        sendAction("new_session").catch(() => {});
        return;
      }
    }
    autoArchivedInitial = true;

    feed.querySelectorAll(".turn-card").forEach((n) => n.remove());
    if (st.history && st.history.length) {
      emptyState.classList.add("hidden");
      st.history.forEach(renderTurnCard);
    } else {
      emptyState.classList.remove("hidden");
    }
    updateSessionChrome();
    if (!$("history-modal").classList.contains("hidden")) {
      renderHistoryModal();
    }

    const hydrogen = (st.harnesses || []).find((h) => h.id === "gemini_agent") || (st.harnesses || [])[0];
    const hydrogenReady = Boolean(hydrogen ? hydrogen.available : st.gemini_ready);

    $("workspace-input").value = st.workspace || "";
    const acDiag = sharedAudioCtx ? sharedAudioCtx.state : "none";
    $("host-meta").innerHTML = `
      <div class="meta-cell">Assistant<b>${escapeHtml(getAgentName())} · ${hydrogenReady ? "Ready" : "Key Needed"}</b></div>
      <div class="meta-cell">${st.device_id ? (relayUsesE2ee ? "Encrypted PC" : "PC Device ID") : "Voice Engine"}<b>${escapeHtml(st.device_id ? `${st.device_id}${relayUsesE2ee ? " · E2EE" : ""}` : (st.gemini_ready ? "Voice HD" : "Web Speech"))}</b></div>
      <div class="meta-cell" style="grid-column:1 / -1">Diagnostics<b id="vh-voice-diag" style="font-family:var(--font-mono);font-size:11px;opacity:.85">${escapeHtml(`${APP_BUILD} · ${IS_IOS ? "iOS" : (IS_ANDROID ? "Android" : "Web")} · SR:${lastSrDiag} · AC:${acDiag} · wake:${wakeRec ? "on" : "off"} · cmd:${speechRec ? "on" : "off"}`)}</b></div>
    `;

    // If a turn finished while the phone was reconnecting, display the answer immediately.
    // Wait briefly for turn_complete audio so speech is not delayed by a second TTS fetch.
    if (recoveredRec && recoveredRec.status !== "running" && recoveredRec.summary && !recording) {
      showReplyTeleprompter(recoveredRec.summary, recoveredRec.turn_id, null);
      const alreadySpoken = recoveredRec.turn_id && spokenTurnIds.has(recoveredRec.turn_id);
      if (autoSpeak && !alreadySpoken) {
        scheduleRecoveredReplySpeech(recoveredRec);
      } else if (recoveredRec.status === "ok") {
        schedulePostReplyListenWindow(IS_IOS ? 900 : 2600);
      }
    }
  }

  function clearMilestoneTimers() {
    if (milestoneTimer1) { clearTimeout(milestoneTimer1); milestoneTimer1 = null; }
    if (milestoneTimer2) { clearTimeout(milestoneTimer2); milestoneTimer2 = null; }
    milestoneSpokenCount = 0;
    lastMilestoneStep = "";
  }

  function pickBrowserVoice(gender, tone) {
    try {
      const list = window.speechSynthesis?.getVoices?.() || [];
      if (!list.length) return null;
      const en = list.filter((v) => /^en/i.test(v.lang || ""));
      const pool = en.length ? en : list;
      const re = gender === "male"
        ? /\b(andrew|guy|daniel|aaron|alex|arthur|david|mark|ryan|christopher|eric|brian|george|james|oliver|male)\b/i
        : /\b(ava|aria|samantha|jenny|zira|emma|sonia|libby|nicky|victoria|karen|susan|hazel|female)\b/i;
      return pool.find((v) => re.test(v.name || "")) || pool[0] || null;
    } catch (_) {
      return null;
    }
  }

  function syncVoiceSettingsUi() {
    $("btn-voice-female")?.classList.toggle("active", voiceGender !== "male");
    $("btn-voice-male")?.classList.toggle("active", voiceGender === "male");
    $("btn-tone-calm")?.classList.toggle("active", voiceTone !== "upbeat");
    $("btn-tone-upbeat")?.classList.toggle("active", voiceTone === "upbeat");
    const langSel = $("voice-lang-select");
    if (langSel && langSel.value !== voiceLang) langSel.value = voiceLang;
    $("btn-teleprompt-clean")?.classList.toggle("active", !showTeleprompt);
    $("btn-teleprompt-live")?.classList.toggle("active", showTeleprompt);
  }

  // Zero robotic browser speechSynthesis! All pretexts, acknowledgements & alerts use cached Gemini HD Voice Bank.
  function speakMilestoneCue(category = "ack") {
    if (!autoSpeak || recording || !state?.running || milestoneSpokenCount >= 2) return;
    milestoneSpokenCount += 1;
    playVoiceBankClip(category).catch(() => {});
  }

  function armMilestoneUpdates(alreadySpokeAck = false) {
    clearMilestoneTimers();
    if (!autoSpeak) return;
    if (alreadySpokeAck) milestoneSpokenCount = 1;
    // Only offer one calm Gemini HD check-in if a task genuinely runs > 12.5s
    milestoneTimer2 = setTimeout(() => {
      milestoneTimer2 = null;
      if (state?.running && !recording) {
        speakMilestoneCue("checkin");
      }
    }, 12500);
  }

  function clearRequestWatchdogs() {
    if (reqAckWatchdogTimer) { clearTimeout(reqAckWatchdogTimer); reqAckWatchdogTimer = null; }
    if (reqStallWatchdogTimer) { clearTimeout(reqStallWatchdogTimer); reqStallWatchdogTimer = null; }
  }

  // Progress-aware stall watchdog: reset on every chunk, step_status, screenshot & host heartbeat!
  // Never cuts off genuine long-running work; catches silent connection drops and truly stuck/looping turns.
  function armStallWatchdog(turnId) {
    if (reqStallWatchdogTimer) clearTimeout(reqStallWatchdogTimer);
    activeRunLastProgressAt = Date.now();
    reqStallWatchdogTimer = setTimeout(async () => {
      reqStallWatchdogTimer = null;
      if (!state?.running || activeRunTurnId !== turnId) return;
      const totalElapsed = activeRunStartedAt ? (Date.now() - activeRunStartedAt) : 0;

      // Hard ceiling (195s) for genuinely stuck/looping turns
      if (totalElapsed > 195000) {
        sendAction("interrupt").catch(() => {});
        const timeoutMsg = "This request took too long and appeared to be stuck. Tap Retry to run it again.";
        clearProcessingPretext(true);
        if (state) state.running = false;
        const rec = (state?.history || []).find((r) => r.turn_id === turnId);
        if (rec && rec.status === "running") {
          rec.status = "error";
          rec.summary = timeoutMsg;
          renderTurnCard(rec);
        }
        activeRunTurnId = null;
        inFlightClientReqId = "";
        setStatusDot(relayHostOnline ? "on" : "off");
        updateActionBanner(false, false, "");
        showReplyTeleprompter(timeoutMsg, turnId, null);
        savePersistedFailedTurns();
        if (autoSpeak) playVoiceBankClip("timeout");
        return;
      }

      if (mode === "relay") {
        let pong = null;
        try {
          if (ws && ws.readyState === WebSocket.OPEN) {
            pong = await wsRpc({ type: "client_ping" }, 4000);
          }
        } catch (_) { pong = null; }

        // If ping failed, attempt ONE silent WS reconnect & state sync before declaring a connection error!
        if (!pong || pong.type !== "client_pong") {
          const reconnected = await waitForRelayReady(4500);
          if (reconnected) {
            try { pong = await wsRpc({ type: "client_ping" }, 3500); } catch (_) { pong = null; }
          }
        }

        // If renderState already recovered the completed turn during reconnect, we're done!
        if (!state?.running || activeRunTurnId !== turnId) return;

        if (pong && pong.type === "client_pong") {
          // Host is reachable! If it already finished the turn, fetch state to pull the missed response!
          if (pong.running === false) {
            relaySend({ type: "get_state" }).catch(() => {});
            setTimeout(() => {
              if (state?.running && activeRunTurnId === turnId) {
                relaySend({ type: "get_state" }).catch(() => {});
              }
            }, 1500);
            return;
          }
          // Host is alive & still running — check if stuck with 0 progress for > 95s
          if (Date.now() - activeRunLastProgressAt > 95000) {
            sendAction("interrupt").catch(() => {});
            const stuckMsg = "The request stopped responding on your PC and timed out. Tap Retry to try again.";
            clearProcessingPretext(true);
            if (state) state.running = false;
            const rec = (state?.history || []).find((r) => r.turn_id === turnId);
            if (rec && rec.status === "running") {
              rec.status = "error";
              rec.summary = stuckMsg;
              renderTurnCard(rec);
            }
            activeRunTurnId = null;
            inFlightClientReqId = "";
            setStatusDot("on");
            updateActionBanner(false, false, "");
            showReplyTeleprompter(stuckMsg, turnId, null);
            savePersistedFailedTurns();
            if (autoSpeak) playVoiceBankClip("timeout");
            return;
          }
          armStallWatchdog(turnId);
          return;
        }

        const errMsg = "Connection to the Voice Harness Desktop App was interrupted. Your prompt is saved — tap Retry when your PC is back online.";
        clearProcessingPretext(true);
        if (state) state.running = false;
        const rec = (state?.history || []).find((r) => r.turn_id === turnId);
        if (rec && rec.status === "running") {
          rec.status = "error";
          rec.summary = errMsg;
          renderTurnCard(rec);
        }
        activeRunTurnId = null;
        setStatusDot("off");
        updateActionBanner(false, false, "");
        showVoiceStatus("Connection interrupted — tap Retry on your prompt", 4500, "error");
        showReplyTeleprompter(errMsg, turnId, null);
        savePersistedFailedTurns();
        if (autoSpeak) playVoiceBankClip("offline");
      }
    }, 60000);
  }

  function performPolishedInterrupt() {
    cancelPostReplyListenWindow();
    clearMilestoneTimers();
    clearRequestWatchdogs();
    clearProcessingPretext(true);
    inFlightClientReqId = "";
    inFlightPromptText = "";
    stopAudioPlayback();
    flashLed("cancel", 900);
    lastInterruptTs = Date.now();
    const msgText = "Okay, stopping that now. Could you confirm what you'd like me to do instead?";
    if (activeRunTurnId) cancelledTurnIds.add(activeRunTurnId);
    // Keep cancelled prompt logged in the conversation thread (never remove it!)
    if (pendingOptimisticTurnId) {
      cancelledTurnIds.add(pendingOptimisticTurnId);
      const pendRec = (state?.history || []).find((r) => r.turn_id === pendingOptimisticTurnId);
      if (pendRec) {
        pendRec.status = "cancelled";
        pendRec.summary = "Stopped.";
        renderTurnCard(pendRec);
      }
      pendingOptimisticTurnId = null;
    }
    if (state) {
      state.running = false;
      state.awaiting_approval = false;
      (state.history || []).forEach((r) => {
        if (r.status === "running") {
          cancelledTurnIds.add(r.turn_id);
          r.status = "cancelled";
          r.summary = "Stopped.";
          renderTurnCard(r);
        }
      });
    }
    // Instant visual responsiveness: remove Stop button & running banner immediately while background teardown runs
    setStatusDot("on");
    btnStop?.classList.add("hidden");
    $("btn-stop-run")?.classList.add("hidden");
    updateActionBanner(false, false, "");
    sendAction("interrupt").catch(() => {});
    showReplyTeleprompter(msgText, null, null);
    if (autoSpeak) {
      playVoiceBankClip("stop");
    }
  }

  function updateActionBanner(running, approval, excerpt) {
    if (!running && !approval) {
      actionBanner.classList.add("hidden");
      btnStop?.classList.add("hidden");
      $("btn-stop-run")?.classList.add("hidden");
      return;
    }
    if (approval) {
      actionBanner.classList.remove("hidden");
      actionBanner.classList.add("approval");
      actionBannerText.textContent = `Approval: ${excerpt || "Respond Y/N"}`;
      btnApprove.classList.remove("hidden");
      btnDeny.classList.remove("hidden");
      // Keep Stop in the bottom-right corner of the speaking box whenever processing stage is active
      btnStop?.classList.toggle("hidden", Boolean(processingModeActive));
      $("btn-stop-run")?.classList.toggle("hidden", !processingModeActive);
      if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
      return;
    }
    // Normal processing: keep Stop in the bottom-right corner of the speaking box, not top of context box!
    actionBanner.classList.add("hidden");
    actionBanner.classList.remove("approval");
    btnApprove.classList.add("hidden");
    btnDeny.classList.add("hidden");
    btnStop?.classList.add("hidden");
    if (!recording && !processingModeActive) {
      showProcessingPretext("Processing your request…", "PROCESSING");
    }
    if (processingModeActive) {
      $("btn-stop-run")?.classList.remove("hidden");
    }
  }

  function resolveRelayWaiters(ok) {
    if (!relayConnectResolvers.length) return;
    const list = relayConnectResolvers.splice(0, relayConnectResolvers.length);
    list.forEach((fn) => { try { fn(Boolean(ok)); } catch (_) {} });
  }

  function resolvePongWaiters(ok) {
    if (!wsPongResolvers.length) return;
    const list = wsPongResolvers.splice(0, wsPongResolvers.length);
    list.forEach((fn) => { try { fn(Boolean(ok)); } catch (_) {} });
  }

  function probeWsPong(timeoutMs = 1900) {
    return new Promise((resolve) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return resolve(false);
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(Boolean(ok));
      };
      const t = setTimeout(() => finish(false), timeoutMs);
      wsPongResolvers.push(finish);
      try {
        ws.send('{"type":"ping"}');
      } catch (_) {
        finish(false);
      }
    });
  }

  function stopWsKeepalive() {
    if (wsPingInterval) { clearInterval(wsPingInterval); wsPingInterval = null; }
    if (wsPongWatchdog) { clearTimeout(wsPongWatchdog); wsPongWatchdog = null; }
  }

  function startWsKeepalive() {
    stopWsKeepalive();
    lastWsRxAt = Date.now();
    wsPingInterval = setInterval(() => {
      if (mode !== "relay" || !ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send('{"type":"ping"}');
        const sentAt = Date.now();
        if (wsPongWatchdog) clearTimeout(wsPongWatchdog);
        wsPongWatchdog = setTimeout(() => {
          wsPongWatchdog = null;
          if (mode === "relay" && currentDevice && lastWsRxAt < sentAt) {
            // Silently recycle half-open mobile TCP socket before the next user prompt!
            connectRelayDevice(currentDevice.device_id, currentDevice.pin, true);
          }
        }, 5500);
      } catch (_) {}
    }, 15000);
  }

  async function waitForRelayReady(timeoutMs = 7500, forceFresh = false) {
    if (mode !== "relay") return true;
    if (!currentDevice) return false;
    if (!forceFresh && ws && ws.readyState === WebSocket.OPEN && relayHostOnline) {
      // If socket has been quiet >18s (e.g. phone just woke from sleep), prove it's alive via fast pong!
      if (Date.now() - lastWsRxAt <= 18000) return true;
      const alive = await probeWsPong(1900);
      if (alive && ws && ws.readyState === WebSocket.OPEN && relayHostOnline) return true;
      forceFresh = true;
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(Boolean(ok));
      };
      const t = setTimeout(() => finish(false), timeoutMs);
      relayConnectResolvers.push(finish);
      if (forceFresh || !ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        connectRelayDevice(currentDevice.device_id, currentDevice.pin, true);
      }
      // If ws.readyState === WebSocket.CONNECTING (0), just wait for its handshake to resolve!
    });
  }

  function handleServerMessage(msg) {
    lastWsRxAt = Date.now();
    resolvePongWaiters(true);
    if (wsPongWatchdog) { clearTimeout(wsPongWatchdog); wsPongWatchdog = null; }
    if (msg.type === "pong") return;
    if (msg.req_id && pendingReqs.has(msg.req_id)) {
      const fn = pendingReqs.get(msg.req_id);
      pendingReqs.delete(msg.req_id);
      fn(msg);
      return;
    }
    if (msg.type === "connected") {
      wsReconnectAttempts = 0;
      relayHostOnline = true;
      relayUsesE2ee = Boolean(msg.e2ee && e2eeKey);
      resolveRelayWaiters(true);
      $("relay-modal").classList.add("hidden");
      $("relay-error").classList.add("hidden");
      $("btn-close-relay").classList.remove("hidden");
      if (currentDevice) {
        currentDevice.device_name = msg.device_name || currentDevice.device_id;
        saveDevice(currentDevice);
        localStorage.setItem("vh_last_pc", JSON.stringify(currentDevice));
      }
      if (msg.state && msg.state.harnesses) renderState(msg.state);
      setStatusDot("on");
      // Warm up cached Gemini HD Voice Bank gently in background after 2.5s (never blocks immediate taps!)
      setTimeout(() => ensureGeminiVoiceBank(false), 2500);
      if (autoSpeakOnConnect) {
        autoSpeakOnConnect = false;
        setTimeout(() => { if (!recording) startVoice(); }, 250);
      }
      return;
    }
    if (msg.type === "auth_failed") {
      relayHostOnline = false;
      stopWsKeepalive();
      resolveRelayWaiters(false);
      setStatusDot("off");
      const errTxt = String(msg.error || "Connection failed.");
      const isHostOffline = msg.reason === "host_offline" || /\bis offline\b/i.test(errTxt);
      if (isHostOffline && currentDevice && $("relay-modal").classList.contains("hidden")) {
        // PC is temporarily offline / reconnecting — keep auto-reconnecting silently instead of trapping user in modal!
        return;
      }
      relayManualClose = true;
      const err = $("relay-error");
      err.textContent = errTxt;
      err.classList.remove("hidden");
      $("relay-modal").classList.remove("hidden");
      return;
    }
    if (msg.type === "host_offline") {
      relayHostOnline = false;
      resolveRelayWaiters(false);
      setStatusDot("off");
      if (pendingOptimisticTurnId) {
        failPendingOptimisticTurn("Your PC went offline — your prompt is saved. Tap Retry once Voice Harness Desktop App is back online.", true);
      }
      showVoiceStatus("PC offline — open Voice Harness Desktop App on your PC", 4500, "error");
      return;
    }
    if (msg.type === "host_online") {
      const wasOffline = !relayHostOnline;
      relayHostOnline = true;
      resolveRelayWaiters(true);
      if (msg.state && Array.isArray(msg.state.harnesses)) renderState(msg.state);
      if (wasOffline) showVoiceStatus("PC back online", 2000);
      return;
    }
    if (msg.type === "state_update" && msg.state) {
      relayHostOnline = true;
      // Keep Stop button hidden if backend is still finishing a background interrupt teardown
      if (msg.state.running && Date.now() - lastInterruptTs < 4500) {
        msg.state.running = false;
        msg.state.awaiting_approval = false;
      }
      renderState(msg.state);
    } else if (msg.type === "turn_start") {
      clearRequestWatchdogs();
      relayHostOnline = true;
      activeRunTurnId = msg.turn_id;
      activeRunStartedAt = Date.now();
      activeRunLastProgressAt = Date.now();
      if (!state) state = { history: [], archives: [], harnesses: [], running: false };
      state.running = true;
      setStatusDot("busy");
      const ackText = String(msg.ack_text || "").trim();
      updateActionBanner(true, false, "");
      if (ackText && actionBannerText) actionBannerText.textContent = ackText;
      if (processingModeActive) {
        updateProcessingPretext(ackText || "Working on your request…", `${getAgentName().toUpperCase()} · WORKING`);
      } else if (!recording) {
        showProcessingPretext(ackText || "Working on your request…", `${getAgentName().toUpperCase()} · WORKING`);
      }
      armStallWatchdog(msg.turn_id);
      if (autoSpeak) ensureAudioCtxRunning();
      const spokeAck = Boolean(ackText && autoSpeak && !recording);
      if (spokeAck) {
        speakMilestoneCue("ack");
      }
      armMilestoneUpdates(spokeAck);
      const rec = {
        turn_id: msg.turn_id, client_req_id: msg.client_req_id || inFlightClientReqId || "",
        ts: Math.floor(Date.now() / 1000), harness: msg.harness,
        harness_label: "Voice Harness", prompt: msg.prompt, raw_output: "", summary: "",
        status: "running", step_status: ackText || "Processing your request…", source: msg.source || "text",
      };
      if (pendingOptimisticTurnId) {
        const oldCard = document.querySelector(`.turn-card[data-turn="${pendingOptimisticTurnId}"]`);
        if (oldCard) oldCard.dataset.turn = msg.turn_id;
        state.history = (state.history || []).filter((r) => r.turn_id !== pendingOptimisticTurnId);
        pendingOptimisticTurnId = null;
      }
      state.history.push(rec);
      renderTurnCard(rec);
      updateSessionChrome();
      touchActivity();
    } else if (msg.type === "turn_heartbeat") {
      relayHostOnline = true;
      if (activeRunTurnId && (!msg.turn_id || msg.turn_id === activeRunTurnId)) {
        armStallWatchdog(activeRunTurnId);
      }
    } else if (msg.type === "chunk") {
      // Keep raw output buffered silently in memory — never dump raw logs while Voice is processing
      const rec = (state?.history || []).find((r) => r.turn_id === msg.turn_id);
      if (rec) rec.raw_output = (rec.raw_output || "") + (msg.text || "");
      if (activeRunTurnId && msg.turn_id === activeRunTurnId) armStallWatchdog(msg.turn_id);
    } else if (msg.type === "step_status") {
      if (cancelledTurnIds.has(msg.turn_id)) return;
      if (activeRunTurnId && msg.turn_id === activeRunTurnId) armStallWatchdog(msg.turn_id);
      const rec = (state?.history || []).find((r) => r.turn_id === msg.turn_id);
      const nextStep = msg.text || "";
      lastMilestoneStep = nextStep;
      if (rec) {
        if (rec.step_status && rec.step_status !== nextStep && rec.step_status !== "Thinking…") {
          rec.step_trail = rec.step_trail || [];
          if (!rec.step_trail.includes(rec.step_status)) rec.step_trail.push(rec.step_status);
        }
        rec.step_status = nextStep;
        if (rec.status === "running") renderTurnCard(rec);
      }
      if (actionBanner && !actionBanner.classList.contains("approval")) {
        actionBannerText.textContent = nextStep || `${getAgentName()} is working…`;
      }
      if (processingModeActive && nextStep) {
        updateProcessingPretext(nextStep);
      }
    } else if (msg.type === "screenshot" && msg.png_b64) {
      turnScreenshots.set(msg.turn_id, { png_b64: msg.png_b64, active_window: msg.active_window || "" });
      const rec = (state?.history || []).find((r) => r.turn_id === msg.turn_id);
      if (rec) renderTurnCard(rec);
    } else if (msg.type === "approval_needed") {
      updateActionBanner(true, true, msg.prompt_excerpt || "");
      if (autoSpeak) playVoiceBankClip("approval");
    } else if (msg.type === "turn_complete" && msg.record) {
      clearMilestoneTimers();
      clearRequestWatchdogs();
      const tid = msg.record.turn_id || msg.turn_id;
      const wasInterrupted =
        cancelledTurnIds.has(tid) ||
        msg.record.status === "cancelled" ||
        (Date.now() - lastInterruptTs < 6000 && msg.record.status !== "ok");
      if (activeRunTurnId === tid) activeRunTurnId = null;
      if (wasInterrupted) {
        // Keep cancelled prompt visibly logged in conversation thread with clean "Stopped." badge
        cancelledTurnIds.delete(tid);
        const recCancelled = { ...msg.record, status: "cancelled", summary: "Stopped." };
        if (state) {
          const idx = state.history.findIndex((r) => r.turn_id === tid);
          if (idx >= 0) state.history[idx] = recCancelled;
          else if (recCancelled.prompt) state.history.push(recCancelled);
          state.running = false;
        }
        renderTurnCard(recCancelled);
        clearProcessingPretext(true);
        setStatusDot("on");
        updateActionBanner(false, false, "");
        updateSessionChrome();
        return;
      }
      clearProcessingPretext(false);
      lastDeliveredTurnId = tid || "";
      inFlightClientReqId = "";
      inFlightPromptText = "";
      if (state) state.running = false;
      setStatusDot("on");
      updateActionBanner(false, false, "");
      if (state) {
        const idx = state.history.findIndex((r) => r.turn_id === msg.record.turn_id);
        if (idx >= 0) state.history[idx] = msg.record;
        else state.history.push(msg.record);
      }
      updateSessionChrome();
      touchActivity();
      const preloaded = msg.tts_audio_b64
        ? { audio_b64: msg.tts_audio_b64, mime_type: msg.tts_mime || "audio/wav" }
        : null;
      const shouldOpenFollowUp = msg.record.status === "ok" && !typingOpen;
      const revealReplyNow = () => {
        clearProcessingPretext(false);
        renderTurnCard(msg.record);
        if (msg.record.summary) {
          showReplyTeleprompter(msg.record.summary, msg.record.turn_id, preloaded);
        }
      };

      // Show the reply text immediately, then start speech on the next turn of the event loop.
      revealReplyNow();
      const alreadySpoken = Boolean(tid && spokenTurnIds.has(tid));
      if (autoSpeak && msg.record.summary && (!alreadySpoken || preloaded)) {
        cancelPendingReplySpeechWait();
        if (tid) spokenTurnIds.add(tid);
        speakText(msg.record.summary, {
          resumeHandsFree: handsFree,
          followUpAfter: shouldOpenFollowUp,
          preloadedAudio: preloaded,
        });
      } else if (!autoSpeak || !msg.record.summary) {
        if (shouldOpenFollowUp) {
          schedulePostReplyListenWindow(IS_IOS ? 900 : 2600);
        } else if (handsFree && !IS_IOS) {
          scheduleHandsFreeResume();
        } else if (IS_IOS && autoWakeUp) {
          setTimeout(syncWakeListener, 950);
        }
      }
    } else if (msg.type === "proactive_alert") {
      playWakeChime();
      flashLed("hold", 2000);
      const alertText = msg.message || msg.title || "PC alert";
      showReplyTeleprompter(alertText);
      showVoiceStatus(msg.title || "PC Alert", 5000);
      if (autoSpeak && alertText) speakText(alertText);
    } else if (msg.type === "error" && msg.error) {
      if (pendingOptimisticTurnId) {
        failPendingOptimisticTurn(msg.error);
      }
      showVoiceStatus(msg.error, 3500, "error");
    }
  }

  // Persistent reusable Audio element & unlock helper for iOS Safari autoplay policy
  const SILENT_WAV_DATA = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
  const ttsAudioEl = new Audio();
  ttsAudioEl.playsInline = true;
  ttsAudioEl.preload = "auto";
  let mobileAudioUnlocked = false;

  function unlockMobileAudio(ev) {
    const speakTap = Boolean(ev && ev.target && (
      btnRespeakReply?.contains(ev.target) ||
      $("btn-preview-voice")?.contains(ev.target) ||
      ev.target.closest?.(".play-btn")
    ));
    // NEVER touch AudioContext or HTML5 <audio> while SpeechRecognition is active (including click
    // bubbling up to document right after btnMic.onclick or btnDockWake.onclick started SR!).
    // Speaker / replay taps are allowed so the reply can actually play.
    if (!speakTap && (recording || speechRec || wakeRec)) {
      return;
    }
    if (IS_IOS) {
      // On iOS Safari, unlock WebAudio ONCE on first touchstart/pointerdown (BEFORE click starts SR!)
      // using a 1-sample silent AudioBuffer — NEVER call HTML5 <audio>.play(), which switches
      // AVAudioSession into Playback mode and deafens webkitSpeechRecognition!
      if (ev && ev.type === "click") return;
      if (mobileAudioUnlocked && sharedAudioCtx && sharedAudioCtx.state === "running") return;
      const ctx = getSharedAudioCtx();
      if (ctx) {
        try {
          const silentBuf = ctx.createBuffer(1, 1, 22050);
          const s = ctx.createBufferSource();
          s.buffer = silentBuf;
          s.connect(ctx.destination);
          s.start(0);
          mobileAudioUnlocked = true;
        } catch (_) {}
      }
      return;
    }
    if (IS_ANDROID) {
      // Unlock Web Audio on the first Android tap, including Speak, so later ack/reply
      // playback is not blocked by autoplay after SpeechRecognition.
      if (mobileAudioUnlocked && sharedAudioCtx && sharedAudioCtx.state === "running") return;
      const ctx = getSharedAudioCtx();
      if (ctx) {
        try {
          const silentBuf = ctx.createBuffer(1, 1, 22050);
          const s = ctx.createBufferSource();
          s.buffer = silentBuf;
          s.connect(ctx.destination);
          s.start(0);
          mobileAudioUnlocked = true;
        } catch (_) {}
      }
      return;
    }
    if (ev && ev.target && btnMic?.contains(ev.target)) {
      getSharedAudioCtx();
      return;
    }
    getSharedAudioCtx();
    if (mobileAudioUnlocked) return;
    mobileAudioUnlocked = true;
    try {
      ttsAudioEl.muted = true;
      ttsAudioEl.src = SILENT_WAV_DATA;
      const p = ttsAudioEl.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          ttsAudioEl.pause();
          ttsAudioEl.currentTime = 0;
          ttsAudioEl.muted = false;
        }).catch(() => {
          ttsAudioEl.muted = false;
          mobileAudioUnlocked = false;
        });
      }
    } catch (_) {
      ttsAudioEl.muted = false;
      mobileAudioUnlocked = false;
    }
  }

  ["touchstart", "pointerdown", "click"].forEach((evName) => {
    document.addEventListener(evName, unlockMobileAudio, { passive: true });
  });

  function setSpeakingUi(active) {
    const on = Boolean(active);
    $("btn-stop-speaking")?.classList.toggle("hidden", !on);
    $("btn-dock-stop-speaking")?.classList.toggle("hidden", !on);
    if (replyModeActive) {
      btnRespeakReply?.classList.toggle("hidden", on);
    }
  }

  function stopAudioPlayback() {
    audioPlaybackGen++;
    if (activeAudioSource || activeAudio) {
      lastAudioStopAt = Date.now();
    }
    if (activeAudioSource) {
      try { activeAudioSource.onended = null; activeAudioSource.stop(); } catch (_) {}
      activeAudioSource = null;
    }
    if (activeAudio) {
      try {
        activeAudio.onended = null;
        activeAudio.onerror = null;
        activeAudio.pause();
        activeAudio.currentTime = 0;
      } catch (_) {}
      activeAudio = null;
    }
    if ("speechSynthesis" in window) {
      try {
        if (!IS_IOS || window.speechSynthesis.speaking || window.speechSynthesis.pending) {
          window.speechSynthesis.cancel();
        }
      } catch (_) {}
    }
    setSpeakingUi(false);
  }

  function handleStopSpeakingTap() {
    stopAudioPlayback();
    setTimeout(syncWakeListener, IS_IOS ? 600 : 350);
  }
  $("btn-stop-speaking")?.addEventListener("click", handleStopSpeakingTap);
  $("btn-dock-stop-speaking")?.addEventListener("click", handleStopSpeakingTap);

  async function speakText(text, opts = {}) {
    let revealed = false;
    const fireReveal = () => {
      if (revealed) return;
      revealed = true;
      if (typeof opts.onAudioStart === "function") {
        try { opts.onAudioStart(); } catch (_) {}
      }
    };
    if (!text) {
      fireReveal();
      return;
    }
    stopWakeListener();
    stopAudioPlayback();
    const myGen = audioPlaybackGen;
    const ctxPromise = ensureAudioCtxRunning();
    await waitForAndroidPlaybackSlot();
    if (myGen !== audioPlaybackGen) {
      fireReveal();
      return;
    }
    let doneFired = false;
    let didPlayAudio = false;
    let speakSafetyTimer = null;
    const onDone = () => {
      if (doneFired) return;
      doneFired = true;
      if (speakSafetyTimer) { clearTimeout(speakSafetyTimer); speakSafetyTimer = null; }
      if (myGen !== audioPlaybackGen) return;
      activeAudio = null;
      activeAudioSource = null;
      lastAudioStopAt = Date.now();
      setSpeakingUi(false);
      if (opts.followUpAfter && !recording && !state?.running && !typingOpen) {
        schedulePostReplyListenWindow(IS_IOS ? 900 : (didPlayAudio ? 380 : 2600));
      } else if (!IS_IOS && opts.resumeHandsFree && handsFree) {
        scheduleHandsFreeResume();
      } else {
        setTimeout(syncWakeListener, IS_IOS ? 1050 : 500);
      }
    };
    const revealGuard = opts.onAudioStart ? setTimeout(fireReveal, 120) : null;
    if ((opts.preloadedAudio && opts.preloadedAudio.audio_b64) || state) {
      try {
        let data = opts.preloadedAudio && opts.preloadedAudio.audio_b64
          ? { ok: true, audio_b64: opts.preloadedAudio.audio_b64, mime_type: opts.preloadedAudio.mime_type || "audio/wav" }
          : null;
        const ttsPromise = data
          ? Promise.resolve(data)
          : (async () => {
              const useGender = opts.gender || voiceGender;
              const useTone = opts.tone || voiceTone;
              if (mode === "relay") {
                return wsRpc({ type: "tts", text, gender: useGender, tone: useTone }, 15000);
              }
              const res = await api("/api/tts", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ text, gender: useGender, tone: useTone }),
              });
              return res.json();
            })();
        data = await ttsPromise;
        const ctx = await ctxPromise;
        if (myGen !== audioPlaybackGen) {
          if (revealGuard) clearTimeout(revealGuard);
          fireReveal();
          return;
        }
        if (data && data.ok && data.audio_b64) {
          lastReplyAudio = { audio_b64: data.audio_b64, mime_type: data.mime_type || "audio/wav" };
          if (ctx && !lastReplyBuffer) {
            try {
              const cacheBytes = b64ToBytes(data.audio_b64);
              ctx.decodeAudioData(cacheBytes.buffer.slice(0)).then((buf) => {
                if (buf) lastReplyBuffer = buf;
              }).catch(() => {});
            } catch (_) {}
          }
          // Prefer Web Audio API decodeAudioData on iOS so HTML5 <audio> doesn't lock AVAudioSession!
          if (ctx) {
            try {
              if (ctx.state === "running") {
                const rawBytes = b64ToBytes(data.audio_b64);
                const audioBuf = await ctx.decodeAudioData(rawBytes.buffer.slice(0));
                if (myGen !== audioPlaybackGen) {
                  if (revealGuard) clearTimeout(revealGuard);
                  fireReveal();
                  return;
                }
                lastReplyBuffer = audioBuf;
                if (revealGuard) clearTimeout(revealGuard);
                const src = ctx.createBufferSource();
                src.buffer = audioBuf;
                src.connect(ctx.destination);
                src.onended = onDone;
                activeAudioSource = src;
                activeAudio = { pause: () => { try { src.stop(); } catch (_) {} }, currentTime: 0 };
                didPlayAudio = true;
                speakSafetyTimer = setTimeout(onDone, Math.max(6000, Math.ceil((audioBuf.duration || 6) * 1000) + 2200));
                fireReveal();
                setSpeakingUi(true);
                src.start(0);
                return;
              }
            } catch (_) {
              activeAudio = null;
              activeAudioSource = null;
            }
          }
          if (myGen !== audioPlaybackGen) {
            if (revealGuard) clearTimeout(revealGuard);
            fireReveal();
            return;
          }
          if (revealGuard) clearTimeout(revealGuard);
          ttsAudioEl.muted = false;
          ttsAudioEl.src = `data:${data.mime_type || "audio/wav"};base64,${data.audio_b64}`;
          ttsAudioEl.onended = onDone;
          ttsAudioEl.onerror = onDone;
          activeAudio = ttsAudioEl;
          didPlayAudio = true;
          speakSafetyTimer = setTimeout(onDone, 45000);
          fireReveal();
          setSpeakingUi(true);
          try {
            await ttsAudioEl.play();
            return;
          } catch (_) {
            activeAudio = null;
            didPlayAudio = false;
          }
        }
      } catch (_) {
        if (speakSafetyTimer) { clearTimeout(speakSafetyTimer); speakSafetyTimer = null; }
        activeAudio = null;
      }
    }
    // Android/desktop last resort if HD audio cannot start. iOS stays silent here so
    // speechSynthesis cannot lock AVAudioSession out of the next mic turn.
    if (!IS_IOS && myGen === audioPlaybackGen && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(String(text || "").slice(0, 500));
        u.lang = voiceLang === "yo-NG" ? "en-NG" : (voiceLang || "en-US");
        const bv = pickBrowserVoice(opts.gender || voiceGender, opts.tone || voiceTone);
        if (bv) u.voice = bv;
        u.onend = onDone;
        u.onerror = onDone;
        if (revealGuard) clearTimeout(revealGuard);
        fireReveal();
        setSpeakingUi(true);
        window.speechSynthesis.speak(u);
        return;
      } catch (_) {}
    }
    if (revealGuard) clearTimeout(revealGuard);
    fireReveal();
    onDone();
  }

  // --- Horizontal Screenshot Lightbox + Smooth Pinch/Wheel/Double-Tap Zoom & Pan ---
  let screenZoom = 1;
  let screenPanX = 0;
  let screenPanY = 0;
  let screenPrefLandscape = true;

  function syncScreenOrientation() {
    const modal = $("screen-modal");
    if (!modal) return;
    const isPortraitViewport = window.innerHeight > window.innerWidth;
    modal.classList.toggle("is-landscape", Boolean(screenPrefLandscape && isPortraitViewport));
  }

  function applyScreenTransform() {
    const img = $("screen-img");
    const stage = $("screen-stage");
    if (!img) return;
    screenZoom = Math.max(1, Math.min(5, screenZoom));
    if (screenZoom <= 1.01) {
      screenZoom = 1;
      screenPanX = 0;
      screenPanY = 0;
    } else if (stage) {
      // Base fitted size (before scale); use offsetWidth/Height so rotation doesn't swap axes
      const bw = img.offsetWidth || stage.clientWidth || 300;
      const bh = img.offsetHeight || stage.clientHeight || 200;
      const sw = stage.clientWidth || bw;
      const sh = stage.clientHeight || bh;
      const maxX = Math.max(0, (bw * screenZoom - sw) / 2 + 40);
      const maxY = Math.max(0, (bh * screenZoom - sh) / 2 + 40);
      screenPanX = Math.max(-maxX, Math.min(maxX, screenPanX));
      screenPanY = Math.max(-maxY, Math.min(maxY, screenPanY));
    }
    img.style.transform = screenZoom === 1
      ? ""
      : `translate3d(${screenPanX.toFixed(1)}px, ${screenPanY.toFixed(1)}px, 0) scale(${screenZoom.toFixed(3)})`;
    stage?.classList.toggle("is-zoomed", screenZoom > 1);
    const pct = $("btn-zoom-reset");
    if (pct) pct.textContent = `${Math.round(screenZoom * 100)}%`;
  }

  function resetScreenZoom() {
    screenZoom = 1;
    screenPanX = 0;
    screenPanY = 0;
    applyScreenTransform();
  }

  function setScreenZoom(nextZoom) {
    screenZoom = Math.max(1, Math.min(5, nextZoom));
    applyScreenTransform();
  }

  function initScreenViewerControls() {
    const stage = $("screen-stage");
    const modal = $("screen-modal");
    if (!stage || !modal) return;

    $("btn-zoom-in")?.addEventListener("click", () => setScreenZoom(screenZoom * 1.4));
    $("btn-zoom-out")?.addEventListener("click", () => setScreenZoom(screenZoom / 1.4));
    $("btn-zoom-reset")?.addEventListener("click", () => resetScreenZoom());
    $("btn-rotate-screen")?.addEventListener("click", () => {
      screenPrefLandscape = !screenPrefLandscape;
      syncScreenOrientation();
      resetScreenZoom();
    });
    window.addEventListener("resize", () => {
      if (!modal.classList.contains("hidden")) {
        syncScreenOrientation();
        applyScreenTransform();
      }
    });

    const toLocalDelta = (dx, dy) => (
      modal.classList.contains("is-landscape") ? { x: dy, y: -dx } : { x: dx, y: dy }
    );

    // Mouse wheel zoom
    stage.addEventListener("wheel", (e) => {
      if ($("screen-img")?.classList.contains("hidden")) return;
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      setScreenZoom(screenZoom * factor);
    }, { passive: false });

    // Double-click toggle zoom (desktop)
    stage.addEventListener("dblclick", (e) => {
      if ($("screen-img")?.classList.contains("hidden")) return;
      e.preventDefault();
      setScreenZoom(screenZoom > 1.2 ? 1 : 2.5);
    });

    // Mouse drag pan
    let mouseDrag = null;
    stage.addEventListener("mousedown", (e) => {
      if (screenZoom <= 1 || e.button !== 0) return;
      mouseDrag = { x: e.clientX, y: e.clientY, px: screenPanX, py: screenPanY };
      stage.classList.add("is-dragging");
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!mouseDrag) return;
      const d = toLocalDelta(e.clientX - mouseDrag.x, e.clientY - mouseDrag.y);
      screenPanX = mouseDrag.px + d.x;
      screenPanY = mouseDrag.py + d.y;
      applyScreenTransform();
    });
    window.addEventListener("mouseup", () => {
      if (mouseDrag) {
        mouseDrag = null;
        stage.classList.remove("is-dragging");
      }
    });

    // Touch pinch-to-zoom, 1-finger pan, and double-tap zoom
    let pinchStartDist = 0;
    let pinchStartZoom = 1;
    let touchDrag = null;
    let lastTapAt = 0;

    stage.addEventListener("touchstart", (e) => {
      if ($("screen-img")?.classList.contains("hidden")) return;
      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchStartDist = Math.hypot(dx, dy) || 1;
        pinchStartZoom = screenZoom;
        touchDrag = null;
      } else if (e.touches.length === 1) {
        const now = Date.now();
        if (now - lastTapAt < 280) {
          lastTapAt = 0;
          setScreenZoom(screenZoom > 1.2 ? 1 : 2.5);
          e.preventDefault();
          return;
        }
        lastTapAt = now;
        if (screenZoom > 1) {
          touchDrag = {
            x: e.touches[0].clientX,
            y: e.touches[0].clientY,
            px: screenPanX,
            py: screenPanY,
          };
        }
      }
    }, { passive: false });

    stage.addEventListener("touchmove", (e) => {
      if ($("screen-img")?.classList.contains("hidden")) return;
      if (e.touches.length === 2 && pinchStartDist > 0) {
        e.preventDefault();
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy) || 1;
        setScreenZoom(pinchStartZoom * (dist / pinchStartDist));
      } else if (e.touches.length === 1 && touchDrag && screenZoom > 1) {
        e.preventDefault();
        const d = toLocalDelta(e.touches[0].clientX - touchDrag.x, e.touches[0].clientY - touchDrag.y);
        screenPanX = touchDrag.px + d.x;
        screenPanY = touchDrag.py + d.y;
        applyScreenTransform();
      }
    }, { passive: false });

    stage.addEventListener("touchend", (e) => {
      if (e.touches.length < 2) pinchStartDist = 0;
      if (e.touches.length === 0) touchDrag = null;
    });
  }
  initScreenViewerControls();

  function setClippedCaption(el, text) {
    if (!el) return;
    const caption = String(text || "");
    el.textContent = caption;
    el.title = caption;
  }

  function hideScreenPeek() {
    screenPeekGen++;
    $("screen-peek")?.classList.add("hidden");
  }

  function isScreenPeekOpen() {
    const peek = $("screen-peek");
    return Boolean(peek && !peek.classList.contains("hidden"));
  }

  function toggleLiveScreenPeek() {
    if (isScreenPeekOpen()) {
      hideScreenPeek();
      return;
    }
    fetchLiveScreenPeek();
  }

  function showScreenPeekLoading(message = "Capturing desktop…") {
    const peek = $("screen-peek");
    if (!peek) return;
    peek.classList.remove("hidden");
    setClippedCaption($("screen-peek-meta"), message);
    $("screen-peek-img")?.classList.add("hidden");
    const loading = $("screen-peek-loading");
    if (loading) {
      loading.innerHTML = '<span class="banner-spinner"></span><span>' + message + "</span>";
      loading.classList.remove("hidden");
    }
  }

  function renderScreenPeek(imgB64, caption, mimeType = "image/png") {
    lastScreenPngB64 = imgB64 || "";
    lastScreenMime = mimeType || "image/png";
    lastScreenCaption = caption || "PC Desktop";
    const peek = $("screen-peek");
    if (!peek) return;
    peek.classList.remove("hidden");
    setClippedCaption($("screen-peek-meta"), lastScreenCaption);
    const img = $("screen-peek-img");
    if (img) {
      img.src = `data:${lastScreenMime};base64,${imgB64}`;
      img.classList.remove("hidden");
    }
    $("screen-peek-loading")?.classList.add("hidden");
  }

  function showScreenPeekError(message) {
    const peek = $("screen-peek");
    if (!peek) return;
    peek.classList.remove("hidden");
    setClippedCaption($("screen-peek-meta"), message || "Could not capture screenshot");
    $("screen-peek-img")?.classList.add("hidden");
    const loading = $("screen-peek-loading");
    if (loading) {
      loading.textContent = message || "Could not capture screenshot";
      loading.classList.remove("hidden");
    }
  }

  function openScreenLightbox(imgB64, caption, mimeType = "image/png") {
    lastScreenPngB64 = imgB64 || "";
    lastScreenMime = mimeType || "image/png";
    lastScreenCaption = caption || "PC Desktop";
    screenPrefLandscape = true;
    syncScreenOrientation();
    resetScreenZoom();
    $("screen-modal").classList.remove("hidden");
    setClippedCaption($("screen-meta"), lastScreenCaption);
    $("screen-loading").classList.add("hidden");
    const img = $("screen-img");
    img.src = `data:${lastScreenMime};base64,${imgB64}`;
    img.classList.remove("hidden");
    $("btn-download-screen")?.classList.toggle("hidden", !lastScreenPngB64);
  }

  function openScreenPeekLightbox() {
    if (!lastScreenPngB64) return;
    openScreenLightbox(lastScreenPngB64, lastScreenCaption, lastScreenMime);
  }

  async function fetchLiveScreenPeek(opts = {}) {
    setMenuOpen(false);
    const refreshModal = Boolean(opts.refreshModal) && !$("screen-modal")?.classList.contains("hidden");
    const myGen = ++screenPeekGen;
    lastScreenPngB64 = "";
    lastScreenCaption = "PC Desktop";
    if (refreshModal) {
      screenPrefLandscape = true;
      syncScreenOrientation();
      resetScreenZoom();
      $("btn-download-screen")?.classList.add("hidden");
      $("screen-modal").classList.remove("hidden");
      setClippedCaption($("screen-meta"), "Capturing desktop…");
      $("screen-img").classList.add("hidden");
      $("screen-loading").innerHTML = '<span class="banner-spinner"></span><span>Capturing desktop…</span>';
      $("screen-loading").classList.remove("hidden");
    } else {
      $("screen-modal")?.classList.add("hidden");
      showScreenPeekLoading("Capturing desktop…");
    }
    try {
      if (mode === "relay" && (!ws || ws.readyState !== WebSocket.OPEN || !relayHostOnline) && currentDevice) {
        if (refreshModal) setClippedCaption($("screen-meta"), "Reconnecting to PC…");
        else showScreenPeekLoading("Reconnecting to PC…");
        await waitForRelayReady(4500);
        if (!refreshModal && myGen !== screenPeekGen) return;
      }
      let data;
      if (mode === "relay") data = await wsRpc({ type: "screen_peek" }, 18000);
      else data = await (await api("/api/screenshot")).json();
      if (!refreshModal && myGen !== screenPeekGen) return;
      const imgB64 = data && (data.png_b64 || data.jpeg_b64);
      if (data && data.ok && imgB64) {
        const mime = data.mime_type || (data.jpeg_b64 && !data.png_b64 ? "image/jpeg" : "image/png");
        const dims = data.screen_w && data.screen_h ? ` · ${data.screen_w}×${data.screen_h}` : "";
        const caption = `${data.active_window || "Desktop"}${dims}`;
        if (refreshModal) openScreenLightbox(imgB64, caption, mime);
        else renderScreenPeek(imgB64, caption, mime);
      } else {
        const err = data?.error || "Could not capture screenshot";
        if (refreshModal) $("screen-loading").textContent = err;
        else showScreenPeekError(err);
      }
    } catch (e) {
      if (!refreshModal && myGen !== screenPeekGen) return;
      if (refreshModal) $("screen-loading").textContent = e.message;
      else showScreenPeekError(e.message);
    }
  }

  function connectDirectWs() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const qs = token ? `?token=${encodeURIComponent(token)}` : "";
    ws = new WebSocket(`${proto}//${location.host}/ws${qs}`);
    ws.onopen = () => setStatusDot("on");
    ws.onclose = () => {
      relayHostOnline = false;
      setStatusDot("off");
      setTimeout(connectDirectWs, 2500);
    };
    ws.onmessage = (ev) => {
      try { handleServerMessage(JSON.parse(ev.data)); } catch {}
    };
  }

  function getClientLabel() {
    const ua = navigator.userAgent || "";
    const isStandalone = window.matchMedia?.("(display-mode: standalone)")?.matches || window.navigator.standalone;
    if (/iPhone/i.test(ua)) return isStandalone ? "iPhone PWA" : "iPhone Safari";
    if (/iPad/i.test(ua)) return isStandalone ? "iPad PWA" : "iPad Safari";
    if (/Android/i.test(ua)) return isStandalone ? "Android PWA" : "Android Browser";
    if (/Macintosh/i.test(ua)) return "Mac Browser";
    if (/Windows/i.test(ua)) return "Windows Browser";
    return "Web Client";
  }

  async function connectRelayDevice(device_id, pin, isReconnect = false) {
    const did = formatDeviceId(device_id);
    if (did.length !== 11 || !pin) {
      const err = $("relay-error");
      err.textContent = "Enter a valid 9-digit Device ID and PIN.";
      err.classList.remove("hidden");
      return;
    }
    $("relay-error").classList.add("hidden");
    if (relayReconnectTimer) {
      clearTimeout(relayReconnectTimer);
      relayReconnectTimer = null;
    }
    stopWsKeepalive();
    resolvePongWaiters(false);

    // Monotonic generation counter makes overlapping wake/reconnect races 100% impossible!
    const myGen = ++wsConnGen;
    const prevWs = ws;
    ws = null;
    if (prevWs) {
      try { prevWs.onopen = null; prevWs.onclose = null; prevWs.onerror = null; prevWs.onmessage = null; prevWs.close(); } catch {}
    }
    relayManualClose = false;
    const cleanPin = String(pin).trim();
    currentDevice = { device_id: did, pin: cleanPin };

    // Cache PBKDF2 key & pinHash per (did, pin) so waking from sleep reconnects instantaneously!
    const cryptoId = `${did}:${cleanPin}`;
    if (cachedCryptoKeyId !== cryptoId || !e2eeKey || !cachedPinHash) {
      e2eeKey = await deriveE2eeKey(did, cleanPin).catch(() => null);
      cachedPinHash = await sha256Hex(`vh-pin-v1:${did}:${cleanPin}`).catch(() => "");
      cachedCryptoKeyId = cryptoId;
    }
    if (myGen !== wsConnGen) return;

    relayUsesE2ee = false;
    const pinHash = cachedPinHash;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const sock = new WebSocket(`${proto}//${location.host}/ws/client?id=${encodeURIComponent(did)}`);
    ws = sock;

    sock.onopen = () => {
      if (myGen !== wsConnGen) { try { sock.close(); } catch {} return; }
      lastWsRxAt = Date.now();
      startWsKeepalive();
      const uid = getClientUid();
      const handshake = pinHash
        ? { type: "connect", device_id: did, pin_hash: pinHash, client_label: getClientLabel(), client_uid: uid }
        : { type: "connect", device_id: did, pin: cleanPin, client_label: getClientLabel(), client_uid: uid };
      try { sock.send(JSON.stringify(handshake)); } catch {}
      if (isReconnect && !recording && !processingModeActive) showVoiceStatus("Reconnected", 1600);
    };
    sock.onerror = () => {
      if (myGen !== wsConnGen) return;
      try { sock.close(); } catch {}
    };
    sock.onclose = () => {
      if (myGen !== wsConnGen) return;
      stopWsKeepalive();
      resolvePongWaiters(false);
      relayHostOnline = false;
      setStatusDot("off");
      if (!relayManualClose && currentDevice && $("relay-modal").classList.contains("hidden")) {
        wsReconnectAttempts = Math.min(wsReconnectAttempts + 1, 5);
        const delayMs = Math.min(8000, 1000 * Math.pow(1.6, wsReconnectAttempts - 1));
        relayReconnectTimer = setTimeout(() => {
          relayReconnectTimer = null;
          if (currentDevice && myGen === wsConnGen) {
            connectRelayDevice(currentDevice.device_id, currentDevice.pin, true);
          }
        }, delayMs);
      }
    };
    sock.onmessage = async (ev) => {
      if (myGen !== wsConnGen) return;
      try {
        const parsed = JSON.parse(ev.data);
        const msg = parsed.type === "e2ee" ? await decryptRelayEnvelope(parsed) : parsed;
        if (myGen !== wsConnGen) return;
        handleServerMessage(msg);
      } catch {}
    };
  }

  async function lookupDevicePresence(rawValue) {
    const badge = $("device-lookup-badge");
    if (!badge) return;
    const did = formatDeviceId(rawValue);
    if (did.length !== 11) {
      badge.classList.add("hidden");
      return;
    }
    const seq = ++deviceLookupSeq;
    try {
      const r = await fetch(`/api/device/${encodeURIComponent(did)}`);
      const info = await r.json();
      if (seq !== deviceLookupSeq) return;
      badge.classList.remove("hidden", "online", "offline");
      if (info.online) {
        badge.classList.add("online");
        badge.textContent = info.device_name ? `Online · ${info.device_name}` : "Online · Ready";
      } else {
        badge.classList.add("offline");
        badge.textContent = "Offline";
      }
    } catch {
      badge.classList.add("hidden");
    }
  }

  async function renderSavedDevices() {
    const list = getSavedDevices();
    const wrap = $("saved-devices-wrap");
    const box = $("saved-devices-list");
    if (!list.length) {
      wrap.classList.add("hidden");
      return;
    }
    wrap.classList.remove("hidden");
    box.innerHTML = "";
    for (const dev of list) {
      const row = document.createElement("div");
      row.className = "saved-row";
      row.innerHTML = `
        <div class="saved-info">
          <span class="dot dot-off" data-dot="${escapeHtml(dev.device_id)}"></span>
          <div style="min-width:0">
            <div class="saved-name">${escapeHtml(dev.device_name || dev.device_id)}</div>
            <div class="saved-id">${escapeHtml(dev.device_id)}</div>
          </div>
        </div>
        <button class="saved-del" title="Forget PC" aria-label="Forget PC">${SVG.close}</button>
      `;
      row.querySelector(".saved-info").onclick = () => {
        $("device-id-input").value = dev.device_id;
        $("device-pin-input").value = dev.pin;
        connectRelayDevice(dev.device_id, dev.pin);
      };
      row.querySelector(".saved-del").onclick = () => {
        removeSavedDevice(dev.device_id);
        try {
          const last = JSON.parse(localStorage.getItem("vh_last_pc") || "null");
          if (last && last.device_id === dev.device_id) localStorage.removeItem("vh_last_pc");
        } catch {}
        if (currentDevice && currentDevice.device_id === dev.device_id) {
          relayManualClose = true;
          if (relayReconnectTimer) {
            clearTimeout(relayReconnectTimer);
            relayReconnectTimer = null;
          }
          wsConnGen++;
          try { if (ws) { ws.onclose = null; ws.close(); } } catch {}
          ws = null;
          currentDevice = null;
          e2eeKey = null;
          relayUsesE2ee = false;
          setStatusDot("off");
          $("btn-close-relay")?.classList.add("hidden");
          if ($("device-id-input") && $("device-id-input").value.trim() === dev.device_id) {
            $("device-id-input").value = "";
            if ($("device-pin-input")) $("device-pin-input").value = "";
          }
        }
        renderSavedDevices();
      };
      box.appendChild(row);
      fetch(`/api/device/${encodeURIComponent(dev.device_id)}`)
        .then((r) => r.json())
        .then((info) => {
          const d = box.querySelector(`.dot[data-dot="${dev.device_id}"]`);
          if (d) d.className = "dot " + (info.online ? "dot-on" : "dot-off");
          if (info.device_name) {
            const nm = row.querySelector(".saved-name");
            if (nm) nm.textContent = info.device_name;
          }
        })
        .catch(() => {});
    }
  }

  // Always preserve failed prompts in the conversation feed with a one-tap Retry button (never discard!)
  function logFailedPrompt(promptText, source, errMsg, opts = {}) {
    clearRequestWatchdogs();
    clearProcessingPretext(true);
    if (!state) state = { history: [], archives: [], harnesses: [], running: false };
    if (!Array.isArray(state.history)) state.history = [];
    const eid = "err_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
    const rec = {
      turn_id: eid,
      ts: Math.floor(Date.now() / 1000),
      harness: state.active_harness || "gemini_agent",
      harness_label: "Voice Harness",
      prompt: String(promptText || "").trim(),
      raw_output: "",
      summary: errMsg,
      status: "error",
      step_status: "",
      source: source || "voice",
      _retryAudioBlob: opts.audioBlob || null,
      _retryMime: opts.mimeType || "",
    };
    state.history.push(rec);
    state.running = false;
    savePersistedFailedTurns();
    renderTurnCard(rec);
    updateSessionChrome();
    setStatusDot(relayHostOnline ? "on" : "off");
    updateActionBanner(false, false, "");
    if (opts.speakAlert) {
      showReplyTeleprompter(errMsg, eid, null);
      if (autoSpeak) playVoiceBankClip(opts.clipCategory || "offline");
    }
    return eid;
  }

  async function retryFailedTurn(turnId) {
    const rec = (state?.history || []).find((r) => r.turn_id === turnId);
    if (!rec) return;
    if (state?.running) {
      showVoiceStatus("Wait for the current request to finish or tap Stop", 2600, "error");
      return;
    }
    cancelPostReplyListenWindow();
    dismissReplyTeleprompter();
    const savedPrompt = String(rec.prompt || "").trim();
    const savedSource = rec.source || "voice";
    const savedBlob = rec._retryAudioBlob || null;
    const savedMime = rec._retryMime || (IS_IOS ? "audio/mp4" : "audio/webm");

    // Ensure WebSocket is connected first before retrying
    if (mode === "relay" && (!ws || ws.readyState !== WebSocket.OPEN || !relayHostOnline)) {
      showProcessingPretext("Reconnecting to your PC…", "RECONNECTING");
      const ok = await waitForRelayReady(5000);
      if (!ok) {
        clearProcessingPretext(true);
        showVoiceStatus("Still unable to reach your PC — check Voice Harness Desktop App", 4000, "error");
        return;
      }
    }

    // Remove the old error card cleanly and re-submit
    document.querySelector(`.turn-card[data-turn="${turnId}"]`)?.remove();
    state.history = (state.history || []).filter((r) => r.turn_id !== turnId);
    savePersistedFailedTurns();
    updateSessionChrome();

    if (savedPrompt) {
      await sendPrompt(savedPrompt, savedSource);
    } else if (savedBlob) {
      showProcessingPretext("Transcribing saved voice request…", "TRANSCRIBING");
      try {
        let data;
        if (mode === "relay") {
          const audio_b64 = await blobToBase64(savedBlob);
          data = await wsRpc({ type: "transcribe", audio_b64, mime_type: savedMime }, 30000);
        } else {
          const res = await api("/api/transcribe", {
            method: "POST",
            headers: { "Content-Type": savedMime },
            body: savedBlob,
          });
          data = await res.json();
        }
        if (data && data.ok && data.text) {
          await finalizeAndSendVoice(data.text);
        } else {
          logFailedPrompt("", "voice", (data && data.error) || "Could not transcribe saved voice request — tap Retry.", {
            audioBlob: savedBlob,
            mimeType: savedMime,
            speakAlert: true,
          });
        }
      } catch (err) {
        logFailedPrompt("", "voice", "Still having trouble connecting to your PC. Tap Retry once it's online.", {
          audioBlob: savedBlob,
          mimeType: savedMime,
          speakAlert: true,
        });
      }
    }
  }

  function failPendingOptimisticTurn(errMsg, speakAlert = false) {
    clearRequestWatchdogs();
    clearProcessingPretext(true);
    if (!pendingOptimisticTurnId) return;
    const pid = pendingOptimisticTurnId;
    pendingOptimisticTurnId = null;
    const rec = (state?.history || []).find((r) => r.turn_id === pid);
    if (rec) {
      rec.status = "error";
      rec.summary = errMsg;
      renderTurnCard(rec);
      savePersistedFailedTurns();
    }
    if (state) state.running = false;
    setStatusDot(relayHostOnline ? "on" : "off");
    updateActionBanner(false, false, "");
    if (speakAlert) {
      showReplyTeleprompter(errMsg, pid, null);
      if (autoSpeak) playVoiceBankClip("offline");
    }
  }

  async function sendPrompt(text, source = "text") {
    const clean = (text || "").trim();
    if (!clean) return;
    cancelPostReplyListenWindow();
    promptInput.value = "";
    promptInput.style.height = "36px";
    promptInput.style.overflowY = "hidden";
    updateSendButtonState();

    if (mode === "relay") {
      // Always verify socket liveness before sending (especially after phone sleep/idle!)
      const socketLooksStale = !ws || ws.readyState !== WebSocket.OPEN || !relayHostOnline || (Date.now() - lastWsRxAt > 18000);
      if (socketLooksStale && currentDevice) {
        if (!recording && !typingOpen) {
          showProcessingPretext("Reconnecting to your PC…", "PROCESSING");
        }
        await waitForRelayReady(7500);
      }

      if (!ws || ws.readyState !== WebSocket.OPEN) {
        logFailedPrompt(
          clean,
          source,
          "Not connected to your PC. Your prompt is saved — connect or open Voice Harness Desktop App and tap Retry.",
          { speakAlert: source === "voice" }
        );
        showVoiceStatus("Not connected — prompt saved with Retry", 4000, "error");
        if (!currentDevice) $("relay-modal").classList.remove("hidden");
        return;
      }
      if (!relayHostOnline) {
        logFailedPrompt(
          clean,
          source,
          "Your PC appears offline. Your prompt is saved — open Voice Harness Desktop App on your PC and tap Retry.",
          { speakAlert: source === "voice" }
        );
        showVoiceStatus("PC offline — prompt saved with Retry", 4500, "error");
        return;
      }
      if (!state) state = { history: [], archives: [], harnesses: [], running: false };
      const pid = "pending_" + Date.now();
      const clientReqId = "cr_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
      pendingOptimisticTurnId = pid;
      inFlightClientReqId = clientReqId;
      inFlightPromptText = clean;
      inFlightPromptSource = source;
      inFlightSentAt = Date.now();

      const optRec = {
        turn_id: pid,
        client_req_id: clientReqId,
        ts: Math.floor(Date.now() / 1000),
        harness: state.active_harness || "gemini_agent",
        harness_label: "Voice Harness",
        prompt: clean,
        raw_output: "",
        summary: "",
        status: "running",
        step_status: "Processing your request…",
        source,
      };
      state.history.push(optRec);
      renderTurnCard(optRec);
      updateSessionChrome();
      setStatusDot("busy");
      updateActionBanner(true, false, "");
      if (actionBannerText) actionBannerText.textContent = "Processing your request…";
      if (!recording) {
        showProcessingPretext("Processing your request…", "PROCESSING");
      }
      touchActivity();

      // Reliable Pre-Ack Watchdog: ping PC at 10s, try 1 silent WS reconnect & state sync before ever declaring error!
      clearRequestWatchdogs();
      reqAckWatchdogTimer = setTimeout(async () => {
        reqAckWatchdogTimer = null;
        if (pendingOptimisticTurnId !== pid) return;
        let pong = null;
        try {
          if (ws && ws.readyState === WebSocket.OPEN) {
            pong = await wsRpc({ type: "client_ping" }, 3500);
          }
        } catch (_) { pong = null; }

        if (pendingOptimisticTurnId !== pid) return;

        if (!pong || pong.type !== "client_pong") {
          const reconnected = await waitForRelayReady(4200);
          if (pendingOptimisticTurnId !== pid) return;
          if (reconnected) {
            try { pong = await wsRpc({ type: "client_ping" }, 3500); } catch (_) { pong = null; }
          }
        }

        // State reconciliation during reconnect may have already attached or delivered the turn!
        if (pendingOptimisticTurnId !== pid) return;

        if (!pong || pong.type !== "client_pong") {
          relayHostOnline = false;
          failPendingOptimisticTurn(
            "I'm having trouble connecting to the Voice Harness Desktop App. Your prompt is saved — check your PC and tap Retry.",
            true
          );
          showVoiceStatus("Trouble connecting — tap Retry on your prompt", 4500, "error");
        } else {
          // Host IS reachable — request state sync in case turn_start was missed on a brief drop!
          relaySend({ type: "get_state" }).catch(() => {});
          reqAckWatchdogTimer = setTimeout(() => {
            reqAckWatchdogTimer = null;
            if (pendingOptimisticTurnId !== pid) return;
            failPendingOptimisticTurn(
              "The Voice Harness Desktop App didn't start this request in time. Your prompt is saved — tap Retry.",
              true
            );
          }, 7000);
        }
      }, 10000);

      const sent = await relaySend({ type: "prompt", prompt: clean, source, client_req_id: clientReqId });
      if (!sent) {
        failPendingOptimisticTurn("Connection lost while sending. Your prompt is saved — tap Retry.", true);
      }
      return;
    }
    try {
      const res = await api("/api/prompt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: clean, source }),
      });
      const data = await res.json();
      if (!data.ok) {
        logFailedPrompt(clean, source, data.error || "Request failed — tap Retry.", { speakAlert: source === "voice" });
      }
    } catch (e) {
      logFailedPrompt(clean, source, `Connection error: ${e.message}. Tap Retry to send again.`, { speakAlert: source === "voice" });
    }
  }

  async function sendAction(action, extra = {}) {
    if (mode === "relay") {
      await relaySend({ type: action, ...extra });
      return;
    }
    await api("/api/action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...extra }),
    });
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || "").split(",")[1] || "");
      fr.onerror = reject;
      fr.readAsDataURL(blob);
    });
  }

  function stopPreviewSpeechRec() {
    if (previewRec) {
      try { previewRec.onresult = null; previewRec.onerror = null; previewRec.onend = null; previewRec.stop(); } catch (_) {}
      previewRec = null;
    }
  }

  function startLivePreviewCaptions() {
    stopPreviewSpeechRec();
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return;
    try {
      previewRec = new SR();
      previewRec.lang = safeSrLang(voiceLang);
      previewRec.continuous = true;
      previewRec.interimResults = true;
      let finalBuf = "";
      previewRec.onresult = (ev) => {
        if (!recording) return;
        let interim = "";
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const t = ev.results[i][0].transcript;
          if (ev.results[i].isFinal) finalBuf += t + " ";
          else interim += t;
        }
        renderLiveTranscript(finalBuf, interim);
      };
      previewRec.onerror = () => {};
      previewRec.start();
    } catch (_) {
      previewRec = null;
    }
  }

  function applyPostTranscriptBuzzwords(rawStr) {
    // Full buzzword support even when recorded via direct MediaRecorder audio transcription!
    let s = String(rawStr || "").replace(/\s+/g, " ").trim();
    if (!s) return { aborted: false, text: "" };
    // 1) Explicit cancel/abort anywhere at the end (including "cancel cancel" or "open notepad cancel cancel")
    if (ABORT_CMD_RE.test(s)) {
      return { aborted: true, text: "" };
    }
    // 2) Clear / restart commands mid-recording: keep only what came AFTER the last clear command
    const clearRe = /(?:^|[\s,;.!?-]+)(?:no\s+delete\s+all|delete\s+everything|delete\s+all|let'?s\s+start\s+again|lets\s+start\s+again|let'?s\s+restart|lets\s+restart|start\s+over)\b[\s,;.!?-]*/gi;
    let mClear;
    let lastClearEnd = -1;
    while ((mClear = clearRe.exec(s)) !== null) {
      lastClearEnd = mClear.index + mClear[0].length;
    }
    if (lastClearEnd >= 0) {
      s = s.slice(lastClearEnd).trim();
    }
    if (!s) return { aborted: false, text: "" };
    // 3) Trailing delete-word commands ("no back", "back back", "no delete", "go back")
    let delM;
    while ((delM = s.match(DELETE_WORDS_CMD_RE))) {
      const numTok = delM[1] || delM[2] || "";
      const isDoubleBack = /\bback\s+back\b/i.test(delM[0] || "");
      const count = numTok ? parseSpokenCount(numTok) : (isDoubleBack ? 2 : 1);
      const before = s.slice(0, delM.index).replace(/[\s,;.!?-]+$/, "").trim();
      s = deleteLastNWords(before, count);
      if (!s) break;
    }
    if (!s) return { aborted: false, text: "" };
    // 4) Strip trailing sign-off / send commands ("go", "send", "over and out", etc.)
    const so = parseSignOff(s);
    if (so.matched && so.prompt) s = so.prompt;
    return { aborted: false, text: s };
  }

  async function finalizeAndSendVoice(rawText) {
    if (voiceSubmitted) return;
    clearSignOffTimer();
    clearSilenceAutoTimer();
    clearSrRestartTimer();
    clearLiveRefineTimer();
    clearFollowUpIdleTimer();
    clearIosInterimCmdTimer();
    clearPendingStopSafetyTimer();
    isFollowUpWindow = false;
    const post = applyPostTranscriptBuzzwords(rawText);
    if (post.aborted) {
      const wasRunning = Boolean(state?.running);
      flashLed("cancel", 900);
      voiceCancelled = true;
      setRecordingUi(false);
      if (speechRec) {
        safeStopRec(speechRec);
        speechRec = null;
      }
      closeVoiceStage({ keepCancelFlash: true });
      showVoiceStatus("Cancelled", 1500);
      if (wasRunning) performPolishedInterrupt();
      return;
    }
    const raw = post.text;
    const parsed = parseSignOff(raw);
    let cleaned = stripThinkingFillers(quickLocalCorrect((parsed.matched ? parsed.prompt : raw).trim()));

    if (!cleaned) {
      closeVoiceStage();
      showVoiceStatus("Didn't catch anything — try again", 2400);
      return;
    }

    voiceSubmitted = true;
    voiceCancelled = false;
    setRecordingUi(false);
    stopPreviewSpeechRec();
    if (srStartDelayTimer) { clearTimeout(srStartDelayTimer); srStartDelayTimer = null; }
    clearSrHealthTimer();
    clearSrZombieTimer();
    if (speechRec) {
      safeStopRec(speechRec);
      speechRec = null;
    }
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      try { mediaRecorder.onstop = null; mediaRecorder.stop(); } catch (_) {}
    }

    btnSendVoice?.classList.add("hidden");
    btnCancelVoice.classList.add("hidden");

    // Shift message box to GREEN while AI refines the prompt BEFORE entering the chat box!
    voiceStage.classList.remove("speaking-mode", "hold-mode", "led-speaking", "led-hold", "led-cancel");
    voiceStage.classList.add("transcribing", "processing-mode");
    flashLed("send", 0);
    voiceStageLabel.textContent = "PROCESSING · AI REFINE";
    showVoiceSignal("Refining your prompt…", "send", 0);

    // Unified Stage 1 -> Stage 2 Handover: ALWAYS let the AI model polish the prompt BEFORE entering chat!
    const wordCount = cleaned.split(/\s+/).length;
    const canRefine = mode !== "relay" || (ws && ws.readyState === WebSocket.OPEN && relayHostOnline);
    if (canRefine && autoCorrect && wordCount >= 2 && cleaned !== lastRefinedOutput) {
      const polished = await requestContextualRefine(cleaned, 3500);
      if (polished) cleaned = polished;
    }
    voiceStage.classList.remove("transcribing");

    lastMicSubmitAt = Date.now();
    closeVoiceStage({ keepProcessing: true });
    showProcessingPretext("Processing your request…", "PROCESSING");
    await sendPrompt(cleaned, "voice");
  }

  function scheduleLiveAutoCorrect() {
    clearLiveRefineTimer();
    if (!autoCorrect || !recording || voiceCancelled || voiceSubmitted) return;
    // In Clean Siri-Style mode (teleprompt hidden), save RPM and run Deep Correct once cleanly on send!
    if (!showTeleprompt) return;
    const snap = getCombinedVoiceText();
    if (snap.split(/\s+/).length < 2 || parseSignOff(snap).matched) return;
    if (snap === lastRefinedSource || snap === lastRefinedOutput) return;

    const mySeq = ++refineSeq;
    // Throttle rolling Deep Correct calls to ~1 per 2.5s to stay gentle on free Gemini RPM
    const elapsed = Date.now() - lastDeepRefineAt;
    const waitMs = Math.max(1000, 2500 - elapsed);
    liveRefineTimer = setTimeout(async () => {
      liveRefineTimer = null;
      if (!recording || voiceCancelled || voiceSubmitted || mySeq !== refineSeq) return;
      const beforeSnap = getCombinedVoiceText();
      if (beforeSnap !== snap || parseSignOff(beforeSnap).matched) return;
      lastDeepRefineAt = Date.now();
      if (!signOffTimer && !voiceHoldMode) voiceStageLabel.textContent = "QUICK → DEEP CORRECT";
      const refined = await requestContextualRefine(beforeSnap, 2800);
      if (!recording || voiceCancelled || voiceSubmitted || mySeq !== refineSeq) return;
      if (!refined) return;

      // Preserve any words spoken while Deep Correct was in flight
      liveCorrection = { raw: beforeSnap, refined };
      lastRefinedSource = beforeSnap;
      lastRefinedOutput = refined;
      const current = getCombinedVoiceText();
      if (current === beforeSnap) {
        voiceFinalBuf = refined;
        voiceInterimBuf = "";
      } else if (current.toLowerCase().startsWith(beforeSnap.toLowerCase())) {
        const tail = current.slice(beforeSnap.length).trim();
        voiceFinalBuf = `${refined} ${tail}`.trim();
        voiceInterimBuf = "";
      }
      renderLiveTranscript(voiceFinalBuf, voiceInterimBuf);
      if (!signOffTimer && !voiceHoldMode) {
        voiceStageLabel.textContent = "DEEP CORRECT · LISTENING";
        setTimeout(() => {
          if (recording && !signOffTimer && !voiceHoldMode && voiceStageLabel.textContent === "DEEP CORRECT · LISTENING") {
            voiceStageLabel.textContent = handsFree ? "HANDS-FREE · LISTENING" : "LISTENING";
          }
        }, 1200);
      }
    }, waitMs);
  }

  function armSignOffSend() {
    if (!voiceFinalBuf.trim()) return;
    clearLiveRefineTimer();
    clearSilenceAutoTimer();
    setHoldMode(false);
    voiceStage.classList.add("signoff-armed");
    voiceStageLabel.textContent = "SENDING…";
    flashLed("send", 1200);
    if (!showTeleprompt) showVoiceSignal("Got it — processing now…", "send", 1200);
    if (signOffTimer) clearTimeout(signOffTimer);
    signOffTimer = setTimeout(() => {
      signOffTimer = null;
      if (!recording || voiceCancelled || voiceSubmitted || voiceHoldMode) return;
      if (voiceFinalBuf.trim()) {
        finalizeAndSendVoice(voiceFinalBuf);
      } else {
        voiceStage.classList.remove("signoff-armed");
        voiceStageLabel.textContent = handsFree ? "HANDS-FREE · LISTENING" : "LISTENING";
      }
    }, 220);
  }

  function clearWakeIdleAckTimer() {
    if (wakeIdleAckTimer) { clearTimeout(wakeIdleAckTimer); wakeIdleAckTimer = null; }
  }

  function clearSrHealthTimer() {
    if (srHealthTimer) { clearTimeout(srHealthTimer); srHealthTimer = null; }
  }

  function clearSrZombieTimer() {
    if (srZombieTimer) { clearTimeout(srZombieTimer); srZombieTimer = null; }
  }

  function processFinalVoiceChunk(rawChunk) {
    let chunk = String(rawChunk || "").replace(/\s+/g, " ").trim();
    if (!chunk) return;
    clearWakeIdleAckTimer();

    // Only strip leading wake phrase when summoned via Voice Wake (keep "Hey Mic" in Press-to-Speak!)
    if (voiceFromWake) {
      const leadWake = stripLeadingWakePhrase(chunk);
      if (leadWake.stripped) {
        flashLed("wake", 900);
        chunk = leadWake.text;
        if (!chunk) return;
      }
    } else if (/^hey\s+mike[\s,.!?]*$/i.test(chunk)) {
      // Never log misheard "Hey Mike" as raw noise — normalize cleanly to "Hey Mic" in press-to-speak
      chunk = `Hey ${getShortAgentName()}`;
    }

    // 0) Continuation buzz phrases when in Hold/Stopped mode ("ok continue", "continue", "keep going", "resume")
    if (voiceHoldMode) {
      const contM = chunk.match(CONTINUE_CMD_RE);
      if (contM) {
        const afterCont = chunk.slice(contM.index + contM[0].length).trim();
        const beforeCont = chunk.slice(0, contM.index).replace(/[\s,;.!?-]+$/, "").trim();
        setHoldMode(false);
        flashLed("wake", 700);
        const carry = `${beforeCont} ${afterCont}`.trim();
        if (!carry) return;
        chunk = carry;
      }
    }

    // Sync any manual keyboard edits made while Stopped/Holding before processing spoken commands
    if (voiceHoldMode && voiceEditBox && !voiceEditBox.classList.contains("hidden")) {
      voiceFinalBuf = String(voiceEditBox.value || "").trim();
    }

    // 1) Check explicit control / pause / edit buzz commands first (never logged in text!)
    const wasHold = voiceHoldMode;
    const cmd = parseBuzzCommand(chunk, wasHold);
    if (cmd) {
      if (cmd.kind === "abort") {
        const wasRunning = Boolean(state?.running);
        flashLed("cancel", 900);
        stopVoice(true);
        if (wasRunning) performPolishedInterrupt();
        return;
      }
      if (cmd.kind === "clear") {
        clearSignOffTimer();
        clearLiveRefineTimer();
        setHoldMode(false);
        voiceFinalBuf = "";
        voiceInterimBuf = "";
        draftHistory = [];
        liveCorrection = null;
        lastRefinedSource = "";
        lastRefinedOutput = "";
        renderLiveTranscript("", "");
        btnSendVoice?.classList.add("hidden");
        flashLed("edit", 900);
        if (!showTeleprompt) showVoiceSignal("Cleared — start fresh anytime", "edit", 1600);
        return;
      }
      if (cmd.kind === "hold") {
        // If a PC process is actively running and user says "stop" standalone, stop the running process immediately!
        if (cmd.trigger === "stop" && state?.running && !voiceFinalBuf && !cmd.before) {
          stopVoice(true);
          performPolishedInterrupt();
          return;
        }
        // PAUSE / HOLD ONLY — NEVER deletes anything!
        if (cmd.before) {
          draftHistory.push(voiceFinalBuf);
          const mergedHold = collapseHomophoneOverlap(voiceFinalBuf, quickLocalCorrect(cmd.before), wasHold);
          voiceFinalBuf = mergedHold.merged;
        }
        voiceInterimBuf = "";
        setHoldMode(true);
        renderLiveTranscript(voiceFinalBuf, "");
        btnSendVoice?.classList.toggle("hidden", voiceFinalBuf.length === 0);
        return;
      }
      if (cmd.kind === "delete_words") {
        clearSignOffTimer();
        clearLiveRefineTimer();
        if (cmd.before && !wasHold) {
          draftHistory.push(voiceFinalBuf);
          voiceFinalBuf = `${voiceFinalBuf} ${quickLocalCorrect(cmd.before)}`.replace(/\s+/g, " ").trim();
        }
        if (voiceFinalBuf) {
          draftHistory.push(voiceFinalBuf);
          voiceFinalBuf = deleteLastNWords(voiceFinalBuf, cmd.count);
          liveCorrection = null;
        }
        voiceInterimBuf = "";
        if (wasHold) {
          if (voiceEditBox) voiceEditBox.value = voiceFinalBuf;
          renderLiveTranscript(voiceFinalBuf, "");
        } else {
          renderLiveTranscript(voiceFinalBuf, "");
          scheduleSilenceAutoSend();
        }
        btnSendVoice?.classList.toggle("hidden", voiceFinalBuf.length === 0);
        flashLed("edit", 900);
        if (!showTeleprompt) showVoiceSignal(cmd.count > 1 ? `Trimmed last ${cmd.count} words` : "Trimmed last word", "edit", 1400);
        return;
      }
      if (cmd.kind === "scratch") {
        clearSignOffTimer();
        clearLiveRefineTimer();
        if (cmd.before && !wasHold) {
          // User said extra text then immediately scratched it -> ignore cmd.before
        } else if (draftHistory.length > 0) {
          voiceFinalBuf = draftHistory.pop() || "";
        } else if (voiceFinalBuf) {
          voiceFinalBuf = deleteLastNWords(voiceFinalBuf, Math.min(5, voiceFinalBuf.split(/\s+/).length));
        }
        liveCorrection = null;
        voiceInterimBuf = "";
        if (wasHold) {
          if (voiceEditBox) voiceEditBox.value = voiceFinalBuf;
          renderLiveTranscript(voiceFinalBuf, "");
        } else {
          renderLiveTranscript(voiceFinalBuf, "");
          scheduleSilenceAutoSend();
        }
        btnSendVoice?.classList.toggle("hidden", voiceFinalBuf.length === 0);
        flashLed("edit", 900);
        if (!showTeleprompt) showVoiceSignal(cmd.count > 1 ? `Trimmed last ${cmd.count} words` : "Trimmed last word", "edit", 1400);
        return;
      }
      if (cmd.kind === "replace") {
        clearSignOffTimer();
        clearLiveRefineTimer();
        if (cmd.before && !wasHold) {
          draftHistory.push(voiceFinalBuf);
          voiceFinalBuf = `${voiceFinalBuf} ${quickLocalCorrect(cmd.before)}`.replace(/\s+/g, " ").trim();
        }
        const swapped = replaceWordOrPhraseInDraft(voiceFinalBuf, cmd.from, cmd.to);
        if (swapped.ok) {
          draftHistory.push(voiceFinalBuf);
          voiceFinalBuf = swapped.draft;
          liveCorrection = null;
          flashLed("edit", 900);
        } else {
          flashLed("hold", 900);
        }
        voiceInterimBuf = "";
        if (wasHold) {
          if (voiceEditBox) voiceEditBox.value = voiceFinalBuf;
          renderLiveTranscript(voiceFinalBuf, "");
        } else {
          renderLiveTranscript(voiceFinalBuf, "");
          scheduleSilenceAutoSend();
        }
        btnSendVoice?.classList.toggle("hidden", voiceFinalBuf.length === 0);
        return;
      }
    }

    // 2) Check walkie-talkie sign-off words (strip buzz word, never log it!)
    const so = parseSignOff(chunk);
    if (so.matched) {
      if (so.prompt) {
        draftHistory.push(voiceFinalBuf);
        voiceFinalBuf = applyLiveCorrection(`${voiceFinalBuf} ${so.prompt}`.replace(/\s+/g, " ").trim());
      }
      voiceInterimBuf = "";
      renderLiveTranscript(voiceFinalBuf, "");
      btnSendVoice?.classList.toggle("hidden", voiceFinalBuf.length === 0);
      if (stripThinkingFillers(voiceFinalBuf).length >= 2) {
        armSignOffSend();
      }
      return;
    }

    // 3) Normal speech — exit hold mode & commit cleanly (resolving post-buzzword sound-alikes / homophones!)
    if (voiceHoldMode) setHoldMode(false);
    if (signOffTimer) {
      clearSignOffTimer();
      voiceStageLabel.textContent = handsFree ? "HANDS-FREE · LISTENING" : "LISTENING";
    }
    draftHistory.push(voiceFinalBuf);
    if (draftHistory.length > 25) draftHistory.shift();
    const smartMerge = collapseHomophoneOverlap(voiceFinalBuf, chunk, wasHold);
    if (smartMerge.unchanged) return;
    if (smartMerge.replaced) flashLed("edit", 750);
    voiceFinalBuf = applyLiveCorrection(smartMerge.merged);
    voiceInterimBuf = "";
    renderLiveTranscript(voiceFinalBuf, "");
    btnSendVoice?.classList.toggle("hidden", voiceFinalBuf.length === 0);
    scheduleLiveAutoCorrect();
    scheduleSilenceAutoSend();
  }

  function clearIosInterimCmdTimer() {
    if (iosInterimCmdTimer) {
      clearTimeout(iosInterimCmdTimer);
      iosInterimCmdTimer = null;
    }
  }

  function clearPendingStopSafetyTimer() {
    if (pendingStopSafetyTimer) {
      clearTimeout(pendingStopSafetyTimer);
      pendingStopSafetyTimer = null;
    }
  }

  function handleLiveInterimUpdate(rawInterim) {
    clearIosInterimCmdTimer();
    const rawClean = String(rawInterim || "").replace(/\s+/g, " ").trim();
    const strippedWake = voiceFromWake ? stripLeadingWakePhrase(rawClean) : { stripped: false, text: rawClean };
    const cleaned = strippedWake.stripped ? strippedWake.text : rawClean;
    if (!cleaned) {
      voiceInterimBuf = "";
      renderLiveTranscript(voiceFinalBuf, "");
      return;
    }
    pulseSpeakingLight();
    clearWakeIdleAckTimer();

    // Instant 0ms panic brake: if emphatic pause or cancel is spoken while countdown is active
    const preview = stripTrailingBuzzPreview(cleaned);
    if (preview.previewHud) {
      const k = preview.previewHud.cmd?.kind;
      if ((k === "hold" || k === "abort" || k === "clear" || k === "scratch" || k === "delete_words") && (signOffTimer || silenceAutoTimer)) {
        clearSignOffTimer();
      }
      if (k === "hold" && preview.previewHud.cmd?.emphatic) {
        setHoldMode(true);
      } else {
        flashLed(preview.previewHud.kind, 900);
      }
      voiceInterimBuf = quickLocalCorrect(preview.display);
      renderLiveTranscript(voiceFinalBuf, voiceInterimBuf);
      btnSendVoice?.classList.toggle("hidden", getCombinedVoiceText().length === 0);

      // On iOS Safari, SFSpeechRecognizer keeps isFinal === false throughout continuous speech until stop().
      // Commit spoken "Cancel" and "Go"/"Send" after a brief silence beat so multi-word continuations
      // ("cancel button", "go to github") are never cut off while commands always fire reliably!
      if (IS_IOS && k === "abort") {
        const trig = String(preview.previewHud.cmd?.trigger || "");
        const waitMs = /\s/.test(trig) || trig === "abort" ? 120 : 360;
        iosInterimCmdTimer = setTimeout(() => {
          iosInterimCmdTimer = null;
          if (!recording || voiceCancelled || voiceSubmitted) return;
          const wasRunning = Boolean(state?.running);
          flashLed("cancel", 900);
          stopVoice(true);
          if (wasRunning) performPolishedInterrupt();
        }, waitMs);
        return;
      }
      if (IS_IOS && k === "signoff" && stripThinkingFillers(getCombinedVoiceText()).length >= 2) {
        const trig = String(preview.previewHud.cmd?.trigger || "");
        const waitMs = /\s/.test(trig) ? 180 : 450;
        iosInterimCmdTimer = setTimeout(() => {
          iosInterimCmdTimer = null;
          if (!recording || voiceCancelled || voiceSubmitted || voiceHoldMode) return;
          const readyPrompt = getCombinedVoiceText();
          if (stripThinkingFillers(readyPrompt).length >= 2) {
            voiceFinalBuf = readyPrompt;
            voiceInterimBuf = "";
            armSignOffSend();
          }
        }, waitMs);
        return;
      }
      return;
    }

    // User kept talking after an armed sign-off word — cancel auto-send cleanly
    if (signOffTimer) {
      clearSignOffTimer();
      voiceStageLabel.textContent = handsFree ? "HANDS-FREE · LISTENING" : "LISTENING";
    }
    voiceInterimBuf = quickLocalCorrect(cleaned);
    renderLiveTranscript(voiceFinalBuf, voiceInterimBuf);
    btnSendVoice?.classList.toggle("hidden", getCombinedVoiceText().length === 0);
    scheduleSilenceAutoSend();
  }

  function pickRecorderMimeType() {
    if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return "";
    const prefs = IS_IOS
      ? ["audio/mp4", "audio/aac", "audio/webm;codecs=opus", "audio/webm"]
      : ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
    for (const m of prefs) {
      try { if (MediaRecorder.isTypeSupported(m)) return m; } catch (_) {}
    }
    return "";
  }

  async function startMediaRecorderVoice() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setRecordingUi(false);
      closeVoiceStage();
      showVoiceStatus("Voice requires HTTPS or a browser with microphone support", 4000, "error");
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (voiceCancelled || voiceSubmitted) {
        stream.getTracks().forEach((t) => t.stop());
        return false;
      }
      audioChunks = [];
      const chosenMime = pickRecorderMimeType();
      mediaRecorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
      mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) audioChunks.push(e.data); };
      mediaRecorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (voiceCancelled || voiceSubmitted) {
          if (voiceCancelled) closeVoiceStage();
          return;
        }
        const finalMime = mediaRecorder?.mimeType || chosenMime || (IS_IOS ? "audio/mp4" : "audio/webm");
        const blob = new Blob(audioChunks, { type: finalMime });
        if (!blob.size || blob.size < 400) {
          setRecordingUi(false);
          closeVoiceStage();
          showVoiceStatus("Didn't catch anything — try again", 2400);
          return;
        }
        setRecordingUi(false);
        voiceStage.classList.add("transcribing");
        voiceStageLabel.textContent = "TRANSCRIBING";
        showVoiceSignal("Listening complete — processing speech…", "pretext", 0);
        btnCancelVoice.classList.add("hidden");
        btnSendVoice?.classList.add("hidden");
        try {
          let data;
          if (mode === "relay") {
            if ((!ws || ws.readyState !== WebSocket.OPEN || !relayHostOnline) && currentDevice) {
              await waitForRelayReady(4200);
            }
            const audio_b64 = await blobToBase64(blob);
            data = await wsRpc({ type: "transcribe", audio_b64, mime_type: finalMime }, 30000);
          } else {
            const res = await api("/api/transcribe", {
              method: "POST",
              headers: { "Content-Type": finalMime },
              body: blob,
            });
            data = await res.json();
          }
          if (data && data.ok && data.text) {
            srReceivedResultInTurn = true;
            await finalizeAndSendVoice(data.text);
          } else {
            closeVoiceStage();
            showVoiceStatus((data && data.error) || "Didn't catch anything — try again", 3000, "error");
          }
        } catch (err) {
          closeVoiceStage();
          logFailedPrompt(
            "",
            "voice",
            "Couldn't reach your PC to process your voice request. Your recording is saved — tap Retry once connected.",
            { audioBlob: blob, mimeType: finalMime, speakAlert: true }
          );
          showVoiceStatus("Connection error — voice recording saved with Retry", 4000, "error");
        }
      };
      mediaRecorder.start(250);
      if (!recording) setRecordingUi(true);
      if (voiceStage.classList.contains("hidden")) {
        openVoiceStage(handsFree ? "HANDS-FREE · LISTENING" : "LISTENING");
      }
      startVisualizer(stream);
      return true;
    } catch (_) {
      setRecordingUi(false);
      closeVoiceStage();
      showVoiceStatus("Microphone access denied", 3000, "error");
      return false;
    }
  }

  function startVoice(opts = {}) {
    if (recording) {
      // Back-to-back fix: if the silent 5s post-reply follow-up window was already open with no speech yet
      // and the user tapped Speak expecting to start talking, promote it cleanly instead of stopping!
      if (isFollowUpWindow && !getCombinedVoiceText() && !vadSpeechDetected) {
        isFollowUpWindow = false;
        clearFollowUpIdleTimer();
        voiceStage?.classList.remove("follow-up-mode");
        voiceStageLabel.textContent = handsFree ? "HANDS-FREE · LISTENING" : "LISTENING";
        setVoiceCmdHint('Say <b>"Go"</b>, <b>"Send"</b>, or <b>"Cancel"</b>…');
        flashLed("speaking", 750);
        if (!srReceivedResultInTurn && speechRec) {
          const oldR = speechRec;
          speechRec = null;
          safeStopRec(oldR);
          if (IS_ANDROID) {
            setTimeout(() => {
              if (recording && !voiceCancelled && !voiceSubmitted && !speechRec) {
                setRecordingUi(false);
                startVoice({ _promotedFromFollowUp: true });
              }
            }, 190);
          } else {
            // Keep synchronous inside tap gesture on iOS Safari & desktop
            setRecordingUi(false);
            startVoice({ _promotedFromFollowUp: true });
          }
        }
        return;
      }
      return stopVoice(false);
    }
    if (Date.now() - lastMicSubmitAt < 350) return;

    if (cancelStageCloseTimer) { clearTimeout(cancelStageCloseTimer); cancelStageCloseTimer = null; }
    if (srStartDelayTimer) { clearTimeout(srStartDelayTimer); srStartDelayTimer = null; }

    // Promote live wakeRec when triggered directly by "Hey Mic" (opts.reuseRec), OR on iOS Tap-to-Speak
    // ONLY when wakeRec has already proven it is live via onresult (wakeRecHeardResult === true).
    let promotedRec = opts.reuseRec || null;
    let promotedIdx = typeof opts.startIdx === "number" ? opts.startIdx : lastSrResultLen;
    let wakeSlotIdx = typeof opts.wakeSlotIdx === "number" ? opts.wakeSlotIdx : -1;
    let wakeConsumedChars = typeof opts.wakeConsumedChars === "number" ? opts.wakeConsumedChars : 0;
    if (!promotedRec && IS_IOS && wakeRec && wakeRecHeardResult && !opts.followUpWindow) {
      promotedRec = wakeRec;
      wakeRec = null;
      wakeRecHeardResult = false;
      promotedIdx = lastRawSlotIdx >= 0 ? lastRawSlotIdx : Math.max(0, lastSrResultLen - 1);
      wakeSlotIdx = lastRawSlotIdx;
      wakeConsumedChars = lastRawSlotLen;
      if (wakeRestartTimer) { clearTimeout(wakeRestartTimer); wakeRestartTimer = null; }
    } else if (!promotedRec) {
      stopWakeListener();
    }

    const hadActiveAudio = Boolean(activeAudio || activeAudioSource);
    const synthSpeaking = "speechSynthesis" in window && (window.speechSynthesis.speaking || window.speechSynthesis.pending);
    if (!IS_IOS || hadActiveAudio || synthSpeaking) {
      stopAudioPlayback();
    } else {
      setSpeakingUi(false);
    }
    releaseAudioOutputForMic();
    cancelPostReplyListenWindow();
    // Pre-warm / verify WebSocket in parallel while the user is speaking (eliminates wake-from-sleep drops!)
    if (mode === "relay" && currentDevice) {
      ensureRelayConnected();
    }
    isFollowUpWindow = Boolean(opts && opts.followUpWindow);
    voiceFromWake = Boolean(opts && opts.wakePhrase);
    voiceCancelled = false;
    voiceSubmitted = false;
    pendingSubmitOnEnd = false;
    voiceHoldMode = false;
    srReceivedResultInTurn = false;
    voiceFinalBuf = "";
    voiceInterimBuf = "";
    draftHistory = [];
    lastRefinedSource = "";
    lastRefinedOutput = "";
    liveCorrection = null;
    clearSignOffTimer();
    clearSrRestartTimer();
    clearLiveRefineTimer();
    clearWakeIdleAckTimer();
    clearSrHealthTimer();
    clearSrZombieTimer();
    clearIosInterimCmdTimer();
    clearPendingStopSafetyTimer();

    const stageLabel = isFollowUpWindow
      ? "FOLLOW UP"
      : (handsFree ? "HANDS-FREE · LISTENING" : "LISTENING");
    const stagePlaceholder = isFollowUpWindow ? "Speak to follow up, or stay silent" : "";

    const armFollowUpTimeout = () => {
      if (!isFollowUpWindow) return;
      clearFollowUpIdleTimer();
      followUpIdleTimer = setTimeout(() => {
        followUpIdleTimer = null;
        if (!recording || !isFollowUpWindow || voiceSubmitted || voiceCancelled) return;
        if (getCombinedVoiceText().length > 0 || vadSpeechDetected || srGotSpeechActivity) return;
        // 5s elapsed with no follow-up speech — close active mic cleanly & wait for Hey Mic or button press
        stopVoice(true, { silentFollowUpEnd: true });
      }, 5000);
    };

    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

    // Direct MediaRecorder fallback ONLY if browser has no Web Speech API at all
    if (!SR) {
      setRecordingUi(true);
      syncWakeLock();
      openVoiceStage(stageLabel, stagePlaceholder);
      armFollowUpTimeout();
      startMediaRecorderVoice();
      return;
    }

    let startedOnce = false;
    let srGotSpeechActivity = false;
    let srZombieRecycles = 0;

    const fallbackToDirectRecorder = () => {
      // Never call getUserMedia() mid-turn on iOS Safari: it poisons AVAudioSession for ~60s and disables Go/Cancel!
      if (IS_IOS) return false;
      if (!recording || voiceCancelled || voiceSubmitted) return false;
      if (!state?.gemini_ready || !navigator.mediaDevices?.getUserMedia) return false;
      if (speechRec) {
        safeStopRec(speechRec);
        speechRec = null;
      }
      clearSrHealthTimer();
      clearSrZombieTimer();
      clearSrRestartTimer();
      startMediaRecorderVoice();
      return true;
    };

    const attachCommandHandlers = (rec, initialProcessed = 0, isPromoted = false) => {
      speechRec = rec;
      let processedFinals = initialProcessed;
      let lastFinalNorm = "";
      if (isPromoted) startedOnce = true;

      rec.onstart = () => {
        startedOnce = true;
        needsIosMicPrime = false;
        recordSrDiag("cmd:start");
        if (!isPromoted) clearSrHealthTimer();
      };
      rec.onaudiostart = () => {
        startedOnce = true;
        recordSrDiag("cmd:audio");
        if (!isPromoted) clearSrHealthTimer();
      };
      rec.onspeechstart = () => {
        startedOnce = true;
        srGotSpeechActivity = true;
        recordSrDiag("cmd:speech");
        clearSrHealthTimer();
        clearSrZombieTimer();
        pulseSpeakingLight();
      };

      rec.onresult = (ev) => {
        // Accept trailing final onresult flushed right after speechRec.stop() when pendingSubmitOnEnd is true!
        if ((!recording && !pendingSubmitOnEnd) || voiceCancelled || voiceSubmitted || speechRec !== rec) return;
        srReceivedResultInTurn = true;
        srGotSpeechActivity = true;
        startedOnce = true;
        clearSrHealthTimer();
        clearSrZombieTimer();
        lastSrResultLen = ev.results.length;
        if (ev.results.length > 0) {
          lastRawSlotIdx = ev.results.length - 1;
          lastRawSlotLen = String(ev.results[lastRawSlotIdx][0].transcript || "").length;
        }
        recordSrDiag(`cmd:res(${ev.results.length})`);
        if (processedFinals > ev.results.length) processedFinals = 0;
        let batchFinal = "";
        let interim = "";
        let anyNewSpeech = false;
        for (let i = processedFinals; i < ev.results.length; i++) {
          let rawSeg = String(ev.results[i][0].transcript || "");
          if (i === wakeSlotIdx && wakeConsumedChars > 0) {
            const sliced = sliceAfterConsumedWakePrefix(rawSeg, wakeConsumedChars, voiceFromWake);
            rawSeg = sliced.text;
            wakeConsumedChars = sliced.nextConsumedLen;
          }
          const t = dedupRepeatedPhrases(rawSeg.replace(/\s+/g, " ").trim());
          if (ev.results[i].isFinal) {
            processedFinals = i + 1;
            const norm = stripLeadingCommandFillers(t).toLowerCase();
            if (!norm) continue;
            // Android Chrome emits duplicate / backwards-flickering cumulative isFinal chunks; skip exact repeats!
            if (norm === lastFinalNorm || (lastFinalNorm && lastFinalNorm.startsWith(norm) && lastFinalNorm.length - norm.length <= 28)) {
              continue;
            }
            lastFinalNorm = norm;
            anyNewSpeech = true;
            batchFinal = batchFinal ? mergeTranscriptSegments(batchFinal, t) : t;
          } else if (t) {
            // Merge multiple cumulative Android/iOS interim slots instead of concatenating duplicates
            interim = interim ? mergeTranscriptSegments(interim, t) : t;
          }
        }
        if (batchFinal) {
          processFinalVoiceChunk(batchFinal);
          if ((!recording && !pendingSubmitOnEnd) || voiceCancelled || voiceSubmitted || speechRec !== rec) return;
        }
        // Drop interim completely if it's already covered by voiceFinalBuf (Android Chrome duplicate tail)
        if (interim && voiceFinalBuf) {
          const mergedCheck = mergeTranscriptSegments(voiceFinalBuf, interim);
          if (mergedCheck.toLowerCase() === voiceFinalBuf.toLowerCase()) {
            interim = "";
          }
        }
        if (pendingSubmitOnEnd) {
          voiceInterimBuf = quickLocalCorrect(interim);
          return;
        }
        if (anyNewSpeech || interim) pulseSpeakingLight();
        handleLiveInterimUpdate(interim);
      };

      rec.onerror = (e) => {
        if (speechRec !== rec || voiceCancelled || voiceSubmitted) return;
        recordSrDiag(`cmd:err(${e.error || "?"})`);
        if (e.error === "no-speech" || e.error === "aborted") {
          return;
        }
        if (e.error === "language-not-supported" && !srForceEn) {
          srForceEn = true;
          return;
        }
        if (!srReceivedResultInTurn && (e.error === "audio-capture" || e.error === "service-not-allowed" || e.error === "network" || e.error === "language-not-supported")) {
          if (fallbackToDirectRecorder()) return;
        }
        if (e.error === "not-allowed" || e.error === "service-not-allowed") {
          clearSrHealthTimer();
          clearSrZombieTimer();
          clearPendingStopSafetyTimer();
          if (voiceFinalBuf.trim() || voiceInterimBuf.trim()) {
            finalizeAndSendVoice(getCombinedVoiceText());
            return;
          }
          setRecordingUi(false);
          closeVoiceStage();
          showVoiceStatus(
            e.error === "service-not-allowed" && IS_IOS
              ? "Tap the mic button once more to speak"
              : "Microphone permission blocked",
            3200,
            "error"
          );
        }
      };

      rec.onend = () => {
        if (speechRec !== rec) return;
        speechRec = null;
        recordSrDiag("cmd:end");
        clearSrHealthTimer();
        clearSrZombieTimer();
        clearIosInterimCmdTimer();
        clearPendingStopSafetyTimer();
        if (voiceCancelled || voiceSubmitted) {
          if (voiceCancelled) closeVoiceStage();
          return;
        }
        if (voiceInterimBuf.trim()) {
          const trailing = voiceInterimBuf;
          voiceInterimBuf = "";
          processFinalVoiceChunk(trailing);
          if (voiceCancelled || voiceSubmitted) return;
        }

        if (!recording || pendingSubmitOnEnd) {
          pendingSubmitOnEnd = false;
          finalizeAndSendVoice(voiceFinalBuf);
          return;
        }

        if (handsFree && !voiceHoldMode && !signOffTimer && voiceFinalBuf.length >= 2) {
          finalizeAndSendVoice(voiceFinalBuf);
          return;
        }

        // If Android SR ended almost immediately with zero audio right after TTS, recycle once cleanly
        if (IS_ANDROID && !srReceivedResultInTurn && Date.now() - voiceStartTs < 2500) {
          if (srZombieRecycles >= 1 && fallbackToDirectRecorder()) return;
          srZombieRecycles++;
        }

        clearSrRestartTimer();
        clearSilenceAutoTimer();
        srRestartTimer = setTimeout(() => {
          srRestartTimer = null;
          if (!recording || voiceCancelled || voiceSubmitted) return;
          try {
            wakeSlotIdx = -1;
            wakeConsumedChars = 0;
            startRecognitionInstance();
            scheduleSilenceAutoSend();
          } catch (_) {
            if (voiceFinalBuf.trim() && !voiceHoldMode) finalizeAndSendVoice(voiceFinalBuf);
            else if (!fallbackToDirectRecorder()) {
              setRecordingUi(false);
              closeVoiceStage();
            }
          }
        }, IS_IOS ? 180 : (IS_ANDROID ? 200 : 120));
      };
    };

    // Start SpeechRecognition cleanly (100% synchronous inside user gesture on iOS Safari!)
    const startRecognitionInstance = () => {
      if (!recording || voiceCancelled || voiceSubmitted) return;
      releaseAudioOutputForMic();
      const rec = new SR();
      rec.lang = safeSrLang(voiceLang);
      rec.continuous = true;
      rec.interimResults = true;
      lastSrResultLen = 0;
      lastRawSlotIdx = -1;
      lastRawSlotLen = 0;
      startedOnce = false;
      srGotSpeechActivity = false;
      attachCommandHandlers(rec, 0, false);
      try {
        rec.start();
        recordSrDiag("cmd:arm");
        // NEVER run timer-based abort/restart watchdogs on iOS Safari: aborting a gesture-started
        // webkitSpeechRecognition inside setTimeout forfeits Safari's user gesture and kills the mic!
        if (!IS_IOS) {
          clearSrHealthTimer();
          srHealthTimer = setTimeout(() => {
            srHealthTimer = null;
            if (!recording || voiceCancelled || voiceSubmitted || speechRec !== rec) return;
            if (!startedOnce && !srReceivedResultInTurn) {
              if (!fallbackToDirectRecorder()) {
                safeStopRec(rec);
                speechRec = null;
                startRecognitionInstance();
              }
            }
          }, 1400);

          clearSrZombieTimer();
          const recentAudioOrSr = (Date.now() - lastAudioStopAt < 12000) || (Date.now() - lastSrStopTs < 12000) || hadActiveAudio;
          if (!isFollowUpWindow && (IS_ANDROID || recentAudioOrSr)) {
            srZombieTimer = setTimeout(() => {
              srZombieTimer = null;
              if (!recording || voiceCancelled || voiceSubmitted || speechRec !== rec) return;
              if (srReceivedResultInTurn || srGotSpeechActivity || getCombinedVoiceText().length > 0) return;
              if (srZombieRecycles === 0) {
                srZombieRecycles++;
                safeStopRec(rec);
                speechRec = null;
                srStartDelayTimer = setTimeout(() => {
                  srStartDelayTimer = null;
                  if (recording && !voiceCancelled && !voiceSubmitted && !speechRec) {
                    startRecognitionInstance();
                  }
                }, IS_ANDROID ? 220 : 140);
              } else {
                fallbackToDirectRecorder();
              }
            }, recentAudioOrSr ? 2400 : 3400);
          }
        }
      } catch (_) {
        speechRec = null;
        if (!fallbackToDirectRecorder()) {
          setRecordingUi(false);
          closeVoiceStage();
          showVoiceStatus("Could not start microphone — tap again", 3000, "error");
        }
      }
    };

    setRecordingUi(true);
    syncWakeLock();
    openVoiceStage(stageLabel, stagePlaceholder);
    flashLed("speaking", 750);
    if (opts && opts.initialRemainder) {
      processFinalVoiceChunk(opts.initialRemainder);
      if (!recording || voiceCancelled || voiceSubmitted) return;
    } else if (opts && opts.initialInterim) {
      handleLiveInterimUpdate(opts.initialInterim);
    }
    armFollowUpTimeout();
    startVisualizer(null);

    // Always-On Voice Wake idle acknowledgement: if user says ONLY "Hey Mic" with no follow-up sentence,
    // acknowledge naturally after 2.4s and stay ready for their command!
    if (voiceFromWake && !(opts && opts.initialRemainder)) {
      wakeIdleAckTimer = setTimeout(() => {
        wakeIdleAckTimer = null;
        if (!recording || voiceCancelled || voiceSubmitted) return;
        if (getCombinedVoiceText().length > 0) return;
        const wakeAcks = [
          "Yeah? I'm listening.",
          "Hey, what can I do for you?",
          "I'm here — go ahead.",
          "Listening — what do you need?",
        ];
        const ackLine = wakeAcks[Math.floor(Math.random() * wakeAcks.length)];
        voiceStageLabel.textContent = `${getAgentName().toUpperCase()} · READY`;
        if (!showTeleprompt) showVoiceSignal(ackLine, "listening", 2600);
        // On iOS Safari, NEVER stop the live gesture-backed SpeechRecognition or play a clip over it!
        if (autoSpeak && !IS_IOS) {
          const prevRec = speechRec;
          if (prevRec) { safeStopRec(prevRec); speechRec = null; }
          playVoiceBankClip("wake_idle", {
            onDone: () => {
              if (recording && !voiceCancelled && !voiceSubmitted) {
                voiceStageLabel.textContent = "LISTENING";
                startRecognitionInstance();
              }
            },
          }).then((played) => {
            if (!played && recording && !voiceCancelled && !voiceSubmitted) {
              voiceStageLabel.textContent = "LISTENING";
              startRecognitionInstance();
            }
          });
          return;
        }
      }, 2400);
    }

    if (promotedRec) {
      if (lastSrResultLen === 0 && promotedIdx > 0) lastSrResultLen = promotedIdx + 1;
      if (wakeSlotIdx >= 0) {
        lastRawSlotIdx = wakeSlotIdx;
        lastRawSlotLen = wakeConsumedChars;
      }
      attachCommandHandlers(promotedRec, promotedIdx, true);
      recordSrDiag("cmd:promoted");
      if (!IS_IOS) {
        clearSrHealthTimer();
        srHealthTimer = setTimeout(() => {
          srHealthTimer = null;
          if (!recording || voiceCancelled || voiceSubmitted || speechRec !== promotedRec) return;
          if (!srReceivedResultInTurn && getCombinedVoiceText().length === 0) {
            safeStopRec(promotedRec);
            speechRec = null;
            startRecognitionInstance();
          }
        }, 1800);
      }
      return;
    }

    // On Android Chrome, give native AudioManager / SpeechRecognizer a brief 180ms cooldown after TTS or previous SR
    // teardown so back-to-back Tap-to-Speak NEVER binds to a muted/zombie mic session!
    // On iOS Safari & desktop, start 100% synchronously inside the tap gesture.
    const needsAndroidCooldown = IS_ANDROID && (hadActiveAudio || (Date.now() - lastAudioStopAt < 1200) || (Date.now() - lastSrStopTs < 450));
    if (needsAndroidCooldown) {
      srStartDelayTimer = setTimeout(() => {
        srStartDelayTimer = null;
        if (recording && !voiceCancelled && !voiceSubmitted && !speechRec) {
          startRecognitionInstance();
        }
      }, 190);
      return;
    }

    startRecognitionInstance();
  }

  function stopVoice(cancel = false, opts = {}) {
    cancelHandsFreeResume();
    cancelPostReplyListenWindow();
    clearSignOffTimer();
    clearSrRestartTimer();
    clearWakeIdleAckTimer();
    clearSrHealthTimer();
    clearSrZombieTimer();
    clearIosInterimCmdTimer();
    clearPendingStopSafetyTimer();
    if (srStartDelayTimer) { clearTimeout(srStartDelayTimer); srStartDelayTimer = null; }
    voiceCancelled = Boolean(cancel);
    setRecordingUi(false);
    stopPreviewSpeechRec();

    if (cancel) {
      const showAbortCue = !opts.silentFollowUpEnd;
      if (showAbortCue) flashLed("cancel", 650);
      if (speechRec) {
        const liveRec = speechRec;
        speechRec = null;
        // Only demote liveRec back into Voice Wake if it has actually proven alive (never demote an untested/zombie SR on iOS!)
        if (autoWakeUp && !typingOpen && !activeAudio && (!IS_IOS || srReceivedResultInTurn || voiceFromWake)) {
          const floorIdx = lastRawSlotIdx >= 0 ? lastRawSlotIdx : Math.max(0, lastSrResultLen - 1);
          bindWakeHandlers(liveRec, floorIdx, {
            alreadyLive: true,
            consumedSlotIdx: lastRawSlotIdx,
            consumedChars: lastRawSlotLen,
          });
        } else {
          safeStopRec(liveRec);
        }
      }
      if (mediaRecorder && mediaRecorder.state !== "inactive") {
        try { mediaRecorder.stop(); } catch (_) {}
      }
      closeVoiceStage({ keepCancelFlash: showAbortCue });
      return;
    }

    // Tapping mic button or GO while recording ALWAYS acts as GO — submit immediately!
    if (voiceEditBox && !voiceEditBox.classList.contains("hidden")) {
      voiceFinalBuf = voiceEditBox.value.replace(/\s+/g, " ").trim();
      voiceInterimBuf = "";
    }
    voiceHoldMode = false;
    const captured = getCombinedVoiceText();
    if (captured) {
      lastMicSubmitAt = Date.now();
      flashLed("send", 800);
      finalizeAndSendVoice(captured);
      return;
    }

    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      mediaRecorder.stop();
    } else if (speechRec) {
      const closingRec = speechRec;
      pendingSubmitOnEnd = true;
      // Safety net for iOS WebKit where rec.stop() can hang without firing onend
      pendingStopSafetyTimer = setTimeout(() => {
        pendingStopSafetyTimer = null;
        if (!pendingSubmitOnEnd || voiceSubmitted || voiceCancelled) return;
        pendingSubmitOnEnd = false;
        if (speechRec === closingRec) {
          safeStopRec(closingRec);
          speechRec = null;
        }
        finalizeAndSendVoice(getCombinedVoiceText());
      }, 900);
      try { closingRec.stop(); } catch (_) {
        clearPendingStopSafetyTimer();
        pendingSubmitOnEnd = false;
        closeVoiceStage();
      }
    } else {
      closeVoiceStage();
    }
  }

  // --- Wire UI (Dual Orb: Tap = Listen/GO, Hold >400ms = Push-to-Talk on non-iOS) ---
  // On iOS Safari, starting SpeechRecognition inside a 400ms pointerdown setTimeout forfeits
  // transient user activation and creates a deaf mic; always start on genuine click/touchend!
  btnMic.addEventListener("pointerdown", () => {
    if (recording || IS_IOS) return;
    if (orbHoldTimer) clearTimeout(orbHoldTimer);
    orbPushToTalk = false;
    orbHoldTimer = setTimeout(() => {
      orbHoldTimer = null;
      if (!recording) {
        orbPushToTalk = true;
        dismissReplyTeleprompter();
        startVoice();
      }
    }, 400);
  });
  const handleOrbRelease = () => {
    if (orbHoldTimer) {
      clearTimeout(orbHoldTimer);
      orbHoldTimer = null;
    }
    if (orbPushToTalk && recording) {
      orbPushToTalk = false;
      orbLastPttReleaseAt = Date.now();
      stopVoice(false);
    }
  };
  btnMic.addEventListener("pointerup", handleOrbRelease);
  btnMic.addEventListener("pointercancel", handleOrbRelease);
  btnMic.onclick = () => {
    if (Date.now() - orbLastPttReleaseAt < 500) return;
    dismissReplyTeleprompter();
    startVoice();
  };

  btnCancelVoice.onclick = () => stopVoice(true);
  if (btnSendVoice) btnSendVoice.onclick = () => stopVoice(false);
  function unlockReplySpeaker() {
    const ctx = getSharedAudioCtx();
    if (!ctx) return;
    try { ctx.resume(); } catch (_) {}
    try {
      const silentBuf = ctx.createBuffer(1, 1, 22050);
      const s = ctx.createBufferSource();
      s.buffer = silentBuf;
      s.connect(ctx.destination);
      s.start(0);
    } catch (_) {}
  }

  function playCachedReplyNow() {
    if (!lastReplyBuffer) return false;
    const ctx = getSharedAudioCtx();
    if (!ctx || ctx.state !== "running") return false;
    stopWakeListener();
    stopAudioPlayback();
    const myGen = audioPlaybackGen;
    try {
      const src = ctx.createBufferSource();
      src.buffer = lastReplyBuffer;
      src.connect(ctx.destination);
      src.onended = () => {
        if (myGen !== audioPlaybackGen) return;
        activeAudio = null;
        activeAudioSource = null;
        lastAudioStopAt = Date.now();
        setSpeakingUi(false);
        setTimeout(syncWakeListener, IS_IOS ? 1050 : 500);
      };
      activeAudioSource = src;
      activeAudio = { pause: () => { try { src.stop(); } catch (_) {} }, currentTime: 0 };
      setSpeakingUi(true);
      src.start(0);
      return true;
    } catch (_) {
      activeAudio = null;
      activeAudioSource = null;
      setSpeakingUi(false);
      return false;
    }
  }

  if (btnRespeakReply) {
    btnRespeakReply.addEventListener("pointerdown", unlockReplySpeaker);
    btnRespeakReply.onclick = () => {
      if (!lastReplyText) return;
      unlockReplySpeaker();
      if (playCachedReplyNow()) return;
      speakText(lastReplyText, { preloadedAudio: lastReplyAudio });
    };
  }
  if (btnDismissReply) {
    btnDismissReply.onclick = () => {
      stopAudioPlayback();
      dismissReplyTeleprompter();
    };
  }
  if (voiceEditBox) {
    voiceEditBox.addEventListener("input", () => {
      voiceFinalBuf = voiceEditBox.value.replace(/\s+/g, " ").trim();
      btnSendVoice?.classList.toggle("hidden", !voiceFinalBuf);
      updateMicGoUi();
    });
    voiceEditBox.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        stopVoice(false);
      }
    });
  }
  btnSend.onclick = () => sendPrompt(promptInput.value, "text");
  btnNewSession.onclick = () => startNewSession("manual");
  btnBrandHome.onclick = () => {
    if (state?.history?.length) startNewSession("manual");
  };

  function openHistoryModal() {
    setMenuOpen(false);
    activeArchiveId = null;
    historySearchQuery = "";
    const hs = $("history-search");
    if (hs) hs.value = "";
    renderHistoryModal();
    $("history-modal").classList.remove("hidden");
  }
  $("btn-history").onclick = openHistoryModal;
  if ($("btn-dock-history")) $("btn-dock-history").onclick = openHistoryModal;
  if ($("history-search")) {
    $("history-search").addEventListener("input", (e) => {
      historySearchQuery = e.target.value || "";
      renderHistoryModal();
    });
  }
  $("btn-history-back").onclick = () => {
    activeArchiveId = null;
    renderHistoryModal();
  };
  $("btn-close-history").onclick = () => $("history-modal").classList.add("hidden");
  $("btn-clear-archives").onclick = async () => {
    await sendAction("clear_archives");
    activeArchiveId = null;
    renderHistoryModal();
  };

  document.querySelectorAll("#idle-segmented .seg-btn").forEach((btn) => {
    btn.onclick = () => applyIdleSetting(Number(btn.dataset.idle));
  });

  // Track user activity & auto-return to clean Home screen after idle window
  ["pointerdown", "keydown", "wheel", "touchstart"].forEach((evName) => {
    document.addEventListener(evName, touchActivity, { passive: true });
  });
  setInterval(() => {
    if (idleMinutes <= 0) return;
    if (!state || !state.history || !state.history.length) return;
    if (state.running || recording || activeAudio) return;
    if ("speechSynthesis" in window && window.speechSynthesis.speaking) return;
    if (Date.now() - lastActivityAt >= idleMinutes * 60_000) {
      startNewSession("idle");
    }
  }, 15000);

  promptInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendPrompt(promptInput.value, "text");
    }
  });
  promptInput.addEventListener("input", () => {
    promptInput.style.height = "36px";
    const nextH = Math.min(promptInput.scrollHeight, 120);
    promptInput.style.height = Math.max(36, nextH) + "px";
    promptInput.style.overflowY = promptInput.scrollHeight > 120 ? "auto" : "hidden";
    updateSendButtonState();
  });

  document.querySelectorAll(".chip").forEach((c) => {
    c.onclick = () => sendPrompt(c.dataset.prompt, "text");
  });

  function toggleAutoSpeak() {
    if (activeAudio || ("speechSynthesis" in window && window.speechSynthesis.speaking)) {
      stopAudioPlayback();
      if (autoSpeak) {
        autoSpeak = false;
        localStorage.setItem("vh_autospeak", "0");
        updateSpeakButton();
        showVoiceStatus("AI voice muted", 1500);
        return;
      }
    }
    autoSpeak = !autoSpeak;
    localStorage.setItem("vh_autospeak", autoSpeak ? "1" : "0");
    updateSpeakButton();
    showVoiceStatus(autoSpeak ? "AI voice on" : "AI voice muted", 1500);
  }
  btnSpeakToggle.onclick = toggleAutoSpeak;
  if (btnDockMute) btnDockMute.onclick = toggleAutoSpeak;

  if (btnHandsFreeToggle) {
    btnHandsFreeToggle.onclick = () => {
      handsFree = !handsFree;
      localStorage.setItem("vh_handsfree", handsFree ? "1" : "0");
      if (!handsFree) {
        cancelHandsFreeResume();
        clearSilenceAutoTimer();
      }
      updateHandsFreeButton();
      showVoiceStatus(handsFree ? "Auto-Send on Silence enabled" : "Auto-Send on Silence off", 1800);
    };
  }

  if (btnAutoCorrectToggle) {
    btnAutoCorrectToggle.onclick = () => {
      autoCorrect = !autoCorrect;
      localStorage.setItem("vh_autocorrect", autoCorrect ? "1" : "0");
      if (!autoCorrect) clearLiveRefineTimer();
      updateAutoCorrectButton();
      showVoiceStatus(autoCorrect ? "Quick & Deep Correct on" : "Quick & Deep Correct off", 1800);
    };
  }

  function toggleAutoWakeUp() {
    autoWakeUp = !autoWakeUp;
    localStorage.setItem("vh_autowake", autoWakeUp ? "1" : "0");
    updateWakeButton();
    if (autoWakeUp) {
      syncWakeListener();
      flashLed("wake", 900);
    } else {
      stopWakeListener();
      showVoiceStatus("Voice Wake off", 1500);
    }
  }
  if (btnWakeToggle) btnWakeToggle.onclick = toggleAutoWakeUp;
  if (btnDockWake) btnDockWake.onclick = toggleAutoWakeUp;

  $("btn-screen").onclick = () => toggleLiveScreenPeek();
  if (btnDockScreen) btnDockScreen.onclick = () => toggleLiveScreenPeek();
  $("btn-refresh-screen").onclick = () => fetchLiveScreenPeek({ refreshModal: true });
  $("btn-close-screen").onclick = () => {
    $("screen-modal").classList.add("hidden");
    if (lastScreenPngB64) renderScreenPeek(lastScreenPngB64, lastScreenCaption, lastScreenMime);
  };
  $("btn-close-screen-peek")?.addEventListener("click", hideScreenPeek);
  $("btn-open-screen-peek")?.addEventListener("click", openScreenPeekLightbox);
  $("btn-download-screen").onclick = () => {
    if (!lastScreenPngB64) return;
    const ext = lastScreenMime.includes("jpeg") ? "jpg" : "png";
    const a = document.createElement("a");
    a.href = `data:${lastScreenMime};base64,${lastScreenPngB64}`;
    a.download = `voiceharness-screen-${Date.now()}.${ext}`;
    a.click();
  };

  btnApprove.onclick = () => sendAction("approve");
  btnDeny.onclick = () => sendAction("deny");
  btnStop.onclick = () => performPolishedInterrupt();
  if ($("btn-stop-run")) $("btn-stop-run").onclick = () => performPolishedInterrupt();

  function openSettingsModal(focusWorkspace = false) {
    setMenuOpen(false);
    applyProfileUi();
    syncVoiceSettingsUi();
    $("settings-modal").classList.remove("hidden");
    stopWakeListener();
    if (focusWorkspace) setTimeout(() => $("workspace-input")?.focus(), 60);
  }
  $("btn-settings").onclick = () => openSettingsModal(false);

  let folderBrowsePath = "";
  async function loadFolderBrowser(targetPath = "") {
    const listEl = $("folder-list");
    const rootsEl = $("folder-roots");
    const pathInp = $("folder-path-input");
    if (!listEl) return;
    listEl.innerHTML = '<div class="folder-empty">Loading PC folders…</div>';
    try {
      let data;
      if (mode === "relay") {
        data = await wsRpc({ type: "list_dirs", path: targetPath || "" }, 12000);
      } else {
        const res = await api("/api/list-dirs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: targetPath || "" }),
        });
        data = await res.json();
      }
      if (!data || !data.ok) {
        listEl.innerHTML = `<div class="folder-empty">${escapeHtml(data?.error || "Could not list folders — enter path above or update Desktop Host.")}</div>`;
        return;
      }
      folderBrowsePath = data.path || targetPath || state?.workspace || "";
      if (pathInp) pathInp.value = folderBrowsePath;
      if (rootsEl) {
        rootsEl.innerHTML = "";
        const quickItems = [...(data.roots || [])];
        (data.recent || []).forEach((rp) => {
          const base = String(rp).replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || rp;
          if (!quickItems.some((x) => x.path === rp)) quickItems.push({ label: `★ ${base}`, path: rp });
        });
        quickItems.forEach((rt) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "folder-root-chip";
          b.textContent = rt.label;
          b.onclick = () => loadFolderBrowser(rt.path);
          rootsEl.appendChild(b);
        });
      }
      listEl.innerHTML = "";
      const folderSvg = '<svg viewBox="0 0 24 24" fill="#d97706" stroke="#92400e" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
      if (data.parent) {
        const up = document.createElement("button");
        up.type = "button";
        up.className = "folder-row";
        up.innerHTML = `${folderSvg}<span class="folder-row-name">.. (Parent folder)</span>`;
        up.onclick = () => loadFolderBrowser(data.parent);
        listEl.appendChild(up);
      }
      const dirs = data.dirs || [];
      if (!dirs.length) {
        const emp = document.createElement("div");
        emp.className = "folder-empty";
        emp.textContent = "No subfolders here — tap Use This Folder below.";
        listEl.appendChild(emp);
      } else {
        dirs.forEach((d) => {
          const row = document.createElement("button");
          row.type = "button";
          row.className = "folder-row";
          row.innerHTML = `${folderSvg}<span class="folder-row-name">${escapeHtml(d.name)}</span>`;
          row.onclick = () => loadFolderBrowser(d.path);
          listEl.appendChild(row);
        });
      }
    } catch (e) {
      listEl.innerHTML = `<div class="folder-empty">${escapeHtml(e?.message || "PC offline or older host — type folder path above.")}</div>`;
    }
  }
  function openFolderModal() {
    setMenuOpen(false);
    stopWakeListener();
    folderBrowsePath = state?.workspace || "";
    const pathInp = $("folder-path-input");
    if (pathInp) pathInp.value = folderBrowsePath;
    $("folder-modal")?.classList.remove("hidden");
    loadFolderBrowser(folderBrowsePath);
  }
  async function applyFolderSelection() {
    const chosen = ($("folder-path-input")?.value || folderBrowsePath || "").trim();
    if (!chosen) return;
    if (mode === "relay") {
      await relaySend({ type: "select", workspace: chosen });
    } else {
      await api("/api/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspace: chosen }),
      });
    }
    $("folder-modal")?.classList.add("hidden");
    syncWakeListener();
    const base = chosen.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || chosen;
    showVoiceStatus(`Workspace: ${base}`, 1800);
  }
  if ($("btn-workspace-quick")) $("btn-workspace-quick").onclick = openFolderModal;
  if ($("btn-close-folder")) $("btn-close-folder").onclick = () => { $("folder-modal")?.classList.add("hidden"); syncWakeListener(); };
  if ($("btn-folder-go")) $("btn-folder-go").onclick = () => loadFolderBrowser($("folder-path-input")?.value || "");
  if ($("btn-folder-use")) $("btn-folder-use").onclick = applyFolderSelection;
  if ($("folder-path-input")) $("folder-path-input").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); loadFolderBrowser(e.target.value); } });

  function resetAccountOtpUi() {
    $("acct-otp-wrap")?.classList.add("hidden");
    const otpInp = $("acct-otp-input");
    if (otpInp) otpInp.value = "";
    const emailInp = $("acct-email-input");
    if (emailInp) emailInp.disabled = false;
    const subBtn = $("btn-acct-submit");
    if (subBtn) { subBtn.disabled = false; subBtn.textContent = "Send 6-Digit Sign-In Code"; }
    const errEl = $("acct-err");
    if (errEl) errEl.textContent = "";
  }
  function openAccountModal() {
    setMenuOpen(false);
    $("settings-modal")?.classList.add("hidden");
    stopWakeListener();
    resetAccountOtpUi();
    const curEmail = String(state?.account_email || "").trim();
    const banner = $("account-signedin-banner");
    const disp = $("account-email-display");
    if (banner && disp) {
      banner.classList.toggle("hidden", !curEmail);
      disp.textContent = curEmail;
    }
    const emailInp = $("acct-email-input");
    if (emailInp && curEmail && !emailInp.value) emailInp.value = curEmail;
    $("account-modal")?.classList.remove("hidden");
  }
  async function submitAccountSignup(forceResend = false) {
    const email = ($("acct-email-input")?.value || "").trim().toLowerCase();
    const awaitingOtp = !forceResend && !$("acct-otp-wrap")?.classList.contains("hidden");
    const otp = awaitingOtp ? ($("acct-otp-input")?.value || "").replace(/\D/g, "") : "";
    const errEl = $("acct-err");
    if (errEl) errEl.textContent = "";
    if (!email || !email.includes("@")) {
      if (errEl) errEl.textContent = "Enter a valid email address.";
      return;
    }
    if (awaitingOtp && otp.length !== 6) {
      if (errEl) errEl.textContent = "Enter the 6-digit code sent to your email.";
      return;
    }
    if (mode !== "relay" || !ws || ws.readyState !== WebSocket.OPEN || !relayHostOnline) {
      if (errEl) errEl.textContent = "Connect to your PC first (or sign up inside Voice Harness Desktop App).";
      return;
    }
    const btn = $("btn-acct-submit");
    if (btn) { btn.disabled = true; btn.textContent = awaitingOtp ? "Verifying Code…" : "Sending Code…"; }
    try {
      const res = await wsRpc({ type: "managed_signup", email, otp }, 18000);
      if (btn) btn.disabled = false;
      if (res && res.ok && res.otp_required) {
        if ($("acct-email-input")) $("acct-email-input").disabled = true;
        $("acct-otp-wrap")?.classList.remove("hidden");
        if (btn) btn.textContent = "Verify & Activate 10 Prompts/Day";
        showVoiceStatus(res.message || "6-digit code sent — check email", 3200);
        setTimeout(() => $("acct-otp-input")?.focus(), 40);
        return;
      }
      if (!res || !res.ok) {
        if (btn) btn.textContent = awaitingOtp ? "Verify & Activate 10 Prompts/Day" : "Send 6-Digit Sign-In Code";
        if (errEl) errEl.textContent = res?.error || "Sign-in failed — make sure your Desktop App is up to date (v1.1.7+).";
        return;
      }
      resetAccountOtpUi();
      $("account-modal")?.classList.add("hidden");
      showVoiceStatus(`Signed in! ${res.quota?.remaining ?? 10} prompts ready today`, 3200);
      syncWakeListener();
    } catch (e) {
      if (btn) { btn.disabled = false; btn.textContent = awaitingOtp ? "Verify & Activate 10 Prompts/Day" : "Send 6-Digit Sign-In Code"; }
      if (errEl) errEl.textContent = e?.message || "Could not reach PC host — update Desktop App or sign up on your PC.";
    }
  }
  if ($("btn-open-account")) $("btn-open-account").onclick = openAccountModal;
  if ($("btn-close-account")) $("btn-close-account").onclick = () => { $("account-modal")?.classList.add("hidden"); syncWakeListener(); };
  if ($("btn-acct-submit")) $("btn-acct-submit").onclick = () => submitAccountSignup(false);
  if ($("btn-acct-resend")) $("btn-acct-resend").onclick = () => submitAccountSignup(true);
  if ($("btn-acct-back")) $("btn-acct-back").onclick = resetAccountOtpUi;

  $("btn-close-settings").onclick = () => {
    $("settings-modal").classList.add("hidden");
    syncWakeListener();
  };

  async function setWebVoicePrefs(nextGender, nextTone, nextLang = voiceLang) {
    voiceGender = nextGender === "male" ? "male" : "female";
    voiceTone = nextTone === "upbeat" ? "upbeat" : "calm";
    const cleanedLang = String(nextLang || voiceLang || "en-US").trim() || "en-US";
    if (cleanedLang !== voiceLang) srForceEn = false;
    voiceLang = cleanedLang;
    localStorage.setItem("vh_voice_gender", voiceGender);
    localStorage.setItem("vh_voice_tone", voiceTone);
    localStorage.setItem("vh_voice_lang", voiceLang);
    syncVoiceSettingsUi();
    if (mode === "relay") {
      relaySend({ type: "update_profile", tts_gender: voiceGender, tts_tone: voiceTone, voice_lang: voiceLang }).catch(() => {});
    } else {
      api("/api/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tts_gender: voiceGender, tts_tone: voiceTone, voice_lang: voiceLang }),
      }).catch(() => {});
    }
    // Warm up the cached Gemini HD voice bank for the newly selected voice/tone!
    ensureGeminiVoiceBank(false);
    const langSel = $("voice-lang-select");
    const langLabel = langSel?.selectedOptions?.[0]?.textContent || voiceLang;
    showVoiceStatus(`Voice: ${voiceGender === "male" ? "Male" : "Female"} · ${voiceTone === "upbeat" ? "Upbeat" : "Calm"} · ${langLabel}`, 1800);
  }
  if ($("btn-voice-female")) $("btn-voice-female").onclick = () => setWebVoicePrefs("female", voiceTone, voiceLang);
  if ($("btn-voice-male")) $("btn-voice-male").onclick = () => setWebVoicePrefs("male", voiceTone, voiceLang);
  if ($("btn-tone-calm")) $("btn-tone-calm").onclick = () => setWebVoicePrefs(voiceGender, "calm", voiceLang);
  if ($("btn-tone-upbeat")) $("btn-tone-upbeat").onclick = () => setWebVoicePrefs(voiceGender, "upbeat", voiceLang);
  if ($("voice-lang-select")) $("voice-lang-select").onchange = (e) => setWebVoicePrefs(voiceGender, voiceTone, e.target.value);
  if ($("btn-teleprompt-clean")) {
    $("btn-teleprompt-clean").onclick = () => {
      showTeleprompt = false;
      localStorage.setItem("vh_teleprompt", "clean");
      syncVoiceSettingsUi();
      if (state && Array.isArray(state.history)) state.history.forEach(renderTurnCard);
      showVoiceStatus("Teleprompt Off — signals & pretexts active", 1800);
    };
  }
  if ($("btn-teleprompt-live")) {
    $("btn-teleprompt-live").onclick = () => {
      showTeleprompt = true;
      localStorage.setItem("vh_teleprompt", "live");
      syncVoiceSettingsUi();
      if (state && Array.isArray(state.history)) state.history.forEach(renderTurnCard);
      showVoiceStatus("Teleprompt On — delayed Deep Correct text", 1800);
    };
  }
  if ($("btn-preview-voice")) {
    $("btn-preview-voice").onclick = async () => {
      const btn = $("btn-preview-voice");
      btn.disabled = true;
      btn.textContent = "Playing…";
      const sample = voiceTone === "upbeat"
        ? "Hey! I'm Mic, connected to your PC and ready to roll!"
        : "Hello. I'm Mic, connected to your PC and ready whenever you are.";
      await ensureAudioCtxRunning();
      await speakText(sample, { gender: voiceGender, tone: voiceTone });
      btn.disabled = false;
      btn.textContent = "Preview";
    };
  }
  syncVoiceSettingsUi();

  $("btn-theme-dark").onclick = () => applyTheme("dark");
  $("btn-theme-light").onclick = () => applyTheme("light");

  async function saveWorkspace() {
    const w = $("workspace-input").value;
    const nextUser = ($("user-name-input")?.value || "").trim().slice(0, 40);
    const nextAgent = (($("agent-name-input")?.value || "").trim().slice(0, 40)) || "Mic";
    const nextWake = ($("wake-words-input")?.value || "").trim().slice(0, 240);
    userProfile = { agent_name: nextAgent, user_name: nextUser, wake_words: nextWake };
    localStorage.setItem("vh_agent_name", nextAgent);
    localStorage.setItem("vh_user_name", nextUser);
    localStorage.setItem("vh_wake_words", nextWake);
    applyProfileUi();

    if (mode === "relay") {
      await relaySend({
        type: "update_profile",
        agent_name: nextAgent,
        user_name: nextUser,
        wake_words: nextWake,
        tts_gender: voiceGender,
        tts_tone: voiceTone,
      });
      if (w && w.trim()) await relaySend({ type: "select", workspace: w });
      $("settings-modal").classList.add("hidden");
      syncWakeListener();
      showVoiceStatus("Settings saved", 1600);
      return;
    }
    await api("/api/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent_name: nextAgent, user_name: nextUser, wake_words: nextWake }),
    }).catch(() => {});
    const res = await api("/api/select", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: w }),
    });
    const data = await res.json();
    if (data.ok) {
      $("settings-modal").classList.add("hidden");
      syncWakeListener();
      showVoiceStatus("Settings saved", 1600);
    } else showVoiceStatus(data.error, 3500, "error");
  }
  $("btn-save-workspace").onclick = saveWorkspace;
  $("workspace-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveWorkspace();
    }
  });

  $("btn-clear-history").onclick = async () => {
    await sendAction("clear");
    $("settings-modal").classList.add("hidden");
  };
  $("btn-rescan").onclick = async () => {
    if (mode === "relay") {
      await relaySend({ type: "rescan" });
      showVoiceStatus("Refreshing host…", 2000);
      return;
    }
    try {
      const res = await api("/api/rescan", { method: "POST" });
      const data = await res.json();
      if (data.ok && data.state) {
        renderState(data.state);
        showVoiceStatus("Host refreshed", 1800);
      }
    } catch (e) {
      showVoiceStatus(e.message, 3000, "error");
    }
  };

  $("btn-diff").onclick = async () => {
    setMenuOpen(false);
    $("diff-modal").classList.remove("hidden");
    $("diff-body").textContent = "Loading…";
    lastDiffRawText = "";
    try {
      let data;
      if (mode === "relay") data = await wsRpc({ type: "git_diff" }, 10000);
      else data = await (await api("/api/git-diff")).json();
      lastDiffRawText = data.text || "No output.";
      $("diff-body").innerHTML = renderColorizedDiff(lastDiffRawText);
    } catch (e) {
      lastDiffRawText = e.message;
      $("diff-body").textContent = e.message;
    }
  };
  $("btn-copy-diff").onclick = () => copyToClipboard(lastDiffRawText, $("btn-copy-diff"));
  $("btn-close-diff").onclick = () => $("diff-modal").classList.add("hidden");

  function submitToken() {
    token = $("token-input").value.trim();
    localStorage.setItem("vh_token", token);
    $("auth-modal").classList.add("hidden");
    bootstrap();
  }
  $("btn-save-token").onclick = submitToken;
  $("token-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submitToken();
    }
  });

  $("device-id-input").addEventListener("input", (e) => {
    e.target.value = formatDeviceId(e.target.value);
    lookupDevicePresence(e.target.value);
  });
  $("device-pin-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      connectRelayDevice($("device-id-input").value, $("device-pin-input").value);
    }
  });
  $("btn-toggle-pin").onclick = () => {
    const inp = $("device-pin-input");
    const isPw = inp.type === "password";
    inp.type = isPw ? "text" : "password";
    $("btn-toggle-pin").title = isPw ? "Hide PIN" : "Show PIN";
  };
  // --- Camera QR Scanner inside Connect Modal ---
  function stopQrCamera() {
    if (qrScanRaf) { cancelAnimationFrame(qrScanRaf); qrScanRaf = null; }
    if (qrCamStream) {
      try { qrCamStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      qrCamStream = null;
    }
    const vid = $("qr-cam-video");
    if (vid) vid.srcObject = null;
    $("qr-cam-wrap")?.classList.add("hidden");
  }

  function tryApplyScannedQr(rawText) {
    const s = String(rawText || "").trim();
    if (!s) return false;
    try {
      const hashIdx = s.indexOf("#connect?");
      const qs = hashIdx >= 0 ? s.slice(hashIdx + "#connect?".length) : (s.includes("id=") ? s.slice(s.indexOf("id=")) : "");
      if (!qs) return false;
      const p = new URLSearchParams(qs);
      const qid = formatDeviceId(p.get("id") || "");
      const qpin = (p.get("pin") || "").trim();
      if (qid.length === 11 && qpin) {
        stopQrCamera();
        $("device-id-input").value = qid;
        $("device-pin-input").value = qpin;
        connectRelayDevice(qid, qpin);
        return true;
      }
    } catch (_) {}
    return false;
  }

  async function startQrCamera() {
    const wrap = $("qr-cam-wrap");
    const vid = $("qr-cam-video");
    const st = $("qr-cam-status");
    if (!wrap || !vid) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      showVoiceStatus("Camera not available — use your phone's Camera app on the PC QR", 3500, "error");
      return;
    }
    stopQrCamera();
    wrap.classList.remove("hidden");
    if (st) st.textContent = "Starting camera…";
    try {
      qrCamStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
      vid.srcObject = qrCamStream;
      await vid.play();
      if ("BarcodeDetector" in window) {
        const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
        if (st) st.textContent = "Point camera at PC QR code…";
        const scanTick = async () => {
          if (!qrCamStream) return;
          try {
            const codes = await detector.detect(vid);
            for (const c of codes) {
              if (tryApplyScannedQr(c.rawValue)) return;
            }
          } catch (_) {}
          qrScanRaf = requestAnimationFrame(scanTick);
        };
        qrScanRaf = requestAnimationFrame(scanTick);
      } else {
        if (st) st.textContent = "Tip: iOS Safari blocks in-page QR decode — point your iPhone Camera app at the PC QR to auto-pair!";
      }
    } catch (_) {
      stopQrCamera();
      showVoiceStatus("Camera permission denied — point your phone Camera app at the PC QR", 3500, "error");
    }
  }

  $("btn-scan-qr-cam") && ($("btn-scan-qr-cam").onclick = startQrCamera);
  $("btn-stop-qr-cam") && ($("btn-stop-qr-cam").onclick = stopQrCamera);
  $("btn-toggle-manual-pair") && ($("btn-toggle-manual-pair").onclick = () => {
    const panel = $("manual-pair-panel");
    const chev = $("manual-pair-chevron");
    if (!panel) return;
    const isHidden = panel.classList.toggle("hidden");
    if (chev) chev.textContent = isHidden ? "▾" : "▴";
  });
  $("btn-toggle-setup-guide") && ($("btn-toggle-setup-guide").onclick = () => {
    $("setup-guide-panel")?.classList.toggle("hidden");
  });

  $("btn-relay-connect").onclick = () => {
    stopQrCamera();
    connectRelayDevice($("device-id-input").value, $("device-pin-input").value);
  };
  $("btn-close-relay").onclick = () => {
    stopQrCamera();
    $("relay-modal").classList.add("hidden");
  };
  btnDevices.onclick = () => {
    setMenuOpen(false);
    renderSavedDevices();
    $("relay-modal").classList.remove("hidden");
    lookupDevicePresence($("device-id-input").value);
  };

  ["settings-modal", "screen-modal", "diff-modal", "history-modal"].forEach((id) => {
    const modal = $(id);
    if (modal) {
      modal.addEventListener("click", (e) => {
        if (e.target === modal) modal.classList.add("hidden");
      });
    }
  });
  $("relay-modal").addEventListener("click", (e) => {
    if (e.target === $("relay-modal") && !$("btn-close-relay").classList.contains("hidden")) {
      $("relay-modal").classList.add("hidden");
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (recording) {
      stopVoice(true);
      return;
    }
    if (replyModeActive) {
      dismissReplyTeleprompter();
      return;
    }
    if (typingOpen && !promptInput.value.trim()) {
      setTypingOpen(false);
    }
    setMenuOpen(false);
    ["settings-modal", "screen-modal", "diff-modal", "history-modal"].forEach((id) => $(id)?.classList.add("hidden"));
    if (!$("btn-close-relay").classList.contains("hidden")) {
      $("relay-modal").classList.add("hidden");
    }
  });

  // Instant mobile wake-from-sleep verification & reconnect (catches half-open zombie sockets!)
  let wakeVerifyInFlight = false;
  async function ensureRelayConnected() {
    syncWakeLock();
    if (mode !== "relay" || !currentDevice || wakeVerifyInFlight) return;
    wsReconnectAttempts = 0;
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      connectRelayDevice(currentDevice.device_id, currentDevice.pin, true);
      return;
    }
    if (ws.readyState === WebSocket.OPEN && (Date.now() - lastWsRxAt > 18000 || !relayHostOnline)) {
      wakeVerifyInFlight = true;
      try {
        const alive = await probeWsPong(1900);
        if (!alive && currentDevice) {
          connectRelayDevice(currentDevice.device_id, currentDevice.pin, true);
        }
      } finally {
        wakeVerifyInFlight = false;
      }
    }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") ensureRelayConnected();
    else syncWakeLock();
  });
  window.addEventListener("pageshow", ensureRelayConnected);
  window.addEventListener("focus", ensureRelayConnected);
  window.addEventListener("online", ensureRelayConnected);

  async function bootstrap() {
    // Rehydrate any unsent/failed prompts saved before a refresh so the user can tap Retry immediately
    const savedFailed = loadPersistedFailedTurns();
    if (savedFailed.length) {
      if (!state) state = { history: [], archives: [], harnesses: [], running: false };
      savedFailed.forEach((r) => {
        if (!state.history.some((x) => x.turn_id === r.turn_id)) state.history.push(r);
      });
      if (state.history.length) {
        emptyState?.classList.add("hidden");
        state.history.forEach(renderTurnCard);
        updateSessionChrome();
      }
    }
    if (location.hash === "#speak") {
      autoSpeakOnConnect = true;
      history.replaceState(null, "", location.pathname + location.search);
    }
    try {
      const mRes = await fetch("/api/mode");
      const mData = await mRes.json();
      mode = mData.mode || "direct";
    } catch {
      mode = "direct";
    }

    if (mode === "relay") {
      btnDevices.classList.remove("hidden");
      await renderSavedDevices();
      // Support all QR code deep-link formats: /#connect?id=...&pin=..., /#id=...&pin=..., or ?id=...&pin=...
      const rawHash = String(location.hash || "");
      const rawSearch = String(location.search || "");
      let qrQuery = "";
      if (rawHash.startsWith("#connect?")) qrQuery = rawHash.slice("#connect?".length);
      else if (rawHash.startsWith("#") && /(?:^|&)id=/.test(rawHash.slice(1))) qrQuery = rawHash.slice(1);
      else if (rawSearch.startsWith("?") && /(?:^|&)id=/.test(rawSearch.slice(1))) qrQuery = rawSearch.slice(1);
      if (qrQuery) {
        try {
          const params = new URLSearchParams(qrQuery);
          const qrId = formatDeviceId(params.get("id") || "");
          const qrPin = (params.get("pin") || "").trim();
          history.replaceState(null, "", location.pathname);
          if (qrId.length === 11 && qrPin) {
            $("device-id-input").value = qrId;
            $("device-pin-input").value = qrPin;
            connectRelayDevice(qrId, qrPin);
            return;
          }
        } catch (_) {}
      }
      try {
        const last = JSON.parse(localStorage.getItem("vh_last_pc") || "null");
        if (last && last.device_id && last.pin) {
          $("device-id-input").value = last.device_id;
          $("device-pin-input").value = last.pin;
          connectRelayDevice(last.device_id, last.pin);
          return;
        }
      } catch (_) {}
      $("relay-modal").classList.remove("hidden");
      return;
    }

    try {
      const res = await api("/api/state");
      const st = await res.json();
      renderState(st);
      connectDirectWs();
      if (autoSpeakOnConnect) {
        autoSpeakOnConnect = false;
        setTimeout(() => { if (!recording) startVoice(); }, 250);
      }
    } catch (_) {}
  }

  bootstrap();
})();
