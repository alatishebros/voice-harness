import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
  Image,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import * as SplashScreen from "expo-splash-screen";
import {
  AudioQuality,
  IOSOutputFormat,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
} from "expo-audio";
import {
  ExpoSpeechRecognitionModule,
  useSpeechRecognitionEvent,
} from "expo-speech-recognition";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";

import {
  playBase64Audio,
  readAudioUriAsBase64,
  speakNativeFallback,
  stopAllSpeech,
} from "./src/audio/voiceAudio";
import { ConnectModal } from "./src/components/ConnectModal";
import { ControlsDrawer } from "./src/components/ControlsDrawer";
import {
  HistoryModal,
  InspectorModal,
  SettingsModal,
  WorkspaceQuickModal,
} from "./src/components/Overlays";
import { QrScannerModal } from "./src/components/QrScannerModal";
import { TurnCard } from "./src/components/TurnCard";
import { VoiceOrb, VoiceStageMode } from "./src/components/VoiceOrb";
import { VoiceRelayClient } from "./src/net/relayClient";
import {
  DEFAULT_SETTINGS,
  loadLastDeviceId,
  loadSavedDevices,
  loadSettings,
  removeSavedDevice,
  saveSettings,
  upsertSavedDevice,
} from "./src/storage/vault";
import { COLORS, RADIUS } from "./src/theme";
import {
  AppSettings,
  DEFAULT_RELAY_HTTP,
  HostState,
  ParsedQrPairing,
  RelayConnectionState,
  SavedDevice,
  SessionArchive,
  TurnRecord,
} from "./src/types";
import { haptics } from "./src/utils/haptics";
import { normalizeRelayHttp, parsePairingQr } from "./src/utils/qr";
import {
  ABORT_CMD_RE,
  applyPostTranscriptBuzzwords,
  CONTINUE_CMD_RE,
  dedupRepeatedPhrases,
  deleteLastNWords,
  getWakeMatchers,
  isUserThinking,
  matchWakePhraseFromAlternatives,
  mergeTranscriptSegments,
  parseLiveBuzzFromAlternatives,
  quickLocalCorrect,
  stripThinkingFillers,
} from "./src/voice/voiceLogic";
import { VhNative } from "./modules/vh-native";

SplashScreen.preventAutoHideAsync().catch(() => {});

