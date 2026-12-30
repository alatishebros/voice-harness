# Security Policy

## Architecture & Zero-Knowledge Guarantees

Voice Harness is designed so that relay servers cannot read user prompts, AI responses, audio, files, or desktop screenshots:

- **End-to-End Encryption:** All payloads between the mobile/web client and the desktop host are encrypted using **AES-256-GCM** with keys derived via **PBKDF2-HMAC-SHA256** from your Device ID and Pairing PIN.
- **Audit the Crypto Directly:**
  - Desktop Host: [`e2ee.py`](e2ee.py)
  - Mobile App: [`mobile/src/crypto/e2ee.ts`](mobile/src/crypto/e2ee.ts)
  - Web App: [`web/app.js`](web/app.js)
- **Local-Only API Keys:** BYOK provider keys (Anthropic, Google Gemini, OpenAI, DeepSeek, xAI, Ollama) remain exclusively on the user's computer.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, email **support@voiceharness.ai** with:
1. A clear description of the vulnerability and potential impact.
2. Steps to reproduce or a proof of concept.
3. Affected component(s) (Desktop Host, Mobile App, Web PWA, or Self-Hosted Relay).

We will acknowledge your report promptly and work with you on a coordinated fix and disclosure.
