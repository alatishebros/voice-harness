# Contributing to Voice Harness

Thank you for helping make Voice Harness better!

## Quick Setup

### Desktop Host & Relay (Python 3.11+)
```bash
pip install -r requirements.txt -r requirements-desktop.txt
python tests/test_voiceharness.py
python tests/test_relay_e2ee.py
```

### Web Client (`web/`)
```bash
node --check web/app.js
```

### Mobile App (`mobile/`)
```bash
cd mobile
npm install
npx tsc --noEmit
```

## Pull Request Guidelines
1. Fork the repository and create a focused branch from `main`.
2. Keep PRs scoped to a single feature, provider adapter, or bug fix.
3. Verify Python tests, `node --check web/app.js`, and `cd mobile && npx tsc --noEmit` pass before opening a PR.
4. Never commit API keys, `.env` files, personal device IDs, or signing certificates.

## License
By contributing, you agree that your contributions will be licensed under the project's **AGPL-3.0** license (see [`LICENSE`](LICENSE)).
