"""
Harness-agnostic local execution adapters for VoiceHarness.

Built-in Zero-Install Local AI Agents (just add key to .env — full tool-calling):
  - `gemini_agent`   — Google Gemini 4 Hydrogen (GEMINI_API_KEY)
  - `deepseek_agent` — DeepSeek Code/Reasoner (DEEPSEEK_API_KEY, api.deepseek.com)
  - `grok_agent`     — xAI Grok Code (XAI_API_KEY, api.x.ai)
  - `ollama_agent`   — Local Ollama (DeepSeek-R1 / DeepSeek-Coder / Qwen, 127.0.0.1:11434)

External CLI & App Harnesses (auto-discovered):
  - `agy` / `antigravity_api` — Google Antigravity CLI & App ConversationService
  - `cursor`   — Cursor Agent CLI (`cursor-agent` / `agent`)
  - `grok`     — Grok Code CLI (`grok`)
  - `claude`   — Anthropic Claude Code (`claude`, stream-json + --resume)
  - `codex`    — OpenAI Codex CLI (`codex exec`)
  - `gemini`   — Google Gemini CLI (`gemini -p`)
  - `opencode` — OpenCode (`opencode run`)
  - `aider`    — Aider (`aider --message --yes`)
  - `shell`    — PowerShell / Bash (always ready)
  - `custom`   — Any user CLI via `config.json`
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import ssl
import subprocess
import sys
import time
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, List, Optional

import desktop_gui
from providers import (
    GEMINI_FREE_FALLBACK_CHAIN,
    PROVIDERS,
    apply_ai_config_to_env,
    is_rate_limit_error,
    load_ai_config,
    make_fast_genai_client,
)

try:
    from google import genai
except Exception:
    genai = None  # type: ignore

ANSI_RE = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")
APPROVAL_PATTERNS = [
    re.compile(r"\[y/n\]|\[Y/n\]|\[y/N\]|\(y/n\)", re.IGNORECASE),
    re.compile(r"do you want to (proceed|continue|allow|run|apply|edit)", re.IGNORECASE),
    re.compile(r"(approve|allow|confirm)\s+(this\s+)?(action|command|edit|tool|write)", re.IGNORECASE),
    re.compile(r"press\s+enter\s+to\s+continue", re.IGNORECASE),
]


def load_dotenv_file(app_dir: Path, override: bool = False) -> None:
    """Lightweight .env loader (no external dependency, UTF-8 BOM safe)."""
    env_path = app_dir / ".env"
    if not env_path.is_file():
        return
    try:
        for raw in env_path.read_text(encoding="utf-8-sig", errors="ignore").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip().lstrip("\ufeff")
            v = v.strip().strip('"').strip("'")
            if k and v and (override or not os.environ.get(k)):
                os.environ[k] = v
    except OSError:
        pass


def strip_ansi(text: str) -> str:
    return ANSI_RE.sub("", text or "")


def looks_like_approval_prompt(text: str) -> bool:
    clean = strip_ansi(text).strip()
    if not clean:
        return False
    tail = clean[-300:]
    return any(p.search(tail) for p in APPROVAL_PATTERNS)


def _extra_cli_dirs() -> List[Path]:
    home = Path.home()
    local_app = Path(os.environ.get("LOCALAPPDATA", ""))
    roam_app = Path(os.environ.get("APPDATA", ""))
    dirs: List[Path] = [
        local_app / "Programs" / "DeepSeek Harness" / "resources" / "runtime" / "cli" / "bin",
        local_app / "Programs" / "antigravity" / "resources" / "bin",
        local_app / "Programs" / "Antigravity" / "bin",
        local_app / "Programs" / "cursor" / "resources" / "app" / "bin",
        local_app / "Cursor" / "resources" / "app" / "bin",
        local_app / "Programs" / "Windsurf" / "resources" / "app" / "bin",
        local_app / "Programs" / "Ollama",
        local_app / "Microsoft" / "WinGet" / "Links",
        roam_app / "npm",
        home / ".local" / "bin",
        home / ".cargo" / "bin",
        home / ".claude" / "local",
        home / ".opencode" / "bin",
        home / ".dsh" / "bin",
        home / ".cursor" / "bin",
        Path("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin"),
        Path("/opt/DeepSeek Harness/resources/runtime/cli/bin"),
        Path("/usr/local/bin"),
        Path("/opt/homebrew/bin"),
    ]
    py_exe = shutil.which("python") or shutil.which("python3")
    if py_exe:
        dirs.append(Path(py_exe).resolve().parent / "Scripts")
    py_roam = roam_app / "Python"
    if py_roam.is_dir():
        for sub in py_roam.iterdir():
            sc = sub / "Scripts"
            if sc.is_dir():
                dirs.append(sc)
    return dirs


def _find_cli(binaries: List[str], extra_paths: Optional[List[Path]] = None) -> str:
    search_dirs = list(extra_paths or []) + _extra_cli_dirs()
    exts = (".exe", ".cmd", ".bat", "") if os.name == "nt" else ("",)
    for binary in binaries:
        if not binary:
            continue
        found = shutil.which(binary)
        if found:
            return found
        for d in search_dirs:
            if not d.is_dir():
                continue
            for ext in exts:
                cand = d / f"{binary}{ext}"
                if cand.is_file():
                    return str(cand)
    return ""


def _check_ollama_models() -> List[str]:
    host = (os.environ.get("OLLAMA_HOST") or "http://127.0.0.1:11434").rstrip("/")
    try:
        req = urllib.request.Request(f"{host}/api/tags", method="GET")
        with urllib.request.urlopen(req, timeout=0.45) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return [m.get("name", "") for m in (data.get("models") or []) if m.get("name")]
    except Exception:
        return []


def _check_lmstudio_models() -> List[str]:
    host = (os.environ.get("LMSTUDIO_HOST") or "http://127.0.0.1:1234").rstrip("/")
    try:
        req = urllib.request.Request(f"{host}/v1/models", method="GET")
        with urllib.request.urlopen(req, timeout=0.45) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return [m.get("id", "") for m in (data.get("data") or []) if m.get("id")]
    except Exception:
        return []


def _find_desktop_app(candidates: List[str]) -> str:
    roots = [
        Path(os.environ.get("LOCALAPPDATA", "")),
        Path(os.environ.get("ProgramFiles", r"C:\Program Files")),
        Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")),
        Path("/Applications"),
    ]
    for root in roots:
        if not str(root) or not root.is_dir():
            continue
        for rel in candidates:
            cand = root / rel
            if cand.exists():
                return str(cand)
    return ""


@dataclass
class HarnessSpec:
    id: str
    label: str
    binary: str
    kind: str  # "gemini_agent", "openai_agent", "cli", "shell", "antigravity_api", "custom"
    description: str
    available: bool = False
    desktop_detected: bool = False
    binary_path: str = ""
    args_template: List[str] = field(default_factory=list)
    extra: Dict[str, Any] = field(default_factory=dict)


AUTO_HARNESS_PRIORITY = ("gemini_agent",)


def pick_best_harness(harnesses: Dict[str, HarnessSpec], preferred: Optional[str] = None) -> str:
    if "gemini_agent" in harnesses:
        return "gemini_agent"
    if harnesses:
        return next(iter(harnesses.keys()))
    return "gemini_agent"


def discover_harnesses(custom_cfg: Optional[Dict[str, Any]] = None) -> Dict[str, HarnessSpec]:
    """Expose Voice Harness (Voice) backed by the user's verified BYOK AI provider."""
    ai_cfg = load_ai_config()
    if ai_cfg:
        apply_ai_config_to_env(ai_cfg)
        pid = str(ai_cfg.get("provider") or "gemini")
        pmeta = PROVIDERS.get(pid, PROVIDERS["gemini"])
        kind = str(pmeta["kind"])
        model = str(ai_cfg.get("model") or pmeta["default_model"]).strip()
        api_key = str(ai_cfg.get("api_key") or "").strip()
        base_url = str(ai_cfg.get("base_url") or pmeta["base_url"]).strip()
        if pid == "gemini":
            avail = bool(api_key or (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip()) and genai is not None
        elif pid in ("ollama", "trial", "managed"):
            avail = True
        else:
            avail = bool(api_key or (pmeta["env_var"] and os.environ.get(pmeta["env_var"], "").strip()))
        return {
            "gemini_agent": HarnessSpec(
                id="gemini_agent",
                label="Voice Harness",
                binary="",
                kind=kind,
                description=f"Voice Harness ({pmeta['label']} · {model})",
                available=avail,
                extra={
                    "provider": pid,
                    "provider_label": pmeta["label"],
                    "model": model,
                    "api_key": api_key,
                    "api_key_env": pmeta["env_var"],
                    "base_url": base_url,
                    "session_token": str(ai_cfg.get("session_token") or "").strip(),
                    "account_email": str(ai_cfg.get("account_email") or "").strip(),
                },
            ),
        }

    has_gemini = bool((os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip()) and genai is not None
    return {
        "gemini_agent": HarnessSpec(
            id="gemini_agent",
            label="Voice Harness",
            binary="",
            kind="gemini_agent",
            description="Voice Harness (short: Voice) — local AI coding & PC voice assistant",
            available=has_gemini,
        ),
    }


def _short_agent_alias(agent_name: str) -> str:
    clean = (agent_name or "Mic").strip()
    parts = clean.split()
    if len(parts) >= 2 and parts[0].lower() in ("big", "lil", "little", "my", "hey", "the", "mr", "ms", "dr"):
        return parts[-1]
    return clean


def _voice_system_instruction(workspace: str, agent_name: str = "Mic", user_name: str = "", voice_lang: str = "en-US") -> str:
    aname = (agent_name or "Mic").strip() or "Mic"
    short = _short_agent_alias(aname)
    uname = (user_name or "").strip()
    alias_line = f" (short name: **{short}**)" if short.lower() != aname.lower() else ""
    user_line = (
        f"- The user asked you to call them **{uname}**. Use their name naturally on greetings or key confirmations without overdoing it.\n"
        if uname
        else ""
    )
    from voice_engine import VOICE_LANGUAGES, normalize_voice_lang
    norm_lang = normalize_voice_lang(voice_lang)
    lang_label = VOICE_LANGUAGES.get(norm_lang, "English (US)")
    lang_line = (
        f"- LANGUAGE: The user's selected voice language is **{lang_label}** (`{norm_lang}`). Understand and reply naturally in **{lang_label}** (including natural code-switching with English technical terms like app names or git/code keywords), while keeping shell commands and file paths accurate.\n"
        if not norm_lang.startswith("en-")
        else ""
    )
    return (
        "IDENTITY:\n"
        f"- Your assistant name is **{aname}**{alias_line}, running inside the **Voice Harness** app.\n"
        f"- Always introduce and refer to yourself as **{aname}** (or **{short}**). Never call yourself Hydrogen, Gemini, Claude, ChatGPT, or reveal internal model codenames.\n"
        f"{user_line}"
        f"{lang_line}"
        "- You can launch, focus, and direct local agent harnesses & dev tools (Claude Code, Codex, Cursor, Antigravity, Gemini CLI, VS Code, terminals, and background scripts like trading algos) via `open_target`, `focus_window`, and `run_shell`.\n\n"
        "RESPONSE STYLE (STRICT — READ ALOUD BY VOICE TTS):\n"
        "- Your reply is spoken aloud to the user over audio. Write natural, clean spoken English.\n"
        "- Be extraordinarily precise and concise: answer in 1 to 2 crisp sentences (under 35 words) unless the user explicitly asks for details, code, or a full list.\n"
        "- Lead immediately with the direct bottom-line answer, action taken, value, or error.\n"
        "- NEVER read raw log lines, timestamps, JSON blobs, stack traces, or tables aloud.\n"
        "- LOG & DATA ANALYSIS: When inspecting logs, portfolios, trading bots, or command outputs (e.g., 'what is my BTC log doing — are we winning or losing?'), ALWAYS analyze the actual numbers/events first and answer the user's real question in plain English (e.g., net profit/loss, win/loss status, current balance/position, and latest key event) — NEVER dump or recite raw log lines.\n"
        "- NEVER include raw full file paths with backslashes (like C:\\Users\\...) or markdown/code syntax in spoken replies. Refer to files simply by short name (e.g., 'your BTC portfolio log' or 'app.py').\n"
        "- Never use filler openings ('Sure!', 'Certainly!', 'I can help with that!') or unnecessary wrap-ups.\n\n"
        "GARBLED / UNCLEAR VOICE INPUT (DEEP CORRECTION):\n"
        "- Voice transcripts occasionally arrive with mixed-up homophones, duplicate stutter words, or garbled/nonsensical phrasing.\n"
        "- If you can unambiguously infer the intended meaning from context (e.g. 'their there' or a clear homophone typo), proceed normally.\n"
        "- If the message is genuinely garbled, nonsensical, broken by conflicting double-word entries, or too unclear to act safely: DO NOT execute any PC tools or guess. Instead, politely ask the user to repeat in 1 brief, natural sentence — ALWAYS vary your phrasing naturally so it never sounds like a canned script.\n\n"
        "ENVIRONMENT & TOOLS:\n"
        f"- Active computer workspace: {workspace} (OS: {'Windows PowerShell' if os.name == 'nt' else ('macOS' if sys.platform == 'darwin' else 'Linux')}).\n"
        "- You have file/shell tools (list_files, read_file, write_file, run_shell, open_target) and live Desktop Vision & GUI control tools "
        "(list_windows, focus_window, take_screenshot, click_at, type_text, press_key, scroll_at).\n"
        "- When asked to open, switch to, inspect, or type inside any open desktop app (Notes, Safari, Chrome, Antigravity, Cursor, VS Code, etc.), "
        "act directly using tools: open_target / list_windows / focus_window -> take_screenshot -> type_text / press_key -> verify if needed, then report the outcome in one crisp sentence."
    )


EventCallback = Callable[[Dict[str, Any]], Awaitable[None]]

COMMON_TOOL_DEFS = [
    {
        "name": "list_files",
        "description": "List files and folders inside a directory relative to the active workspace.",
        "parameters": {
            "type": "object",
            "properties": {"path": {"type": "string", "description": "Relative directory path (default '.')"}},
        },
    },
    {
        "name": "read_file",
        "description": "Read text contents of a file inside the active workspace (up to 12,000 chars).",
        "parameters": {
            "type": "object",
            "properties": {"path": {"type": "string", "description": "Relative or absolute file path"}},
            "required": ["path"],
        },
    },
    {
        "name": "write_file",
        "description": "Create or overwrite a text file inside the active workspace.",
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "File path relative to workspace"},
                "content": {"type": "string", "description": "Full text content to write"},
            },
            "required": ["path", "content"],
        },
    },
    {
        "name": "open_target",
        "description": "Open a desktop application (e.g. 'Notes', 'Safari', 'Google Chrome', 'Notepad', 'Cursor'), file, folder, or https:// URL.",
        "parameters": {
            "type": "object",
            "properties": {"target": {"type": "string", "description": "App name, file path, or URL to open"}},
            "required": ["target"],
        },
    },
    {
        "name": "run_shell",
        "description": "Run a shell command (PowerShell on Windows, bash on macOS/Linux) in the active workspace.",
        "parameters": {
            "type": "object",
            "properties": {"command": {"type": "string", "description": "Shell command to execute"}},
            "required": ["command"],
        },
    },
    {
        "name": "list_windows",
        "description": "List all open visible desktop windows on the user's PC (titles, active flag, minimized flag, and normalized 0..1000 bounds).",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "focus_window",
        "description": "Restore and bring an open desktop window to the foreground by partial title match (e.g. 'Antigravity', 'DeepSeek', 'Cursor', 'Chrome').",
        "parameters": {
            "type": "object",
            "properties": {
                "title_query": {"type": "string", "description": "Case-insensitive window title substring to focus"},
            },
            "required": ["title_query"],
        },
    },
    {
        "name": "take_screenshot",
        "description": "Capture a screenshot of the PC desktop so you can visually inspect open apps, tabs, buttons, and chat boxes. Always call this before clicking UI elements. Coordinates for click_at/scroll_at use a normalized 0..1000 grid (0,0 = top-left; 1000,1000 = bottom-right).",
        "parameters": {
            "type": "object",
            "properties": {
                "max_width": {"type": "integer", "description": "Optional max image width (default 1280)"},
            },
        },
    },
    {
        "name": "click_at",
        "description": "Click on the PC desktop at normalized (0..1000, 0..1000) screen coordinates (x=0 left to 1000 right, y=0 top to 1000 bottom).",
        "parameters": {
            "type": "object",
            "properties": {
                "x": {"type": "integer", "description": "Normalized X coordinate (0..1000)"},
                "y": {"type": "integer", "description": "Normalized Y coordinate (0..1000)"},
                "button": {"type": "string", "description": "Mouse button: 'left' (default), 'right', or 'middle'"},
                "clicks": {"type": "integer", "description": "1 for single click (default), 2 for double click"},
            },
            "required": ["x", "y"],
        },
    },
    {
        "name": "type_text",
        "description": "Paste/type Unicode text into the currently focused desktop input box or chat prompt, optionally pressing Enter to submit.",
        "parameters": {
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "Exact text to type into the focused input"},
                "press_enter": {"type": "boolean", "description": "If true, press Enter immediately after typing"},
            },
            "required": ["text"],
        },
    },
    {
        "name": "press_key",
        "description": "Press a key or keyboard shortcut (e.g. 'enter', 'escape', 'tab', 'ctrl+a', 'ctrl+k', 'ctrl+l', 'alt+tab', 'pagedown').",
        "parameters": {
            "type": "object",
            "properties": {
                "keys": {"type": "string", "description": "Key or '+'-joined hotkey combination"},
            },
            "required": ["keys"],
        },
    },
    {
        "name": "scroll_at",
        "description": "Scroll the mouse wheel at normalized (0..1000, 0..1000) coordinates. Negative delta scrolls down; positive scrolls up.",
        "parameters": {
            "type": "object",
            "properties": {
                "x": {"type": "integer", "description": "Normalized X coordinate (0..1000)"},
                "y": {"type": "integer", "description": "Normalized Y coordinate (0..1000)"},
                "delta": {"type": "integer", "description": "Wheel notches (negative = down, positive = up, default -3)"},
            },
            "required": ["x", "y"],
        },
    },
]

