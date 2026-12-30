<p align="center">
  <img src="web/og-image.jpg" alt="Voice Harness — Talk to your Mac or PC from anywhere" width="840" />
</p>

<h1 align="center">Voice Harness</h1>

<p align="center">
  <strong>Talk to Claude, Gemini, OpenAI, DeepSeek, Grok, or local Ollama on your Mac or PC from your phone.</strong><br/>
  Grab a live screenshot, steer running agents &amp; apps hands-free, and pay $0 with your own key — zero-knowledge end-to-end encrypted.
</p>

<p align="center">
  <a href="https://voiceharness.ai"><img src="https://img.shields.io/badge/Website-voiceharness.ai-34d399?style=flat-square" alt="Website" /></a>
  <a href="https://apps.apple.com/us/app/mic-by-voice-harness/id6852543895"><img src="https://img.shields.io/badge/App%20Store-iOS%20Live-000000?style=flat-square&logo=apple" alt="Download on the App Store" /></a>
  <a href="https://voiceharness.ai/download"><img src="https://img.shields.io/badge/Download-Mac%20%C2%B7%20Windows%20%C2%B7%20Mobile-10b981?style=flat-square" alt="Download" /></a>
  <a href="https://x.com/VoiceHarnessApp"><img src="https://img.shields.io/badge/X-@VoiceHarnessApp-111111?style=flat-square" alt="X" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-blue?style=flat-square" alt="License: AGPL-3.0" /></a>
</p>

---

## Why Voice Harness?

Every desktop AI coding & automation workflow breaks the second you walk away from your keyboard.

**Voice Harness** pairs your **Mac or Windows PC** with **Mic** on your phone (iOS, Android, or mobile browser) over a **blind, zero-knowledge AES-256-GCM encrypted relay** — so you can check builds, steer Claude Code / Cursor / Codex, inspect your terminal, grab a live desktop screenshot, or run everyday commands from the couch, kitchen, or anywhere.

### Key Capabilities
- **Bring Your Own Key (BYOK) or 100% Local AI:** Works with **Anthropic Claude**, **Google Gemini**, **OpenAI**, **DeepSeek**, **xAI Grok**, and **Ollama** (zero cloud cost, 100% local).
- **Zero-Knowledge End-to-End Encryption:** Keys are derived independently on your phone and computer via `PBKDF2-HMAC-SHA256` from your `(Device ID, Pairing PIN)`. The relay only forwards opaque `AES-256-GCM` ciphertext and never sees your prompts, transcripts, audio, code, or screenshots. Audit it yourself in [`e2ee.py`](e2ee.py) and [`mobile/src/crypto/e2ee.ts`](mobile/src/crypto/e2ee.ts).
- **API Keys Never Leave Your Computer:** Provider keys stay strictly on your own Mac/PC with user-only permissions.
- **Live Desktop Vision & Screen Peek:** Pull an encrypted screenshot or stream a live view of your computer straight to your phone.
- **Built for Real Speech:** Hands-free **"Hey Mic"** voice wake, natural mid-sentence edit/cancel buzzwords, natural HD AI voice playback with 1-tap **Stop Speaking**, and persistent conversation history.
- **Safety Controls:** One-click **Monitor Mode** (read-only view, no writes), interactive PC approval prompts for destructive actions, and 1-click device/PIN revocation.

---

## Get Started in 60 Seconds

### Option 1 — Official Pre-Built Apps (Fastest)
- **Desktop Host (Windows & macOS Apple Silicon / Intel):** [voiceharness.ai/download](https://voiceharness.ai/download)
- **Phone Web App (Instant PWA, works in Safari & Chrome):** [mic.voiceharness.ai](https://mic.voiceharness.ai)
- Native iOS & Android builds available via [voiceharness.ai/download](https://voiceharness.ai/download).

### Option 2 — Run From Source

#### 1. Desktop Host (Python 3.11+)
```bash
git clone https://github.com/alatishebros/voice-harness.git
cd voice-harness
pip install -r requirements.txt -r requirements-desktop.txt
python host_gui.py
```
On startup, either activate the instant trial or expand **Bring your own API key ▾** to connect Gemini, Claude, OpenAI, DeepSeek, Grok, or local Ollama, then scan the QR code from your phone.

#### 2. Self-Host Your Own Blind Relay (Optional)
Prefer not to use the hosted edge relay? Run your own blind WebSocket relay anywhere:

```bash
# Local / VPS
python relay.py --host 0.0.0.0 --port 8788

# Or via Docker
docker build -f Dockerfile.relay -t voiceharness-relay .
docker run -p 8788:8788 voiceharness-relay
```
Then point your desktop host to your relay:
```bash
python host_agent.py --relay wss://your-relay.example.com/ws/host
```
Deployment configs for Fly.io (`fly.toml`) and Render (`render.yaml`) are included out of the box.

#### 3. Mobile App (React Native / Expo)
```bash
cd mobile
npm install
npx expo start
```
See [`mobile/README.md`](mobile/README.md) for iOS & Android native build instructions.

---

## Architecture & Security Model

```text
┌────────────────────────────┐          AES-256-GCM Ciphertext          ┌──────────────────────────────┐
│  Phone (iOS / Android/PWA) │ ◄────── Blind WebSocket Relay ────────►  │  Your Mac / Windows PC Host  │
│  • Mic voice capture       │   (Zero-knowledge: sees ciphertext only) │  • Holds your AI API keys    │
│  • E2EE encrypt/decrypt    │                                          │  • Runs Claude/Gemini/Ollama │
│  • Live screen viewer      │                                          │  • Local tools + screenshots │
└────────────────────────────┘                                          └──────────────────────────────┘
```

- **Desktop E2EE:** [`e2ee.py`](e2ee.py)
- **Mobile E2EE:** [`mobile/src/crypto/e2ee.ts`](mobile/src/crypto/e2ee.ts)
- **Web PWA Client:** [`web/app.js`](web/app.js)
- **Desktop Host & Agent Runtime:** [`host_gui.py`](host_gui.py), [`host_agent.py`](host_agent.py), [`providers.py`](providers.py), [`adapters.py`](adapters.py)
- **Self-Hostable Relay:** [`relay.py`](relay.py)

Found a security issue? Please review [`SECURITY.md`](SECURITY.md) before opening a public issue.

---

## Running Tests

```bash
python tests/test_voiceharness.py
python tests/test_relay_e2ee.py
cd mobile && npx tsc --noEmit
```

---

## Building Desktop Installers

- **Windows:** Run `build_exe.bat` (PyInstaller `--onedir` bundle; optional Inno Setup script in `installer.iss`).
- **macOS (`.dmg`):** Run `./build_dmg.sh` on macOS (supports Apple Silicon & Intel).

---

## License

Voice Harness is licensed under the **GNU Affero General Public License v3.0 ([AGPL-3.0](LICENSE))**.

You are free to inspect, run, modify, and self-host Voice Harness. If you run a modified version as a network service for others, you must make the source code of your modifications available under AGPL-3.0. For commercial licensing inquiries, contact **support@voiceharness.ai**.