// Compact mono 16kHz speech fallback preset (8x smaller than HIGH_QUALITY for fast upload if native SR unavailable)
const COMPACT_FALLBACK_RECORDING = {
  extension: ".m4a",
  sampleRate: 16000,
  numberOfChannels: 1,
  bitRate: 32000,
  isMeteringEnabled: true,
  android: {
    outputFormat: "mpeg4" as const,
    audioEncoder: "aac" as const,
  },
  ios: {
    outputFormat: IOSOutputFormat.MPEG4AAC,
    audioQuality: AudioQuality.MEDIUM,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  web: {
    mimeType: "audio/webm",
    bitsPerSecond: 32000,
  },
};

// OpSec-clean rotating Home suggestions (non-clickable, matching Web v42)
const HOME_SUGGESTIONS = [
  "Take a screenshot of my PC",
  "Check my git status",
  "Summarize what's on my screen",
  "Open Chrome and check my tabs",
  "Open Notepad and take a quick note",
  "What's open on my desktop right now?",
  "Run the test suite in my workspace",
  "Check what changed in my last commit",
  "Close unused browser windows on my PC",
];

function isNativeSrSupported(): boolean {
  try {
    return Boolean(
      ExpoSpeechRecognitionModule &&
        typeof ExpoSpeechRecognitionModule.isRecognitionAvailable === "function" &&
        ExpoSpeechRecognitionModule.isRecognitionAvailable()
    );
  } catch {
    return false;
  }
}

type SrMode = "idle" | "wake" | "command";

function VoiceHarnessScreen() {
  const { width: winWidth } = useWindowDimensions();
  const isTablet = winWidth >= 700;
  const isCompact = winWidth < 360;

  const [connState, setConnState] = useState<RelayConnectionState>("disconnected");
  const [hostState, setHostState] = useState<HostState | null>(null);
  const [savedDevices, setSavedDevices] = useState<SavedDevice[]>([]);
  const [activeDevice, setActiveDevice] = useState<SavedDevice | null>(null);
  const [encrypted, setEncrypted] = useState(false);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [bootLoaded, setBootLoaded] = useState(false);

  // Modals & drawers
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [inspector, setInspector] = useState<{
    visible: boolean;
    title: string;
    imageB64?: string;
    imageMime?: string;
    textContent?: string;
    kind?: "screen" | "diff";
  }>({ visible: false, title: "" });

  // Unified Bottom Stage (exact Web v42 flow: hidden -> listening -> hold -> processing -> cancel -> reply)
  const [stageMode, setStageMode] = useState<VoiceStageMode>("hidden");
  const [stageLabel, setStageLabel] = useState("");
  const [stageMessage, setStageMessage] = useState("");
  const [stageHint, setStageHint] = useState("");
  const [hasSpeech, setHasSpeech] = useState(false);
  const [srRecording, setSrRecording] = useState(false);
  const [srMicLevel, setSrMicLevel] = useState(0);
  const [wakeArmed, setWakeArmed] = useState(false);
  const [offlineSpeechReady, setOfflineSpeechReady] = useState(false);

  // Typing & utility states
  const [typingOpen, setTypingOpen] = useState(false);
  const [promptText, setPromptText] = useState("");
  const [suggestionIdx, setSuggestionIdx] = useState(0);
  const [statusToast, setStatusToast] = useState("");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [approvalExcerpt, setApprovalExcerpt] = useState("");
  const [liveHomeFrame, setLiveHomeFrame] = useState<{
    b64: string;
    mime: string;
    title: string;
  } | null>(null);
  const [appActive, setAppActive] = useState(true);
  const liveHomeBusyRef = useRef(false);

  // Refs for real-time voice & socket state (no stale closures)
  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const clientRef = useRef<VoiceRelayClient | null>(null);
  const activeDeviceRef = useRef<SavedDevice | null>(null);
  const settingsRef = useRef<AppSettings>(DEFAULT_SETTINGS);
  const connStateRef = useRef<RelayConnectionState>("disconnected");
  const busyRef = useRef(false);
  const lastActivityRef = useRef<number>(Date.now());
  const [isSpeaking, setIsSpeaking] = useState(false);
  const speakingRef = useRef(false);
  const setSpeakingState = useCallback((val: boolean) => {
    speakingRef.current = val;
    setIsSpeaking(val);
  }, []);
  const modalBlockingWakeRef = useRef(false);

  // Speech recognition state machine refs
  const srModeRef = useRef<SrMode>("idle");
  const srRunningRef = useRef(false);
  const finalBufRef = useRef("");
  const interimBufRef = useRef("");
  const holdModeRef = useRef(false);
  const voiceSentRef = useRef(false);
  const signOffLockedRef = useRef(false);
  const voiceCancelledRef = useRef(false);
  const usingFallbackAudioRef = useRef(false);
  const followUpWindowRef = useRef(false);
  const startTsRef = useRef(0);
  const androidOfflineReadyRef = useRef(false);
  const pendingSummonActionRef = useRef<{ mode: "listen" | "prompt"; prompt?: string } | null>(null);

  // Timers
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const signOffTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const followUpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wakeRestartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Turn tracking & iOS/mobile state reconciliation
  const activeTurnIdRef = useRef<string | null>(null);
  const cancelledTurnIdsRef = useRef<Set<string>>(new Set());
  const deliveredTurnIdsRef = useRef<Set<string>>(new Set());
  const deliveredSummaryRef = useRef<Map<string, string>>(new Map());
  const inFlightRef = useRef<{
    clientReqId: string;
    prompt: string;
    sentAt: number;
    turnId: string | null;
  } | null>(null);
  const inFlightPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastReplyAudioRef = useRef<{ text: string; b64?: string; mime?: string } | null>(null);
  const spokenTurnIdsRef = useRef<Set<string>>(new Set());
  const speakReplyRef = useRef<
    ((
      text: string,
      allowFollowUp?: boolean,
      preloaded?: { b64?: string; mime?: string },
      onAudioStart?: () => void
    ) => Promise<void>) | null
  >(null);
  const afterSpeechDoneRef = useRef<((allowFollowUp: boolean) => void) | null>(null);
  const syncHostProfileRef = useRef<((st: HostState) => void) | null>(null);

  // Compact expo-audio fallback recorder
  const recorder = useAudioRecorder(COMPACT_FALLBACK_RECORDING);
  const recorderState = useAudioRecorderState(recorder, 100);
  const fallbackRecording = recorderState.isRecording;

  const isListening = srRecording || fallbackRecording;
  const micLevel = srRecording
    ? srMicLevel
    : fallbackRecording
    ? Math.max(0.08, Math.min(1, ((recorderState.metering ?? -45) + 55) / 50))
    : 0;

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    activeDeviceRef.current = activeDevice;
  }, [activeDevice]);

  useEffect(() => {
    connStateRef.current = connState;
  }, [connState]);

  useEffect(() => {
    busyRef.current = connState === "busy" || Boolean(hostState?.running);
  }, [connState, hostState?.running]);

  useEffect(() => {
    modalBlockingWakeRef.current =
      typingOpen || scannerOpen || connectOpen || controlsOpen || settingsOpen || historyOpen;
  }, [typingOpen, scannerOpen, connectOpen, controlsOpen, settingsOpen, historyOpen]);

  const flashToast = useCallback((msg: string, ms = 2800) => {
    setStatusToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    if (ms > 0) {
      toastTimerRef.current = setTimeout(() => setStatusToast(""), ms);
    }
  }, []);

  const clearVoiceTimers = useCallback(() => {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (signOffTimerRef.current) {
      clearTimeout(signOffTimerRef.current);
      signOffTimerRef.current = null;
    }
    if (followUpTimerRef.current) {
      clearTimeout(followUpTimerRef.current);
      followUpTimerRef.current = null;
    }
  }, []);

  const stopWakeTimer = useCallback(() => {
    if (wakeRestartTimerRef.current) {
      clearTimeout(wakeRestartTimerRef.current);
      wakeRestartTimerRef.current = null;
    }
  }, []);

  const scrollToEndSoon = useCallback(() => {
    setTimeout(() => {
      scrollRef.current?.scrollToEnd({ animated: true });
    }, 80);
  }, []);

  // Smooth 1-second timer while actively listening (never stalls or jumps!)
  useEffect(() => {
    if (!isListening) {
      setElapsedSec(0);
      return;
    }
    startTsRef.current = Date.now();
    setElapsedSec(0);
    const iv = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startTsRef.current) / 1000));
    }, 250);
    return () => clearInterval(iv);
  }, [isListening]);

  // Rotate catchy non-clickable Home suggestions every 4.6s
  useEffect(() => {
    const iv = setInterval(() => {
      setSuggestionIdx((i) => (i + 3) % HOME_SUGGESTIONS.length);
    }, 4600);
    return () => clearInterval(iv);
  }, []);

  // Detect silent Android on-device speech engine (com.google.android.as) on mount
  const checkAndroidOfflineSpeech = useCallback(async () => {
    if (Platform.OS !== "android" || !isNativeSrSupported()) return;
    try {
      const services = ExpoSpeechRecognitionModule.getSpeechRecognitionServices?.() || [];
      const hasGoogleAs = services.includes("com.google.android.as");
      if (hasGoogleAs) {
        const locs = await ExpoSpeechRecognitionModule.getSupportedLocales({
          androidRecognitionServicePackage: "com.google.android.as",
        });
        const installed = (locs?.installedLocales || []).map((l) => l.toLowerCase());
        const ok = installed.some((l) => l === "en-us" || l.startsWith("en-"));
        androidOfflineReadyRef.current = ok;
        setOfflineSpeechReady(ok);
        return;
      }
      const fallbackSupports = Boolean(ExpoSpeechRecognitionModule.supportsOnDeviceRecognition?.());
      androidOfflineReadyRef.current = fallbackSupports;
      setOfflineSpeechReady(fallbackSupports);
    } catch {
      androidOfflineReadyRef.current = false;
      setOfflineSpeechReady(false);
    }
  }, []);

  useEffect(() => {
    checkAndroidOfflineSpeech();
  }, [checkAndroidOfflineSpeech]);

  const executePendingSummonIfReady = useCallback(() => {
    const action = pendingSummonActionRef.current;
    if (!action) return;
    if (connStateRef.current !== "online" && connStateRef.current !== "busy") return;
    pendingSummonActionRef.current = null;
    if (action.mode === "prompt" && action.prompt) {
      sendPromptRef.current?.(action.prompt, "voice");
    } else {
      startVoiceCommandRef.current?.();
    }
  }, []);

  // Wake-from-sleep instant reconnect + Siri/Shortcut pending summon + Android background wake
  useEffect(() => {
    const sub = AppState.addEventListener("change", (nextState) => {
      setAppActive(nextState === "active");
      if (nextState === "active") {
        VhNative.setAndroidRecognizerBeepMuted(false);
        clientRef.current?.ensureConnected();
        const pending = VhNative.consumePendingSummon();
        if (pending) {
          pendingSummonActionRef.current = pending;
          setTimeout(() => executePendingSummonIfReady(), 250);
          return;
        }
        if (
          settingsRef.current.autoWakeUp &&
          srModeRef.current === "idle" &&
          !speakingRef.current &&
          !modalBlockingWakeRef.current
        ) {
          scheduleWakeStartRef.current?.(450);
        }
      } else if (nextState === "background") {
        // Keep wake active in background ONLY when user opted into Android Background Wake
        const keepBgAndroid =
          Platform.OS === "android" &&
          settingsRef.current.autoWakeUp &&
          settingsRef.current.backgroundWake;
        if (keepBgAndroid) {
          VhNative.startAndroidWakeService(settingsRef.current.agentName || "Mic").catch(() => {});
          return;
        }
        if (srModeRef.current === "wake") {
          srModeRef.current = "idle";
          setWakeArmed(false);
          VhNative.setAndroidRecognizerBeepMuted(false);
          try {
            ExpoSpeechRecognitionModule.abort();
          } catch {}
        }
      }
    });
    return () => sub.remove();
  }, [executePendingSummonIfReady]);

  // Android Always-On silent-stall watchdog: checks native SR state every 6s
  useEffect(() => {
    if (Platform.OS !== "android" || !settings.autoWakeUp) return;
    const iv = setInterval(async () => {
      if (srModeRef.current !== "wake" || speakingRef.current || modalBlockingWakeRef.current) return;
      try {
        const st = await ExpoSpeechRecognitionModule.getStateAsync();
        if (st === "inactive" && srModeRef.current === "wake") {
          srModeRef.current = "idle";
          setWakeArmed(false);
          scheduleWakeStartRef.current?.(250);
        }
      } catch {}
    }, 6000);
    return () => clearInterval(iv);
  }, [settings.autoWakeUp]);

  const updateSettingsPersist = useCallback(async (next: AppSettings) => {
    setSettings(next);
    settingsRef.current = next;
    await saveSettings(next);
  }, []);

  // ==================== WAKE LISTENER ("Hey Mic" / "My Mic" / Custom) ====================
  const startWakeListener = useCallback(async () => {
    if (!settingsRef.current.autoWakeUp) return;
    if (!isNativeSrSupported()) return;
    if (srModeRef.current !== "idle" || speakingRef.current || modalBlockingWakeRef.current) return;
    if (connStateRef.current !== "online" && connStateRef.current !== "busy") return;

    try {
      const perm = await ExpoSpeechRecognitionModule.getPermissionsAsync();
      if (!perm.granted) return;
      if (srModeRef.current !== "idle" || speakingRef.current || !settingsRef.current.autoWakeUp) return;

      srModeRef.current = "wake";
      setWakeArmed(true);
      const { matchers } = getWakeMatchers(settingsRef.current.agentName, settingsRef.current.wakeWords);
      const wakeLang =
        !settingsRef.current.voiceLang ||
        settingsRef.current.voiceLang === "yo-NG" ||
        settingsRef.current.voiceLang === "en-NG" ||
        settingsRef.current.voiceLang.startsWith("en")
          ? "en-US"
          : settingsRef.current.voiceLang;

      if (Platform.OS === "ios") {
        // Keep proven working iOS continuous wake path untouched!
        ExpoSpeechRecognitionModule.start({
          lang: wakeLang,
          interimResults: true,
          continuous: true,
          addsPunctuation: false,
          maxAlternatives: 5,
          contextualStrings: [...matchers.slice(0, 6), "Stop stop", "Cancel cancel"],
        });
      } else {
        // Android: prefer silent on-device recognizer (zero chimes!), else mute restart chime & extend window
        if (androidOfflineReadyRef.current && wakeLang.startsWith("en")) {
          ExpoSpeechRecognitionModule.start({
            lang: wakeLang,
            interimResults: true,
            continuous: true,
            requiresOnDeviceRecognition: true,
            androidRecognitionServicePackage: "com.google.android.as",
            addsPunctuation: false,
            maxAlternatives: 5,
            contextualStrings: [...matchers.slice(0, 6), "Stop stop", "Cancel cancel"],
          });
        } else {
          VhNative.setAndroidRecognizerBeepMuted(true);
          ExpoSpeechRecognitionModule.start({
            lang: wakeLang,
            interimResults: true,
            continuous: false,
            addsPunctuation: false,
            maxAlternatives: 5,
            androidIntent: "android.speech.action.VOICE_SEARCH_HANDS_FREE",
            androidIntentOptions: {
              EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS: 60000,
              EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS: 60000,
              EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS: 30000,
            },
            contextualStrings: [...matchers.slice(0, 6), "Stop stop", "Cancel cancel"],
          });
        }
      }
    } catch {
      srModeRef.current = "idle";
      setWakeArmed(false);
      VhNative.setAndroidRecognizerBeepMuted(false);
    }
  }, []);

  const scheduleWakeStart = useCallback(
    (delayMs = 550) => {
      stopWakeTimer();
      if (!settingsRef.current.autoWakeUp) return;
      wakeRestartTimerRef.current = setTimeout(() => {
        wakeRestartTimerRef.current = null;
        startWakeListener();
      }, delayMs);
    },
    [startWakeListener, stopWakeTimer]
  );

  const scheduleWakeStartRef = useRef<((delayMs?: number) => void) | null>(null);
  useEffect(() => {
    scheduleWakeStartRef.current = scheduleWakeStart;
  }, [scheduleWakeStart]);

  const stopWakeListener = useCallback(() => {
    stopWakeTimer();
    setWakeArmed(false);
    VhNative.setAndroidRecognizerBeepMuted(false);
    if (srModeRef.current === "wake") {
      srModeRef.current = "idle";
      try {
        ExpoSpeechRecognitionModule.abort();
      } catch {}
    }
  }, [stopWakeTimer]);

  // Keep Wake Listener synced with toggle / connection / modals
  useEffect(() => {
    const canWake =
      settings.autoWakeUp &&
      (connState === "online" || connState === "busy") &&
      !typingOpen &&
      !scannerOpen &&
      !connectOpen &&
      !controlsOpen &&
      !settingsOpen &&
      !historyOpen &&
      !isListening;

    if (canWake && srModeRef.current === "idle" && !speakingRef.current) {
      scheduleWakeStart(450);
    } else if (!settings.autoWakeUp || typingOpen || scannerOpen || connectOpen) {
      stopWakeListener();
    }
  }, [
    settings.autoWakeUp,
    connState,
    typingOpen,
    scannerOpen,
    connectOpen,
    controlsOpen,
    settingsOpen,
    historyOpen,
    isListening,
    scheduleWakeStart,
    stopWakeListener,
  ]);

  // ==================== LOG FAILED TURN & SEND PROMPT ====================
  const logFailedTurn = useCallback(
    (prompt: string, source: "voice" | "text", errMsg: string, retryAudioB64?: string) => {
      const errRec: TurnRecord = {
        turn_id: `err_${Date.now()}`,
        ts: Math.floor(Date.now() / 1000),
        source,
        prompt: prompt || "Saved voice recording (tap Retry)",
        summary: errMsg,
        status: "error",
        _retryAudioB64: retryAudioB64,
      };
      setHostState((prev) =>
        prev
          ? { ...prev, history: [...(prev.history || []), errRec] }
          : {
              active_harness: "gemini_agent",
              workspace: "",
              running: false,
              awaiting_approval: false,
              gemini_ready: true,
              auto_summarize: true,
              auto_speak: true,
              harnesses: [],
              history: [errRec],
              archives: [],
            }
      );
      scrollToEndSoon();
    },
    [scrollToEndSoon]
  );

  const stopInFlightPoll = useCallback(() => {
    if (inFlightPollRef.current) {
      clearInterval(inFlightPollRef.current);
      inFlightPollRef.current = null;
    }
  }, []);

  const startInFlightPoll = useCallback(() => {
    stopInFlightPoll();
    inFlightPollRef.current = setInterval(() => {
      const fl = inFlightRef.current;
      if (!fl) {
        stopInFlightPoll();
        return;
      }
      const cli = clientRef.current;
      if (!cli) return;
      if (!cli.isOpen()) {
        cli.ensureConnected();
        return;
      }
      const age = Date.now() - fl.sentAt;
      // Keep iOS NSURLSessionWebSocketTask flushed + check if PC already finished!
      cli.send({ type: "client_ping" });
      if ((!fl.turnId && age >= 3200) || age >= 7500) {
        cli.send({ type: "get_state" });
      }
    }, 2600);
  }, [stopInFlightPoll]);

  const sendPrompt = useCallback(
    async (text: string, source: "voice" | "text") => {
      const clean = text.trim();
      if (!clean) return;
      stopAllSpeech();
      setSpeakingState(false);

      // Pre-flight check so iOS / wake-from-sleep never silently drops a request
      const cli = clientRef.current;
      const ready = cli ? await cli.waitForReady(4500) : false;
      if (!ready || !cli?.isOpen()) {
        haptics.error();
        setStageMode("hidden");
        logFailedTurn(
          clean,
          source,
          "Not connected to your PC. Your prompt is saved — reconnect and tap Retry."
        );
        flashToast("Not connected — prompt saved with Retry", 3500);
        return;
      }

      lastActivityRef.current = Date.now();
      setStageMode("processing");
      setStageLabel("WORKING");
      setStageMessage("Processing your request…");
      setStageHint("");
      const client_req_id = `mr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      inFlightRef.current = {
        clientReqId: client_req_id,
        prompt: clean,
        sentAt: Date.now(),
        turnId: null,
      };
      startInFlightPoll();
      cli.send({ type: "prompt", prompt: clean, source, client_req_id });
    },
    [flashToast, logFailedTurn, startInFlightPoll]
  );

  const sendPromptRef = useRef<((text: string, source: "voice" | "text") => Promise<void>) | null>(null);
  useEffect(() => {
    sendPromptRef.current = sendPrompt;
  }, [sendPrompt]);

  // ==================== SPEAK REPLY (SYNCHRONIZED WITH TEXT REVEAL) ====================
  const afterSpeechDone = useCallback(
    (allowFollowUp: boolean) => {
      setSpeakingState(false);
      if (
        allowFollowUp &&
        !typingOpen &&
        !modalBlockingWakeRef.current &&
        (connStateRef.current === "online" || connStateRef.current === "busy")
      ) {
        // 5-second post-response follow-up listen window (no button press needed!)
        if (isNativeSrSupported() && (settingsRef.current.handsFree || settingsRef.current.autoWakeUp)) {
          startVoiceCommandRef.current?.({ isFollowUpWindow: true });
          return;
        }
      }
      if (settingsRef.current.autoWakeUp) {
        scheduleWakeStart(450);
      }
    },
    [scheduleWakeStart, typingOpen]
  );

  const speakReply = useCallback(
    async (
      text: string,
      allowFollowUp = false,
      preloaded?: { b64?: string; mime?: string },
      onAudioStart?: () => void
    ) => {
      const clean = String(text || "").trim();
      if (!clean) {
        onAudioStart?.();
        return;
      }
      stopWakeListener();
      setSpeakingState(true);

      let revealed = false;
      const revealOnce = () => {
        if (revealed) return;
        revealed = true;
        onAudioStart?.();
      };

      // Safety ceiling: never delay text arrival more than 900ms even on slow networks
      const safetyTimer = setTimeout(revealOnce, 900);
      const triggerReveal = () => {
        clearTimeout(safetyTimer);
        revealOnce();
      };
      const doneCb = () => {
        clearTimeout(safetyTimer);
        revealOnce();
        afterSpeechDone(allowFollowUp);
      };

      if (preloaded?.b64) {
        const played = await playBase64Audio(
          preloaded.b64,
          preloaded.mime || "audio/wav",
          doneCb,
          triggerReveal
        );
        if (played) return;
      }

      // If no preloaded audio was bundled, reveal text immediately while fetching HD TTS
      triggerReveal();

      const cli = clientRef.current;
      if (cli?.isOpen()) {
        try {
          const curGender = settingsRef.current.voiceGender === "male" ? "male" : "female";
          const curTone = settingsRef.current.voiceTone === "upbeat" ? "upbeat" : "calm";
          const res = await cli.rpc<{ ok?: boolean; audio_b64?: string; mime_type?: string }>(
            { type: "tts", text: clean, gender: curGender, tone: curTone },
            15000
          );
          if (res?.ok && res.audio_b64) {
            if (lastReplyAudioRef.current?.text === clean) {
              lastReplyAudioRef.current = {
                text: clean,
                b64: res.audio_b64,
                mime: res.mime_type || "audio/wav",
              };
            }
            const played = await playBase64Audio(
              res.audio_b64,
              res.mime_type || "audio/wav",
              doneCb
            );
            if (played) return;
          }
        } catch {
          // Fall back cleanly to on-device speech
        }
      }
      speakNativeFallback(clean, doneCb);
    },
    [afterSpeechDone, stopWakeListener]
  );

  // ==================== CANCEL FLASH & INTERRUPT (ALWAYS SHOWS STOPPED PROMPT) ====================
  const flashCancelStage = useCallback((label = "CANCELLED", msg = "Request cancelled") => {
    if (cancelResetTimerRef.current) clearTimeout(cancelResetTimerRef.current);
    setStageMode("cancel");
    setStageLabel(label);
    setStageMessage(msg);
    setStageHint("");
    cancelResetTimerRef.current = setTimeout(() => {
      cancelResetTimerRef.current = null;
      setStageMode((cur) => (cur === "cancel" ? "hidden" : cur));
    }, 950);
  }, []);

  const performPolishedInterrupt = useCallback(() => {
    clearVoiceTimers();
    stopInFlightPoll();
    inFlightRef.current = null;
    stopAllSpeech();
    setSpeakingState(false);
    flashCancelStage("STOPPED", "Stopped cleanly");
    if (activeTurnIdRef.current) {
      cancelledTurnIdsRef.current.add(activeTurnIdRef.current);
      activeTurnIdRef.current = null;
    }
    clientRef.current?.send({ type: "interrupt" });
    setConnState("online");
    setApprovalExcerpt("");
    const stopSummary = "Stopped.";
    lastReplyAudioRef.current = { text: stopSummary };
    // Keep the user's stopped prompt visibly in the feed alongside the stop status + Retry!
    setHostState((prev) => {
      if (!prev) return prev;
      const history = (prev.history || []).map((r) =>
        r.status === "running"
          ? { ...r, status: "cancelled" as const, summary: stopSummary }
          : r
      );
      return { ...prev, running: false, awaiting_approval: false, history };
    });
    flashToast("Stopped cleanly", 2200);
    if (settingsRef.current.autoWakeUp) {
      scheduleWakeStart(700);
    }
  }, [clearVoiceTimers, flashCancelStage, flashToast, scheduleWakeStart]);

  // ==================== FINALIZE & AI-REFINE BEFORE ENTERING CHAT ====================
  const finalizeAndSendVoice = useCallback(
    async (overrideRaw?: string) => {
      if (voiceSentRef.current) return;
      voiceSentRef.current = true;
      clearVoiceTimers();
      followUpWindowRef.current = false;
      holdModeRef.current = false;

      const rawCaptured =
        typeof overrideRaw === "string"
          ? overrideRaw
          : mergeTranscriptSegments(finalBufRef.current, interimBufRef.current);

      finalBufRef.current = "";
      interimBufRef.current = "";
      setHasSpeech(false);
      setSrRecording(false);
      setSrMicLevel(0);

      if (srModeRef.current === "command") {
        srModeRef.current = "idle";
        try {
          // abort() releases iOS SFSpeechRecognizer + AVAudioSession immediately in 0ms
          // (we already captured the live transcript in finalBufRef/interimBufRef)
          ExpoSpeechRecognitionModule.abort();
        } catch {}
      }

      if (Platform.OS === "ios") {
        await new Promise((r) => setTimeout(r, 50));
      }

      const post = applyPostTranscriptBuzzwords(rawCaptured);
      if (post.aborted) {
        haptics.orbStop();
        if (busyRef.current) {
          performPolishedInterrupt();
        } else {
          flashCancelStage("CANCELLED", "Voice command cancelled");
        }
        if (settingsRef.current.autoWakeUp) scheduleWakeStart(650);
        return;
      }

      let finalPrompt = stripThinkingFillers(post.text);
      if (!finalPrompt) {
        setStageMode("hidden");
        flashToast("Didn't catch anything — try again", 2200);
        if (settingsRef.current.autoWakeUp) scheduleWakeStart(550);
        return;
      }

      if (busyRef.current && /^stop[\s,.!?]*$/i.test(finalPrompt)) {
        haptics.orbStop();
        performPolishedInterrupt();
        return;
      }

      // Transition the exact same bottom message box from Blue -> Green!
      haptics.orbStop();
      setStageMode("processing");
      setStageLabel(settingsRef.current.autoCorrect ? "PROCESSING · AI REFINE" : "PROCESSING");
      setStageMessage(
        settingsRef.current.autoCorrect ? "Refining your prompt…" : "Sending your prompt…"
      );
      setStageHint("");

      // Unified AI-refine-before-chat: fast 2.2s cap so prompt is NEVER stuck on refining!
      if (settingsRef.current.autoCorrect && finalPrompt.split(/\s+/).length >= 2) {
        try {
          const cli = clientRef.current;
          if (cli?.isOpen()) {
            const refRes = await cli.rpc<{ ok?: boolean; text?: string }>(
              { type: "refine_transcript", text: finalPrompt },
              2200
            );
            if (refRes?.ok && refRes.text?.trim()) {
              finalPrompt = refRes.text.trim();
            }
          }
        } catch {
          // Keep clean quickLocalCorrect transcript if refine times out
        }
      }

      await sendPrompt(finalPrompt, "voice");
    },
    [clearVoiceTimers, flashCancelStage, flashToast, performPolishedInterrupt, scheduleWakeStart, sendPrompt]
  );

  const finalizeAndSendVoiceRef = useRef<((overrideRaw?: string) => Promise<void>) | null>(null);
  useEffect(() => {
    finalizeAndSendVoiceRef.current = finalizeAndSendVoice;
  }, [finalizeAndSendVoice]);

  const armAutoSendSilenceTimer = useCallback(
    (combinedText: string) => {
      if (silenceTimerRef.current) {
        clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = null;
      }
      // Strictly respect Auto-Send on Silence setting!
      if (!settingsRef.current.handsFree) return;
      if (holdModeRef.current || voiceSentRef.current) return;
      if (!combinedText.trim()) return;

      const waitMs = isUserThinking(combinedText) ? 3500 : 2100;
      silenceTimerRef.current = setTimeout(() => {
        silenceTimerRef.current = null;
        if (srModeRef.current === "command" && !holdModeRef.current && !voiceSentRef.current) {
          finalizeAndSendVoiceRef.current?.();
        }
      }, waitMs);
    },
    []
  );

  // ==================== START / STOP / CANCEL VOICE COMMAND ====================
  const startVoiceCommand = useCallback(
    async (opts?: { isFollowUpWindow?: boolean; seedText?: string }) => {
      const cli = clientRef.current;
      if (!cli?.isOpen() && !activeDeviceRef.current) {
        haptics.error();
        setConnectOpen(true);
        return;
      }
      if (!cli?.isOpen()) {
        cli?.ensureConnected();
      }

      clearVoiceTimers();
      stopAllSpeech();
      setSpeakingState(false);
      if (cancelResetTimerRef.current) {
        clearTimeout(cancelResetTimerRef.current);
        cancelResetTimerRef.current = null;
      }

      // Stop background wake listener cleanly before starting active command session
      const wasWake = srModeRef.current === "wake";
      stopWakeListener();

      voiceSentRef.current = false;
      signOffLockedRef.current = false;
      voiceCancelledRef.current = false;
      holdModeRef.current = false;
      followUpWindowRef.current = Boolean(opts?.isFollowUpWindow);
      finalBufRef.current = opts?.seedText ? quickLocalCorrect(opts.seedText) : "";
      interimBufRef.current = "";

      const rawLang = settingsRef.current.voiceLang || "en-US";
      const activeLang = rawLang === "en-NG" || rawLang === "yo-NG" ? "en-US" : rawLang;
      if (isNativeSrSupported() && !(rawLang === "yo-NG" && hostState?.gemini_ready)) {
        usingFallbackAudioRef.current = false;
        const perm = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
        if (!perm.granted) {
          haptics.error();
          flashToast("Microphone & speech permission required", 3500);
          return;
        }
        if (wasWake) {
          await new Promise((r) => setTimeout(r, 140));
        }
        srModeRef.current = "command";
        setSrRecording(true);
        setHasSpeech(Boolean(finalBufRef.current));
        setStageMode("listening");
        setStageLabel(opts?.isFollowUpWindow ? "FOLLOW-UP" : "LISTENING");
        setStageHint(
          opts?.isFollowUpWindow
            ? "Listening for 5s — speak now or stay silent to close…"
            : "Say 'Go', 'Send', or 'Cancel'…"
        );
        setStageMessage(
          finalBufRef.current
            ? settingsRef.current.showTeleprompt
              ? finalBufRef.current
              : "Got it — keep going or say 'Go' to send"
            : "Go ahead — I'm listening…"
        );
        haptics.orbStart();

        try {
          const useAndroidOnDevice =
            Platform.OS === "android" && androidOfflineReadyRef.current && activeLang.startsWith("en");
          ExpoSpeechRecognitionModule.start({
            lang: activeLang,
            interimResults: true,
            continuous: true,
            addsPunctuation: true,
            maxAlternatives: 5,
            ...(useAndroidOnDevice
              ? {
                  requiresOnDeviceRecognition: true,
                  androidRecognitionServicePackage: "com.google.android.as",
                }
              : Platform.OS === "android"
              ? {
                  androidIntentOptions: {
                    EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS: 15000,
                    EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS: 10000,
                  },
                }
              : {}),
            contextualStrings: [
              "Voice Harness",
              "Hey Mic",
              "My Mic",
              "Git status",
              "Cancel",
              "Send",
              "Go",
              "Hold on",
              "Continue",
            ],
            volumeChangeEventOptions: {
              enabled: true,
              intervalMillis: 120,
            },
          });
        } catch {
          srModeRef.current = "idle";
          setSrRecording(false);
          setStageMode("hidden");
          flashToast("Could not start speech recognition", 2800);
          return;
        }

        // If this is the 5-second post-response follow-up window, auto-close cleanly if silent
        if (opts?.isFollowUpWindow) {
          followUpTimerRef.current = setTimeout(() => {
            followUpTimerRef.current = null;
            if (
              followUpWindowRef.current &&
              srModeRef.current === "command" &&
              !finalBufRef.current.trim() &&
              !interimBufRef.current.trim()
            ) {
              followUpWindowRef.current = false;
              srModeRef.current = "idle";
              setSrRecording(false);
              setStageMode("hidden");
              try {
                ExpoSpeechRecognitionModule.abort();
              } catch {}
              if (settingsRef.current.autoWakeUp) scheduleWakeStart(450);
            }
          }, 5200);
        }
        return;
      }

      // Compact mono expo-audio fallback (if native SR is unavailable on device)
      usingFallbackAudioRef.current = true;
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        haptics.error();
        flashToast("Microphone permission required", 3500);
        return;
      }
      try {
        await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
        await recorder.prepareToRecordAsync();
        recorder.record();
        setHasSpeech(true);
        setStageMode("listening");
        setStageLabel("LISTENING");
        setStageHint("Tap Send or the mic button when done…");
        setStageMessage("Recording voice command…");
        haptics.orbStart();
      } catch {
        haptics.error();
        setStageMode("hidden");
        flashToast("Could not start microphone", 3000);
      }
    },
    [clearVoiceTimers, flashToast, recorder, scheduleWakeStart, stopWakeListener]
  );

  const startVoiceCommandRef = useRef<
    ((opts?: { isFollowUpWindow?: boolean; seedText?: string }) => Promise<void>) | null
  >(null);
  useEffect(() => {
    startVoiceCommandRef.current = startVoiceCommand;
  }, [startVoiceCommand]);

  const stopFallbackAudioAndSend = useCallback(async () => {
    if (!fallbackRecording) return;
    haptics.orbStop();
    try {
      await recorder.stop();
      await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true });
    } catch {}
    if (voiceCancelledRef.current) {
      voiceCancelledRef.current = false;
      return;
    }
    const uri = recorder.uri;
    if (!uri) {
      setStageMode("hidden");
      flashToast("No audio captured", 2200);
      return;
    }
    setStageMode("processing");
    setStageLabel("PROCESSING · AI REFINE");
    setStageMessage("Transcribing & refining…");
    let savedB64 = "";
    try {
      savedB64 = await readAudioUriAsBase64(uri);
      const cli = clientRef.current;
      const res = await cli?.rpc<{ ok?: boolean; text?: string; error?: string }>(
        { type: "transcribe", audio_b64: savedB64, mime_type: "audio/mp4" },
        30000
      );
      if (res?.ok && res.text?.trim()) {
        await finalizeAndSendVoice(res.text.trim());
      } else {
        setStageMode("hidden");
        haptics.warning();
        flashToast(res?.error || "Didn't catch anything — try again", 3000);
      }
    } catch (e: any) {
      setStageMode("hidden");
      haptics.error();
      if (savedB64) {
        logFailedTurn(
          "",
          "voice",
          "Connection interrupted — your voice recording is saved. Tap Retry once connected.",
          savedB64
        );
        flashToast("Connection error — voice saved with Retry", 3500);
      } else {
        flashToast(e?.message || "Transcription failed", 3200);
      }
    }
  }, [fallbackRecording, finalizeAndSendVoice, flashToast, logFailedTurn, recorder]);

  const cancelVoiceCommand = useCallback(async () => {
    clearVoiceTimers();
    voiceCancelledRef.current = true;
    voiceSentRef.current = true;
    holdModeRef.current = false;
    followUpWindowRef.current = false;
    finalBufRef.current = "";
    interimBufRef.current = "";
    setHasSpeech(false);
    setSrRecording(false);
    setSrMicLevel(0);
    haptics.selection();

    if (srModeRef.current === "command") {
      srModeRef.current = "idle";
      try {
        ExpoSpeechRecognitionModule.abort();
      } catch {}
    }
    if (fallbackRecording) {
      try {
        await recorder.stop();
        await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true });
      } catch {}
    }
    flashCancelStage("CANCELLED", "Cancelled");
    if (settingsRef.current.autoWakeUp) {
      scheduleWakeStart(650);
    }
  }, [clearVoiceTimers, fallbackRecording, flashCancelStage, recorder, scheduleWakeStart]);

  const handleSendVoice = useCallback(() => {
    if (usingFallbackAudioRef.current || fallbackRecording) {
      stopFallbackAudioAndSend();
    } else if (srModeRef.current === "command") {
      finalizeAndSendVoice();
    }
  }, [fallbackRecording, finalizeAndSendVoice, stopFallbackAudioAndSend]);

  const handleOrbPress = useCallback(() => {
    if (isListening) {
      handleSendVoice();
    } else if (busyRef.current) {
      // Allow tapping orb to issue a quick voice command or interrupt while working
      startVoiceCommand();
    } else {
      startVoiceCommand();
    }
  }, [handleSendVoice, isListening, startVoiceCommand]);

  // ==================== NATIVE SPEECH RECOGNITION EVENTS ====================
  useSpeechRecognitionEvent("start", () => {
    srRunningRef.current = true;
  });

  useSpeechRecognitionEvent("volumechange", (ev) => {
    if (srModeRef.current !== "command") return;
    // Native volumechange emits -2..10; normalize smoothly to 0.08..1
    const norm = Math.max(0.08, Math.min(1, ((ev?.value ?? -1) + 2) / 10));
    setSrMicLevel(norm);
  });

  useSpeechRecognitionEvent("result", (ev) => {
    const alts = (ev?.results || [])
      .map((r) => String(r?.transcript || "").trim())
      .filter(Boolean);
    const rawTranscript = alts[0] || "";
    if (!rawTranscript) return;
    const isFinal = Boolean(ev?.isFinal);

    // 1. WAKE MODE: scan all alternatives for "Hey Mic" / "My Mic" / custom wake words (or "Stop stop")
    if (srModeRef.current === "wake") {
      if (busyRef.current && alts.some((t) => ABORT_CMD_RE.test(t))) {
        srModeRef.current = "idle";
        setWakeArmed(false);
        VhNative.setAndroidRecognizerBeepMuted(false);
        try {
          ExpoSpeechRecognitionModule.abort();
        } catch {}
        haptics.orbStop();
        performPolishedInterrupt();
        return;
      }

      const wake = matchWakePhraseFromAlternatives(
        alts,
        settingsRef.current.agentName,
        settingsRef.current.wakeWords
      );
      if (wake.matched) {
        // Bring Android app to foreground if summoned from Home Screen!
        if (Platform.OS === "android" && AppState.currentState !== "active") {
          VhNative.bringAppToFront();
        }
        VhNative.setAndroidRecognizerBeepMuted(false);
        haptics.orbStart();
        stopAllSpeech();
        setSpeakingState(false);
        srModeRef.current = "command";
        setWakeArmed(false);
        setSrRecording(true);
        voiceSentRef.current = false;
        signOffLockedRef.current = false;
        voiceCancelledRef.current = false;
        holdModeRef.current = false;
        followUpWindowRef.current = false;
        finalBufRef.current = wake.remainder ? quickLocalCorrect(wake.remainder) : "";
        interimBufRef.current = "";
        setHasSpeech(Boolean(finalBufRef.current));
        setStageMode("listening");
        setStageLabel("LISTENING");
        setStageHint("Say 'Go', 'Send', or 'Cancel'…");
        setStageMessage(
          finalBufRef.current
            ? settingsRef.current.showTeleprompt
              ? finalBufRef.current
              : "Listening clearly — say 'Go' when ready"
            : "Go ahead — I'm listening…"
        );
        if (finalBufRef.current) {
          armAutoSendSilenceTimer(finalBufRef.current);
        }
      }
      return;
    }

    // 2. ACTIVE COMMAND MODE: live buzzwords, dedup, teleprompt/signal, and optional Auto-Send
    if (srModeRef.current !== "command" || voiceSentRef.current || signOffLockedRef.current) return;

    // User started speaking in 5s follow-up window -> cancel the auto-close timer
    if (followUpWindowRef.current) {
      followUpWindowRef.current = false;
      if (followUpTimerRef.current) {
        clearTimeout(followUpTimerRef.current);
        followUpTimerRef.current = null;
      }
      setStageLabel("LISTENING");
      setStageHint("Say 'Go', 'Send', or 'Cancel'…");
    }

    const cleanedChunk = dedupRepeatedPhrases(rawTranscript);

    // If currently in PAUSED/HOLD mode, watch for "continue" or "cancel"
    if (holdModeRef.current) {
      if (alts.some((t) => ABORT_CMD_RE.test(t))) {
        cancelVoiceCommand();
        return;
      }
      if (alts.some((t) => CONTINUE_CMD_RE.test(t))) {
        holdModeRef.current = false;
        haptics.selection();
        setStageMode("listening");
        setStageLabel("LISTENING");
        setStageHint("Say 'Go', 'Send', or 'Cancel'…");
        setStageMessage(
          settingsRef.current.showTeleprompt
            ? finalBufRef.current || "Go ahead — I'm listening…"
            : "Resumed — keep going or say 'Go' to send"
        );
        return;
      }
      return;
    }

    // Include BOTH finalBuf and interimBuf when checking sign-off ("Go" / "Send") across all alternatives!
    const existingMerged = mergeTranscriptSegments(finalBufRef.current, interimBufRef.current);
    const buzz = parseLiveBuzzFromAlternatives(alts, existingMerged);
    if (buzz) {
      if (buzz.kind === "abort") {
        cancelVoiceCommand();
        return;
      }
      if (buzz.kind === "clear") {
        clearVoiceTimers();
        finalBufRef.current = "";
        interimBufRef.current = "";
        setHasSpeech(false);
        haptics.selection();
        setStageMessage("Cleared — start speaking again…");
        flashToast("Cleared transcript", 1400);
        return;
      }
      if (buzz.kind === "hold") {
        clearVoiceTimers();
        holdModeRef.current = true;
        if (buzz.before) {
          finalBufRef.current = mergeTranscriptSegments(finalBufRef.current, buzz.before);
        }
        interimBufRef.current = "";
        haptics.warning();
        setStageMode("hold");
        setStageLabel("PAUSED");
        setStageHint("Say 'Continue' to resume, 'Cancel' to discard, or tap Send");
        setStageMessage(
          settingsRef.current.showTeleprompt && finalBufRef.current
            ? finalBufRef.current
            : "Paused — take your time…"
        );
        return;
      }
      if (buzz.kind === "delete_words" && isFinal) {
        const merged = buzz.before
          ? mergeTranscriptSegments(finalBufRef.current, buzz.before)
          : finalBufRef.current;
        finalBufRef.current = deleteLastNWords(merged, buzz.count);
        interimBufRef.current = "";
        setHasSpeech(Boolean(finalBufRef.current.trim()));
        haptics.selection();
        flashToast(`Deleted last ${buzz.count} word${buzz.count > 1 ? "s" : ""}`, 1300);
        setStageMessage(
          settingsRef.current.showTeleprompt
            ? finalBufRef.current || "Go ahead — I'm listening…"
            : "Updated — keep speaking or say 'Go' to send"
        );
        return;
      }
      if (buzz.kind === "signoff") {
        // Lock sign-off immediately so duplicate Android interim events can never cancel it!
        signOffLockedRef.current = true;
        const promptBefore = buzz.prompt
          ? mergeTranscriptSegments(finalBufRef.current, buzz.prompt)
          : existingMerged;
        finalBufRef.current = promptBefore;
        interimBufRef.current = "";
        setHasSpeech(Boolean(promptBefore.trim()));
        clearVoiceTimers();
        if (isFinal) {
          finalizeAndSendVoiceRef.current?.(promptBefore);
        } else {
          signOffTimerRef.current = setTimeout(() => {
            signOffTimerRef.current = null;
            finalizeAndSendVoiceRef.current?.(promptBefore);
          }, 160);
        }
        return;
      }
    }

    // Normal speech update (deduplicated for Android/iOS repeating hypotheses)
    if (isFinal) {
      finalBufRef.current = mergeTranscriptSegments(finalBufRef.current, cleanedChunk);
      interimBufRef.current = "";
    } else {
      interimBufRef.current = cleanedChunk;
    }

    const combined = mergeTranscriptSegments(finalBufRef.current, interimBufRef.current);
    const hasWords = combined.trim().length > 0;
    setHasSpeech(hasWords);

    if (settingsRef.current.showTeleprompt) {
      setStageMessage(quickLocalCorrect(combined) || "Go ahead — I'm listening…");
    } else if (hasWords) {
      const wc = combined.trim().split(/\s+/).length;
      setStageMessage(
        wc < 3
          ? "Listening clearly…"
          : "Got it — keep going or say 'Go' to send"
      );
    }

    armAutoSendSilenceTimer(combined);
  });

  useSpeechRecognitionEvent("error", (ev) => {
    srRunningRef.current = false;
    const code = ev?.error;
    if (code === "not-allowed" || code === "service-not-allowed") {
      srModeRef.current = "idle";
      setWakeArmed(false);
      setSrRecording(false);
      if (stageMode === "listening") setStageMode("hidden");
      flashToast("Speech recognition permission denied", 3200);
      return;
    }
    if (srModeRef.current === "wake") {
      srModeRef.current = "idle";
      setWakeArmed(false);
      if (settingsRef.current.autoWakeUp && code !== "aborted") {
        scheduleWakeStart(code === "busy" || code === "too-many-requests" ? 1800 : 900);
      }
      return;
    }
    if (srModeRef.current === "command" && !voiceSentRef.current && code !== "aborted") {
      // Transient silence/no-speech on Android: keep listening seamlessly if user hasn't finished
      if (code === "no-speech" || code === "speech-timeout") {
        if (followUpWindowRef.current && !finalBufRef.current.trim()) {
          followUpWindowRef.current = false;
          srModeRef.current = "idle";
          setSrRecording(false);
          setStageMode("hidden");
          if (settingsRef.current.autoWakeUp) scheduleWakeStart(500);
          return;
        }
        const captured = mergeTranscriptSegments(finalBufRef.current, interimBufRef.current);
        if (settingsRef.current.handsFree && captured.trim() && !holdModeRef.current) {
          finalizeAndSendVoiceRef.current?.(captured);
          return;
        }
        // Restart seamlessly so Tap-to-Speak stays open until user says "Go" or taps Send!
        setTimeout(() => {
          if (srModeRef.current === "command" && !voiceSentRef.current) {
            try {
              ExpoSpeechRecognitionModule.start({
                lang: settingsRef.current.voiceLang || "en-US",
                interimResults: true,
                continuous: true,
                addsPunctuation: true,
                volumeChangeEventOptions: { enabled: true, intervalMillis: 120 },
              });
            } catch {}
          }
        }, 200);
      }
    }
  });

  useSpeechRecognitionEvent("end", () => {
    srRunningRef.current = false;
    if (srModeRef.current === "wake") {
      srModeRef.current = "idle";
      setWakeArmed(false);
      if (settingsRef.current.autoWakeUp && !speakingRef.current && !modalBlockingWakeRef.current) {
        scheduleWakeStart(Platform.OS === "android" ? 250 : 480);
      }
      return;
    }
    if (srModeRef.current === "command" && !voiceSentRef.current && !voiceCancelledRef.current) {
      // Commit any interim text into finalBuf before continuing or auto-sending
      if (interimBufRef.current.trim()) {
        finalBufRef.current = mergeTranscriptSegments(finalBufRef.current, interimBufRef.current);
        interimBufRef.current = "";
      }
      if (
        settingsRef.current.handsFree &&
        finalBufRef.current.trim() &&
        !holdModeRef.current
      ) {
        finalizeAndSendVoiceRef.current?.(finalBufRef.current);
        return;
      }
      // Keep continuous listening alive across native Android/iOS utterance boundaries
      setTimeout(() => {
        if (srModeRef.current === "command" && !voiceSentRef.current && !voiceCancelledRef.current) {
          try {
            ExpoSpeechRecognitionModule.start({
              lang: settingsRef.current.voiceLang || "en-US",
              interimResults: true,
              continuous: true,
              addsPunctuation: true,
              volumeChangeEventOptions: { enabled: true, intervalMillis: 120 },
            });
          } catch {}
        }
      }, 220);
    }
  });

  useEffect(() => {
    speakReplyRef.current = speakReply;
  }, [speakReply]);

  useEffect(() => {
    afterSpeechDoneRef.current = afterSpeechDone;
  }, [afterSpeechDone]);

  const syncHostProfileToSettings = useCallback((st: HostState) => {
    const cur = settingsRef.current;
    const next: AppSettings = { ...cur };
    let changed = false;
    if (st.tts_gender === "male" || st.tts_gender === "female") {
      if (next.voiceGender !== st.tts_gender) {
        next.voiceGender = st.tts_gender;
        changed = true;
      }
    }
    if (st.tts_tone === "calm" || st.tts_tone === "upbeat") {
      if (next.voiceTone !== st.tts_tone) {
        next.voiceTone = st.tts_tone;
        changed = true;
      }
    }
    if (typeof st.voice_lang === "string" && st.voice_lang.trim() && st.voice_lang.trim() !== (cur.voiceLang || "en-US")) {
      next.voiceLang = st.voice_lang.trim();
      changed = true;
    }
    if (typeof st.agent_name === "string" && st.agent_name.trim() && st.agent_name.trim() !== cur.agentName) {
      next.agentName = st.agent_name.trim();
      changed = true;
    }
    if (typeof st.user_name === "string" && st.user_name !== cur.userName) {
      next.userName = st.user_name;
      changed = true;
    }
    if (typeof st.wake_words === "string" && st.wake_words !== cur.wakeWords) {
      next.wakeWords = st.wake_words;
      changed = true;
    }
    if (changed) {
      settingsRef.current = next;
      setSettings(next);
      saveSettings(next).catch(() => {});
    }
  }, []);

  useEffect(() => {
    syncHostProfileRef.current = syncHostProfileToSettings;
  }, [syncHostProfileToSettings]);

  // ==================== RELAY CLIENT INITIALIZATION (CREATED ONCE — NEVER TEARS DOWN ON RE-RENDER) ====================
  useEffect(() => {
    const deliverCompletedTurn = (
      rec: TurnRecord,
      preloaded?: { b64?: string; mime?: string }
    ) => {
      const cleanSummary = (rec.summary || "").trim() || (rec.raw_output || "").trim();
      const prevDeliveredSummary = deliveredSummaryRef.current.get(rec.turn_id) || "";
      if (deliveredTurnIdsRef.current.has(rec.turn_id)) {
        // Allow a richer turn_complete payload to upgrade a previously empty-summary delivery!
        if (!cleanSummary || prevDeliveredSummary.length > 0) return;
      }
      deliveredTurnIdsRef.current.add(rec.turn_id);
      if (cleanSummary) {
        deliveredSummaryRef.current.set(rec.turn_id, cleanSummary);
      }
      if (deliveredTurnIdsRef.current.size > 60) {
        const first = deliveredTurnIdsRef.current.values().next().value;
        if (first) {
          deliveredTurnIdsRef.current.delete(first);
          deliveredSummaryRef.current.delete(first);
        }
      }
      const effectiveRec: TurnRecord =
        cleanSummary && !(rec.summary || "").trim()
          ? { ...rec, summary: cleanSummary }
          : rec;

      stopInFlightPoll();
      inFlightRef.current = null;
      if (activeTurnIdRef.current === effectiveRec.turn_id) {
        activeTurnIdRef.current = null;
      }

      if (cancelledTurnIdsRef.current.has(effectiveRec.turn_id) || effectiveRec.status === "cancelled") {
        cancelledTurnIdsRef.current.delete(effectiveRec.turn_id);
        setConnState("online");
        setApprovalExcerpt("");
        setHostState((prev) => {
          if (!prev) return prev;
          const history = (prev.history || []).map((r) =>
            r.turn_id === effectiveRec.turn_id
              ? { ...r, status: "cancelled" as const, summary: effectiveRec.summary || "Stopped." }
              : r
          );
          return { ...prev, running: false, awaiting_approval: false, history };
        });
        return;
      }

      lastActivityRef.current = Date.now();
      setConnState("online");
      setApprovalExcerpt("");
      haptics.success();

      if (effectiveRec.summary) {
        lastReplyAudioRef.current = {
          text: effectiveRec.summary,
          b64: preloaded?.b64,
          mime: preloaded?.mime,
        };
      }

      const commitCompletedTurn = () => {
        setHostState((prev) => {
          if (!prev) return prev;
          const existing = prev.history || [];
          const idx = existing.findIndex((r) => r.turn_id === effectiveRec.turn_id);
          let nextHistory: TurnRecord[];
          if (idx >= 0) {
            const prevRec = existing[idx];
            nextHistory = existing.map((r, i) =>
              i === idx
                ? {
                    ...effectiveRec,
                    screenshot_b64: prevRec.screenshot_b64 || effectiveRec.screenshot_b64,
                    active_window: prevRec.active_window || effectiveRec.active_window,
                  }
                : r
            );
          } else {
            nextHistory = [...existing, effectiveRec];
          }
          return {
            ...prev,
            running: false,
            awaiting_approval: false,
            history: nextHistory,
          };
        });
        if (srModeRef.current !== "command" && effectiveRec.summary) {
          const ag = (settingsRef.current.agentName || "Mic").trim() || "Mic";
          setStageMode("reply");
          setStageLabel(`${ag.toUpperCase()} · REPLY`);
          setStageMessage(effectiveRec.summary);
          setStageHint("");
        } else if (srModeRef.current !== "command") {
          setStageMode("hidden");
        }
        scrollToEndSoon();
      };

      const shouldSpeak =
        settingsRef.current.autoSpeak &&
        Boolean(effectiveRec.summary) &&
        !spokenTurnIdsRef.current.has(effectiveRec.turn_id);

      if (shouldSpeak && effectiveRec.summary) {
        spokenTurnIdsRef.current.add(effectiveRec.turn_id);
        if (spokenTurnIdsRef.current.size > 40) {
          const first = spokenTurnIdsRef.current.values().next().value;
          if (first) spokenTurnIdsRef.current.delete(first);
        }
        speakReplyRef.current?.(
          effectiveRec.summary,
          effectiveRec.status === "ok",
          preloaded,
          commitCompletedTurn
        );
      } else {
        commitCompletedTurn();
        if (effectiveRec.status === "ok") {
          afterSpeechDoneRef.current?.(true);
        }
      }
    };

    const reconcileStateFromHost = (st: HostState) => {
      setHostState(st);
      syncHostProfileRef.current?.(st);
      setConnState(st.running ? "busy" : "online");

      const fl = inFlightRef.current;
      const hist = st.history || [];
      if (fl && hist.length > 0) {
        const match = [...hist].reverse().find((r) => {
          if (fl.clientReqId && r.client_req_id && r.client_req_id === fl.clientReqId) return true;
          if (fl.turnId && r.turn_id === fl.turnId) return true;
          if (
            r.prompt &&
            r.prompt.trim().toLowerCase() === fl.prompt.trim().toLowerCase() &&
            Number(r.ts || 0) * 1000 >= fl.sentAt - 20000
          ) {
            return true;
          }
          return false;
        });

        if (match) {
          if (match.status === "running") {
            fl.turnId = match.turn_id;
            activeTurnIdRef.current = match.turn_id;
            if (srModeRef.current !== "command") {
              setStageMode("processing");
              setStageLabel("WORKING");
              setStageMessage(match.step_status || "Processing your request…");
            }
            return;
          }
          // Never finalize a status=ok turn from get_state while its summary is still empty!
          const hasText = Boolean((match.summary || "").trim() || (match.raw_output || "").trim());
          if (match.status === "ok" && !hasText) {
            return;
          }
          if (!deliveredTurnIdsRef.current.has(match.turn_id) || !deliveredSummaryRef.current.get(match.turn_id)) {
            deliverCompletedTurn(match);
            return;
          }
        }
      }

      if (!st.running) {
        setApprovalExcerpt("");
        // Only clear processing stage if no brand-new prompt is still in its first 3s flight window
        const recentFlight = fl && Date.now() - fl.sentAt < 3500;
        if (!recentFlight) {
          if (fl) {
            stopInFlightPoll();
            inFlightRef.current = null;
          }
          if (srModeRef.current !== "command") {
            setStageMode((cur) => (cur === "processing" ? "hidden" : cur));
          }
        }
      }
    };

    const cli = new VoiceRelayClient({
      onStatusChange: (st) => {
        setConnState(st);
      },
      onConnected: async (info) => {
        setEncrypted(info.e2ee);
        setConnectError(null);
        setConnectOpen(false);
        haptics.success();
        const cur = activeDeviceRef.current;
        if (cur) {
          const updated: SavedDevice = {
            ...cur,
            device_id: info.device_id,
            device_name: info.device_name || cur.device_name || info.device_id,
          };
          setActiveDevice(updated);
          const list = await upsertSavedDevice(updated);
          setSavedDevices(list);
        }
        if (info.state && info.state.harnesses) {
          reconcileStateFromHost(info.state as HostState);
        }
      },
      onAuthFailed: (errMsg) => {
        haptics.error();
        setConnectError(errMsg);
        setConnectOpen(true);
      },
      onMessage: (msg) => {
        if (msg.type === "client_pong") {
          const fl = inFlightRef.current;
          const lastDone = String(msg.last_completed_turn_id || "");
          if (fl && !msg.running && lastDone && !deliveredTurnIdsRef.current.has(lastDone)) {
            clientRef.current?.send({ type: "get_state" });
          } else if (fl && !msg.running && Date.now() - fl.sentAt > 4000) {
            clientRef.current?.send({ type: "get_state" });
          }
          return;
        }
        if (msg.type === "host_offline") {
          setConnState("offline");
          haptics.warning();
          flashToast("PC offline — waiting for reconnect…", 4000);
          return;
        }
        if (msg.type === "host_online") {
          setConnState((prev) => {
            if (prev === "offline") {
              haptics.success();
              flashToast("PC back online", 2200);
            }
            return "online";
          });
          if (msg.state && msg.state.harnesses) {
            reconcileStateFromHost(msg.state as HostState);
          }
          return;
        }
        if (msg.type === "state_update" && msg.state) {
          reconcileStateFromHost(msg.state as HostState);
          return;
        }
        if (msg.type === "turn_start") {
          lastActivityRef.current = Date.now();
          activeTurnIdRef.current = msg.turn_id;
          if (inFlightRef.current) {
            inFlightRef.current.turnId = msg.turn_id;
          }
          setConnState("busy");
          setApprovalExcerpt("");
          if (srModeRef.current !== "command") {
            setStageMode("processing");
            setStageLabel("WORKING");
            setStageMessage("Processing your request…");
            setStageHint("");
          }
          const rec: TurnRecord = {
            turn_id: msg.turn_id,
            client_req_id: msg.client_req_id || inFlightRef.current?.clientReqId,
            ts: Math.floor(Date.now() / 1000),
            harness: msg.harness,
            harness_label: "Voice Harness",
            prompt: msg.prompt,
            raw_output: "",
            summary: "",
            status: "running",
            source: msg.source || "text",
            step_status: "Thinking…",
            step_trail: [],
          };
          setHostState((prev) =>
            prev
              ? { ...prev, running: true, history: [...(prev.history || []), rec] }
              : prev
          );
          scrollToEndSoon();
          return;
        }
        if (msg.type === "chunk") {
          setHostState((prev) => {
            if (!prev) return prev;
            const history = (prev.history || []).map((r) =>
              r.turn_id === msg.turn_id
                ? { ...r, raw_output: (r.raw_output || "") + (msg.text || "") }
                : r
            );
            return { ...prev, history };
          });
          return;
        }
        if (msg.type === "step_status") {
          const nextStep = String(msg.text || "");
          if (srModeRef.current !== "command") {
            setStageMode("processing");
            setStageLabel("WORKING");
            setStageMessage(nextStep || "Working on your PC…");
          }
          setHostState((prev) => {
            if (!prev) return prev;
            const history = (prev.history || []).map((r) => {
              if (r.turn_id !== msg.turn_id) return r;
              const trail = [...(r.step_trail || [])];
              if (
                r.step_status &&
                r.step_status !== nextStep &&
                r.step_status !== "Thinking…" &&
                !trail.includes(r.step_status)
              ) {
                trail.push(r.step_status);
              }
              return { ...r, step_status: nextStep, step_trail: trail };
            });
            return { ...prev, history };
          });
          return;
        }
        if (msg.type === "screenshot" && msg.png_b64) {
          setHostState((prev) => {
            if (!prev) return prev;
            const history = (prev.history || []).map((r) =>
              r.turn_id === msg.turn_id
                ? {
                    ...r,
                    screenshot_b64: msg.png_b64,
                    active_window: msg.active_window || "",
                  }
                : r
            );
            return { ...prev, history };
          });
          return;
        }
        if (msg.type === "approval_needed") {
          haptics.warning();
          setApprovalExcerpt(msg.prompt_excerpt || "Confirm action on your PC");
          if (settingsRef.current.autoSpeak) {
            speakReplyRef.current?.("Approval needed on your PC.", false);
          }
          return;
        }
        if (msg.type === "turn_complete" && msg.record) {
          const rec = msg.record as TurnRecord;
          const preloaded = msg.tts_audio_b64
            ? { b64: String(msg.tts_audio_b64), mime: String(msg.tts_mime || "audio/wav") }
            : undefined;
          deliverCompletedTurn(rec, preloaded);
          return;
        }
        if (msg.type === "proactive_alert") {
          haptics.warning();
          const alertText = String(msg.message || msg.title || "PC Alert");
          flashToast(alertText, 5000);
          if (settingsRef.current.autoSpeak && alertText) {
            speakReplyRef.current?.(alertText, false);
          }
          return;
        }
        if (msg.type === "error" && msg.error) {
          stopInFlightPoll();
          inFlightRef.current = null;
          haptics.error();
          if (srModeRef.current !== "command") setStageMode("hidden");
          flashToast(String(msg.error), 4000);
        }
      },
    });
    clientRef.current = cli;
    return () => {
      stopInFlightPoll();
      clearVoiceTimers();
      stopWakeTimer();
      cli.disconnect(true);
      stopAllSpeech();
      try {
        ExpoSpeechRecognitionModule.abort();
      } catch {}
    };
  }, [clearVoiceTimers, flashToast, scrollToEndSoon, stopInFlightPoll, stopWakeTimer]);

  const connectToDevice = useCallback(
    async (deviceId: string, pin: string, relayUrl: string, name?: string) => {
      setConnectError(null);
      const dev: SavedDevice = {
        device_id: deviceId,
        pin,
        device_name: name || deviceId,
        relay_url: normalizeRelayHttp(relayUrl || DEFAULT_RELAY_HTTP),
      };
      setActiveDevice(dev);
      activeDeviceRef.current = dev;
      setConnState("connecting");
      // Fire-and-forget connection so UI immediately transitions to Home ("Connecting…")
      clientRef.current?.connect(dev).catch(() => {});
    },
    []
  );

  // Instant Boot: NEVER block SplashScreen.hideAsync() on network/PBKDF2!
  useEffect(() => {
    let mounted = true;
    (async () => {
      const [devs, lastId, loadedSettings] = await Promise.all([
        loadSavedDevices(),
        loadLastDeviceId(),
        loadSettings(),
      ]);
      if (!mounted) return;
      setSavedDevices(devs);
      setSettings(loadedSettings);
      settingsRef.current = loadedSettings;

      // Check initial deep link (QR opened via OS camera OR voiceharness://listen shortcut)
      const initialUrl = await Linking.getInitialURL().catch(() => null);
      const isListenLink = Boolean(initialUrl && /^voiceharness:\/\/listen\b/i.test(initialUrl));
      const parsedLink = initialUrl && !isListenLink ? parsePairingQr(initialUrl) : null;
      const pendingIntent = VhNative.consumePendingSummon();
      if (pendingIntent) {
        pendingSummonActionRef.current = pendingIntent;
      } else if (isListenLink) {
        pendingSummonActionRef.current = { mode: "listen" };
      }

      if (parsedLink) {
        connectToDevice(parsedLink.device_id, parsedLink.pin, parsedLink.relay_url);
      } else {
        const last = devs.find((d) => d.device_id === lastId) || devs[0];
        if (last) {
          connectToDevice(
            last.device_id,
            last.pin,
            last.relay_url || loadedSettings.relayUrl,
            last.device_name
          );
        } else {
          setConnectOpen(true);
        }
      }
      if (Platform.OS === "android" && loadedSettings.autoWakeUp && loadedSettings.backgroundWake) {
        VhNative.startAndroidWakeService(loadedSettings.agentName || "Mic").catch(() => {});
      }
      setBootLoaded(true);
      // Immediately reveal app (0s cold-start delay!)
      SplashScreen.hideAsync().catch(() => {});
    })();

    const sub = Linking.addEventListener("url", ({ url }) => {
      if (/^voiceharness:\/\/listen\b/i.test(url)) {
        pendingSummonActionRef.current = { mode: "listen" };
        setTimeout(() => executePendingSummonIfReady(), 180);
        return;
      }
      const parsed = parsePairingQr(url);
      if (parsed) {
        haptics.success();
        connectToDevice(parsed.device_id, parsed.pin, parsed.relay_url);
      }
    });
    return () => {
      mounted = false;
      sub.remove();
    };
  }, [connectToDevice, executePendingSummonIfReady]);

  // Execute any queued Siri / Action Button / Quick Settings Tile summon as soon as connected
  useEffect(() => {
    if (connState === "online" || connState === "busy") {
      executePendingSummonIfReady();
    }
  }, [connState, executePendingSummonIfReady]);

  // Auto-Return Home idle timer
  useEffect(() => {
    const iv = setInterval(() => {
      const mins = settingsRef.current.idleMinutes;
      if (mins <= 0) return;
      if (!hostState || hostState.running || !hostState.history?.length) return;
      if (Date.now() - lastActivityRef.current >= mins * 60 * 1000) {
        clientRef.current?.send({ type: "new_session" });
        setStageMode("hidden");
        lastActivityRef.current = Date.now();
      }
    }, 30000);
    return () => clearInterval(iv);
  }, [hostState]);

  const retryFailedTurn = useCallback(
    async (turn: TurnRecord) => {
      const cli = clientRef.current;
      const ready = cli ? await cli.waitForReady(4500) : false;
      if (!ready || !cli?.isOpen()) {
        cli?.ensureConnected();
        haptics.warning();
        flashToast("Reconnecting to PC — tap Retry again in a moment", 2800);
        return;
      }
      setHostState((prev) =>
        prev ? { ...prev, history: (prev.history || []).filter((r) => r.turn_id !== turn.turn_id) } : prev
      );
      if (turn._retryAudioB64) {
        setStageMode("processing");
        setStageLabel("PROCESSING · AI REFINE");
        setStageMessage("Transcribing saved audio…");
        try {
          const res = await cli.rpc<{ ok?: boolean; text?: string; error?: string }>(
            { type: "transcribe", audio_b64: turn._retryAudioB64, mime_type: "audio/mp4" },
            30000
          );
          if (res?.ok && res.text?.trim()) {
            let finalPrompt = quickLocalCorrect(res.text.trim());
            if (settingsRef.current.autoCorrect && finalPrompt.split(/\s+/).length >= 2) {
              try {
                const refRes = await cli.rpc<{ ok?: boolean; text?: string }>(
                  { type: "refine_transcript", text: finalPrompt },
                  3500
                );
                if (refRes?.ok && refRes.text?.trim()) finalPrompt = refRes.text.trim();
              } catch {}
            }
            await sendPrompt(finalPrompt, "voice");
          } else {
            setStageMode("hidden");
            logFailedTurn("", "voice", res?.error || "Could not transcribe — tap Retry.", turn._retryAudioB64);
          }
        } catch (e: any) {
          setStageMode("hidden");
          logFailedTurn("", "voice", e?.message || "Connection error — tap Retry.", turn._retryAudioB64);
        }
        return;
      }
      await sendPrompt(turn.prompt, turn.source === "voice" ? "voice" : "text");
    },
    [flashToast, logFailedTurn, sendPrompt]
  );

  const handleQrScanned = useCallback(
    (pairing: ParsedQrPairing) => {
      setScannerOpen(false);
      setConnectOpen(false);
      flashToast(`Connecting to ${pairing.device_id}…`, 2500);
      connectToDevice(pairing.device_id, pairing.pin, pairing.relay_url);
    },
    [connectToDevice, flashToast]
  );

  const handlePeekScreen = useCallback(async () => {
    const cli = clientRef.current;
    setInspector({
      visible: true,
      title: liveHomeFrame?.title || "PC Screen",
      imageB64: liveHomeFrame?.b64,
      imageMime: liveHomeFrame?.mime,
      textContent: liveHomeFrame?.b64 ? undefined : "Capturing encrypted screenshot…",
      kind: "screen",
    });
    try {
      const res = await cli?.rpc<{
        ok?: boolean;
        png_b64?: string;
        jpeg_b64?: string;
        mime_type?: string;
        active_window?: string;
        error?: string;
      }>({ type: "screen_peek" }, 20000);
      const imgB64 = res?.png_b64 || res?.jpeg_b64;
      if (imgB64) {
        const mime = res?.mime_type || "image/jpeg";
        const title = res?.active_window || "PC Screen";
        setLiveHomeFrame({ b64: imgB64, mime, title });
        setInspector({
          visible: true,
          title,
          imageB64: imgB64,
          imageMime: mime,
          kind: "screen",
        });
      } else {
        setInspector({
          visible: true,
          title: "PC Screen",
          textContent: res?.error || "Unable to capture screen.",
          kind: "screen",
        });
      }
    } catch (e: any) {
      setInspector({
        visible: true,
        title: "PC Screen",
        textContent: e?.message || "Screenshot timed out.",
        kind: "screen",
      });
    }
  }, [liveHomeFrame]);

  const handleOpenArchive = useCallback(
    (arch: SessionArchive) => {
      setHistoryOpen(false);
      stopAllSpeech();
      setSpeakingState(false);
      stopInFlightPoll();
      inFlightRef.current = null;
      activeTurnIdRef.current = null;
      setStageMode("hidden");
      const restoredTurns = Array.isArray(arch.turns) ? arch.turns : [];
      setHostState((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          running: false,
          history: restoredTurns,
          archives: (prev.archives || []).filter((a) => a.id !== arch.id),
        };
      });
      clientRef.current?.send({ type: "restore_archive", archive_id: arch.id });
      scrollToEndSoon();
      flashToast("Session loaded — ask a follow-up", 2200);
    },
    [flashToast, scrollToEndSoon, stopInFlightPoll]
  );

  const handleToggleHomeLiveStream = useCallback(async () => {
    haptics.selection();
    const nextEnabled = !settingsRef.current.livePreviewEnabled;
    const next = { ...settingsRef.current, livePreviewEnabled: nextEnabled };
    await updateSettingsPersist(next);
    if (!nextEnabled) {
      setLiveHomeFrame(null);
      flashToast("Desktop live stream OFF", 1800);
    } else {
      flashToast("Desktop live stream ON", 1800);
    }
  }, [flashToast, updateSettingsPersist]);

  const handleGitDiff = useCallback(async () => {
    setInspector({ visible: true, title: "Git Status & Diff", textContent: "Checking workspace…", kind: "diff" });
    try {
      const res = await clientRef.current?.rpc<{ text?: string }>({ type: "git_diff" }, 15000);
      setInspector({
        visible: true,
        title: "Git Status & Diff",
        textContent: res?.text || "Working tree clean.",
        kind: "diff",
      });
    } catch (e: any) {
      setInspector({
        visible: true,
        title: "Git Status & Diff",
        textContent: e?.message || "Could not read git status.",
        kind: "diff",
      });
    }
  }, []);

  const handleToggleAutoWake = useCallback(async () => {
    haptics.selection();
    const nextWake = !settingsRef.current.autoWakeUp;
    if (nextWake && isNativeSrSupported()) {
      const perm = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
      if (!perm.granted) {
        haptics.error();
        flashToast("Microphone & speech permission required for Hey Mic", 3200);
        return;
      }
    }
    const next: AppSettings = {
      ...settingsRef.current,
      autoWakeUp: nextWake,
      backgroundWake: nextWake ? settingsRef.current.backgroundWake : false,
    };
    await updateSettingsPersist(next);
    if (!nextWake) {
      stopWakeListener();
      if (Platform.OS === "android") {
        VhNative.stopAndroidWakeService().catch(() => {});
      }
      flashToast("Always-On & Background Hey Mic OFF", 2000);
    } else {
      if (Platform.OS === "android" && next.backgroundWake) {
        VhNative.startAndroidWakeService(next.agentName || "Mic").catch(() => {});
      }
      const { display } = getWakeMatchers(next.agentName, next.wakeWords);
      flashToast(`Listening for "${display[0] || "Hey Mic"}"`, 2200);
      scheduleWakeStart(350);
    }
  }, [flashToast, scheduleWakeStart, stopWakeListener, updateSettingsPersist]);

  const handleToggleBackgroundWake = useCallback(
    async (enabled: boolean) => {
      if (Platform.OS !== "android") return;
      if (enabled && isNativeSrSupported()) {
        const perm = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
        if (!perm.granted) {
          haptics.error();
          flashToast("Microphone permission required for background Hey Mic", 3200);
          return;
        }
      }
      const next: AppSettings = {
        ...settingsRef.current,
        backgroundWake: enabled,
        autoWakeUp: enabled ? true : settingsRef.current.autoWakeUp,
      };
      await updateSettingsPersist(next);
      if (enabled) {
        const ok = await VhNative.startAndroidWakeService(next.agentName || "Mic");
        flashToast(
          ok
            ? `Home-Screen "Hey ${next.agentName || "Mic"}" active`
            : "Enable notifications to keep background wake active",
          3000
        );
        scheduleWakeStart(350);
      } else {
        await VhNative.stopAndroidWakeService();
        flashToast("Background Home-Screen wake OFF", 2000);
      }
    },
    [flashToast, scheduleWakeStart, updateSettingsPersist]
  );

  const handleDownloadOfflineSpeech = useCallback(async () => {
    if (Platform.OS !== "android" || !isNativeSrSupported()) return;
    try {
      const res = await ExpoSpeechRecognitionModule.androidTriggerOfflineModelDownload({
        locale: "en-US",
      });
      if (res?.status === "download_success") {
        androidOfflineReadyRef.current = true;
        setOfflineSpeechReady(true);
        flashToast("Offline speech pack installed — zero chimes!", 3000);
      } else if (res?.status === "download_scheduled") {
        flashToast("Offline English speech download scheduled", 3200);
      } else {
        flashToast("Select English (US) in the offline download dialog", 3400);
      }
      setTimeout(() => checkAndroidOfflineSpeech(), 4000);
    } catch {
      flashToast("Could not trigger offline speech download on this device", 3200);
    }
  }, [checkAndroidOfflineSpeech, flashToast]);

  const handleNewSession = useCallback(() => {
    haptics.tap();
    stopAllSpeech();
    setSpeakingState(false);
    stopInFlightPoll();
    inFlightRef.current = null;
    activeTurnIdRef.current = null;
    lastReplyAudioRef.current = null;
    setApprovalExcerpt("");
    setStageMode("hidden");
    // Optimistically clear local feed right back to Home on the VERY FIRST tap (even offline!)
    setHostState((prev) => (prev ? { ...prev, running: false, history: [] } : prev));
    const cli = clientRef.current;
    if (cli?.isOpen()) {
      cli.send({ type: "new_session" });
    } else {
      cli?.ensureConnected();
    }
  }, [stopInFlightPoll]);

  const connected = connState === "online" || connState === "busy";
  const busy = connState === "busy" || Boolean(hostState?.running);
  const turns = hostState?.history || [];
  const archives = hostState?.archives || [];
  const agentName = (settings.agentName || "Mic").trim() || "Mic";
  const wakeDisplay = getWakeMatchers(agentName, settings.wakeWords).display[0] || `Hey ${agentName}`;

  // Home Desktop Live Stream auto-refresh (ON by default; pauses when speaking, modal open, or backgrounded)
  useEffect(() => {
    const shouldStream =
      appActive &&
      connected &&
      turns.length === 0 &&
      settings.livePreviewEnabled &&
      !isListening &&
      !scannerOpen &&
      !connectOpen &&
      !controlsOpen &&
      !settingsOpen &&
      !historyOpen &&
      !inspector.visible;

    if (!connected || !settings.livePreviewEnabled) {
      setLiveHomeFrame(null);
    }
    if (!shouldStream) return;

    let cancelled = false;
    const pullFrame = async () => {
      if (cancelled || liveHomeBusyRef.current) return;
      const cli = clientRef.current;
      if (!cli?.isOpen()) return;
      liveHomeBusyRef.current = true;
      try {
        const res = await cli.rpc<{
          ok?: boolean;
          png_b64?: string;
          jpeg_b64?: string;
          mime_type?: string;
          active_window?: string;
        }>({ type: "screen_peek" }, 9000);
        if (cancelled) return;
        const imgB64 = res?.png_b64 || res?.jpeg_b64;
        if (imgB64) {
          setLiveHomeFrame({
            b64: imgB64,
            mime: res?.mime_type || "image/jpeg",
            title: res?.active_window || activeDeviceRef.current?.device_name || "PC Desktop",
          });
        }
      } catch {
        // Ignore transient timeout while streaming
      } finally {
        liveHomeBusyRef.current = false;
      }
    };

    pullFrame();
    const iv = setInterval(pullFrame, 2600);
    return () => {
      cancelled = true;
      clearInterval(iv);
    };
  }, [
    appActive,
    connected,
    turns.length,
    settings.livePreviewEnabled,
    isListening,
    scannerOpen,
    connectOpen,
    controlsOpen,
    settingsOpen,
    historyOpen,
    inspector.visible,
  ]);

  // NEVER flash "Pair your PC to begin" when a PC is already saved, active, or connecting!
  const needsInitialPairing =
    bootLoaded && !activeDevice && savedDevices.length === 0 && connState !== "connecting";

  const dotColor =
    connState === "online"
      ? COLORS.accent
      : connState === "busy"
      ? COLORS.cyan
      : connState === "connecting"
      ? COLORS.warn
      : COLORS.danger;

  return (
    <SafeAreaView style={styles.safe} edges={["top", "bottom"]}>
      <StatusBar style="light" />

      {/* Top Bar: Home shows Online/Connecting/Offline pill; Active feed shows Mic + Voice Harness */}
      <View style={styles.topBar}>
        {turns.length === 0 ? (
          <Pressable
            style={[
              styles.connPill,
              connected && { borderColor: COLORS.accentBorder, backgroundColor: COLORS.accentDim },
              busy && { borderColor: "rgba(56,189,248,0.45)", backgroundColor: "rgba(56,189,248,0.1)" },
            ]}
            onPress={() => {
              haptics.tap();
              if (!connected) setConnectOpen(true);
            }}
          >
            <View style={[styles.dot, { backgroundColor: dotColor }]} />
            <Text
              style={[
                styles.connPillText,
                {
                  color:
                    connState === "online"
                      ? COLORS.accent
                      : connState === "busy"
                      ? COLORS.cyan
                      : connState === "connecting"
                      ? COLORS.warn
                      : COLORS.muted,
                },
              ]}
            >
              {connState === "online"
                ? "Online"
                : connState === "busy"
                ? "Working"
                : connState === "connecting"
                ? "Connecting…"
                : "Offline"}
            </Text>
          </Pressable>
        ) : (
          <Pressable
            style={styles.brandBtn}
            onPress={() => {
              if (!busy) {
                handleNewSession();
              }
            }}
          >
            <Ionicons name="mic" size={20} color={dotColor} />
            <Text style={styles.brandTitle} numberOfLines={1}>
              Voice Harness
            </Text>
          </Pressable>
        )}

        <View style={styles.topRight}>
          {turns.length > 0 && !busy && (
            <Pressable
              style={styles.newPill}
              onPress={handleNewSession}
            >
              <Ionicons name="add" size={14} color={COLORS.text} />
              <Text style={styles.newPillText}>New</Text>
            </Pressable>
          )}
          <Pressable
            style={styles.qrTopBtn}
            onPress={() => {
              haptics.tap();
              setScannerOpen(true);
            }}
            accessibilityLabel="Scan PC QR code with camera"
          >
            <Ionicons name="qr-code-outline" size={17} color={COLORS.accent} />
          </Pressable>
          <Pressable
            style={styles.menuBtn}
            onPress={() => {
              haptics.tap();
              setControlsOpen(true);
            }}
            accessibilityLabel="Open Controls menu"
          >
            <Ionicons name="ellipsis-horizontal" size={18} color={COLORS.text} />
          </Pressable>
        </View>
      </View>

      {/* Approval Action Banner (only shown when PC requests explicit Approve / Deny) */}
      {!!approvalExcerpt && (
        <View style={[styles.banner, styles.bannerApproval]}>
          <Text style={styles.bannerText} numberOfLines={2}>
            Approval: {approvalExcerpt}
          </Text>
          <View style={styles.bannerActions}>
            <Pressable
              style={[styles.bannerBtn, styles.bannerApprove]}
              onPress={() => {
                haptics.success();
                clientRef.current?.send({ type: "approve" });
                setApprovalExcerpt("");
              }}
            >
              <Text style={styles.bannerApproveText}>Approve</Text>
            </Pressable>
            <Pressable
              style={styles.bannerBtn}
              onPress={() => {
                haptics.warning();
                clientRef.current?.send({ type: "deny" });
                setApprovalExcerpt("");
              }}
            >
              <Text style={styles.bannerBtnText}>Deny</Text>
            </Pressable>
            <Pressable
              style={[styles.bannerBtn, styles.bannerStop]}
              onPress={() => {
                haptics.orbStop();
                performPolishedInterrupt();
              }}
            >
              <Text style={styles.bannerStopText}>Stop</Text>
            </Pressable>
          </View>
        </View>
      )}

      {/* Main Content Feed or Pure-Black Minimalist Home Stage */}
      <KeyboardAvoidingView
        style={[{ flex: 1 }, isTablet && { alignSelf: "center", width: "100%", maxWidth: 720 }]}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        keyboardVerticalOffset={0}
      >
        <ScrollView
          ref={scrollRef}
          style={styles.feed}
          contentContainerStyle={[
            styles.feedContent,
            turns.length === 0 && styles.feedCentered,
          ]}
          keyboardShouldPersistTaps="handled"
        >
          {turns.length === 0 ? (
            <View style={styles.emptyStage}>
              <View style={styles.heroBrand}>
                <Ionicons name="mic" size={50} color={COLORS.accent} />
                <Text style={styles.heroBrandName}>Voice Harness</Text>
              </View>

              <View style={styles.homeLower}>
                {needsInitialPairing ? (
                  <>
                    <Text style={[styles.emptyTitle, isCompact && { fontSize: 18 }]}>
                      Pair your PC to begin
                    </Text>
                    <View style={styles.emptyActions}>
                      <Pressable
                        style={styles.emptyPrimaryBtn}
                        onPress={() => {
                          haptics.orbStart();
                          setScannerOpen(true);
                        }}
                      >
                        <Ionicons name="camera-outline" size={18} color={COLORS.bg} />
                        <Text style={styles.emptyPrimaryText}>Scan PC QR</Text>
                      </Pressable>
                      <Pressable
                        style={styles.emptySecBtn}
                        onPress={() => {
                          haptics.tap();
                          setConnectOpen(true);
                        }}
                      >
                        <Text style={styles.emptySecText}>Use Passcode</Text>
                      </Pressable>
                    </View>
                  </>
                ) : (
                  <>
                    {settings.autoWakeUp && (
                      <View style={styles.wakeChip}>
                        <View
                          style={[
                            styles.wakeDot,
                            { backgroundColor: wakeArmed ? COLORS.accent : COLORS.warn },
                          ]}
                        />
                        <Text style={styles.wakeChipText}>
                          Listening for “{wakeDisplay}”
                        </Text>
                      </View>
                    )}
                    <Text style={[styles.emptyTitle, isCompact && { fontSize: 17 }]}>
                      {connState === "connecting"
                        ? `Connecting to ${activeDevice?.device_name || "your PC"}…`
                        : "Say something like…"}
                    </Text>
                    <View style={styles.ideasList}>
                      {[0, 1, 2].map((offset) => {
                        const idea =
                          HOME_SUGGESTIONS[(suggestionIdx + offset) % HOME_SUGGESTIONS.length];
                        return (
                          <Text
                            key={idea}
                            style={[
                              styles.floatingIdeaText,
                              offset === 0 && { color: COLORS.textSecondary },
                              offset === 1 && { color: "rgba(212,212,216,0.72)" },
                              offset === 2 && { color: "rgba(161,161,170,0.58)" },
                            ]}
                          >
                            “{idea}”
                          </Text>
                        );
                      })}
                    </View>

                    {/* Home Desktop Live Stream (between suggestions & mic orb; ON by default) */}
                    {connected && settings.livePreviewEnabled && (
                      <Pressable
                        style={styles.liveStreamCard}
                        onPress={() => {
                          haptics.tap();
                          if (liveHomeFrame?.b64) {
                            setInspector({
                              visible: true,
                              title: liveHomeFrame.title || "PC Screen",
                              imageB64: liveHomeFrame.b64,
                              imageMime: liveHomeFrame.mime,
                              kind: "screen",
                            });
                          } else {
                            handlePeekScreen();
                          }
                        }}
                        accessibilityLabel="Open fullscreen PC desktop view"
                      >
                        {liveHomeFrame?.b64 ? (
                          <Image
                            source={{
                              uri: `data:${liveHomeFrame.mime || "image/jpeg"};base64,${liveHomeFrame.b64}`,
                            }}
                            style={styles.liveStreamImg}
                            resizeMode="cover"
                          />
                        ) : (
                          <View style={styles.liveStreamPlaceholder}>
                            <Ionicons name="desktop-outline" size={22} color={COLORS.muted} />
                            <Text style={styles.livePlaceholderText}>
                              Connecting live desktop view…
                            </Text>
                          </View>
                        )}
                        <View style={styles.liveBadge}>
                          <View style={styles.liveDot} />
                          <Text style={styles.liveBadgeText} numberOfLines={1}>
                            LIVE · {liveHomeFrame?.title || activeDevice?.device_name || "Desktop"}
                          </Text>
                        </View>
                        <View style={styles.liveExpandBadge}>
                          <Ionicons name="expand-outline" size={13} color={COLORS.text} />
                        </View>
                      </Pressable>
                    )}
                  </>
                )}
              </View>
            </View>
          ) : (
            // NEVER hide the latest or stopped prompt from the feed!
            turns.map((t) => (
              <TurnCard
                key={t.turn_id}
                turn={t}
                onSpeak={(txt) => speakReply(txt, false)}
                onPreviewImage={(b64, title) =>
                  setInspector({ visible: true, title: title || "PC Screen", imageB64: b64 })
                }
                onRetry={retryFailedTurn}
              />
            ))
          )}
        </ScrollView>

        {/* Manual Typing Drawer (Toggled via Keyboard Button) */}
        {typingOpen && (
          <View style={styles.typeDrawer}>
            <TextInput
              style={styles.typeInput}
              value={promptText}
              onChangeText={setPromptText}
              placeholder={`Ask ${agentName} anything…`}
              placeholderTextColor={COLORS.muted}
              multiline
              maxLength={2000}
              returnKeyType="send"
              blurOnSubmit={false}
              onSubmitEditing={() => {
                if (promptText.trim()) {
                  haptics.tap();
                  const p = promptText;
                  setPromptText("");
                  sendPrompt(p, "text");
                }
              }}
            />
            <Pressable
              style={[
                styles.sendBtn,
                (!promptText.trim() || !connected) && { opacity: 0.4 },
              ]}
              disabled={!promptText.trim() || !connected}
              onPress={() => {
                haptics.tap();
                const p = promptText;
                setPromptText("");
                sendPrompt(p, "text");
              }}
            >
              <Ionicons name="arrow-up" size={20} color={COLORS.bg} />
            </Pressable>
          </View>
        )}

        {/* Unified Bottom Message Box + Voice Orb Dock */}
        <VoiceOrb
          stageMode={stageMode}
          stageLabel={stageLabel}
          stageMessage={stageMessage}
          stageHint={stageHint}
          agentName={agentName}
          recording={isListening}
          hasSpeech={hasSpeech}
          busy={busy}
          connected={connected}
          autoWakeUp={settings.autoWakeUp}
          livePreviewEnabled={turns.length === 0 ? settings.livePreviewEnabled : false}
          micLevel={micLevel}
          elapsedSec={elapsedSec}
          statusToast={statusToast}
          typingOpen={typingOpen}
          muted={!settings.autoSpeak}
          speaking={isSpeaking}
          onPressOrb={handleOrbPress}
          onSendVoice={handleSendVoice}
          onCancelVoice={cancelVoiceCommand}
          onStopRunning={() => {
            haptics.orbStop();
            performPolishedInterrupt();
          }}
          onStopSpeaking={() => {
            haptics.orbStop();
            stopAllSpeech();
            setSpeakingState(false);
            if (settingsRef.current.autoWakeUp) {
              scheduleWakeStart(450);
            }
          }}
          onToggleWake={handleToggleAutoWake}
          onPeekScreen={turns.length === 0 ? handleToggleHomeLiveStream : handlePeekScreen}
          onToggleTyping={() => {
            haptics.selection();
            setTypingOpen((v) => !v);
          }}
          onToggleMute={() => {
            haptics.selection();
            const nextAuto = !settings.autoSpeak;
            if (!nextAuto) {
              stopAllSpeech();
              setSpeakingState(false);
            }
            updateSettingsPersist({ ...settings, autoSpeak: nextAuto });
            flashToast(nextAuto ? "AI voice unmuted" : "AI voice muted (text only)", 2000);
          }}
          onOpenWorkspace={() => {
            haptics.tap();
            setWorkspaceOpen(true);
          }}
          onRespeak={() => {
            if (!stageMessage) return;
            haptics.tap();
            const cached =
              lastReplyAudioRef.current?.text === stageMessage
                ? lastReplyAudioRef.current
                : undefined;
            speakReply(stageMessage, false, cached);
          }}
          onDismissReply={() => {
            haptics.tap();
            setStageMode("hidden");
          }}
        />
      </KeyboardAvoidingView>

      {/* Modals */}
      <ConnectModal
        visible={connectOpen}
        canDismiss={connected || savedDevices.length > 0}
        savedDevices={savedDevices}
        defaultRelayUrl={settings.relayUrl}
        connecting={connState === "connecting"}
        errorMessage={connectError}
        onClose={() => setConnectOpen(false)}
        onOpenScanner={() => {
          setConnectOpen(false);
          setScannerOpen(true);
        }}
        onConnect={connectToDevice}
        onDeleteSaved={async (did) => {
          const next = await removeSavedDevice(did);
          setSavedDevices(next);
          const normId = (v?: string | null) => String(v || "").replace(/\D/g, "");
          const curId = normId(activeDeviceRef.current?.device_id || activeDevice?.device_id);
          if (curId && curId === normId(did)) {
            stopAllSpeech();
            setSpeakingState(false);
            stopInFlightPoll();
            inFlightRef.current = null;
            activeTurnIdRef.current = null;
            stopWakeListener();
            clientRef.current?.disconnect(true);
            setActiveDevice(null);
            activeDeviceRef.current = null;
            setHostState(null);
            setEncrypted(false);
            setLiveHomeFrame(null);
            setStageMode("hidden");
            setConnState("disconnected");
            setConnectError(null);
            setConnectOpen(true);
            flashToast("Disconnected and removed PC", 2200);
          }
        }}
      />

      <QrScannerModal
        visible={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScanned={handleQrScanned}
      />

      <ControlsDrawer
        visible={controlsOpen}
        settings={settings}
        archiveCount={archives.length}
        deviceLabel={activeDevice ? `${activeDevice.device_name} (${activeDevice.device_id})` : ""}
        encrypted={encrypted}
        onClose={() => setControlsOpen(false)}
        onSwitchPc={() => setConnectOpen(true)}
        onScanQr={() => setScannerOpen(true)}
        onToggleAutoSpeak={() => {
          haptics.selection();
          const nextAuto = !settings.autoSpeak;
          if (!nextAuto) {
            stopAllSpeech();
            setSpeakingState(false);
          }
          updateSettingsPersist({ ...settings, autoSpeak: nextAuto });
        }}
        onToggleHandsFree={() => {
          haptics.selection();
          const nextHf = !settings.handsFree;
          updateSettingsPersist({ ...settings, handsFree: nextHf });
          flashToast(nextHf ? "Auto-Send on Silence ON" : "Auto-Send on Silence OFF", 1800);
        }}
        onToggleAutoCorrect={() => {
          haptics.selection();
          const nextAc = !settings.autoCorrect;
          updateSettingsPersist({ ...settings, autoCorrect: nextAc });
          flashToast(nextAc ? "Quick & Deep Correct ON" : "Quick & Deep Correct OFF", 1800);
        }}
        onToggleAutoWake={handleToggleAutoWake}
        onOpenHistory={() => setHistoryOpen(true)}
        onPeekScreen={handlePeekScreen}
        onGitDiff={handleGitDiff}
        onOpenSettings={() => setSettingsOpen(true)}
        onNewSession={handleNewSession}
      />

      <HistoryModal
        visible={historyOpen}
        archives={archives}
        onClose={() => setHistoryOpen(false)}
        onOpenArchive={handleOpenArchive}
        onDeleteArchive={(id) => clientRef.current?.send({ type: "delete_archive", archive_id: id })}
        onClearArchives={() => clientRef.current?.send({ type: "clear_archives" })}
        onSpeak={(txt) => speakReply(txt, false)}
      />

      <SettingsModal
        visible={settingsOpen}
        workspace={hostState?.workspace || ""}
        deviceId={activeDevice?.device_id}
        encrypted={encrypted}
        geminiReady={hostState?.gemini_ready}
        settings={settings}
        onClose={() => setSettingsOpen(false)}
        onApplyAll={({ workspace, userName, agentName: nextAgent, wakeWords, relayUrl }) => {
          const nextSettings: AppSettings = {
            ...settingsRef.current,
            userName,
            agentName: nextAgent,
            wakeWords,
            relayUrl: normalizeRelayHttp(relayUrl || DEFAULT_RELAY_HTTP),
          };
          updateSettingsPersist(nextSettings);
          clientRef.current?.send({
            type: "update_profile",
            user_name: userName,
            agent_name: nextAgent,
            wake_words: wakeWords,
            tts_gender: nextSettings.voiceGender || "female",
            tts_tone: nextSettings.voiceTone || "calm",
            voice_lang: nextSettings.voiceLang || "en-US",
          });
          if (workspace) {
            clientRef.current?.send({ type: "select", workspace });
          }
          flashToast("Settings applied", 1800);
        }}
        onUpdateSettings={(next) => {
          const prev = settingsRef.current;
          updateSettingsPersist(next);
          if (
            next.voiceGender !== prev.voiceGender ||
            next.voiceTone !== prev.voiceTone ||
            (next.voiceLang || "en-US") !== (prev.voiceLang || "en-US")
          ) {
            clientRef.current?.send({
              type: "update_profile",
              tts_gender: next.voiceGender || "female",
              tts_tone: next.voiceTone || "calm",
              voice_lang: next.voiceLang || "en-US",
            });
          }
        }}
        onRescan={() => {
          clientRef.current?.send({ type: "rescan" });
          flashToast("Rescanning PC workspace…", 1800);
        }}
        onClearFeed={() => {
          stopAllSpeech();
          setSpeakingState(false);
          setStageMode("hidden");
          setHostState((prev) => (prev ? { ...prev, running: false, history: [] } : prev));
          clientRef.current?.send({ type: "clear" });
        }}
        onToggleBackgroundWake={handleToggleBackgroundWake}
        offlineSpeechReady={offlineSpeechReady}
        onDownloadOfflineSpeech={handleDownloadOfflineSpeech}
        onTestInstantSummon={() => {
          setTimeout(() => startVoiceCommand(), 180);
        }}
        onPreviewVoice={(gender, tone) => {
          const sample =
            tone === "upbeat"
              ? `Hey! I'm ${agentName}, connected to your PC and ready to roll!`
              : `Hello. I'm ${agentName}, connected to your PC and ready whenever you are.`;
          settingsRef.current = { ...settingsRef.current, voiceGender: gender, voiceTone: tone };
          speakReply(sample, false);
        }}
      />

      <WorkspaceQuickModal
        visible={workspaceOpen}
        workspace={hostState?.workspace || ""}
        onClose={() => setWorkspaceOpen(false)}
        onListDirs={async (path) => {
          if (!clientRef.current?.isOpen()) {
            return { ok: false, error: "PC is offline" };
          }
          return await clientRef.current.rpc({ type: "list_dirs", path }, 12000);
        }}
        onApply={(nextWs) => {
          clientRef.current?.send({ type: "select", workspace: nextWs });
          const base = nextWs.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || nextWs;
          flashToast(`Workspace: ${base}`, 1800);
        }}
      />

      <InspectorModal
        visible={inspector.visible}
        title={inspector.title}
        imageB64={inspector.imageB64}
        imageMime={inspector.imageMime}
        textContent={inspector.textContent}
        onClose={() => setInspector((p) => ({ ...p, visible: false }))}
        onRefresh={
          inspector.kind === "screen"
            ? handlePeekScreen
            : inspector.kind === "diff"
            ? handleGitDiff
            : undefined
        }
      />
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <VoiceHarnessScreen />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
    backgroundColor: COLORS.bg,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: COLORS.border,
  },
  brandBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flex: 1,
    marginRight: 10,
  },
  dot: {
    width: 9,
    height: 9,
    borderRadius: 5,
  },
  brandTitle: {
    color: COLORS.text,
    fontSize: 16,
    fontWeight: "600",
    letterSpacing: -0.2,
  },
  topRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  newPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  newPillText: {
    color: COLORS.text,
    fontSize: 12.5,
    fontWeight: "600",
  },
  wsTopPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: 112,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  wsTopText: {
    color: COLORS.textSecondary,
    fontSize: 12,
    fontWeight: "600",
    maxWidth: 74,
  },
  qrTopBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.accentBorder,
    alignItems: "center",
    justifyContent: "center",
  },
  menuBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: "center",
    justifyContent: "center",
  },
  banner: {
    marginHorizontal: 16,
    marginTop: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.surface2,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  bannerApproval: {
    backgroundColor: COLORS.warnDim,
    borderColor: "rgba(245,158,11,0.5)",
  },
  bannerText: {
    color: COLORS.text,
    fontSize: 13,
    fontWeight: "500",
    flex: 1,
  },
  bannerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  bannerBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: RADIUS.sm,
    backgroundColor: COLORS.surface3,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
  },
  bannerBtnText: {
    color: COLORS.text,
    fontSize: 12,
    fontWeight: "600",
  },
  bannerApprove: {
    backgroundColor: COLORS.accent,
    borderColor: COLORS.accent,
  },
  bannerApproveText: {
    color: COLORS.bg,
    fontSize: 12,
    fontWeight: "700",
  },
  bannerStop: {
    backgroundColor: COLORS.dangerDim,
    borderColor: "rgba(244,63,94,0.45)",
  },
  bannerStopText: {
    color: "#fda4af",
    fontSize: 12,
    fontWeight: "700",
  },
  feed: {
    flex: 1,
  },
  feedContent: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 16,
  },
  feedCentered: {
    flexGrow: 1,
    justifyContent: "flex-start",
  },
  emptyStage: {
    flex: 1,
    alignItems: "center",
    paddingHorizontal: 16,
    paddingTop: 22,
    paddingBottom: 14,
  },
  heroBrand: {
    alignItems: "center",
    gap: 6,
    marginBottom: 24,
  },
  heroBrandName: {
    color: COLORS.text,
    fontSize: 22,
    fontWeight: "300",
    letterSpacing: 1.0,
  },
  homeLower: {
    width: "100%",
    alignItems: "center",
    marginTop: 2,
  },
  wakeChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: RADIUS.pill,
    backgroundColor: COLORS.accentDim,
    borderWidth: 1,
    borderColor: COLORS.accentBorder,
    marginBottom: 14,
  },
  wakeDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  wakeChipText: {
    color: COLORS.accent,
    fontSize: 12,
    fontWeight: "600",
  },
  emptyTitle: {
    color: COLORS.muted,
    fontSize: 14,
    fontWeight: "500",
    letterSpacing: 0.4,
    textAlign: "center",
  },
  ideasList: {
    width: "100%",
    maxWidth: 320,
    gap: 10,
    marginTop: 14,
    alignItems: "center",
  },
  floatingIdeaText: {
    color: COLORS.textSecondary,
    fontSize: 14.5,
    lineHeight: 20,
    fontWeight: "400",
    textAlign: "center",
  },
  liveStreamCard: {
    width: "100%",
    maxWidth: 420,
    aspectRatio: 16 / 9,
    marginTop: 20,
    borderRadius: RADIUS.lg,
    overflow: "hidden",
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
  },
  liveStreamImg: {
    width: "100%",
    height: "100%",
  },
  liveStreamPlaceholder: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    backgroundColor: COLORS.surface,
  },
  livePlaceholderText: {
    color: COLORS.muted,
    fontSize: 12.5,
    fontWeight: "500",
  },
  liveBadge: {
    position: "absolute",
    top: 8,
    left: 8,
    maxWidth: "78%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: RADIUS.pill,
    backgroundColor: "rgba(0,0,0,0.72)",
    borderWidth: 1,
    borderColor: "rgba(52,211,153,0.38)",
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: COLORS.accent,
  },
  liveBadgeText: {
    color: COLORS.text,
    fontSize: 11,
    fontWeight: "600",
  },
  liveExpandBadge: {
    position: "absolute",
    bottom: 8,
    right: 8,
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: "rgba(0,0,0,0.72)",
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    alignItems: "center",
    justifyContent: "center",
  },
  connPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.surface,
  },
  connPillText: {
    fontSize: 12,
    fontWeight: "600",
  },
  emptyActions: {
    flexDirection: "row",
    gap: 10,
    marginTop: 22,
  },
  emptyPrimaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: COLORS.text,
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: RADIUS.pill,
  },
  emptyPrimaryText: {
    color: COLORS.bg,
    fontSize: 14,
    fontWeight: "700",
  },
  emptySecBtn: {
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    backgroundColor: COLORS.surface,
  },
  emptySecText: {
    color: COLORS.text,
    fontSize: 14,
    fontWeight: "600",
  },
  typeDrawer: {
    marginHorizontal: 16,
    marginBottom: 8,
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.borderStrong,
    borderRadius: 24,
    paddingLeft: 16,
    paddingRight: 8,
    paddingVertical: 7,
  },
  typeInput: {
    flex: 1,
    color: COLORS.text,
    fontSize: 15,
    maxHeight: 110,
    paddingTop: 6,
    paddingBottom: 6,
  },
  sendBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: COLORS.text,
    alignItems: "center",
    justifyContent: "center",
  },
});
