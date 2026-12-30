"""
BYOK (Bring Your Own Key) AI Provider Catalog, Persistence, and Live Key Verification.

Users supply their own AI provider + API key locally on their PC during Voice Harness
desktop setup (zero AI API costs for the relay operator; keys never leave the user's PC).
"""

from __future__ import annotations

import json
import os
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

def _ssl_context() -> ssl.SSLContext:
    try:
        import certifi  # type: ignore
        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()

try:
    from google import genai
    from google.genai import types as genai_types
except Exception:
    genai = None  # type: ignore
    genai_types = None  # type: ignore

AI_CONFIG_FILENAME = ".voiceharness_ai.json"

GEMINI_FREE_FALLBACK_CHAIN: List[str] = [
    "gemini-4-hydrogen",
    "gemini-3.5-flash-lite",
    "gemini-3.6-flash",
]


def is_rate_limit_error(err: Exception) -> bool:
    s = f"{type(err).__name__} {err}".lower()
    return (
        "429" in s
        or "ratelimit" in s
        or "rate limit" in s
        or "too_many_requests" in s
        or "resource_exhausted" in s
        or "quota" in s
    )


def make_fast_genai_client(api_key: str, api_version: Optional[str] = None, timeout_ms: int = 35000) -> Any:
    """Create a Gemini SDK client with attempts=1 so 429s fail over immediately in ~3s instead of sleeping 60s+ on Retry-After."""
    if genai is None:
        return None
    opts: Dict[str, Any] = {"timeout": timeout_ms}
    if api_version:
        opts["api_version"] = api_version
    try:
        if genai_types is not None and hasattr(genai_types, "HttpRetryOptions"):
            opts["retry_options"] = genai_types.HttpRetryOptions(attempts=1)
            http_opts = genai_types.HttpOptions(**opts)
            return genai.Client(api_key=api_key, http_options=http_opts)
    except Exception:
        pass
    if api_version:
        return genai.Client(api_key=api_key, http_options={"api_version": api_version})
    return genai.Client(api_key=api_key)

PROVIDERS: Dict[str, Dict[str, Any]] = {
    "gemini": {
        "id": "gemini",
        "label": "Google Gemini",
        "kind": "gemini_agent",
        "env_var": "GEMINI_API_KEY",
        "requires_key": True,
        "default_model": "gemini-4-hydrogen",
        "flagship_model": "gemini-4-carbon",
        "models": [
            "gemini-4-hydrogen",
            "gemini-4-carbon",
            "gemini-4-neon",
            "gemini-4-argon",
            "gemini-3.8-flash",
            "gemini-3.6-flash",
            "gemini-3.5-flash-lite",
        ],
        "base_url": "",
        "key_placeholder": "AIza...",
        "hint": "Recommended: gemini-4-hydrogen · Flagship: gemini-4-carbon · Also unlocks Gemini Voice HD",
    },
    "openai": {
        "id": "openai",
        "label": "OpenAI",
        "kind": "openai_agent",
        "env_var": "OPENAI_API_KEY",
        "requires_key": True,
        "default_model": "gpt-6.2-sol",
        "flagship_model": "gpt-6.3-astra",
        "models": [
            "gpt-6.2-sol",
            "gpt-6.3-astra",
            "gpt-6.1-terra",
            "gpt-6-luna",
            "gpt-5.6-sol",
        ],
        "base_url": "https://api.openai.com/v1/chat/completions",
        "key_placeholder": "sk-...",
        "hint": "Recommended: gpt-6.2-sol · Flagship: gpt-6.3-astra · Key stays strictly on this PC",
    },
    "anthropic": {
        "id": "anthropic",
        "label": "Anthropic Claude",
        "kind": "anthropic_agent",
        "env_var": "ANTHROPIC_API_KEY",
        "requires_key": True,
        "default_model": "claude-sonnet-5-5",
        "flagship_model": "claude-opus-5-5",
        "models": [
            "claude-sonnet-5-5",
            "claude-opus-5-5",
            "claude-fable-5-2",
            "claude-haiku-5-5",
        ],
        "base_url": "https://api.anthropic.com/v1/messages",
        "key_placeholder": "sk-ant-...",
        "hint": "Recommended: claude-sonnet-5-5 · Flagship: claude-opus-5-5 · Key stays strictly on this PC",
    },
    "deepseek": {
        "id": "deepseek",
        "label": "DeepSeek",
        "kind": "openai_agent",
        "env_var": "DEEPSEEK_API_KEY",
        "requires_key": True,
        "default_model": "deepseek-chat",
        "flagship_model": "deepseek-reasoner",
        "models": ["deepseek-chat", "deepseek-reasoner"],
        "base_url": "https://api.deepseek.com/v1/chat/completions",
        "key_placeholder": "sk-...",
        "hint": "Recommended: deepseek-chat · Flagship: deepseek-reasoner · Low-cost coding & reasoning",
    },
    "xai": {
        "id": "xai",
        "label": "xAI Grok",
        "kind": "openai_agent",
        "env_var": "XAI_API_KEY",
        "requires_key": True,
        "default_model": "grok-4.6",
        "flagship_model": "grok-4.7",
        "models": ["grok-4.6", "grok-4.7", "grok-4.3", "grok-build"],
        "base_url": "https://api.x.ai/v1/chat/completions",
        "key_placeholder": "xai-...",
        "hint": "Recommended: grok-4.6 · Flagship: grok-4.7 · Key stays strictly on this PC",
    },
    "ollama": {
        "id": "ollama",
        "label": "Ollama (Free Local AI)",
        "kind": "openai_agent",
        "env_var": "",
        "requires_key": False,
        "default_model": "qwen2.5-coder",
        "flagship_model": "deepseek-r1",
        "models": ["qwen2.5-coder", "deepseek-r1", "qwen3-coder", "llama3.3"],
        "base_url": "http://127.0.0.1:11434/v1/chat/completions",
        "key_placeholder": "http://127.0.0.1:11434",
        "hint": "100% free & offline — requires Ollama running locally",
    },
    "managed": {
        "id": "managed",
        "label": "Voice Harness Cloud (DeepSeek)",
        "kind": "openai_agent",
        "env_var": "",
        "requires_key": False,
        "default_model": "deepseek-chat",
        "flagship_model": "deepseek-chat",
        "models": ["deepseek-chat"],
        "base_url": "https://voiceharness.ai/api/managed/chat",
        "key_placeholder": "",
        "hint": "5 free trial prompts · Sign up free for 10/day · Pro $5/mo (50/day)",
    },
}

