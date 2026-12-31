import * as SecureStore from "expo-secure-store";
import { AppSettings, DEFAULT_RELAY_HTTP, SavedDevice } from "../types";
import { normalizeRelayHttp } from "../utils/qr";

const KEY_DEVICES = "vh_saved_devices_v1";
const KEY_LAST_DEVICE = "vh_last_device_id_v1";
const KEY_SETTINGS = "vh_settings_v1";
const KEY_CLIENT_UID = "vh_client_uid_v1";

export const DEFAULT_SETTINGS: AppSettings = {
  autoSpeak: true,
  handsFree: false,
  autoCorrect: true,
  autoWakeUp: false,
  backgroundWake: false,
  showTeleprompt: false,
  livePreviewEnabled: true,
  theme: "dark",
  idleMinutes: 10,
  relayUrl: DEFAULT_RELAY_HTTP,
  voiceGender: "female",
  voiceTone: "calm",
  voiceLang: "en-US",
  agentName: "Mic",
  userName: "",
  wakeWords: "",
};

async function safeGet(key: string): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(key);
  } catch {
    return null;
  }
}

async function safeSet(key: string, value: string): Promise<void> {
  try {
    await SecureStore.setItemAsync(key, value);
  } catch {
    // Ignore secure store failures on unsupported runtimes
  }
}

export async function getPersistentClientUid(): Promise<string> {
  const existing = await safeGet(KEY_CLIENT_UID);
  if (existing && existing.length >= 8) return existing;
  const fresh = "mob_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  await safeSet(KEY_CLIENT_UID, fresh);
  return fresh;
}

export async function loadCachedE2eeKeyB64(cacheKey: string): Promise<string | null> {
  return safeGet(cacheKey);
}

export async function saveCachedE2eeKeyB64(cacheKey: string, b64: string): Promise<void> {
  await safeSet(cacheKey, b64);
}

export async function loadSavedDevices(): Promise<SavedDevice[]> {
  const raw = await safeGet(KEY_DEVICES);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.map((d) => ({
      ...d,
      relay_url: normalizeRelayHttp(d.relay_url || DEFAULT_RELAY_HTTP),
    }));
  } catch {
    return [];
  }
}

export async function upsertSavedDevice(dev: SavedDevice): Promise<SavedDevice[]> {
  const list = (await loadSavedDevices()).filter(
    (d) => d.device_id !== dev.device_id
  );
  const next: SavedDevice[] = [
    {
      ...dev,
      relay_url: normalizeRelayHttp(dev.relay_url || DEFAULT_RELAY_HTTP),
      last_connected_at: Math.floor(Date.now() / 1000),
    },
    ...list,
  ].slice(0, 12);
  await safeSet(KEY_DEVICES, JSON.stringify(next));
  await safeSet(KEY_LAST_DEVICE, dev.device_id);
  return next;
}

export async function removeSavedDevice(deviceId: string): Promise<SavedDevice[]> {
  const next = (await loadSavedDevices()).filter((d) => d.device_id !== deviceId);
  await safeSet(KEY_DEVICES, JSON.stringify(next));
  const last = await safeGet(KEY_LAST_DEVICE);
  if (last === deviceId) {
    await safeSet(KEY_LAST_DEVICE, next[0]?.device_id || "");
  }
  return next;
}

export async function loadLastDeviceId(): Promise<string | null> {
  return safeGet(KEY_LAST_DEVICE);
}

export async function loadSettings(): Promise<AppSettings> {
  const raw = await safeGet(KEY_SETTINGS);
  if (!raw) return { ...DEFAULT_SETTINGS };
  try {
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      relayUrl: normalizeRelayHttp(parsed.relayUrl || DEFAULT_RELAY_HTTP),
      // Always start voice wake OFF on cold launch so mic isn't silently grabbed before user taps
      autoWakeUp: false,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  await safeSet(KEY_SETTINGS, JSON.stringify(settings));
}
