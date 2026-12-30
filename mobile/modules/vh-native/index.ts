import { requireOptionalNativeModule } from "expo-modules-core";

export interface PendingSummon {
  mode: "listen" | "prompt";
  prompt?: string;
}

interface VhNativeBridge {
  pbkdf2Sha256Base64(
    password: string,
    salt: string,
    iterations: number,
    keyLen: number
  ): Promise<string>;
  consumePendingSummon(): PendingSummon | null;
  startAndroidWakeService(agentName: string): Promise<boolean>;
  stopAndroidWakeService(): Promise<boolean>;
  isAndroidWakeServiceRunning(): boolean;
  setAndroidRecognizerBeepMuted(muted: boolean): void;
  bringAppToFront(): void;
}

const nativeMod = requireOptionalNativeModule<VhNativeBridge>("VhNative");

export const VhNative = {
  isAvailable(): boolean {
    return nativeMod !== null;
  },
  async pbkdf2Sha256Base64(
    password: string,
    salt: string,
    iterations: number,
    keyLen: number
  ): Promise<string | null> {
    if (!nativeMod || typeof nativeMod.pbkdf2Sha256Base64 !== "function") {
      return null;
    }
    try {
      return await nativeMod.pbkdf2Sha256Base64(password, salt, iterations, keyLen);
    } catch {
      return null;
    }
  },
  consumePendingSummon(): PendingSummon | null {
    if (!nativeMod || typeof nativeMod.consumePendingSummon !== "function") {
      return null;
    }
    try {
      return nativeMod.consumePendingSummon();
    } catch {
      return null;
    }
  },
  async startAndroidWakeService(agentName: string): Promise<boolean> {
    if (!nativeMod || typeof nativeMod.startAndroidWakeService !== "function") {
      return false;
    }
    try {
      return await nativeMod.startAndroidWakeService(agentName);
    } catch {
      return false;
    }
  },
  async stopAndroidWakeService(): Promise<boolean> {
    if (!nativeMod || typeof nativeMod.stopAndroidWakeService !== "function") {
      return true;
    }
    try {
      return await nativeMod.stopAndroidWakeService();
    } catch {
      return false;
    }
  },
  isAndroidWakeServiceRunning(): boolean {
    if (!nativeMod || typeof nativeMod.isAndroidWakeServiceRunning !== "function") {
      return false;
    }
    try {
      return Boolean(nativeMod.isAndroidWakeServiceRunning());
    } catch {
      return false;
    }
  },
  setAndroidRecognizerBeepMuted(muted: boolean): void {
    try {
      nativeMod?.setAndroidRecognizerBeepMuted?.(muted);
    } catch {}
  },
  bringAppToFront(): void {
    try {
      nativeMod?.bringAppToFront?.();
    } catch {}
  },
};