MANAGED_API_BASE = "https://voiceharness.ai"


def managed_api_post(
    endpoint: str,
    payload: Dict[str, Any],
    session_token: str = "",
    timeout: float = 12.0,
) -> Tuple[int, Dict[str, Any]]:
    """Call Voice Harness managed trial/account API over HTTPS."""
    url = MANAGED_API_BASE.rstrip("/") + "/" + endpoint.lstrip("/")
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "VoiceHarnessHost/1.1.3",
    }
    if session_token:
        headers["Authorization"] = f"Bearer {session_token.strip()}"
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=_ssl_context()) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw) if raw else {}
        except Exception:
            parsed = {"ok": False, "error": f"HTTP {e.code}"}
        return int(e.code), parsed
    except Exception as e:
        return 0, {"ok": False, "error": f"Connection error: {e}"}

PROVIDER_ORDER: List[str] = ["gemini", "openai", "anthropic", "deepseek", "xai", "ollama"]


def strip_model_badge(model_str: str) -> str:
    """Remove UI display badges like ' (Recommended)' or ' (Flagship)' to get the raw API model ID."""
    s = str(model_str or "").strip()
    for suffix in (" (Recommended)", " (Flagship)"):
        if s.endswith(suffix):
            s = s[: -len(suffix)].strip()
    return s


def model_display_choices(provider_id: str) -> List[str]:
    """Return user-friendly dropdown labels marking Recommended and Flagship models."""
    meta = PROVIDERS.get(provider_id) or {}
    rec = str(meta.get("default_model") or "")
    flag = str(meta.get("flagship_model") or "")
    out: List[str] = []
    for m in meta.get("models") or []:
        if m == rec:
            out.append(f"{m} (Recommended)")
        elif flag and m == flag:
            out.append(f"{m} (Flagship)")
        else:
            out.append(m)
    return out


def format_model_choice(provider_id: str, model_id: str) -> str:
    clean = strip_model_badge(model_id)
    meta = PROVIDERS.get(provider_id) or {}
    if clean == meta.get("default_model"):
        return f"{clean} (Recommended)"
    if meta.get("flagship_model") and clean == meta.get("flagship_model"):
        return f"{clean} (Flagship)"
    return clean


