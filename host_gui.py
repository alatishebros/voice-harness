"""
Voice Harness Host — Minimalist Obsidian Desktop App (Native Chromium App Window).

Renders desktop_ui/index.html inside a chrome-free Edge/Chrome native app window
(--app=http://127.0.0.1:<port>/) backed by a localhost-only token-authenticated
HTTP + SSE bridge so it works identically on Windows 10, Windows 11, Windows Server,
and macOS with zero IE11/MSHTML fallback and zero WebView2 runtime dependencies.
"""

from __future__ import annotations

import asyncio
import base64
import ctypes
import hashlib
import io
import json
import os
import queue
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    import certifi
    if not os.environ.get("SSL_CERT_FILE"):
        os.environ["SSL_CERT_FILE"] = certifi.where()
    if not os.environ.get("REQUESTS_CA_BUNDLE"):
        os.environ["REQUESTS_CA_BUNDLE"] = certifi.where()
except Exception:
    pass

# On macOS home/Wi-Fi networks with broken/firewalled IPv6, Python/urllib3/httpx can stall
# 30-60s waiting on IPv6 SYN before falling back to IPv4. Prefer IPv4 first when both exist.
if sys.platform == "darwin":
    try:
        import socket as _vh_socket
        _orig_getaddrinfo = _vh_socket.getaddrinfo

        def _ipv4_first_getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
            res = _orig_getaddrinfo(host, port, family, type, proto, flags)
            if family == 0 and len(res) > 1:
                v4 = [r for r in res if r[0] == _vh_socket.AF_INET]
                other = [r for r in res if r[0] != _vh_socket.AF_INET]
                if v4 and other:
                    return v4 + other
            return res

        _vh_socket.getaddrinfo = _ipv4_first_getaddrinfo  # type: ignore[assignment]
    except Exception:
        pass

from adapters import load_dotenv_file
from host_agent import HostAgent, load_or_create_device_identity
from providers import (
    PROVIDER_ORDER,
    PROVIDERS,
    apply_ai_config_to_env,
    load_ai_config,
    managed_api_post,
    save_ai_config,
    strip_model_badge,
    verify_provider_key,
)
from server import DATA_DIR, load_config, save_config

try:
    import qrcode
except Exception:
    qrcode = None  # type: ignore

try:
    import pystray
    from PIL import Image, ImageDraw
except Exception:
    pystray = None  # type: ignore
    Image = None  # type: ignore
    ImageDraw = None  # type: ignore

if os.name == "nt":
    try:
        import winreg
    except Exception:
        winreg = None  # type: ignore
else:
    winreg = None  # type: ignore

APP_VERSION = "1.1.4"
WINDOW_TITLE = "Voice Harness Desktop App"
UPDATE_MANIFEST_URL = "https://voiceharness.ai/api/host-version"
APP_DIR = DATA_DIR
UI_TOKEN_FILE = APP_DIR / ".voiceharness_ui.tok"
UI_FIXED_PORT = 38471
STARTUP_REG_PATH = r"Software\Microsoft\Windows\CurrentVersion\Run"
STARTUP_REG_NAME = "VoiceHarnessHost"

IS_MAC = sys.platform == "darwin"
IS_MSIX = bool(os.name == "nt" and getattr(sys, "frozen", False) and "windowsapps" in str(Path(sys.executable).resolve()).lower())
MAC_LAUNCH_AGENT = Path.home() / "Library" / "LaunchAgents" / "app.voiceharness.host.plist"

QUICK_IDEAS: List[Dict[str, str]] = (
    [
        {"label": "Check my git status", "prompt": "Check git status in my active workspace and summarize any changes"},
        {"label": "Open Notes and write this down", "prompt": "Open Notes on my Mac and get ready to write down my notes"},
        {"label": "Summarize what's on my screen", "prompt": "Take a screenshot of my Mac screen and tell me what is open right now"},
        {"label": "List files in my workspace", "prompt": "List the files in my active workspace"},
        {"label": "Take a screenshot of my Mac screen", "prompt": "Take a screenshot of my Mac screen and tell me what is open right now"},
    ]
    if IS_MAC
    else [
        {"label": "Check my git status", "prompt": "Check git status in my active workspace and summarize any changes"},
        {"label": "Open Notepad and write this down", "prompt": "Open Notepad on my PC and get ready to write down my notes"},
        {"label": "Summarize what's on my screen", "prompt": "Take a screenshot of my PC screen and tell me what is open right now"},
        {"label": "List files in my workspace", "prompt": "List the files in my active workspace"},
        {"label": "Take a screenshot of my PC screen", "prompt": "Take a screenshot of my PC screen and tell me what is open right now"},
    ]
)


def _resource_root() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS)
    return Path(__file__).resolve().parent


def relay_ws_to_http(ws_url: str) -> str:
    u = (ws_url or "").strip()
    if u.startswith("wss://"):
        u = "https://" + u[6:]
    elif u.startswith("ws://"):
        u = "http://" + u[5:]
    for suffix in ("/ws/host", "/ws/client", "/ws"):
        if u.endswith(suffix):
            u = u[: -len(suffix)]
            break
    base = u.rstrip("/") or "https://mic.voiceharness.ai"
    if base in (
        "https://voiceharness.ai",
        "https://www.voiceharness.ai",
        "https://app.voiceharness.ai",
        "https://voiceharness.app",
        "https://www.voiceharness.app",
        "https://app.voiceharness.app",
        "https://mic.voiceharness.app",
    ):
        return "https://mic.voiceharness.ai"
    return base


def build_qr_connect_url(relay_ws_url: str, device_id: str, pin: str) -> str:
    base = relay_ws_to_http(relay_ws_url)
    params = urllib.parse.urlencode({"id": device_id, "pin": pin})
    return f"{base}/#connect?{params}"


def make_qr_data_uri(data: str) -> str:
    if qrcode is None or Image is None:
        return ""
    qr = qrcode.QRCode(border=1, box_size=8, error_correction=qrcode.constants.ERROR_CORRECT_M)
    qr.add_data(data)
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white").convert("RGB")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def is_startup_enabled() -> bool:
    if IS_MAC:
        return MAC_LAUNCH_AGENT.exists()
    if not winreg:
        return False
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, STARTUP_REG_PATH, 0, winreg.KEY_READ) as key:
            winreg.QueryValueEx(key, STARTUP_REG_NAME)
            return True
    except Exception:
        return False


def set_startup_enabled(enable: bool) -> bool:
    if IS_MAC:
        try:
            if enable:
                MAC_LAUNCH_AGENT.parent.mkdir(parents=True, exist_ok=True)
                exe = sys.executable
                args = [exe] if getattr(sys, "frozen", False) else [exe, str(Path(__file__).resolve())]
                args_xml = "\n".join(f"    <string>{a}</string>" for a in args)
                plist = (
                    '<?xml version="1.0" encoding="UTF-8"?>\n'
                    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" '
                    '"http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
                    '<plist version="1.0"><dict>\n'
                    '  <key>Label</key><string>app.voiceharness.host</string>\n'
                    f'  <key>ProgramArguments</key><array>\n{args_xml}\n  </array>\n'
                    '  <key>RunAtLoad</key><true/>\n'
                    '</dict></plist>\n'
                )
                MAC_LAUNCH_AGENT.write_text(plist, encoding="utf-8")
            else:
                MAC_LAUNCH_AGENT.unlink(missing_ok=True)
            return True
        except Exception:
            return False
    if not winreg:
        return False
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, STARTUP_REG_PATH, 0, winreg.KEY_SET_VALUE) as key:
            if enable:
                if getattr(sys, "frozen", False):
                    cmd = f'"{sys.executable}"'
                else:
                    pyw = Path(sys.executable).with_name("pythonw.exe")
                    exe = str(pyw if pyw.exists() else sys.executable)
                    cmd = f'"{exe}" "{Path(__file__).resolve()}"'
                winreg.SetValueEx(key, STARTUP_REG_NAME, 0, winreg.REG_SZ, cmd)
            else:
                try:
                    winreg.DeleteValue(key, STARTUP_REG_NAME)
                except FileNotFoundError:
                    pass
        return True
    except Exception:
        return False


