export const DEFAULT_RELAY_HTTP = "https://mic.voiceharness.ai";

export type RelayConnectionState =
  | "disconnected"
  | "connecting"
  | "online"
  | "busy"
  | "offline";

export interface SavedDevice {
  device_id: string;
  pin: string;
  device_name: string;
  relay_url: string; // HTTP(S) base URL e.g. https://voiceharness.app
  last_connected_at?: number;
}

export interface HarnessInfo {
  id: string;
  label: string;
  kind: string;
  available: boolean;
  description?: string;
}

export interface TurnRecord {
  turn_id: string;
  client_req_id?: string;
  ts: number;
  harness?: string;
  harness_label?: string;
  workspace?: string;
  source?: "voice" | "text" | string;
  prompt: string;
  raw_output?: string;
  summary?: string;
  summary_provider?: string;
  exit_code?: number | null;
  duration_sec?: number;
  status: "running" | "ok" | "error" | "cancelled" | string;
  step_status?: string;
  step_trail?: string[];
  screenshot_b64?: string;
  active_window?: string;
  _retryAudioB64?: string;
}

export interface SessionArchive {
  id: string;
  ts: number;
  title: string;
  turns: TurnRecord[];
}

export interface HostState {
  device_id?: string;
  device_name?: string;
  e2ee?: boolean;
  active_harness: string;
  workspace: string;
  running: boolean;
  awaiting_approval: boolean;
  gemini_ready: boolean;
  auto_summarize: boolean;
  auto_speak: boolean;
  tts_voice?: string;
  tts_gender?: "female" | "male";
  tts_tone?: "calm" | "upbeat";
  voice_lang?: string;
  agent_name?: string;
  user_name?: string;
  wake_words?: string;
  vocab_count?: number;
  harnesses: HarnessInfo[];
  history: TurnRecord[];
  archives: SessionArchive[];
}

export interface AppSettings {
  autoSpeak: boolean;
  handsFree: boolean;
  autoCorrect: boolean;
  autoWakeUp: boolean;
  backgroundWake: boolean;
  showTeleprompt: boolean;
  livePreviewEnabled: boolean;
  theme: "dark" | "light";
  idleMinutes: number; // 0 = off, 5, 10, 30
  relayUrl: string;
  voiceGender: "female" | "male";
  voiceTone: "calm" | "upbeat";
  voiceLang?: string;
  agentName: string;
  userName: string;
  wakeWords: string;
}

export interface ParsedQrPairing {
  device_id: string;
  pin: string;
  relay_url: string;
}

export interface DevicePresence {
  device_id: string;
  online: boolean;
  device_name?: string;
}