def _default_data_dir() -> Path:
    if getattr(sys, "frozen", False):
        if sys.platform == "darwin":
            base = Path.home() / "Library" / "Application Support" / "VoiceHarness"
        elif os.name == "nt":
            base = Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "VoiceHarness"
        else:
            base = Path.home() / ".config" / "voiceharness"
        base.mkdir(parents=True, exist_ok=True)
        return base
    return Path(__file__).resolve().parent


def get_ai_config_path(app_dir: Optional[Path] = None) -> Path:
    base = app_dir or _default_data_dir()
    return base / AI_CONFIG_FILENAME


def load_ai_config(app_dir: Optional[Path] = None) -> Dict[str, Any]:
    candidates = [get_ai_config_path(app_dir)]
    if app_dir is None:
        fallback = Path(__file__).resolve().parent / AI_CONFIG_FILENAME
        if fallback != candidates[0]:
            candidates.append(fallback)
    for path in candidates:
        if path.is_file():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(data, dict) and data.get("provider") in PROVIDERS:
                    return data
            except Exception:
                pass
    return {}


def apply_ai_config_to_env(cfg: Dict[str, Any]) -> None:
    """Apply saved BYOK config into process environment for adapters & voice engine."""
    pid = str(cfg.get("provider") or "").strip()
    if pid not in PROVIDERS:
        return
    pmeta = PROVIDERS[pid]
    key = str(cfg.get("api_key") or "").strip()
    model = str(cfg.get("model") or pmeta["default_model"]).strip()
    env_var = pmeta.get("env_var") or ""
    if env_var and key:
        os.environ[env_var] = key
    if pid == "gemini" and model:
        os.environ["GEMINI_MODEL"] = model
    elif pid == "ollama":
        host = str(cfg.get("base_url") or "http://127.0.0.1:11434").strip()
        if host.endswith("/v1/chat/completions"):
            host = host[: -len("/v1/chat/completions")]
        os.environ["OLLAMA_HOST"] = host.rstrip("/")
        if model:
            os.environ["OLLAMA_MODEL"] = model


def save_ai_config(
    provider: str,
    model: str,
    api_key: str,
    base_url: str = "",
    verified: bool = True,
    app_dir: Optional[Path] = None,
    session_token: Optional[str] = None,
    account_email: Optional[str] = None,
) -> Dict[str, Any]:
    pid = provider.strip().lower()
    if pid not in PROVIDERS:
        raise ValueError(f"Unknown provider: {provider}")
    pmeta = PROVIDERS[pid]
    clean_model = strip_model_badge(model) or pmeta["default_model"]
    clean_key = (api_key or "").strip()
    clean_url = ((base_url or pmeta["base_url"]) if pid == "ollama" else pmeta["base_url"]).strip()
    if pid == "ollama" and clean_url and not clean_url.endswith("/v1/chat/completions"):
        clean_url = clean_url.rstrip("/") + "/v1/chat/completions"

    prev = load_ai_config(app_dir)
    tok = prev.get("session_token", "") if session_token is None else str(session_token or "").strip()
    eml = prev.get("account_email", "") if account_email is None else str(account_email or "").strip().lower()

    cfg = {
        "provider": pid,
        "label": pmeta["label"],
        "model": clean_model,
        "api_key": clean_key,
        "base_url": clean_url,
        "verified": bool(verified),
        "session_token": tok,
        "account_email": eml,
    }
    path = get_ai_config_path(app_dir)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    try:
        from server import restrict_file_permissions
        restrict_file_permissions(path)
    except Exception:
        pass
    apply_ai_config_to_env(cfg)
    return cfg


def _extract_http_error(err: urllib.error.HTTPError) -> str:
    code = getattr(err, "code", 0)
    detail = ""
    try:
        raw = err.read().decode("utf-8", errors="ignore")
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            eobj = parsed.get("error")
            if isinstance(eobj, dict):
                detail = str(eobj.get("message") or eobj.get("type") or "")
            elif isinstance(eobj, str):
                detail = eobj
            elif parsed.get("message"):
                detail = str(parsed["message"])
    except Exception:
        pass
    if code == 401:
        return f"Invalid API key (401){': ' + detail[:120] if detail else ''}"
    if code == 403:
        return f"Access denied (403){': ' + detail[:120] if detail else ''}"
    if code == 404:
        return f"Model not found (404){': ' + detail[:120] if detail else ''}"
    if code == 429:
        return f"Rate limit or quota exceeded (429){': ' + detail[:120] if detail else ''}"
    return f"HTTP {code}{': ' + detail[:120] if detail else ''}"