def _find_chromium_app_browser() -> Optional[str]:
    if os.name == "nt":
        pf86 = os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")
        pf = os.environ.get("PROGRAMFILES", r"C:\Program Files")
        local = os.environ.get("LOCALAPPDATA", "")
        candidates = [
            os.path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
            os.path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
            os.path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
            os.path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
            os.path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
            os.path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        ]
        for path in candidates:
            if path and os.path.isfile(path):
                return path
        for name in ("msedge.exe", "chrome.exe", "brave.exe"):
            found = shutil.which(name)
            if found:
                return found
        return None
    if IS_MAC:
        for path in (
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        ):
            if os.path.isfile(path):
                return path
    return shutil.which("google-chrome") or shutil.which("chromium") or shutil.which("microsoft-edge")


def _find_window_by_title_substring(needle: str) -> int:
    """Find strictly our own Chrome/Edge --app window (exact title match, never a normal browser tab)."""
    if os.name != "nt":
        return 0
    user32 = ctypes.windll.user32
    found_hwnd = ctypes.c_void_p(0)
    target = needle.strip()

    @ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
    def _enum_cb(hwnd, lparam):
        if not user32.IsWindowVisible(hwnd):
            return True
        length = user32.GetWindowTextLengthW(hwnd)
        if length <= 0 or length > 80:
            return True
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        title = buf.value.strip()
        if title != target:
            return True
        cls_buf = ctypes.create_unicode_buffer(64)
        user32.GetClassNameW(hwnd, cls_buf, 64)
        if cls_buf.value != "Chrome_WidgetWin_1":
            return True
        found_hwnd.value = hwnd
        return False

    try:
        user32.EnumWindows(_enum_cb, 0)
    except Exception:
        return 0
    return int(found_hwnd.value or 0)


