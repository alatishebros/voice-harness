import { Platform } from "react-native";
import {
  AudioPlayer,
  createAudioPlayer,
  setAudioModeAsync,
} from "expo-audio";
import { File, Paths } from "expo-file-system";
import * as Speech from "expo-speech";
import { ExpoSpeechRecognitionModule } from "expo-speech-recognition";
import { base64ToBytes } from "../crypto/e2ee";

let activePlayer: AudioPlayer | null = null;
let activeCleanupFile: File | null = null;
let audioPlaybackGen = 0;

async function ensurePlaybackAudioRoute(): Promise<void> {
  if (Platform.OS === "ios") {
    try {
      ExpoSpeechRecognitionModule.setCategoryIOS?.({
        category: "playback",
        categoryOptions: [],
        mode: "spokenAudio",
      });
    } catch {}
  }
  try {
    await setAudioModeAsync({
      allowsRecording: false,
      playsInSilentMode: true,
    });
  } catch {}
}

export function stopAllSpeech(): void {
  audioPlaybackGen++;
  try {
    Speech.stop();
  } catch {}
  if (activePlayer) {
    try {
      activePlayer.pause();
      activePlayer.remove();
    } catch {}
    activePlayer = null;
  }
  if (activeCleanupFile) {
    try {
      if (activeCleanupFile.exists) activeCleanupFile.delete();
    } catch {}
    activeCleanupFile = null;
  }
}

export async function readAudioUriAsBase64(uri: string): Promise<string> {
  const f = new File(uri);
  return f.base64();
}

export async function playBase64Audio(
  audioB64: string,
  mimeType: string,
  onDone?: () => void,
  onAudioStart?: () => void
): Promise<boolean> {
  stopAllSpeech();
  const myGen = audioPlaybackGen;
  if (!audioB64) {
    onAudioStart?.();
    return false;
  }
  try {
    await ensurePlaybackAudioRoute();
    if (myGen !== audioPlaybackGen) {
      onAudioStart?.();
      return false;
    }
    const ext =
      mimeType.includes("mpeg") || mimeType.includes("mp3")
        ? "mp3"
        : mimeType.includes("mp4") || mimeType.includes("m4a")
        ? "m4a"
        : "wav";
    const outFile = new File(Paths.cache, `vh_tts_${Date.now()}.` + ext);
    const bytes = base64ToBytes(audioB64);
    await outFile.write(bytes);
    if (myGen !== audioPlaybackGen) {
      try {
        if (outFile.exists) outFile.delete();
      } catch {}
      onAudioStart?.();
      return false;
    }
    activeCleanupFile = outFile;

    const player = createAudioPlayer(outFile.uri, { updateInterval: 200 });
    try {
      player.volume = 1.0;
    } catch {}
    activePlayer = player;

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (activePlayer === player) {
        try {
          player.remove();
        } catch {}
        activePlayer = null;
      }
      try {
        if (outFile.exists) outFile.delete();
      } catch {}
      if (activeCleanupFile === outFile) activeCleanupFile = null;
      if (myGen === audioPlaybackGen) onDone?.();
    };

    const sub = player.addListener("playbackStatusUpdate", (status) => {
      if (status.didJustFinish) {
        try {
          sub.remove();
        } catch {}
        finish();
      }
    });

    // Reveal text and begin playback on the exact same frame!
    onAudioStart?.();
    player.play();
    return true;
  } catch {
    stopAllSpeech();
    onAudioStart?.();
    return false;
  }
}

export function speakNativeFallback(text: string, onDone?: () => void): void {
  stopAllSpeech();
  const clean = String(text || "").trim();
  if (!clean) {
    onDone?.();
    return;
  }
  const myGen = audioPlaybackGen;
  ensurePlaybackAudioRoute()
    .catch(() => {})
    .finally(() => {
      if (myGen !== audioPlaybackGen) return;
      Speech.speak(clean, {
        rate: 1.02,
        onDone: () => onDone?.(),
        onStopped: () => {},
        onError: () => onDone?.(),
      });
    });
}
