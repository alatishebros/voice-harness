# Voice Harness

[![Apple App Store](https://img.shields.io/badge/App%20Store-Mic%20by%20Voice%20Harness-000000?logo=apple&logoColor=white)](https://apps.apple.com/us/app/mic-by-voice-harness/id6852543895)
[![Microsoft Store](https://img.shields.io/badge/Microsoft%20Store-Voice%20Harness%20Desktop%20App-0078D4?logo=microsoft&logoColor=white)](https://apps.microsoft.com/detail/9P2NM0M5PDWX)
[![Website](https://img.shields.io/badge/Web%20Mic-mic.voiceharness.ai-10b981)](https://mic.voiceharness.ai)

**Voice-command your AI coding agents, CLI harnesses, and desktop tools — like Antigravity, Blender, and Claude Code — on your Mac or Windows PC from your phone, end-to-end encrypted.**

Voice Harness connects **Mic by Voice Harness** (iOS App Store, Android, or `mic.voiceharness.ai` Web PWA) to the lightweight **Voice Harness Desktop App** (Microsoft Store, Apple-notarized macOS `.dmg`, or portable Windows `.zip`) over a **zero-knowledge AES-256-GCM encrypted relay** — **$0 with your own AI API key (BYOK)** or instant free cloud trial.

---

## Downloads

- **iPhone & iPad (iOS):** [Download on the Apple App Store](https://apps.apple.com/us/app/mic-by-voice-harness/id6852543895)
- **Windows 10 / 11 (Microsoft Verified):** [Get it on Microsoft Store](https://apps.microsoft.com/detail/9P2NM0M5PDWX) · [Portable `.zip`](https://voiceharness.ai/download)
- **macOS (Apple Verified & Notarized):** [Apple Silicon & Intel `.dmg`](https://voiceharness.ai/download)
- **Android & Any Browser:** [Open Web Mic (`mic.voiceharness.ai`)](https://mic.voiceharness.ai)

---

## Highlights

- **Pure-Black Minimalist Voice UI:** Single reactive voice orb, hands-free `"Hey Mic"` wake summon, spoken `"Go"` / `"Send"` / `"Cancel"` controls, inline Desktop View screenshot peek (with horizontal zoomable lightbox), visual PC folder browser, and searchable conversation History.
- **Multilingual Voice (15 Languages):** Supports English (US/UK/Nigeria), Yoruba, German, Dutch, Spanish, French, Italian, Portuguese, Hindi, Japanese, Korean, Chinese, and Arabic with natural neural TTS.
- **Bring Your Own Key (BYOK) + Instant Free Trial:** Connect **Google Gemini**, **OpenAI**, **Anthropic Claude**, **DeepSeek**, **xAI Grok**, or **Ollama (100% free local AI)** — or start immediately with 5 free cloud trial prompts and 10 free prompts/day with an account.
- **Zero-Knowledge End-to-End Encryption (AES-256-GCM):** Keys are derived independently on PC & Phone via PBKDF2-SHA256 from `(Device ID, PIN)`. The relay only forwards opaque ciphertext and never sees your PIN, prompts, audio, code, or screenshots.
- **QR Code + 9-Digit Device ID & PIN Pairing:** Scan the PC Desktop App QR code (`/#connect?id=...&pin=...`, PIN stays in the URL hash fragment) or enter your Device ID + Pairing PIN. Zero port-forwarding.

---

## Run From Source

### Desktop Host (Windows / macOS / Linux)
```bash
pip install -r requirements.txt
python host_gui.py
```

### Direct Local Mode (Single PC, No Relay)
```bash
pip install -r requirements.txt
python server.py --tunnel
```
- Local `127.0.0.1` tabs open directly (proxy-safe localhost auto-trust).
- Remote phones scan `http://127.0.0.1:8787/pair` to pair securely over HTTPS.

### Build Desktop Installers
- **Windows:** `build_exe.bat` → outputs `--onedir` bundle at `dist\VoiceHarnessHost\VoiceHarnessHost.exe`.
- **macOS (`.dmg`):** `./build_dmg.sh` → outputs `dist/VoiceHarness-macOS-arm64.dmg` or `x86_64.dmg`.
- **Automated Cloud Builds:** [`.github/workflows/build-desktop.yml`](.github/workflows/build-desktop.yml).

---

## Mobile App (iOS & Android — React Native / Expo)
Located in [mobile/](mobile/):
- Pure-black minimalist Voice UI with reactive Voice Orb, native QR scanner, haptic feedback, Keychain/Keystore PC vault, visual PC folder browser, history search, and byte-identical AES-256-GCM E2EE.

---

## Run Tests
```bash
python tests/test_voiceharness.py
python tests/test_relay_e2ee.py
```