def _prevent_system_sleep() -> None:
    """Keep networking & VoiceHarnessHost alive 24/7 even on idle/RDP disconnect."""
    if os.name == "nt":
        try:
            # ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001)
            ctypes.windll.kernel32.SetThreadExecutionState(0x80000001)
        except Exception:
            pass
    elif IS_MAC:
        try:
            # caffeinate -i -w <pid> prevents idle sleep and auto-exits when this process exits
            subprocess.Popen(
                ["caffeinate", "-i", "-w", str(os.getpid())],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except Exception:
            pass


def _try_focus_running_instance() -> bool:
    """If VoiceHarnessHost is already running in the background (e.g. after RDP reconnect),
    ask it to re-open/focus its window WITHOUT killing the live relay connection or active turns!"""
    try:
        if not UI_TOKEN_FILE.is_file():
            return False
        tok = UI_TOKEN_FILE.read_text(encoding="utf-8").strip()
        if not tok:
            return False
        req = urllib.request.Request(
            f"http://127.0.0.1:{UI_FIXED_PORT}/api/show",
            data=b"{}",
            headers={"X-VH-Token": tok, "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            if resp.status == 200:
                return True
    except Exception:
        pass
    return False


def _replace_existing_host_instance() -> None:
    """Terminate any leftover older VoiceHarnessHost instance before starting this one."""
    pid_file = APP_DIR / ".voiceharness_host.pid"
    my_pid = os.getpid()
    try:
        if pid_file.is_file():
            old_pid = int((pid_file.read_text(encoding="utf-8") or "0").strip() or "0")
            if old_pid > 0 and old_pid != my_pid:
                if os.name == "nt":
                    try:
                        # Only kill if the old PID is actually a VoiceHarnessHost / python process
                        chk = subprocess.run(
                            ["tasklist", "/FI", f"PID eq {old_pid}", "/FO", "CSV", "/NH"],
                            capture_output=True, text=True, timeout=3, creationflags=0x08000000,
                        )
                        out = (chk.stdout or "").lower()
                        if "voiceharness" in out or "python" in out:
                            subprocess.run(
                                ["taskkill", "/PID", str(old_pid), "/F"],
                                capture_output=True, timeout=4, creationflags=0x08000000,
                            )
                            time.sleep(0.25)
                    except Exception:
                        pass
                else:
                    try:
                        os.kill(old_pid, 15)
                        time.sleep(0.25)
                    except Exception:
                        pass
    except Exception:
        pass
    try:
        APP_DIR.mkdir(parents=True, exist_ok=True)
        pid_file.write_text(str(my_pid), encoding="utf-8")
    except Exception:
        pass


def _style_app_window_windows(icon_path: Optional[Path]) -> None:
    if os.name != "nt":
        return
    try:
        user32 = ctypes.windll.user32
        hwnd = 0
        for _ in range(80):
            hwnd = _find_window_by_title_substring(WINDOW_TITLE)
            if hwnd:
                break
            time.sleep(0.08)
        if not hwnd:
            return
        val = ctypes.c_int(1)
        # Apply both Win11 (20) and legacy Win10 (19) immersive dark mode attributes
        for attr in (20, 19):
            try:
                ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd, attr, ctypes.byref(val), ctypes.sizeof(val))
            except Exception:
                pass
        # Pure black titlebar background (35) & white titlebar text (36)
        try:
            black_bgr = ctypes.c_int(0x00000000)
            white_bgr = ctypes.c_int(0x00FFFFFF)
            ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd, 35, ctypes.byref(black_bgr), ctypes.sizeof(black_bgr))
            ctypes.windll.dwmapi.DwmSetWindowAttribute(hwnd, 36, ctypes.byref(white_bgr), ctypes.sizeof(white_bgr))
        except Exception:
            pass
        if icon_path and icon_path.exists():
            hicon = user32.LoadImageW(None, str(icon_path), 1, 0, 0, 0x00000010 | 0x00000040)
            if hicon:
                user32.SendMessageW(hwnd, 0x0080, 0, hicon)
                user32.SendMessageW(hwnd, 0x0080, 1, hicon)
    except Exception:
        pass


def _ensure_dark_browser_profile(profile_dir: Path) -> None:
    """Force dark theme and disable session restore / background mode in the isolated
    Edge/Chrome app profile so stale 127.0.0.1 ports are never restored and the
    titlebar + Minimize/Maximize/Close buttons are pure black."""
    try:
        default_dir = profile_dir / "Default"
        default_dir.mkdir(parents=True, exist_ok=True)
        # Wipe stale Chromium Sessions so old ephemeral 127.0.0.1 ports are never restored
        sessions_dir = default_dir / "Sessions"
        if sessions_dir.is_dir():
            shutil.rmtree(sessions_dir, ignore_errors=True)
        prefs_path = default_dir / "Preferences"
        prefs: Dict[str, Any] = {}
        if prefs_path.is_file():
            try:
                prefs = json.loads(prefs_path.read_text(encoding="utf-8"))
            except Exception:
                prefs = {}
        browser_cfg = prefs.setdefault("browser", {})
        theme_cfg = browser_cfg.setdefault("theme", {})
        # Chromium/Edge dark color scheme (2 = Dark) + pure black custom frame seed
        theme_cfg["color_scheme2"] = 2
        theme_cfg["user_color2"] = -16777216  # 0xFF000000 ARGB black
        theme_cfg["is_grayscale"] = True
        # Never restore dead previous localhost tabs & disable Edge background keepalive
        prefs.setdefault("session", {})["restore_on_startup"] = 5
        prefs.setdefault("background_mode", {})["enabled"] = False
        prefs.setdefault("profile", {})["exit_type"] = "Normal"
        prefs["profile"]["exited_cleanly"] = True
        prefs_path.write_text(json.dumps(prefs), encoding="utf-8")
    except Exception:
        pass


def _pick_folder_native(initial_dir: str) -> str:
    if os.name == "nt":
        try:
            ps = (
                "Add-Type -AssemblyName System.Windows.Forms; "
                "$d = New-Object System.Windows.Forms.FolderBrowserDialog; "
                "$d.Description = 'Select PC Workspace Folder'; "
                f"$d.SelectedPath = '{initial_dir.replace(chr(39), chr(39)*2)}'; "
                "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }"
            )
            res = subprocess.run(
                ["powershell", "-NoProfile", "-STA", "-Command", ps],
                capture_output=True,
                text=True,
                timeout=120,
                creationflags=0x08000000,
            )
            chosen = (res.stdout or "").strip()
            if chosen and os.path.isdir(chosen):
                return os.path.abspath(chosen)
        except Exception:
            pass
    elif IS_MAC:
        try:
            res = subprocess.run(
                ["osascript", "-e", 'POSIX path of (choose folder with prompt "Select PC Workspace Folder")'],
                capture_output=True,
                text=True,
                timeout=120,
            )
            chosen = (res.stdout or "").strip()
            if chosen and os.path.isdir(chosen):
                return os.path.abspath(chosen)
        except Exception:
            pass
    return ""


class VoiceHarnessDesktopApp:
    def __init__(self) -> None:
        load_dotenv_file(APP_DIR / ".env")
        self.cfg = load_config()
        if str(self.cfg.get("agent_name") or "").strip().lower() == "big mic":
            self.cfg["agent_name"] = "Mic"
            save_config(self.cfg)

        self.ai_cfg = load_ai_config(APP_DIR) or load_ai_config()
        if self.ai_cfg.get("api_key") or self.ai_cfg.get("provider") == "ollama":
            apply_ai_config_to_env(self.ai_cfg)

        self.ident = load_or_create_device_identity()
        saved_relay = (self.ident.get("relay_url") or "").strip()
        if not saved_relay or saved_relay in ("wss://voiceharness.app/ws/host", "wss://mic.voiceharness.app/ws/host"):
            self.relay_ws_url = "wss://mic.voiceharness.ai/ws/host"
        else:
            self.relay_ws_url = saved_relay
        self.workspace = self.cfg.get("default_workspace") or str(Path.home())
        if not os.path.isdir(self.workspace):
            self.workspace = str(Path.home())

        self._token = secrets.token_urlsafe(32)
        try:
            APP_DIR.mkdir(parents=True, exist_ok=True)
            UI_TOKEN_FILE.write_text(self._token, encoding="utf-8")
        except Exception:
            pass
        self._agent: Optional[HostAgent] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._agent_thread: Optional[threading.Thread] = None
        self._agent_lock = threading.Lock()
        self._agent_gen = 0
        self._browser_proc: Optional[subprocess.Popen] = None
        self._mac_show_cb: Optional[Any] = None
        self._tray_icon = None
        self._quitting = False
        self._shutdown_evt = threading.Event()
        self._pending_update: Optional[Dict[str, Any]] = None
        self._devices_by_uid: Dict[str, Dict[str, Any]] = {}
        self._device_log: List[Dict[str, str]] = []
        self._connected_count = 0
        self._last_status: Tuple[str, str] = (
            ("connecting", "Connecting…") if self._has_ai_ready() else ("offline", "Offline")
        )

        self._sse_lock = threading.Lock()
        self._sse_queues: List[queue.Queue] = []
        self._close_timer: Optional[threading.Timer] = None
        self._had_ui_client = False
        self._last_ui_ts = 0.0
        self._launch_ts = time.monotonic()

        html_path = _resource_root() / "desktop_ui" / "index.html"
        raw_html = html_path.read_text(encoding="utf-8")
        token_script = f"<script>window.__VH_TOKEN__ = {json.dumps(self._token)};</script>"
        self._html_bytes = raw_html.replace("</head>", f"  {token_script}\n</head>", 1).encode("utf-8")

        self._ui_server, self._ui_port = self._start_local_server()

    # =========================================================================
    # LOCALHOST-ONLY SECURE HTTP + SSE SERVER
    # =========================================================================
    def _push(self, event: Dict[str, Any]) -> None:
        if self._quitting:
            return
        data = json.dumps(event, ensure_ascii=False)
        with self._sse_lock:
            dead: List[queue.Queue] = []
            for q in self._sse_queues:
                try:
                    q.put_nowait(data)
                except Exception:
                    dead.append(q)
            for q in dead:
                try:
                    self._sse_queues.remove(q)
                except ValueError:
                    pass

    def _start_local_server(self) -> Tuple[ThreadingHTTPServer, int]:
        app = self

        class _Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def _send_json(self, code: int, obj: Dict[str, Any]) -> None:
                body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self) -> None:
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path in ("/", "/index.html"):
                    app._last_ui_ts = time.monotonic()
                    app._cancel_close_timer()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Content-Length", str(len(app._html_bytes)))
                    self.end_headers()
                    self.wfile.write(app._html_bytes)
                    return

                if parsed.path in ("/tinyasr.js", "/tinyasr-worker.js", "/tinyasr-worklet.js"):
                    js_path = _resource_root() / "web" / parsed.path.lstrip("/")
                    if not js_path.is_file():
                        self.send_response(404)
                        self.end_headers()
                        return
                    body = js_path.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/javascript; charset=utf-8")
                    self.send_header("Cache-Control", "public, max-age=3600")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if parsed.path.startswith("/tinyasr/"):
                    fname = parsed.path[len("/tinyasr/"):]
                    allowed = {
                        "tinyasr.wasm": ("application/wasm", "web/tinyasr.wasm"),
                        "tinyasr-relaxed.wasm": ("application/wasm", "web/tinyasr-relaxed.wasm"),
                        "silero_vad.onnx.gz": ("application/octet-stream", "models/silero_vad.onnx.gz"),
                        "en-es-it-pt.tzf.gz": ("application/octet-stream", "models/en-es-it-pt.tzf.gz"),
                    }
                    if fname not in allowed:
                        self.send_response(404)
                        self.end_headers()
                        return
                    ctype, gh_sub = allowed[fname]
                    cache_dir = APP_DIR / "models" / "tinyasr"
                    cache_dir.mkdir(parents=True, exist_ok=True)
                    cached_file = cache_dir / fname
                    if not cached_file.is_file() or cached_file.stat().st_size < 1024:
                        urls = (
                            f"https://voiceharness.ai/tinyasr/{fname}",
                            f"https://raw.githubusercontent.com/dkaraush/tinyasr/main/{gh_sub}",
                        )
                        fetched = None
                        for u in urls:
                            try:
                                req = urllib.request.Request(u, headers={"User-Agent": f"VoiceHarnessHost/{APP_VERSION}"})
                                with urllib.request.urlopen(req, timeout=60) as resp:
                                    fetched = resp.read()
                                if fetched and len(fetched) >= 1024:
                                    break
                            except Exception:
                                fetched = None
                        if not fetched:
                            self.send_response(502)
                            self.end_headers()
                            return
                        tmp_f = cached_file.with_suffix(cached_file.suffix + ".tmp")
                        tmp_f.write_bytes(fetched)
                        tmp_f.replace(cached_file)
                    body = cached_file.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Cache-Control", "public, max-age=31536000")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                if parsed.path == "/manifest.json":
                    manifest = json.dumps({
                        "name": "Voice Harness Desktop App",
                        "short_name": "Voice Harness",
                        "start_url": "/",
                        "display": "standalone",
                        "theme_color": "#000000",
                        "background_color": "#000000",
                    }).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/manifest+json; charset=utf-8")
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Content-Length", str(len(manifest)))
                    self.end_headers()
                    self.wfile.write(manifest)
                    return

                if parsed.path == "/api/events":
                    qs = urllib.parse.parse_qs(parsed.query)
                    tok = (qs.get("token") or [""])[0]
                    if not secrets.compare_digest(tok, app._token):
                        self._send_json(401, {"ok": False, "error": "Unauthorized"})
                        return
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self.send_header("Connection", "keep-alive")
                    self.end_headers()
                    q: queue.Queue = queue.Queue(maxsize=200)
                    app._had_ui_client = True
                    app._last_ui_ts = time.monotonic()
                    app._cancel_close_timer()
                    with app._sse_lock:
                        app._sse_queues.append(q)
                    try:
                        # Send initial status immediately
                        init_ev = json.dumps({
                            "type": "status",
                            "state": app._last_status[0],
                            "text": app._last_status[1],
                        })
                        self.wfile.write(f"data: {init_ev}\n\n".encode("utf-8"))
                        self.wfile.flush()
                        while not app._quitting:
                            try:
                                msg = q.get(timeout=2)
                                self.wfile.write(f"data: {msg}\n\n".encode("utf-8"))
                                self.wfile.flush()
                            except queue.Empty:
                                self.wfile.write(b": ping\n\n")
                                self.wfile.flush()
                    except Exception:
                        pass
                    finally:
                        with app._sse_lock:
                            if q in app._sse_queues:
                                app._sse_queues.remove(q)
                        # NEVER quit the background HostAgent when SSE drops (RDP disconnect or window close)!
                    return

                self._send_json(404, {"ok": False, "error": "Not found"})

            def do_POST(self) -> None:
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path == "/api/show":
                    tok = self.headers.get("X-VH-Token", "")
                    if not secrets.compare_digest(tok, app._token):
                        self._send_json(401, {"ok": False, "error": "Unauthorized"})
                        return
                    threading.Thread(target=app._open_app_window, kwargs={"nav_target": "home"}, daemon=True).start()
                    self._send_json(200, {"ok": True})
                    return
                if parsed.path == "/api/closing":
                    # Stay running 24/7 in the background / system tray even if window closes or RDP disconnects!
                    self._send_json(200, {"ok": True, "background": True})
                    return
                if parsed.path != "/api/rpc":
                    self._send_json(404, {"ok": False, "error": "Not found"})
                    return
                tok = self.headers.get("X-VH-Token", "")
                if not secrets.compare_digest(tok, app._token):
                    self._send_json(401, {"ok": False, "error": "Unauthorized"})
                    return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    raw = self.rfile.read(min(length, 25 * 1024 * 1024))
                    payload = json.loads(raw.decode("utf-8"))
                    method = str(payload.get("method") or "")
                    args = payload.get("args") or []
                    result = app._dispatch_rpc(method, args)
                    self._send_json(200, result if isinstance(result, dict) else {"ok": True, "result": result})
                except Exception as e:
                    self._send_json(500, {"ok": False, "error": str(e)})

        class _ReusableHTTPServer(ThreadingHTTPServer):
            allow_reuse_address = True
            daemon_threads = True

        try:
            srv = _ReusableHTTPServer(("127.0.0.1", 38471), _Handler)
        except OSError:
            srv = _ReusableHTTPServer(("127.0.0.1", 0), _Handler)
        port = int(srv.server_address[1])
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return srv, port

    def _dispatch_rpc(self, method: str, args: List[Any]) -> Dict[str, Any]:
        allowed = {
            "get_bootstrap": self.get_bootstrap,
            "save_ai_settings": self.save_ai_settings,
            "start_free_trial": self.start_free_trial,
            "managed_status": self.managed_status,
            "managed_signup": self.managed_signup,
            "managed_logout": self.managed_logout,
            "delete_ai_key": self.delete_ai_key,
            "save_general_settings": self.save_general_settings,
            "pick_workspace": self.pick_workspace,
            "set_safe_mode": self.set_safe_mode,
            "set_voice_prefs": self.set_voice_prefs,
            "set_startup": self.set_startup,
            "rotate_pin": self.rotate_pin,
            "send_prompt": self.send_prompt,
            "interrupt": self.interrupt,
            "new_session": self.new_session,
            "synthesize_tts": self.synthesize_tts,
            "transcribe_audio": self.transcribe_audio,
            "refine_transcript": self.refine_transcript,
            "open_external_url": self.open_external_url,
            "install_update": self.install_update,
            "quit_app": self._rpc_quit,
        }
        fn = allowed.get(method)
        if not fn:
            return {"ok": False, "error": f"Unknown method: {method}"}
        return fn(*args)

    def _providers_payload(self) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        for pid in PROVIDER_ORDER:
            p = PROVIDERS[pid]
            rec = p.get("default_model", "")
            models = [{"id": m, "recommended": (m == rec)} for m in p.get("models", [p["default_model"]])]
            out.append({
                "id": pid,
                "label": p["label"],
                "default_model": p["default_model"],
                "models": models,
                "needs_key": bool(p.get("requires_key", True)),
                "needs_base_url": (pid == "ollama"),
            })
        return out

    def _has_ai_ready(self) -> bool:
        return bool(
            self.ai_cfg.get("verified")
            and (
                self.ai_cfg.get("api_key")
                or self.ai_cfg.get("provider") in ("ollama", "managed")
            )
        )

    def _has_own_api_key(self) -> bool:
        return bool(
            self.ai_cfg.get("verified")
            and self.ai_cfg.get("api_key")
            and self.ai_cfg.get("provider") not in ("managed", "ollama")
        )

    # =========================================================================
    # RPC METHODS
    # =========================================================================
    def get_bootstrap(self) -> Dict[str, Any]:
        did = self.ident["device_id"]
        pin = self.ident["pin"]
        qr_url = build_qr_connect_url(self.relay_ws_url, did, pin)
        if self._has_ai_ready():
            self._start_agent()
        return {
            "ok": True,
            "version": APP_VERSION,
            "is_mac": IS_MAC,
            "has_ai_key": self._has_ai_ready(),
            "has_own_api_key": self._has_own_api_key(),
            "has_paired_once": bool(self.cfg.get("has_paired_once", False)),
            "agent_name": self.cfg.get("agent_name") or "Mic",
            "user_name": self.cfg.get("user_name") or "",
            "workspace": self.workspace,
            "safe_mode": bool(self.cfg.get("safe_mode", False)),
            "tts_gender": str(self.cfg.get("tts_gender") or "female"),
            "tts_tone": str(self.cfg.get("tts_tone") or "calm"),
            "startup_enabled": is_startup_enabled(),
            "connected_count": self._connected_count,
            "device_id": did,
            "pin": pin,
            "qr_data_uri": make_qr_data_uri(qr_url),
            "status": {"state": self._last_status[0], "text": self._last_status[1]},
            "ai_cfg": {
                "provider": self.ai_cfg.get("provider") or "gemini",
                "model": self.ai_cfg.get("model") or "",
                "base_url": self.ai_cfg.get("base_url") or "http://127.0.0.1:11434",
                "verified": bool(self.ai_cfg.get("verified", False)),
                "is_managed": (self.ai_cfg.get("provider") == "managed"),
                "account_email": str(self.ai_cfg.get("account_email") or ""),
            },
            "providers": self._providers_payload(),
            "quick_ideas": QUICK_IDEAS,
            "device_log": list(self._device_log),
            "history": list(self._agent.history) if self._agent else [],
            "archives": list(self._agent.archives) if self._agent else [],
            "running": bool(self._agent and self._agent.session.running),
        }

    def save_ai_settings(self, provider_id: str, model: str, api_key: str, base_url: str = "") -> Dict[str, Any]:
        pid = provider_id if provider_id in PROVIDERS else "gemini"
        p = PROVIDERS[pid]
        clean_model = strip_model_badge(model or p["default_model"])
        key = (api_key or "").strip()
        if not key and pid == self.ai_cfg.get("provider") and self.ai_cfg.get("api_key"):
            key = str(self.ai_cfg["api_key"])
        url = ((base_url or p.get("base_url") or "") if pid == "ollama" else (p.get("base_url") or "")).strip()

        if p.get("requires_key", True) and not key:
            return {"ok": False, "error": f"Please enter your {p['label']} API key."}

        ok, msg = verify_provider_key(pid, key, clean_model, url)
        if not ok:
            return {"ok": False, "error": msg}

        self.ai_cfg = save_ai_config(
            pid,
            clean_model,
            key,
            base_url=url,
            verified=True,
            app_dir=APP_DIR,
        )
        apply_ai_config_to_env(self.ai_cfg)
        self._restart_agent()
        return {
            "ok": True,
            "message": msg,
            "has_own_api_key": self._has_own_api_key(),
            "ai_cfg": {
                "provider": pid,
                "model": clean_model,
                "base_url": url,
                "verified": True,
                "is_managed": (pid == "managed"),
                "account_email": str(self.ai_cfg.get("account_email") or ""),
            },
        }

    def start_free_trial(self) -> Dict[str, Any]:
        """Activate Voice Harness Cloud managed trial (5 free DeepSeek prompts, zero key needed)."""
        did = self.ident["device_id"]
        tok = str(self.ai_cfg.get("session_token") or "")
        code, st = managed_api_post("/api/managed/status", {"device_id": did, "session_token": tok})
        if code == 0:
            return {"ok": False, "error": st.get("error") or "Could not reach Voice Harness Cloud."}
        self.ai_cfg = save_ai_config(
            "managed",
            "deepseek-chat",
            "",
            verified=True,
            app_dir=APP_DIR,
            session_token=tok,
            account_email=str(st.get("email") or self.ai_cfg.get("account_email") or ""),
        )
        apply_ai_config_to_env(self.ai_cfg)
        self._restart_agent()
        return {
            "ok": True,
            "quota": st,
            "has_own_api_key": False,
            "ai_cfg": {
                "provider": "managed",
                "model": "deepseek-chat",
                "base_url": "https://voiceharness.ai/api/managed/chat",
                "verified": True,
                "is_managed": True,
                "account_email": str(self.ai_cfg.get("account_email") or ""),
            },
        }

    def managed_status(self) -> Dict[str, Any]:
        did = self.ident["device_id"]
        tok = str(self.ai_cfg.get("session_token") or "")
        code, st = managed_api_post("/api/managed/status", {"device_id": did, "session_token": tok})
        if code == 0:
            return {"ok": False, "error": st.get("error") or "Network error"}
        return {"ok": True, "quota": st}

    def managed_signup(self, email: str, otp: str = "") -> Dict[str, Any]:
        clean_email = str(email or "").strip().lower()
        clean_otp = "".join(ch for ch in str(otp or "") if ch.isdigit())[:8]
        did = self.ident["device_id"]
        payload: Dict[str, Any] = {"email": clean_email, "device_id": did}
        if clean_otp:
            payload["otp"] = clean_otp
        code, res = managed_api_post("/api/managed/auth/signup", payload)
        if res.get("ok") and res.get("otp_required"):
            return {
                "ok": True,
                "otp_required": True,
                "email": str(res.get("email") or clean_email),
                "message": str(res.get("message") or f"Sent a 6-digit code to {clean_email}"),
            }
        if not res.get("ok") or not res.get("session_token"):
            return {"ok": False, "error": res.get("error") or f"Sign in failed (HTTP {code})"}
        tok = str(res["session_token"])
        st = res.get("status") or {}
        self.ai_cfg = save_ai_config(
            "managed",
            "deepseek-chat",
            "",
            verified=True,
            app_dir=APP_DIR,
            session_token=tok,
            account_email=str(st.get("email") or clean_email),
        )
        apply_ai_config_to_env(self.ai_cfg)
        self._restart_agent()
        return {
            "ok": True,
            "quota": st,
            "ai_cfg": {
                "provider": "managed",
                "model": "deepseek-chat",
                "base_url": "https://voiceharness.ai/api/managed/chat",
                "verified": True,
                "is_managed": True,
                "account_email": str(st.get("email") or clean_email),
            },
        }

    def managed_logout(self) -> Dict[str, Any]:
        if self.ai_cfg.get("provider") == "managed":
            self.ai_cfg = save_ai_config(
                "managed",
                "deepseek-chat",
                "",
                verified=True,
                app_dir=APP_DIR,
                session_token="",
                account_email="",
            )
            self._restart_agent()
        return {"ok": True}

    def delete_ai_key(self) -> Dict[str, Any]:
        """Remove saved BYOK API key file from disk and clear process env vars."""
        from providers import AI_CONFIG_FILENAME, get_ai_config_path

        removed = False
        for target in (get_ai_config_path(APP_DIR), get_ai_config_path(), APP_DIR / AI_CONFIG_FILENAME):
            try:
                if target.is_file():
                    target.unlink()
                    removed = True
            except Exception:
                pass
        for env_key in (
            "GEMINI_API_KEY",
            "GOOGLE_API_KEY",
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "DEEPSEEK_API_KEY",
            "XAI_API_KEY",
            "GEMINI_MODEL",
            "OLLAMA_HOST",
            "OLLAMA_MODEL",
        ):
            os.environ.pop(env_key, None)
        self.ai_cfg = {}
        self._stop_agent()
        self._last_status = ("offline", "Offline")
        self._push({"type": "status", "state": "offline", "text": "Offline"})
        return {"ok": True, "removed": removed}

    def save_general_settings(self, agent_name: str, user_name: str) -> Dict[str, Any]:
        self.cfg["agent_name"] = (str(agent_name or "").strip()[:40]) or "Mic"
        self.cfg["user_name"] = str(user_name or "").strip()[:40]
        save_config(self.cfg)
        if self._agent:
            self._agent.cfg["agent_name"] = self.cfg["agent_name"]
            self._agent.cfg["user_name"] = self.cfg["user_name"]
            self._agent.session.agent_name = self.cfg["agent_name"]
            self._agent.session.user_name = self.cfg["user_name"]
            self._agent.voice.agent_name = self.cfg["agent_name"]
            self._agent.voice.user_name = self.cfg["user_name"]
        return {"ok": True}

    def pick_workspace(self) -> Dict[str, Any]:
        chosen = _pick_folder_native(self.workspace)
        if chosen and os.path.isdir(chosen):
            self.workspace = chosen
            self.cfg["default_workspace"] = self.workspace
            save_config(self.cfg)
            if self._agent:
                self._agent.workspace = self.workspace
                self._agent.session.workspace = self.workspace
            return {"ok": True, "workspace": self.workspace}
        return {"ok": False}

    def set_safe_mode(self, enabled: bool) -> Dict[str, Any]:
        on = bool(enabled)
        self.cfg["safe_mode"] = on
        save_config(self.cfg)
        if self._agent:
            self._agent.set_safe_mode(on)
        return {"ok": True, "safe_mode": on}

    def set_voice_prefs(self, gender: str = "female", tone: str = "calm") -> Dict[str, Any]:
        g = "male" if str(gender or "").strip().lower() == "male" else "female"
        t = "upbeat" if str(tone or "").strip().lower() == "upbeat" else "calm"
        self.cfg["tts_gender"] = g
        self.cfg["tts_tone"] = t
        if self._agent:
            ng, nt, nv = self._agent.set_voice_prefs(g, t)
            self.cfg["tts_voice"] = nv
            if self._loop and self._loop.is_running():
                asyncio.run_coroutine_threadsafe(
                    self._agent._send({"type": "state_update", "state": self._agent.state_payload()}),
                    self._loop,
                )
        else:
            from voice_engine import resolve_tts_voice
            v, _ = resolve_tts_voice(g, t)
            self.cfg["tts_voice"] = v
            save_config(self.cfg)
        return {"ok": True, "tts_gender": g, "tts_tone": t}

    def open_external_url(self, url: str) -> Dict[str, Any]:
        u = str(url or "").strip()
        allowed_prefixes = (
            "https://aistudio.google.com/",
            "https://voiceharness.ai/",
            "https://mic.voiceharness.ai/",
            "https://voiceharness.app/",
            "https://mic.voiceharness.app/",
            "https://buy.stripe.com/",
            "https://checkout.stripe.com/",
        )
        if not any(u.startswith(p) for p in allowed_prefixes):
            return {"ok": False, "error": "URL not allowed"}
        try:
            webbrowser.open(u)
            return {"ok": True}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def set_startup(self, enabled: bool) -> Dict[str, Any]:
        ok = set_startup_enabled(bool(enabled))
        return {"ok": ok, "startup_enabled": is_startup_enabled()}

    def rotate_pin(self) -> Dict[str, Any]:
        self.ident = load_or_create_device_identity(rotate_pin=True, custom_relay=self.relay_ws_url)
        did = self.ident["device_id"]
        pin = self.ident["pin"]
        qr_uri = make_qr_data_uri(build_qr_connect_url(self.relay_ws_url, did, pin))
        self._push({"type": "identity_updated", "device_id": did, "pin": pin, "qr_data_uri": qr_uri})
        self._restart_agent()
        return {"ok": True, "device_id": did, "pin": pin, "qr_data_uri": qr_uri}

    def send_prompt(self, prompt: str, source: str = "text") -> Dict[str, Any]:
        clean = str(prompt or "").strip()
        if not clean:
            return {"ok": False, "error": "Empty prompt"}
        if not self._has_ai_ready():
            return {"ok": False, "error": "Add your API key in Settings → AI Engine first."}
        if not self._agent or not self._loop or not self._loop.is_running():
            return {"ok": False, "error": "Host is still connecting…"}
        asyncio.run_coroutine_threadsafe(
            self._agent._handle_message({"type": "prompt", "prompt": clean, "source": source, "origin": "desktop"}),
            self._loop,
        )
        return {"ok": True}

    def interrupt(self) -> Dict[str, Any]:
        if self._agent and self._loop and self._loop.is_running():
            asyncio.run_coroutine_threadsafe(
                self._agent._handle_message({"type": "interrupt"}),
                self._loop,
            )
        return {"ok": True}

    def new_session(self) -> Dict[str, Any]:
        if self._agent and self._loop and self._loop.is_running():
            asyncio.run_coroutine_threadsafe(
                self._agent._handle_message({"type": "new_session"}),
                self._loop,
            )
        return {"ok": True}

    def synthesize_tts(self, text: str, gender: str = "", tone: str = "") -> Dict[str, Any]:
        if not self._agent:
            return {"ok": False}
        try:
            g = gender if gender in ("female", "male") else None
            t = tone if tone in ("calm", "upbeat") else None
            return self._agent.voice.synthesize_speech(str(text or ""), gender=g, tone=t)
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def transcribe_audio(self, audio_b64: str, mime_type: str = "audio/webm") -> Dict[str, Any]:
        if not self._agent:
            return {"ok": False, "error": "Host not ready"}
        try:
            raw = base64.b64decode(audio_b64 or "")
            return self._agent.voice.transcribe_audio(raw, mime_type or "audio/webm", self.workspace)
        except Exception as e:
            return {"ok": False, "error": str(e)}

    def refine_transcript(self, text: str) -> Dict[str, Any]:
        if not self._agent:
            return {"ok": True, "text": str(text or "").strip(), "changed": False, "provider": "none"}
        try:
            return self._agent.voice.refine_transcript(str(text or ""), self.workspace, APP_DIR)
        except Exception as e:
            return {"ok": False, "text": str(text or "").strip(), "error": str(e)}

    def _rpc_quit(self) -> Dict[str, Any]:
        threading.Timer(0.15, self._quit_app).start()
        return {"ok": True}

    def install_update(self) -> Dict[str, Any]:
        if not self._pending_update:
            return {"ok": False, "error": "No update pending"}
        win_info = self._pending_update.get("windows") or {}
        dl_url = str(win_info.get("url") or "https://voiceharness.ai/download/windows")
        expected_sha = str(win_info.get("sha256") or "").strip().lower()
        if IS_MAC or not getattr(sys, "frozen", False):
            webbrowser.open("https://voiceharness.ai/download")
            return {"ok": True}
        try:
            tmp_dir = Path(tempfile.mkdtemp(prefix="vh_upd_"))
            zip_path = tmp_dir / "update.zip"
            req = urllib.request.Request(dl_url, headers={"User-Agent": f"VoiceHarnessHost/{APP_VERSION}"})
            with urllib.request.urlopen(req, timeout=60) as resp:
                zip_path.write_bytes(resp.read())
            actual_sha = hashlib.sha256(zip_path.read_bytes()).hexdigest().lower()
            if expected_sha and actual_sha != expected_sha:
                return {"ok": False, "error": "SHA-256 verification failed — update aborted."}
            stage_dir = tmp_dir / "extracted"
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(stage_dir)
            src_root = stage_dir / "VoiceHarnessHost" if (stage_dir / "VoiceHarnessHost").is_dir() else stage_dir
            install_dir = Path(sys.executable).resolve().parent
            bat = tmp_dir / "apply_update.bat"
            bat.write_text(
                "@echo off\r\n"
                "timeout /t 2 /nobreak >nul\r\n"
                f'xcopy /E /Y /Q "{src_root}\\*" "{install_dir}\\" >nul\r\n'
                f'start "" "{sys.executable}"\r\n'
                f'rmdir /S /Q "{tmp_dir}"\r\n',
                encoding="utf-8",
            )
            subprocess.Popen(["cmd.exe", "/c", str(bat)], creationflags=0x08000000)
            threading.Timer(0.2, self._quit_app).start()
            return {"ok": True}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    # =========================================================================
    # HOST AGENT CALLBACKS & LIFECYCLE
    # =========================================================================
    def _on_agent_status(self, state: str, text: str) -> None:
        self._last_status = (state, text)
        self._push({"type": "status", "state": state, "text": text})

    def _on_client_event(self, kind: str, label: str, country: str, count: int, client_uid: str = "") -> None:
        region = f" ({country})" if country else ""
        is_conn = kind == "client_connected"
        ts = time.strftime("%H:%M:%S")
        now_num = time.time()
        dev_key = (str(client_uid or "").strip() or f"{label}|{country}").lower()
        prev = self._devices_by_uid.get(dev_key)
        was_online = bool(prev and prev.get("online"))
        self._devices_by_uid[dev_key] = {
            "uid": dev_key,
            "name": f"{label}{region}",
            "online": is_conn,
            "status": "Online" if is_conn else "Offline",
            "ts": ts,
            "seen_at": now_num,
        }
        # Deduplicated list: online devices first, then most recently seen (max 12 unique devices)
        ordered = sorted(
            self._devices_by_uid.values(),
            key=lambda d: (0 if d.get("online") else 1, -float(d.get("seen_at", 0.0))),
        )[:12]
        self._device_log = [
            {
                "label": f"{d['name']} · {d['status']}",
                "ts": str(d["ts"]),
                "online": bool(d["online"]),
            }
            for d in ordered
        ]
        self._connected_count = count
        if is_conn and not self.cfg.get("has_paired_once"):
            self.cfg["has_paired_once"] = True
            save_config(self.cfg)
        self._push({
            "type": "client_event",
            "kind": kind,
            "label": label,
            "count": count,
            "fresh_connect": bool(is_conn and not was_online),
            "device_log": list(self._device_log),
        })

    def _on_usage_update(self, prompts_today: int, est_cost: float, tok_total: Optional[int]) -> None:
        self._push({
            "type": "usage",
            "prompts_today": prompts_today,
            "tok_total": int(tok_total or 0),
        })

    def _on_turn_event(self, ev: Dict[str, Any]) -> None:
        et = ev.get("type")
        if et in ("turn_start", "step_status", "screenshot", "turn_complete", "session_cleared", "approval_needed", "quota_update", "quota_exceeded"):
            self._push(ev)

    def _start_agent(self, force_restart: bool = False) -> None:
        with self._agent_lock:
            if not force_restart and self._agent_thread is not None and self._agent_thread.is_alive():
                return
            self._agent_gen += 1
            my_gen = self._agent_gen
            prev_agent = self._agent
            self._agent = None

        if prev_agent is not None:
            try:
                prev_agent.stop()
            except Exception:
                pass

        def _guarded_status(state: str, text: str) -> None:
            if my_gen != self._agent_gen:
                return
            self._on_agent_status(state, text)

        def _guarded_client(kind: str, label: str, country: str, count: int, client_uid: str = "") -> None:
            if my_gen != self._agent_gen:
                return
            self._on_client_event(kind, label, country, count, client_uid)

        def _guarded_usage(prompts_today: int, est_cost: float, tok_total: Optional[int]) -> None:
            if my_gen != self._agent_gen:
                return
            self._on_usage_update(prompts_today, est_cost, tok_total)

        def _guarded_turn(ev: Dict[str, Any]) -> None:
            if my_gen != self._agent_gen:
                return
            self._on_turn_event(ev)

        def _runner():
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            try:
                agent = HostAgent(
                    relay_ws_url=self.relay_ws_url,
                    device_id=self.ident["device_id"],
                    pin=self.ident["pin"],
                    device_name=self.ident["device_name"],
                    cfg=self.cfg,
                    workspace=self.workspace,
                    harness="gemini_agent",
                    on_status=_guarded_status,
                    on_client_event=_guarded_client,
                    on_usage_update=_guarded_usage,
                    host_secret=self.ident.get("host_secret", ""),
                )
                agent.app_version = APP_VERSION
                agent.on_turn_event = _guarded_turn
                agent.on_settings_change = lambda data: (
                    self._push({"type": "settings_synced", **data}) if my_gen == self._agent_gen else None
                )
                with self._agent_lock:
                    if my_gen != self._agent_gen or self._quitting:
                        agent.stop()
                        return
                    self._loop = loop
                    self._agent = agent
                loop.run_until_complete(agent.run_forever(print_banner=False))
            except Exception:
                pass
            finally:
                with self._agent_lock:
                    if my_gen == self._agent_gen:
                        self._agent = None
                        self._loop = None
                        self._agent_thread = None
                try:
                    loop.close()
                except Exception:
                    pass

        with self._agent_lock:
            if my_gen != self._agent_gen or self._quitting:
                return
            t = threading.Thread(target=_runner, daemon=True, name=f"HostAgent-{my_gen}")
            self._agent_thread = t
            t.start()

    def _stop_agent(self) -> None:
        with self._agent_lock:
            self._agent_gen += 1
            agent = self._agent
            self._agent = None
            self._loop = None
            self._agent_thread = None
        if agent is not None:
            try:
                agent.stop()
            except Exception:
                pass

    def _restart_agent(self) -> None:
        self._stop_agent()
        self._push({"type": "status", "state": "connecting", "text": "Reconnecting…"})
        threading.Timer(0.25, lambda: self._start_agent(force_restart=True)).start()

    @staticmethod
    def _ver_tuple(v: str) -> Tuple[int, ...]:
        parts = []
        for p in str(v or "0").strip().lstrip("v").split("."):
            try:
                parts.append(int(p))
            except ValueError:
                parts.append(0)
        return tuple(parts)

    def _check_for_updates_async(self) -> None:
        if IS_MSIX:
            return  # Microsoft Store manages updates automatically (Store Policy 10.2.7)
        def _worker():
            try:
                req = urllib.request.Request(UPDATE_MANIFEST_URL, headers={"User-Agent": f"VoiceHarnessHost/{APP_VERSION}"})
                with urllib.request.urlopen(req, timeout=8) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                latest = str(data.get("version") or "").strip()
                if latest and self._ver_tuple(latest) > self._ver_tuple(APP_VERSION):
                    self._pending_update = data
                    self._push({"type": "update_available", "version": latest})
            except Exception:
                pass

        threading.Thread(target=_worker, daemon=True).start()

    # =========================================================================
    # CHROMIUM NATIVE APP WINDOW + SYSTEM TRAY
    # =========================================================================
    def _open_app_window(self, nav_target: Optional[str] = None, initial_launch: bool = False) -> None:
        if IS_MAC and self._mac_show_cb is not None:
            try:
                self._mac_show_cb(nav_target)
                return
            except Exception:
                pass
        if os.name == "nt" and not initial_launch:
            hwnd = _find_window_by_title_substring(WINDOW_TITLE)
            if hwnd:
                try:
                    ctypes.windll.user32.ShowWindow(hwnd, 9)  # SW_RESTORE
                    ctypes.windll.user32.SetForegroundWindow(hwnd)
                except Exception:
                    pass
                if nav_target:
                    self._push({"type": "ui_nav", "target": nav_target})
                return

        url = f"http://127.0.0.1:{self._ui_port}/"
        browser = _find_chromium_app_browser()
        icon_path = _resource_root() / "assets" / "voiceharness.ico"

        if browser:
            profile_dir = APP_DIR / "desktop_ui_profile"
            profile_dir.mkdir(parents=True, exist_ok=True)
            _ensure_dark_browser_profile(profile_dir)
            self._launch_ts = time.monotonic()
            cmd = [
                browser,
                f"--app={url}",
                "--window-size=490,820",
                "--force-dark-mode",
                "--enable-features=WebUIDarkMode",
                "--disable-background-mode",
                "--hide-crash-restore-bubble",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-features=Translate,msEdgeSidebarV2",
                f"--user-data-dir={profile_dir}",
            ]
            try:
                self._browser_proc = subprocess.Popen(cmd)
                threading.Thread(target=_style_app_window_windows, args=(icon_path,), daemon=True).start()
                if nav_target:
                    threading.Timer(0.9, lambda: self._push({"type": "ui_nav", "target": nav_target})).start()
                return
            except Exception:
                pass

        webbrowser.open(url)

    def _make_tray_image(self):
        png_path = _resource_root() / "assets" / "voiceharness.png"
        if png_path.is_file():
            try:
                return Image.open(png_path).convert("RGBA").resize((64, 64), Image.Resampling.LANCZOS)
            except Exception:
                pass
        # Transparent standalone emerald-green microphone (no black shroud/background)
        img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
        draw = ImageDraw.Draw(img)
        draw.rounded_rectangle((22, 7, 42, 36), radius=10, fill=(52, 211, 153, 255))
        draw.arc((14, 17, 50, 46), start=0, end=180, fill=(16, 185, 129, 255), width=5)
        draw.line((32, 45, 32, 55), fill=(16, 185, 129, 255), width=5)
        draw.rounded_rectangle((19, 53, 45, 58), radius=2, fill=(52, 211, 153, 255))
        return img

    def _setup_tray(self) -> None:
        if IS_MAC or pystray is None or Image is None:
            return
        menu = pystray.Menu(
            pystray.MenuItem("Open Voice Harness Desktop App", lambda icon, item: self._open_app_window("home"), default=True),
            pystray.MenuItem("Pair Phone (QR)", lambda icon, item: self._open_app_window("pair")),
            pystray.MenuItem("Settings", lambda icon, item: self._open_app_window("settings")),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Quit", lambda icon, item: self._quit_app()),
        )
        self._tray_icon = pystray.Icon("VoiceHarnessHost", self._make_tray_image(), "Voice Harness Desktop App", menu)
        threading.Thread(target=self._tray_icon.run, daemon=True).start()

    def _cancel_close_timer(self) -> None:
        t = self._close_timer
        self._close_timer = None
        if t is not None:
            try:
                t.cancel()
            except Exception:
                pass

    def _schedule_close_exit(self, delay_sec: float = 0.55, require_zero_sse: bool = False) -> None:
        self._cancel_close_timer()
        if self._quitting:
            return
        close_ts = time.monotonic()

        def _check():
            if self._quitting:
                return
            # If the page reloaded (F5) after close_ts, stay alive!
            if self._last_ui_ts > close_ts:
                return
            if require_zero_sse:
                with self._sse_lock:
                    if len(self._sse_queues) > 0:
                        return
            self._quit_app()

        t = threading.Timer(delay_sec, _check)
        t.daemon = True
        self._close_timer = t
        t.start()

    def _quit_app(self) -> None:
        if self._quitting:
            return
        self._quitting = True
        self._cancel_close_timer()
        # Arm hard watchdog FIRST so a lingering HTTP keep-alive socket can NEVER block Task Manager exit
        threading.Timer(0.45, lambda: os._exit(0)).start()
        try:
            pid_file = APP_DIR / ".voiceharness_host.pid"
            if pid_file.is_file() and (pid_file.read_text(encoding="utf-8") or "").strip() == str(os.getpid()):
                pid_file.unlink(missing_ok=True)
        except Exception:
            pass
        self._stop_agent()
        if self._browser_proc and self._browser_proc.poll() is None:
            try:
                self._browser_proc.terminate()
            except Exception:
                pass
        if self._tray_icon is not None:
            try:
                self._tray_icon.stop()
            except Exception:
                pass
        try:
            self._ui_server.shutdown()
            self._ui_server.server_close()
        except Exception:
            pass
        self._shutdown_evt.set()
        threading.Timer(0.1, lambda: os._exit(0)).start()

    def _run_macos_native_app(self) -> bool:
        """Run a native macOS Cocoa + WKWebView app window (no browser/address bar) + Menu Bar icon."""
        try:
            import objc  # type: ignore
            from AppKit import (  # type: ignore
                NSAppearance,
                NSApplication,
                NSApplicationActivationPolicyRegular,
                NSBackingStoreBuffered,
                NSColor,
                NSEventModifierFlagCommand,
                NSEventModifierFlagShift,
                NSImage,
                NSMakeRect,
                NSMakeSize,
                NSMenu,
                NSMenuItem,
                NSObject,
                NSStatusBar,
                NSVariableStatusItemLength,
                NSViewHeightSizable,
                NSViewWidthSizable,
                NSWindow,
                NSWindowStyleMaskClosable,
                NSWindowStyleMaskMiniaturizable,
                NSWindowStyleMaskResizable,
                NSWindowStyleMaskTitled,
                NSWorkspace,
                NSWorkspaceDidWakeNotification,
            )
            from Foundation import NSURL, NSURLRequest  # type: ignore
            from PyObjCTools import AppHelper  # type: ignore
            from WebKit import WKWebView, WKWebViewConfiguration  # type: ignore
        except Exception:
            return False

        host_app = self
        url = f"http://localhost:{self._ui_port}/"
        ns_app = NSApplication.sharedApplication()
        ns_app.setActivationPolicy_(NSApplicationActivationPolicyRegular)

        # Load transparent emerald mic icon for Dock & Menu Bar status item
        png_path = _resource_root() / "assets" / "voiceharness.png"
        app_img = None
        if png_path.is_file():
            try:
                app_img = NSImage.alloc().initWithContentsOfFile_(str(png_path))
                if app_img is not None:
                    ns_app.setApplicationIconImage_(app_img)
            except Exception:
                app_img = None

        style = (
            NSWindowStyleMaskTitled
            | NSWindowStyleMaskClosable
            | NSWindowStyleMaskMiniaturizable
            | NSWindowStyleMaskResizable
        )
        win = NSWindow.alloc().initWithContentRect_styleMask_backing_defer_(
            NSMakeRect(0, 0, 490, 820),
            style,
            NSBackingStoreBuffered,
            False,
        )
        win.setTitle_("Voice Harness")
        win.setMinSize_(NSMakeSize(400, 640))
        win.setReleasedWhenClosed_(False)
        win.setBackgroundColor_(NSColor.blackColor())
        win.setTitlebarAppearsTransparent_(True)
        try:
            dark = NSAppearance.appearanceNamed_("NSAppearanceNameDarkAqua")
            if dark is not None:
                win.setAppearance_(dark)
        except Exception:
            pass
        win.center()

        wk_cfg = WKWebViewConfiguration.alloc().init()
        try:
            # Allow seamless Gemini HD audio playback without Safari autoplay blocking
            wk_cfg.setMediaTypesRequiringUserActionForPlayback_(0)
        except Exception:
            pass
        wv = WKWebView.alloc().initWithFrame_configuration_(win.contentView().bounds(), wk_cfg)
        wv.setAutoresizingMask_(NSViewWidthSizable | NSViewHeightSizable)
        try:
            wv.setValue_forKey_(False, "drawsBackground")
        except Exception:
            pass
        win.contentView().addSubview_(wv)

        # WKUIDelegate grants getUserMedia microphone access for our local 127.0.0.1 UI
        wk_ui_delegate = None
        try:
            wk_proto = objc.protocolNamed("WKUIDelegate")

            class _VHWKUIDelegate(NSObject, protocols=[wk_proto]):
                def webView_requestMediaCapturePermissionForOrigin_initiatedByFrame_type_decisionHandler_(
                    self, webView, origin, frame, mediaType, decisionHandler
                ):
                    # WKPermissionDecisionGrant = 1 (allows mic in local Voice Harness UI; macOS TCC prompts user)
                    try:
                        decisionHandler(1)
                    except Exception:
                        pass

            wk_ui_delegate = _VHWKUIDelegate.alloc().init()
            wv.setUIDelegate_(wk_ui_delegate)
        except Exception:
            wk_ui_delegate = None

        def _show_window(nav_target: Optional[str] = None) -> None:
            try:
                if win.isMiniaturized():
                    win.deminiaturize_(None)
                win.makeKeyAndOrderFront_(None)
                ns_app.activateIgnoringOtherApps_(True)
                if nav_target:
                    host_app._push({"type": "ui_nav", "target": nav_target})
            except Exception:
                pass

        class _VHMacDelegate(NSObject):
            def windowShouldClose_(self, sender):
                # Hide into Dock / Menu Bar so the phone relay stays online 24/7
                sender.orderOut_(None)
                return False

            def applicationShouldTerminateAfterLastWindowClosed_(self, sender):
                return False

            def applicationShouldHandleReopen_hasVisibleWindows_(self, sender, hasVisibleWindows):
                _show_window(None)
                return True

            def applicationWillTerminate_(self, notification):
                host_app._quit_app()

            def onSystemWake_(self, notification):
                # MacBook woke from sleep — immediately drop any zombie socket and reconnect fresh!
                if host_app._agent:
                    host_app._agent.trigger_reconnect(force_drop=True)

            def showWindow_(self, sender):
                _show_window("home")

            def openPair_(self, sender):
                _show_window("pair")

            def openSettings_(self, sender):
                _show_window("settings")

            def quitApp_(self, sender):
                host_app._quit_app()

        delegate = _VHMacDelegate.alloc().init()
        ns_app.setDelegate_(delegate)
        win.setDelegate_(delegate)
        try:
            NSWorkspace.sharedWorkspace().notificationCenter().addObserver_selector_name_object_(
                delegate, "onSystemWake:", NSWorkspaceDidWakeNotification, None
            )
        except Exception:
            pass

        # Native macOS Main Menu (Voice Harness + Edit for Cmd+C/V/X/A/Z + Window)
        main_menu = NSMenu.alloc().init()

        app_menu_item = NSMenuItem.alloc().init()
        app_menu = NSMenu.alloc().initWithTitle_("Voice Harness")
        for title, sel, key in (
            ("Show Voice Harness", "showWindow:", ""),
            ("Pair Phone (QR)", "openPair:", ""),
            ("Settings…", "openSettings:", ","),
        ):
            mi = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(title, sel, key)
            mi.setTarget_(delegate)
            app_menu.addItem_(mi)
        app_menu.addItem_(NSMenuItem.separatorItem())
        hide_mi = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Hide Voice Harness", "hide:", "h")
        app_menu.addItem_(hide_mi)
        quit_mi = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Quit Voice Harness", "quitApp:", "q")
        quit_mi.setTarget_(delegate)
        app_menu.addItem_(quit_mi)
        app_menu_item.setSubmenu_(app_menu)
        main_menu.addItem_(app_menu_item)

        edit_menu_item = NSMenuItem.alloc().init()
        edit_menu = NSMenu.alloc().initWithTitle_("Edit")
        edit_menu.addItem_(NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Undo", "undo:", "z"))
        redo_mi = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Redo", "redo:", "z")
        redo_mi.setKeyEquivalentModifierMask_(NSEventModifierFlagCommand | NSEventModifierFlagShift)
        edit_menu.addItem_(redo_mi)
        edit_menu.addItem_(NSMenuItem.separatorItem())
        edit_menu.addItem_(NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Cut", "cut:", "x"))
        edit_menu.addItem_(NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Copy", "copy:", "c"))
        edit_menu.addItem_(NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Paste", "paste:", "v"))
        edit_menu.addItem_(NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Select All", "selectAll:", "a"))
        edit_menu_item.setSubmenu_(edit_menu)
        main_menu.addItem_(edit_menu_item)

        win_menu_item = NSMenuItem.alloc().init()
        win_menu = NSMenu.alloc().initWithTitle_("Window")
        win_menu.addItem_(NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Minimize", "performMiniaturize:", "m"))
        win_menu.addItem_(NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Close Window", "performClose:", "w"))
        win_menu_item.setSubmenu_(win_menu)
        main_menu.addItem_(win_menu_item)

        ns_app.setMainMenu_(main_menu)

        # Native macOS Top Menu Bar Status Icon (next to Wi-Fi & clock)
        status_item = None
        try:
            status_item = NSStatusBar.systemStatusBar().statusItemWithLength_(NSVariableStatusItemLength)
            btn = status_item.button()
            if btn is not None:
                if app_img is not None:
                    bar_img = app_img.copy()
                    bar_img.setSize_(NSMakeSize(18, 18))
                    bar_img.setTemplate_(False)
                    btn.setImage_(bar_img)
                else:
                    btn.setTitle_("VH")
                btn.setToolTip_("Voice Harness Desktop App")
            tray_menu = NSMenu.alloc().init()
            for title, sel in (
                ("Open Voice Harness", "showWindow:"),
                ("Pair Phone (QR)", "openPair:"),
                ("Settings…", "openSettings:"),
            ):
                ti = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_(title, sel, "")
                ti.setTarget_(delegate)
                tray_menu.addItem_(ti)
            tray_menu.addItem_(NSMenuItem.separatorItem())
            tq = NSMenuItem.alloc().initWithTitle_action_keyEquivalent_("Quit Voice Harness", "quitApp:", "")
            tq.setTarget_(delegate)
            tray_menu.addItem_(tq)
            status_item.setMenu_(tray_menu)
        except Exception:
            status_item = None

        # Keep strong references on self so Python GC never collects Cocoa objects
        self._mac_refs = (delegate, wk_ui_delegate, win, wv, status_item, main_menu)
        self._mac_show_cb = lambda nav=None: AppHelper.callAfter(_show_window, nav)

        req = NSURLRequest.requestWithURL_(NSURL.URLWithString_(url))
        wv.loadRequest_(req)
        _show_window(None)

        AppHelper.runEventLoop()
        return True

    def _start_wake_watchdog(self) -> None:
        """Detect PC sleep/wake or suspend-resume (Windows/RDP/Linux) and kick relay reconnect immediately."""
        if IS_MAC:
            return  # macOS already uses native NSWorkspaceDidWakeNotification

        def _watch():
            last_wall = time.time()
            last_mono = time.monotonic()
            while not self._shutdown_evt.is_set():
                if self._shutdown_evt.wait(2.5):
                    break
                now_wall = time.time()
                now_mono = time.monotonic()
                wall_jump = now_wall - last_wall
                mono_step = now_mono - last_mono
                last_wall, last_mono = now_wall, now_mono
                # Wall clock jumped ahead of monotonic clock (sleep/hibernate) or thread froze >12s
                if (wall_jump - mono_step) > 10.0 or mono_step > 12.0:
                    if self._agent:
                        self._agent.trigger_reconnect(force_drop=True)

        threading.Thread(target=_watch, daemon=True).start()

    def run(self) -> None:
        _prevent_system_sleep()
        if self._has_ai_ready():
            self._start_agent()
        self._check_for_updates_async()

        if IS_MAC:
            if self._run_macos_native_app():
                os._exit(0)

        self._start_wake_watchdog()
        self._setup_tray()
        self._open_app_window(initial_launch=True)

        # Stay alive 24/7 in the background / system tray even when the UI window closes or RDP disconnects!
        # Only exit when the user explicitly clicks Quit (system tray or quit_app RPC) or OS shuts down.
        try:
            while not self._shutdown_evt.is_set():
                self._shutdown_evt.wait(1.0)
        except KeyboardInterrupt:
            self._quit_app()
        os._exit(0)


if __name__ == "__main__":
    if _try_focus_running_instance():
        sys.exit(0)
    _replace_existing_host_instance()
    VoiceHarnessDesktopApp().run()
