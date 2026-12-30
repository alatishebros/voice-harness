"""
Zero-Knowledge End-to-End Encryption (AES-256-GCM) for Voice Harness Relay.

Both the PC Host Agent (Python) and Phone PWA (WebCrypto) independently derive
the exact same 256-bit AES-GCM key from (device_id, pin) via PBKDF2-HMAC-SHA256
(100,000 iterations). The Relay Server never receives the encryption key or
plaintext payloads — it only forwards opaque `{"type": "e2ee", "iv", "ct"}` frames.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
from typing import Any, Dict

try:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
except Exception:
    AESGCM = None  # type: ignore

PBKDF2_ITERATIONS = 100_000


def e2ee_available() -> bool:
    return AESGCM is not None


def derive_key(device_id: str, pin: str) -> bytes:
    """Derive a 32-byte AES-256 key identically to browser WebCrypto PBKDF2-SHA256."""
    salt = f"vh-e2ee-v1:{device_id.strip()}".encode("utf-8")
    pwd = str(pin or "").strip().encode("utf-8")
    return hashlib.pbkdf2_hmac("sha256", pwd, salt, PBKDF2_ITERATIONS, dklen=32)


def encrypt_json(key: bytes, payload: Dict[str, Any]) -> Dict[str, Any]:
    if AESGCM is None:
        raise RuntimeError("cryptography package is required for E2EE")
    iv = os.urandom(12)
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    ct = AESGCM(key).encrypt(iv, raw, None)
    return {
        "type": "e2ee",
        "v": 1,
        "iv": base64.b64encode(iv).decode("ascii"),
        "ct": base64.b64encode(ct).decode("ascii"),
    }


def decrypt_json(key: bytes, envelope: Dict[str, Any]) -> Dict[str, Any]:
    if AESGCM is None:
        raise RuntimeError("cryptography package is required for E2EE")
    iv = base64.b64decode(str(envelope.get("iv") or ""))
    ct = base64.b64decode(str(envelope.get("ct") or ""))
    raw = AESGCM(key).decrypt(iv, ct, None)
    return json.loads(raw.decode("utf-8"))