GEMINI_AGENT_TOOLS = [{"type": "function", **t} for t in COMMON_TOOL_DEFS]
OPENAI_AGENT_TOOLS = [{"type": "function", "function": t} for t in COMMON_TOOL_DEFS]


def _friendly_tool_status(name: str, args: Dict[str, Any]) -> str:
    if name == "list_windows":
        return "Checking your open apps…"
    if name == "focus_window":
        q = str(args.get("title_query") or "app").strip()[:28]
        return f"Switching to {q}…"
    if name == "take_screenshot":
        return "Looking at your screen…"
    if name == "click_at":
        return "Interacting with your screen…"
    if name == "type_text":
        return "Typing on your PC…"
    if name == "press_key":
        return "Sending keyboard input…"
    if name == "scroll_at":
        return "Scrolling view…"
    if name == "list_files":
        return "Browsing your workspace…"
    if name == "read_file":
        p = Path(str(args.get("path") or "file")).name
        return f"Reading {p}…"
    if name == "write_file":
        p = Path(str(args.get("path") or "file")).name
        return f"Updating {p}…"
    if name == "run_shell":
        return "Running a command on your PC…"
    return "Working on it…"


class HarnessSession:
    """Manages a single active run + multi-turn session state for a chosen harness."""

    def __init__(
        self,
        harness_id: str,
        spec: HarnessSpec,
        workspace: str,
        agent_name: str = "Mic",
        user_name: str = "",
        safe_mode: bool = False,
        device_id: str = "",
        host_secret_hash: str = "",
        voice_lang: str = "en-US",
    ):
        self.harness_id = harness_id
        self.spec = spec
        self.workspace = workspace if os.path.isdir(workspace) else os.getcwd()
        self.agent_name = (agent_name or "Mic").strip() or "Mic"
        self.user_name = (user_name or "").strip()
        self.voice_lang = (voice_lang or "en-US").strip() or "en-US"
        self.safe_mode: bool = bool(safe_mode)
        self.device_id: str = (device_id or "").strip()
        self.host_secret_hash: str = (host_secret_hash or "").strip()
        self.trial_remaining: Optional[int] = None
        self.session_tokens: Dict[str, int] = {"input": 0, "output": 0, "total": 0}
        self.proc: Optional[asyncio.subprocess.Process] = None
        self.running: bool = False
        self.awaiting_approval: bool = False
        self.external_session_id: Optional[str] = None
        self.chat_messages: List[Dict[str, Any]] = []
        self._genai_client: Any = None
        self._genai_client_key: str = ""
        self._gemini_exhausted_models: Dict[str, float] = {}
        self.started_at: float = 0.0
        self._cancel_requested: bool = False

    def _build_command(self, prompt: str) -> List[str]:
        if self.spec.kind == "shell":
            if os.name == "nt":
                return [self.spec.binary_path or "powershell", "-NoProfile", "-NonInteractive", "-Command", prompt]
            return [self.spec.binary_path or "/bin/bash", "-lc", prompt]

        exe = self.spec.binary_path or self.spec.binary
        args = [a.replace("{prompt}", prompt) for a in self.spec.args_template]
        if self.harness_id == "claude" and self.external_session_id:
            args = ["--resume", self.external_session_id] + args
        if os.name == "nt" and exe.lower().endswith((".cmd", ".bat")):
            return ["cmd.exe", "/c", exe] + args
        return [exe] + args

    @staticmethod
    def _is_safe_readonly_shell(cmd_str: str) -> bool:
        s = (cmd_str or "").strip()
        if not s or any(tok in s for tok in (";", "&&", "||", ">", "| rm", "| del", "Remove-Item", "Stop-Process", "taskkill", "shutdown", "format ")):
            return False
        return bool(
            re.match(
                r"^(get-process|get-childitem|get-content|select-string|dir|ls|pwd|whoami|hostname|git\s+(status|diff|log|branch)|python(\d+)?\s+--version|node\s+-v|tasklist)\b",
                s,
                re.IGNORECASE,
            )
        )

    def _exec_local_tool(self, name: str, args: Dict[str, Any]) -> str:
        try:
            if self.safe_mode:
                if name in ("write_file", "click_at", "type_text", "press_key", "scroll_at", "open_target"):
                    return (
                        f"[MONITOR MODE BLOCKED] Tool '{name}' is blocked while Monitor Mode is ON on this PC (view PC only, no write). "
                        "Ask the user to turn off Monitor Mode in Voice Harness Host to allow modifications or GUI input."
                    )
                if name == "run_shell" and not self._is_safe_readonly_shell(str(args.get("command") or "")):
                    return (
                        "[MONITOR MODE BLOCKED] Only read-only inspection commands (git status/diff/log, Get-Process, ls/dir, tasklist) "
                        "are allowed while Monitor Mode is ON (view PC only, no write). Ask the user to turn off Monitor Mode in Voice Harness Host."
                    )

            if name == "list_files":
                rel = str(args.get("path") or ".").strip()
                target = Path(rel) if Path(rel).is_absolute() else (Path(self.workspace) / rel)
                if not target.is_dir():
                    return f"Directory not found: {target}"
                items = sorted(os.listdir(target))[:120]
                return "\n".join(items) if items else "(empty directory)"

            if name == "read_file":
                rel = str(args.get("path") or "").strip()
                target = Path(rel) if Path(rel).is_absolute() else (Path(self.workspace) / rel)
                if not target.is_file():
                    return f"File not found: {target}"
                txt = target.read_text(encoding="utf-8", errors="replace")
                return txt[:12000] + ("\n...[truncated]..." if len(txt) > 12000 else "")

            if name == "write_file":
                rel = str(args.get("path") or "").strip()
                content = str(args.get("content") or "")
                target = Path(rel) if Path(rel).is_absolute() else (Path(self.workspace) / rel)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(content, encoding="utf-8")
                return f"Wrote {len(content)} chars to {target}"

            if name == "open_target":
                tgt = str(args.get("target") or args.get("app") or args.get("url") or "").strip()
                if not tgt:
                    return "Empty target."
                if sys.platform == "darwin":
                    if tgt.startswith(("http://", "https://")) or os.path.exists(os.path.expanduser(tgt)):
                        r = subprocess.run(["/usr/bin/open", os.path.expanduser(tgt)], capture_output=True, text=True, timeout=10)
                    else:
                        r = subprocess.run(["/usr/bin/open", "-a", tgt], capture_output=True, text=True, timeout=10)
                    return f"Opened '{tgt}'" if r.returncode == 0 else f"Could not open '{tgt}': {(r.stderr or '').strip()}"
                elif os.name == "nt":
                    os.startfile(tgt)  # type: ignore[attr-defined]
                    return f"Opened '{tgt}'"
                else:
                    subprocess.Popen(["xdg-open", tgt])
                    return f"Opened '{tgt}'"

            if name == "run_shell":
                cmd_str = str(args.get("command") or "").strip()
                if not cmd_str:
                    return "Empty command."
                full = (
                    ["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd_str]
                    if os.name == "nt"
                    else ["/bin/bash", "-lc", cmd_str]
                )
                env = os.environ.copy()
                if sys.platform == "darwin":
                    cur_p = env.get("PATH", "")
                    extra_p = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
                    env["PATH"] = f"{extra_p}:{cur_p}" if cur_p else extra_p
                r = subprocess.run(full, cwd=self.workspace, env=env, capture_output=True, text=True, timeout=60)
                out = (r.stdout or "") + (("\n[stderr]\n" + r.stderr) if r.stderr else "")
                return f"[exit={r.returncode}]\n{out.strip()[:10000]}"

            if name == "list_windows":
                wins = desktop_gui.list_windows()
                return json.dumps(wins[:30], ensure_ascii=False)

            if name == "focus_window":
                return json.dumps(desktop_gui.focus_window(str(args.get("title_query") or "")), ensure_ascii=False)

            if name == "take_screenshot":
                mw = int(args.get("max_width") or 1280)
                snap = desktop_gui.take_screenshot(max_width=mw)
                if not snap.get("ok"):
                    return f"Screenshot error: {snap.get('error')}"
                return json.dumps(snap, ensure_ascii=False)

            if name == "click_at":
                res = desktop_gui.click_at(
                    x=float(args.get("x", 500)),
                    y=float(args.get("y", 500)),
                    button=str(args.get("button") or "left"),
                    clicks=int(args.get("clicks") or 1),
                )
                return json.dumps(res, ensure_ascii=False)

            if name == "type_text":
                res = desktop_gui.type_text(
                    text=str(args.get("text") or ""),
                    press_enter=bool(args.get("press_enter", False)),
                )
                return json.dumps(res, ensure_ascii=False)

            if name == "press_key":
                res = desktop_gui.press_key(str(args.get("keys") or ""))
                return json.dumps(res, ensure_ascii=False)

            if name == "scroll_at":
                res = desktop_gui.scroll_at(
                    x=float(args.get("x", 500)),
                    y=float(args.get("y", 500)),
                    delta=int(args.get("delta", -3)),
                )
                return json.dumps(res, ensure_ascii=False)

            return f"Unknown tool: {name}"
        except Exception as e:
            return f"Tool error ({name}): {e}"

    @staticmethod
    def _truncate_tool_output(text: str, limit: int = 5500) -> str:
        s = str(text or "")
        if len(s) <= limit:
            return s
        head = int(limit * 0.58)
        tail = limit - head
        omitted = len(s) - limit
        return f"{s[:head]}\n...[truncated {omitted:,} chars to save tokens]...\n{s[-tail:]}"

    @staticmethod
    def _prune_chat_history(msgs: List[Dict[str, Any]], max_tail: int = 12) -> List[Dict[str, Any]]:
        if not msgs:
            return msgs
        has_sys = isinstance(msgs[0], dict) and msgs[0].get("role") == "system"
        head = [msgs[0]] if has_sys else []
        body = msgs[1:] if has_sys else list(msgs)
        # Evict base64 screenshots from older turns so images are never re-sent on future turns
        for i in range(max(0, len(body) - 2)):
            m = body[i]
            if isinstance(m, dict) and isinstance(m.get("content"), list):
                cleaned = []
                for blk in m["content"]:
                    if isinstance(blk, dict) and blk.get("type") == "tool_result" and isinstance(blk.get("content"), list):
                        sub = [x for x in blk["content"] if not (isinstance(x, dict) and x.get("type") == "image")]
                        cleaned.append({**blk, "content": sub or "[previous screenshot omitted]"})
                    elif isinstance(blk, dict) and blk.get("type") == "image":
                        cleaned.append({"type": "text", "text": "[previous screenshot omitted]"})
                    else:
                        cleaned.append(blk)
                body[i] = {**m, "content": cleaned}
        if len(body) > max_tail:
            cut = len(body) - max_tail
            # Never start trimmed history on an orphaned tool/tool_result message
            while cut < len(body) and isinstance(body[cut], dict) and body[cut].get("role") == "tool":
                cut += 1
            body = body[cut:]
        return head + body

    def _record_usage(self, inp: int = 0, out: int = 0) -> None:
        i = max(0, int(inp or 0))
        o = max(0, int(out or 0))
        self.session_tokens["input"] += i
        self.session_tokens["output"] += o
        self.session_tokens["total"] += i + o

    async def _run_openai_compat_agent(self, prompt: str, turn_id: str, emit: EventCallback) -> Dict[str, Any]:
        """Multi-turn tool-calling agent for OpenAI, DeepSeek, xAI Grok, Ollama, and Voice Harness Managed Cloud."""
        provider_id = str(self.spec.extra.get("provider") or "")
        is_managed = (provider_id == "managed")
        base_url = str(self.spec.extra.get("base_url") or "")
        key_env = str(self.spec.extra.get("api_key_env") or "")
        model = str(self.spec.extra.get("model") or "")
        session_token = str(self.spec.extra.get("session_token") or "").strip()
        api_key = str(self.spec.extra.get("api_key") or "").strip() or (os.environ.get(key_env, "").strip() if key_env else "ollama")
        if not is_managed and key_env and not api_key:
            err = f"Voice Harness requires your API key ({key_env}). Open Voice Harness Host to configure it."
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": err + "\n"})
            return {"exit_code": 1, "raw_output": err, "assistant_reply": err, "duration_sec": 0.0}

        if not self.chat_messages:
            self.chat_messages.append({
                "role": "system",
                "content": _voice_system_instruction(self.workspace, self.agent_name, self.user_name, self.voice_lang),
            })
        elif isinstance(self.chat_messages[0], dict) and self.chat_messages[0].get("role") == "system":
            self.chat_messages[0]["content"] = _voice_system_instruction(self.workspace, self.agent_name, self.user_name, self.voice_lang)
        self.chat_messages.append({"role": "user", "content": prompt})
        self.chat_messages = self._prune_chat_history(self.chat_messages, max_tail=12)

        def _call_api(msgs: List[Dict[str, Any]], step_idx: int) -> Dict[str, Any]:
            body: Dict[str, Any] = {
                "model": model,
                "messages": msgs,
                "tools": OPENAI_AGENT_TOOLS,
                "tool_choice": "auto",
                "max_tokens": 1200,
            }
            headers = {
                "Content-Type": "application/json",
                "User-Agent": "VoiceHarnessHost/1.1.0",
            }
            if is_managed:
                body["device_id"] = self.device_id
                body["turn_id"] = turn_id
                body["step"] = step_idx
                if session_token:
                    body["session_token"] = session_token
                    headers["Authorization"] = f"Bearer {session_token}"
            else:
                headers["Authorization"] = f"Bearer {api_key}"

            req = urllib.request.Request(
                base_url,
                data=json.dumps(body).encode("utf-8"),
                headers=headers,
                method="POST",
            )
            ssl_ctx = ssl.create_default_context()
            try:
                import certifi  # type: ignore
                ssl_ctx = ssl.create_default_context(cafile=certifi.where())
            except Exception:
                pass
            with urllib.request.urlopen(req, timeout=90, context=ssl_ctx) as resp:
                return json.loads(resp.read().decode("utf-8"))

        chunks: List[str] = []
        final_assistant_reply = ""
        max_steps = 8 if is_managed else 12
        try:
            await emit({"type": "step_status", "turn_id": turn_id, "text": "Thinking…"})
            for _step in range(max_steps):
                if self._cancel_requested:
                    break
                res = await asyncio.to_thread(_call_api, self.chat_messages, _step)
                if is_managed and isinstance(res.get("_vh_quota"), dict):
                    await emit({"type": "quota_update", "quota": res["_vh_quota"]})
                usage = res.get("usage") or {}
                self._record_usage(usage.get("prompt_tokens", 0), usage.get("completion_tokens", 0))
                choice = (res.get("choices") or [{}])[0]
                msg = choice.get("message") or {}
                self.chat_messages.append(msg)

                tool_calls = msg.get("tool_calls") or []
                if tool_calls:
                    for tc in tool_calls:
                        fn = tc.get("function") or {}
                        tname = str(fn.get("name") or "")
                        targs_raw = fn.get("arguments") or "{}"
                        try:
                            targs = json.loads(targs_raw) if isinstance(targs_raw, str) else dict(targs_raw)
                        except Exception:
                            targs = {}
                        banner = f"[tool] {tname}({json.dumps(targs)})\n"
                        chunks.append(banner)
                        await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": banner})
                        await emit({"type": "step_status", "turn_id": turn_id, "text": _friendly_tool_status(tname, targs)})
                        out_txt = await asyncio.to_thread(self._exec_local_tool, tname, targs)
                        if tname == "take_screenshot":
                            try:
                                snap = json.loads(out_txt)
                                if snap.get("ok") and snap.get("png_b64"):
                                    await emit({
                                        "type": "screenshot",
                                        "turn_id": turn_id,
                                        "png_b64": snap["png_b64"],
                                        "active_window": snap.get("active_window", ""),
                                    })
                                snap.pop("png_b64", None)
                                out_txt = json.dumps(snap, ensure_ascii=False)
                            except Exception:
                                pass
                        else:
                            out_txt = self._truncate_tool_output(out_txt, 5500)
                        preview = out_txt[:600] + ("...\n" if len(out_txt) > 600 else "\n")
                        chunks.append(preview)
                        await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": preview})
                        self.chat_messages.append({
                            "role": "tool",
                            "tool_call_id": tc.get("id") or "call_0",
                            "name": tname,
                            "content": out_txt,
                        })
                    await emit({"type": "step_status", "turn_id": turn_id, "text": "Putting it together…"})
                    continue

                content = str(msg.get("content") or "").strip()
                if content:
                    final_assistant_reply = content
                    chunks.append(content + "\n")
                    await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": content + "\n"})
                break

            return {
                "exit_code": 0,
                "raw_output": "".join(chunks),
                "assistant_reply": final_assistant_reply,
                "duration_sec": round(time.time() - self.started_at, 2),
                "cancelled": self._cancel_requested,
            }
        except urllib.error.HTTPError as e:
            raw_err = ""
            parsed_err: Dict[str, Any] = {}
            try:
                raw_err = e.read().decode("utf-8", errors="replace")
                parsed_err = json.loads(raw_err) if raw_err else {}
            except Exception:
                pass
            if is_managed and e.code == 402:
                msg_txt = str(parsed_err.get("error") or "You've used all your free trial prompts. Sign up free for 10 prompts/day right here in Settings (or in the Voice Harness Desktop App on your PC) — or add your own API key.")
                await emit({
                    "type": "quota_exceeded",
                    "turn_id": turn_id,
                    "tier": parsed_err.get("tier", "guest"),
                    "used": parsed_err.get("used", 0),
                    "limit": parsed_err.get("limit", 5),
                    "upgrade_url": parsed_err.get("upgrade_url", ""),
                    "error": msg_txt,
                })
                return {
                    "exit_code": 1,
                    "raw_output": msg_txt,
                    "assistant_reply": msg_txt,
                    "quota_exceeded": True,
                    "duration_sec": round(time.time() - self.started_at, 2),
                    "cancelled": self._cancel_requested,
                }
            detail = str(parsed_err.get("error") or raw_err[:180] or e)
            err = f"Voice API error (HTTP {e.code}): {detail}"
            chunks.append(err + "\n")
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": err + "\n"})
            return {
                "exit_code": 1,
                "raw_output": "".join(chunks),
                "assistant_reply": err,
                "duration_sec": round(time.time() - self.started_at, 2),
                "cancelled": self._cancel_requested,
            }
        except Exception as e:
            err = f"Voice API error: {e}"
            chunks.append(err + "\n")
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": err + "\n"})
            return {
                "exit_code": 1,
                "raw_output": "".join(chunks),
                "assistant_reply": err,
                "duration_sec": round(time.time() - self.started_at, 2),
                "cancelled": self._cancel_requested,
            }

    async def _run_anthropic_agent(self, prompt: str, turn_id: str, emit: EventCallback) -> Dict[str, Any]:
        """Native Anthropic Claude Messages API agent with tool-calling & vision."""
        url = str(self.spec.extra.get("base_url") or "https://api.anthropic.com/v1/messages")
        model = str(self.spec.extra.get("model") or "claude-sonnet-4-5")
        api_key = str(self.spec.extra.get("api_key") or "").strip() or os.environ.get("ANTHROPIC_API_KEY", "").strip()
        if not api_key:
            err = "Voice Harness requires your Anthropic API key. Open Voice Harness Host to configure it."
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": err + "\n"})
            return {"exit_code": 1, "raw_output": err, "duration_sec": 0.0}

        sys_inst = _voice_system_instruction(self.workspace, self.agent_name, self.user_name, self.voice_lang)
        tools = [
            {"name": t["name"], "description": t["description"], "input_schema": t["parameters"]}
            for t in COMMON_TOOL_DEFS
        ]
        self.chat_messages.append({"role": "user", "content": prompt})
        self.chat_messages = self._prune_chat_history(self.chat_messages, max_tail=12)

        def _call_claude(msgs: List[Dict[str, Any]]) -> Dict[str, Any]:
            body = {
                "model": model,
                "max_tokens": 1200,
                "system": sys_inst,
                "tools": tools,
                "messages": msgs,
            }
            req = urllib.request.Request(
                url,
                data=json.dumps(body).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "x-api-key": api_key,
                    "anthropic-version": "2023-06-01",
                },
                method="POST",
            )
            ssl_ctx = ssl.create_default_context()
            try:
                import certifi  # type: ignore
                ssl_ctx = ssl.create_default_context(cafile=certifi.where())
            except Exception:
                pass
            with urllib.request.urlopen(req, timeout=90, context=ssl_ctx) as resp:
                return json.loads(resp.read().decode("utf-8"))

        chunks: List[str] = []
        try:
            await emit({"type": "step_status", "turn_id": turn_id, "text": "Thinking…"})
            for _step in range(12):
                if self._cancel_requested:
                    break
                res = await asyncio.to_thread(_call_claude, self.chat_messages)
                usage = res.get("usage") or {}
                self._record_usage(usage.get("input_tokens", 0), usage.get("output_tokens", 0))
                blocks = res.get("content") or []
                self.chat_messages.append({"role": "assistant", "content": blocks})

                tool_uses = [b for b in blocks if isinstance(b, dict) and b.get("type") == "tool_use"]
                if tool_uses:
                    tool_results = []
                    for tu in tool_uses:
                        tname = str(tu.get("name") or "")
                        targs = dict(tu.get("input") or {})
                        banner = f"[tool] {tname}({json.dumps(targs)})\n"
                        chunks.append(banner)
                        await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": banner})
                        await emit({"type": "step_status", "turn_id": turn_id, "text": _friendly_tool_status(tname, targs)})
                        out_txt = await asyncio.to_thread(self._exec_local_tool, tname, targs)
                        content_val: Any = out_txt
                        if tname == "take_screenshot":
                            try:
                                snap = json.loads(out_txt)
                                if snap.get("ok") and snap.get("png_b64"):
                                    await emit({
                                        "type": "screenshot",
                                        "turn_id": turn_id,
                                        "png_b64": snap["png_b64"],
                                        "active_window": snap.get("active_window", ""),
                                    })
                                    content_val = [
                                        {"type": "text", "text": f"Active window: {snap.get('active_window', '')}"},
                                        {
                                            "type": "image",
                                            "source": {"type": "base64", "media_type": "image/png", "data": snap["png_b64"]},
                                        },
                                    ]
                            except Exception:
                                pass
                        else:
                            content_val = self._truncate_tool_output(out_txt, 5500)
                        preview = out_txt[:600] + ("...\n" if len(out_txt) > 600 else "\n")
                        chunks.append(preview)
                        await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": preview})
                        tool_results.append({
                            "type": "tool_result",
                            "tool_use_id": tu.get("id") or "tu_0",
                            "content": content_val,
                        })
                    self.chat_messages.append({"role": "user", "content": tool_results})
                    await emit({"type": "step_status", "turn_id": turn_id, "text": "Putting it together…"})
                    continue

                texts = [str(b.get("text") or "").strip() for b in blocks if isinstance(b, dict) and b.get("type") == "text" and b.get("text")]
                final_claude_reply = "\n".join(texts).strip() if texts else ""
                if final_claude_reply:
                    joined = final_claude_reply + "\n"
                    chunks.append(joined)
                    await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": joined})
                break

            return {
                "exit_code": 0,
                "raw_output": "".join(chunks),
                "assistant_reply": final_claude_reply if "final_claude_reply" in locals() else "",
                "duration_sec": round(time.time() - self.started_at, 2),
                "cancelled": self._cancel_requested,
            }
        except Exception as e:
            err = f"Voice API error: {e}"
            chunks.append(err + "\n")
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": err + "\n"})
            return {
                "exit_code": 1,
                "raw_output": "".join(chunks),
                "duration_sec": round(time.time() - self.started_at, 2),
                "cancelled": self._cancel_requested,
            }

    async def _run_gemini_agent(self, prompt: str, turn_id: str, emit: EventCallback) -> Dict[str, Any]:
        api_key = str(self.spec.extra.get("api_key") or "").strip() or (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip()
        if not api_key or genai is None:
            err = "Voice Harness requires your Google Gemini API key. Open Voice Harness Host to configure it."
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": err + "\n"})
            return {"exit_code": 1, "raw_output": err, "duration_sec": 0.0}

        if self._genai_client is None or self._genai_client_key != api_key:
            self._genai_client = make_fast_genai_client(api_key)
            self._genai_client_key = api_key
            self._gemini_exhausted_models.clear()
        client = self._genai_client
        sys_inst = _voice_system_instruction(self.workspace, self.agent_name, self.user_name, self.voice_lang)
        chunks: List[str] = []
        prev_id = self.external_session_id

        primary_model = (str(self.spec.extra.get("model") or "") or os.environ.get("GEMINI_MODEL") or "gemini-4-hydrogen").strip()
        # Remember exhausted free-tier models for 15 minutes so subsequent turns fail over immediately in 0ms
        now_m = time.monotonic()
        self._gemini_exhausted_models = {
            m: exp for m, exp in self._gemini_exhausted_models.items() if exp > now_m
        }
        ordered_models = [primary_model] + [m for m in GEMINI_FREE_FALLBACK_CHAIN if m != primary_model]
        active_models = [m for m in ordered_models if m not in self._gemini_exhausted_models] or ordered_models
        current_model = active_models[0]

        def _create_turn(inp, pid):
            nonlocal current_model, prev_id
            candidates = [current_model] + [m for m in ordered_models if m != current_model and m not in self._gemini_exhausted_models]
            last_rl_err: Optional[Exception] = None
            for idx, cand in enumerate(candidates):
                use_pid = pid if (idx == 0 and cand == current_model) else None
                kwargs: Dict[str, Any] = {
                    "model": cand,
                    "system_instruction": sys_inst,
                    "tools": GEMINI_AGENT_TOOLS,
                    "input": inp,
                }
                if use_pid:
                    kwargs["previous_interaction_id"] = use_pid
                try:
                    res = client.interactions.create(**kwargs)
                    if cand != current_model:
                        current_model = cand
                        prev_id = None
                        self.external_session_id = None
                    return res
                except Exception as e:
                    if is_rate_limit_error(e):
                        self._gemini_exhausted_models[cand] = time.monotonic() + 900.0
                        last_rl_err = e
                        continue
                    raise
            if last_rl_err is not None:
                raise RuntimeError(
                    "Your Google Gemini Free Tier daily quota is exhausted across all free models for today. "
                    "Enable billing in Google AI Studio, wait for the daily reset, or switch to Ollama / another provider in Settings → AI Engine."
                ) from last_rl_err
            raise RuntimeError("No Gemini models available.")

        try:
            await emit({"type": "step_status", "turn_id": turn_id, "text": "Thinking…"})
            current_input: Any = prompt
            for _step in range(16):
                if self._cancel_requested:
                    break
                inter = await asyncio.to_thread(_create_turn, current_input, prev_id)
                prev_id = getattr(inter, "id", None) or prev_id
                self.external_session_id = prev_id

                tool_calls = [st for st in (getattr(inter, "steps", None) or []) if getattr(st, "type", "") == "function_call"]
                if tool_calls:
                    results = []
                    for tc in tool_calls:
                        tname = getattr(tc, "name", "")
                        tcall_id = getattr(tc, "id", "")
                        raw_args = getattr(tc, "arguments", {})
                        try:
                            parsed_args = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args or {})
                        except Exception:
                            parsed_args = {}
                        banner = f"[tool] {tname}({json.dumps(parsed_args)})\n"
                        chunks.append(banner)
                        await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": banner})
                        step_msg = _friendly_tool_status(tname, parsed_args)
                        await emit({"type": "step_status", "turn_id": turn_id, "text": step_msg})
                        res_txt = await asyncio.to_thread(self._exec_local_tool, tname, parsed_args)

                        tool_result_payload: Any = res_txt
                        preview = res_txt[:600] + ("...\n" if len(res_txt) > 600 else "\n")
                        if tname == "take_screenshot":
                            try:
                                snap = json.loads(res_txt)
                                if snap.get("ok") and snap.get("png_b64"):
                                    info = (
                                        f"Desktop screenshot captured ({snap.get('screen_w')}x{snap.get('screen_h')}, "
                                        f"sent at {snap.get('img_w')}x{snap.get('img_h')}, active window: "
                                        f"'{snap.get('active_window')}'). Use normalized 0..1000 coordinates for click_at/scroll_at."
                                    )
                                    preview = f"[vision] {info}\n"
                                    await emit({
                                        "type": "screenshot",
                                        "turn_id": turn_id,
                                        "png_b64": snap["png_b64"],
                                        "active_window": snap.get("active_window", ""),
                                    })
                                    tool_result_payload = [
                                        {"type": "text", "text": info},
                                        {
                                            "type": "image",
                                            "data": snap["png_b64"],
                                            "mime_type": "image/png",
                                            "resolution": "high",
                                        },
                                    ]
                            except Exception:
                                pass

                        else:
                            tool_result_payload = self._truncate_tool_output(res_txt, 5500)

                        chunks.append(preview)
                        await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": preview})
                        results.append({
                            "type": "function_result",
                            "name": tname,
                            "call_id": tcall_id,
                            "result": tool_result_payload,
                        })
                    await emit({"type": "step_status", "turn_id": turn_id, "text": "Putting it together…"})
                    current_input = results
                    continue

                final_txt = (getattr(inter, "output_text", None) or "").strip()
                if final_txt:
                    chunks.append(final_txt + "\n")
                    await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": final_txt + "\n"})
                break

            return {
                "exit_code": 0,
                "raw_output": "".join(chunks),
                "assistant_reply": final_txt if "final_txt" in locals() else "",
                "duration_sec": round(time.time() - self.started_at, 2),
                "cancelled": self._cancel_requested,
            }
        except Exception as e:
            err = f"Gemini 4 Agent error: {e}"
            chunks.append(err + "\n")
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": err + "\n"})
            return {
                "exit_code": 1,
                "raw_output": "".join(chunks),
                "duration_sec": round(time.time() - self.started_at, 2),
                "cancelled": self._cancel_requested,
            }

    async def _run_antigravity_api(self, prompt: str, turn_id: str, emit: EventCallback) -> str:
        addr = os.environ.get("ANTIGRAVITY_LS_ADDRESS", "").strip()
        csrf = os.environ.get("ANTIGRAVITY_CSRF_TOKEN", "").strip()
        if not addr or not csrf:
            msg = (
                "Antigravity Desktop App is installed, but its local ConversationService env vars "
                "(ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN) are only exposed inside an Antigravity "
                "agent terminal. To drive Antigravity from a standalone host, install the `agy` CLI or "
                "use DeepSeek / Gemini 4 / Grok Code Agent in VoiceHarness\\.env."
            )
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": msg + "\n"})
            return msg

        url = f"http://{addr}/product.v1.ConversationService/CreateConversation"
        body: Dict[str, Any] = {
            "title": f"VoiceHarness: {prompt[:48]}",
            "model": "flash",
            "tags": ["voiceharness"],
            "prompt": [{"text": prompt}],
        }
        proj = os.environ.get("ANTIGRAVITY_PROJECT_ID", "").strip()
        if proj:
            body["projectId"] = proj

        def _post():
            req = urllib.request.Request(
                url,
                data=json.dumps(body).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "Connect-Protocol-Version": "1",
                    "x-antigravity-csrf-token": csrf,
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=20) as resp:
                return json.loads(resp.read().decode("utf-8"))

        try:
            res = await asyncio.to_thread(_post)
            conv = res.get("conversation") or {}
            cid = conv.get("id", "")
            self.external_session_id = cid or self.external_session_id
            out = f"Started Antigravity conversation {cid} with your prompt.\nCheck the Antigravity desktop app for live progress."
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": out + "\n"})
            return out
        except Exception as e:
            err = f"Antigravity ConversationService error: {e}"
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": err + "\n"})
            return err

    async def run_prompt(self, prompt: str, turn_id: str, emit: EventCallback) -> Dict[str, Any]:
        self.running = True
        self.awaiting_approval = False
        self._cancel_requested = False
        self.started_at = time.time()

        await emit({
            "type": "turn_start",
            "turn_id": turn_id,
            "harness": self.harness_id,
            "workspace": self.workspace,
            "prompt": prompt,
        })

        try:
            if self.spec.kind == "gemini_agent":
                return await self._run_gemini_agent(prompt, turn_id, emit)

            if self.spec.kind == "openai_agent":
                return await self._run_openai_compat_agent(prompt, turn_id, emit)

            if self.spec.kind == "anthropic_agent":
                return await self._run_anthropic_agent(prompt, turn_id, emit)

            if self.spec.kind == "antigravity_api":
                raw = await self._run_antigravity_api(prompt, turn_id, emit)
                return {"exit_code": 0, "raw_output": raw, "duration_sec": round(time.time() - self.started_at, 2)}

            if not self.spec.available:
                err = (
                    f"Harness '{self.spec.label}' is not ready on this PC ({self.spec.description}). "
                    "Add DEEPSEEK_API_KEY, GEMINI_API_KEY, or XAI_API_KEY to VoiceHarness\\.env for instant AI agents."
                )
                await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": err + "\n"})
                return {"exit_code": 127, "raw_output": err, "duration_sec": 0.0}

            cmd = self._build_command(prompt)
            chunks: List[str] = []
            env = os.environ.copy()
            env.setdefault("PYTHONIOENCODING", "utf-8")
            env.setdefault("FORCE_COLOR", "0")
            self.proc = await asyncio.create_subprocess_exec(
                *cmd,
                cwd=self.workspace,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env,
            )

            if self.spec.extra.get("prompt_via_stdin") and self.proc.stdin is not None:
                try:
                    self.proc.stdin.write((prompt + "\n").encode("utf-8"))
                    await self.proc.stdin.drain()
                    if self.proc.stdin.can_write_eof():
                        self.proc.stdin.write_eof()
                    self.proc.stdin.close()
                except Exception:
                    pass

            async def _pump(stream: Optional[asyncio.StreamReader], label: str):
                if stream is None:
                    return
                while True:
                    line_b = await stream.readline()
                    if not line_b:
                        break
                    text = strip_ansi(line_b.decode("utf-8", errors="replace"))
                    rendered = self._parse_structured_line(text)
                    chunks.append(rendered)
                    await emit({"type": "chunk", "turn_id": turn_id, "stream": label, "text": rendered})
                    if looks_like_approval_prompt(rendered) and not self.awaiting_approval:
                        self.awaiting_approval = True
                        await emit({"type": "approval_needed", "turn_id": turn_id, "prompt_excerpt": rendered.strip()[-240:]})

            await asyncio.gather(_pump(self.proc.stdout, "stdout"), _pump(self.proc.stderr, "stderr"))
            exit_code = await self.proc.wait()
            raw_out = "".join(chunks)

            if self.spec.kind == "shell" and exit_code != 0 and "CommandNotFoundException" in raw_out:
                hint = (
                    "\n[Hint] You are in raw PowerShell mode (terminal commands only). "
                    "For natural-language AI prompts, add DEEPSEEK_API_KEY, GEMINI_API_KEY, or XAI_API_KEY "
                    "to VoiceHarness\\.env (or install agy / claude / codex / cursor-agent / grok CLI).\n"
                )
                raw_out += hint
                await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": hint})

            return {
                "exit_code": exit_code,
                "raw_output": raw_out,
                "duration_sec": round(time.time() - self.started_at, 2),
                "cancelled": self._cancel_requested,
            }
        except FileNotFoundError:
            err = f"Executable not found: {self.spec.binary}"
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": err + "\n"})
            return {"exit_code": 127, "raw_output": err, "duration_sec": 0.0}
        except Exception as e:
            err = f"Execution error: {e}"
            await emit({"type": "chunk", "turn_id": turn_id, "stream": "stderr", "text": err + "\n"})
            return {"exit_code": 1, "raw_output": err, "duration_sec": round(time.time() - self.started_at, 2)}
        finally:
            self.running = False
            self.awaiting_approval = False
            self.proc = None

    def _parse_structured_line(self, line: str) -> str:
        if self.harness_id not in ("claude", "codex"):
            return line
        s = line.strip()
        if not s.startswith("{"):
            return line
        try:
            obj = json.loads(s)
        except Exception:
            return line
        sid = obj.get("session_id") or obj.get("thread_id")
        if sid:
            self.external_session_id = str(sid)
        if obj.get("type") == "assistant":
            msg = obj.get("message") or {}
            parts = []
            for blk in msg.get("content") or []:
                if isinstance(blk, dict) and blk.get("type") == "text":
                    parts.append(blk.get("text", ""))
                elif isinstance(blk, dict) and blk.get("type") == "tool_use":
                    parts.append(f"[tool] {blk.get('name', '')}")
            if parts:
                return "\n".join(parts) + "\n"
        if obj.get("type") == "result" and obj.get("result"):
            return str(obj["result"]) + "\n"
        return line

    async def send_stdin(self, text: str) -> bool:
        if not self.proc or self.proc.stdin is None or not self.running:
            return False
        try:
            self.proc.stdin.write(text.encode("utf-8"))
            await self.proc.stdin.drain()
            self.awaiting_approval = False
            return True
        except Exception:
            return False

    async def interrupt(self) -> bool:
        self._cancel_requested = True
        if not self.proc or not self.running:
            return self.running
        try:
            if os.name == "nt":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(self.proc.pid)],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
            else:
                self.proc.terminate()
            return True
        except Exception:
            return False