def verify_provider_key(
    provider: str,
    api_key: str,
    model: str = "",
    base_url: str = "",
    timeout: float = 15.0,
) -> Tuple[bool, str]:
    """
    Live-verify that the user's selected AI provider, API key, and model work.
    Returns `(ok, message)`.
    """
    pid = (provider or "").strip().lower()
    if pid not in PROVIDERS:
        return False, f"Unknown provider: {provider}"
    pmeta = PROVIDERS[pid]
    clean_model = strip_model_badge(model) or pmeta["default_model"]
    clean_key = (api_key or "").strip()

    if pid in ("trial", "managed"):
        return True, "Voice Harness Cloud ready (DeepSeek)"

    if pmeta["requires_key"] and not clean_key:
        return False, f"Please enter your {pmeta['label']} API key."

    if pid == "ollama":
        host = (base_url or "http://127.0.0.1:11434").strip()
        if host.endswith("/v1/chat/completions"):
            host = host[: -len("/v1/chat/completions")]
        host = host.rstrip("/")
        try:
            req = urllib.request.Request(f"{host}/api/tags", method="GET")
            with urllib.request.urlopen(req, timeout=min(timeout, 6.0)) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                models = [m.get("name", "") for m in (data.get("models") or []) if m.get("name")]
                if not models:
                    return False, "Ollama is running, but no models are pulled yet (run `ollama pull qwen2.5-coder`)."
                if clean_model and not any(m == clean_model or m.startswith(clean_model + ":") for m in models):
                    return True, f"Connected to Ollama ({len(models)} models; tip: pulled {', '.join(models[:3])})"
                return True, f"Verified · Ollama ({clean_model})"
        except Exception as e:
            return False, f"Cannot reach local Ollama at {host}: {e}"

    if pid == "gemini":
        # Fast lightweight key check (~250ms, hard 6s timeout, zero retries or multi-model loops)
        check_url = (
            "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1&key="
            + urllib.parse.quote(clean_key, safe="")
        )
        try:
            req = urllib.request.Request(check_url, method="GET")
            with urllib.request.urlopen(req, timeout=min(timeout, 6.0), context=_ssl_context()) as resp:
                if resp.status == 200:
                    return True, f"Verified · Google Gemini ({clean_model})"
                return False, f"Unexpected Gemini HTTP {resp.status}"
        except urllib.error.HTTPError as e:
            if e.code in (400, 401, 403):
                return False, "Invalid Google Gemini API key."
            return False, _extract_http_error(e)
        except Exception as e:
            return False, f"Network error verifying Gemini key: {e}"

    if pid == "anthropic":
        url = pmeta["base_url"].strip()
        body = {
            "model": clean_model,
            "max_tokens": 8,
            "messages": [{"role": "user", "content": "Reply with OK"}],
        }
        try:
            req = urllib.request.Request(
                url,
                data=json.dumps(body).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "x-api-key": clean_key,
                    "anthropic-version": "2023-06-01",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout, context=_ssl_context()) as resp:
                if resp.status == 200:
                    return True, f"Verified · Anthropic ({clean_model})"
                return False, f"Unexpected HTTP {resp.status}"
        except urllib.error.HTTPError as e:
            return False, _extract_http_error(e)
        except Exception as e:
            return False, f"Connection error: {e}"

    # OpenAI-compatible cloud providers: OpenAI, DeepSeek, xAI (never allow Ollama localhost URL override!)
    url = pmeta["base_url"].strip()
    body = {
        "model": clean_model,
        "max_tokens": 8,
        "messages": [{"role": "user", "content": "Reply with OK"}],
    }
    try:
        req = urllib.request.Request(
            url,
            data=json.dumps(body).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {clean_key}",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout, context=_ssl_context()) as resp:
            if resp.status == 200:
                return True, f"Verified · {pmeta['label']} ({clean_model})"
            return False, f"Unexpected HTTP {resp.status}"
    except urllib.error.HTTPError as e:
        return False, _extract_http_error(e)
    except Exception as e:
        return False, f"Connection error: {e}"
