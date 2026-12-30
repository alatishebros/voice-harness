# Voice Harness Mobile (iOS & Android)

Native React Native (Expo) app for **Voice Harness**, connecting to your PC over **zero-knowledge AES-256-GCM end-to-end encryption** via `https://voiceharness.app`.

## Features
- **Pure-Black Minimalist Voice UI:** Reactive Voice Orb with real-time audio metering, 16-bar live waveform visualizer, silent AI progress shimmer, and one-tap manual typing toggle.
- **In-App Native QR Scanner (`expo-camera`):** Scan the QR code directly in `VoiceHarnessHost.exe` to pair instantly with flashlight support and tactile confirmation.
- **Rich Haptic Feedback (`expo-haptics`):** Tactile cues for orb press/release, QR scan, pairing, approval alerts, and completion.
- **Zero-Knowledge AES-256-GCM E2EE:** Identical `PBKDF2-SHA256` (100,000 iterations) + `AES-256-GCM` cryptography matching `e2ee.py` and the Cloudflare Workers Durable Object relay.
- **Keychain / Keystore Vault (`expo-secure-store`):** Saved PCs and PINs stay encrypted in native OS secure storage.

## Instant Test on Your iPhone or Android Phone (Right Now)
1. Install **Expo Go** from the App Store (iOS) or Google Play (Android).
2. Run:
   ```bash
   cd mobile
   npx expo start
   ```
3. Scan the terminal QR code with your iPhone Camera or Expo Go (Android).

## Cloud iOS (`.ipa`) & Android (`.aab` / `.apk`) Builds from Windows (EAS Build)
No Mac required — Expo EAS compiles and signs both iOS and Android binaries in the cloud:

```bash
npm install -g eas-cli
eas login
cd mobile

# Direct installable Android APK (for testing/sideloading)
eas build --platform android --profile preview

# Production Google Play (.aab) & Apple App Store (.ipa)
eas build --platform all --profile production

# Optional: Submit directly to Apple App Store & Google Play
eas submit --platform all
```
