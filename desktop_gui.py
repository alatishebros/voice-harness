"""
Zero-dependency Windows Desktop Vision & GUI Automation for VoiceHarness.

Gives Gemini 4 Hydrogen live eyes and hands on the host PC so it can focus any
open desktop window (Antigravity, DeepSeek Harness, Cursor, Chrome, etc.),
inspect the screen visually, click UI elements using normalized 0..1000
coordinates, type Unicode text reliably via clipboard paste, press hotkeys,
and scroll.

Pure stdlib (`ctypes` Win32 + `zlib` PNG) on Windows — zero extra pip installs.
"""

from __future__ import annotations

import base64
import ctypes
import os
import struct
import subprocess
import sys
import tempfile
import time
import zlib
from typing import Any, Dict, List, Optional, Tuple

IS_WIN = os.name == "nt"
IS_MAC = sys.platform == "darwin"

if IS_WIN:
    from ctypes import wintypes
    user32 = ctypes.windll.user32
    gdi32 = ctypes.windll.gdi32
    kernel32 = ctypes.windll.kernel32

    # Ensure physical pixel coordinates match between screenshots and mouse input
    try:
        user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))  # PER_MONITOR_AWARE_V2
    except Exception:
        try:
            user32.SetProcessDPIAware()
        except Exception:
            pass

    SRCCOPY = 0x00CC0020
    HALFTONE = 4
    BI_RGB = 0
    DIB_RGB_COLORS = 0
    SW_RESTORE = 9
    SW_SHOW = 5

    MOUSEEVENTF_LEFTDOWN = 0x0002
    MOUSEEVENTF_LEFTUP = 0x0004
    MOUSEEVENTF_RIGHTDOWN = 0x0008
    MOUSEEVENTF_RIGHTUP = 0x0010
    MOUSEEVENTF_MIDDLEDOWN = 0x0020
    MOUSEEVENTF_MIDDLEUP = 0x0040
    MOUSEEVENTF_WHEEL = 0x0800

    KEYEVENTF_KEYUP = 0x0002
    CF_UNICODETEXT = 13
    GMEM_MOVEABLE = 0x0002
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

    class BITMAPINFOHEADER(ctypes.Structure):
        _fields_ = [
            ("biSize", wintypes.DWORD),
            ("biWidth", wintypes.LONG),
            ("biHeight", wintypes.LONG),
            ("biPlanes", wintypes.WORD),
            ("biBitCount", wintypes.WORD),
            ("biCompression", wintypes.DWORD),
            ("biSizeImage", wintypes.DWORD),
            ("biXPelsPerMeter", wintypes.LONG),
            ("biYPelsPerMeter", wintypes.LONG),
            ("biClrUsed", wintypes.DWORD),
            ("biClrImportant", wintypes.DWORD),
        ]

    class BITMAPINFO(ctypes.Structure):
        _fields_ = [
            ("bmiHeader", BITMAPINFOHEADER),
            ("bmiColors", wintypes.DWORD * 3),
        ]

    kernel32.GlobalAlloc.argtypes = [wintypes.UINT, ctypes.c_size_t]
    kernel32.GlobalAlloc.restype = wintypes.HGLOBAL
    kernel32.GlobalLock.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalLock.restype = ctypes.c_void_p
    kernel32.GlobalUnlock.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalUnlock.restype = wintypes.BOOL
    kernel32.GlobalFree.argtypes = [wintypes.HGLOBAL]
    kernel32.GlobalFree.restype = wintypes.HGLOBAL
    user32.GetClipboardData.argtypes = [wintypes.UINT]
    user32.GetClipboardData.restype = wintypes.HANDLE
    user32.SetClipboardData.argtypes = [wintypes.UINT, wintypes.HANDLE]
    user32.SetClipboardData.restype = wintypes.HANDLE

VK_MAP: Dict[str, int] = {
    "backspace": 0x08, "bs": 0x08,
    "tab": 0x09,
    "enter": 0x0D, "return": 0x0D,
    "shift": 0x10,
    "ctrl": 0x11, "control": 0x11,
    "alt": 0x12, "menu": 0x12,
    "pause": 0x13,
    "esc": 0x1B, "escape": 0x1B,
    "space": 0x20,
    "pageup": 0x21, "pgup": 0x21,
    "pagedown": 0x22, "pgdn": 0x22,
    "end": 0x23,
    "home": 0x24,
    "left": 0x25, "up": 0x26, "right": 0x27, "down": 0x28,
    "insert": 0x2D, "delete": 0x2E, "del": 0x2E,
    "win": 0x5B, "lwin": 0x5B, "meta": 0x5B, "super": 0x5B,
    "f1": 0x70, "f2": 0x71, "f3": 0x72, "f4": 0x73,
    "f5": 0x74, "f6": 0x75, "f7": 0x76, "f8": 0x77,
    "f9": 0x78, "f10": 0x79, "f11": 0x7A, "f12": 0x7B,
}


def _screen_size() -> Tuple[int, int]:
    if not IS_WIN:
        return (1920, 1080)
    w = int(user32.GetSystemMetrics(0)) or 1920
    h = int(user32.GetSystemMetrics(1)) or 1080
    return (w, h)


def _norm_to_px(x: float, y: float) -> Tuple[int, int]:
    sw, sh = _screen_size()
    # Normalized 0..1000 coordinates (standard Gemini vision grid)
    cx = max(0.0, min(1000.0, float(x)))
    cy = max(0.0, min(1000.0, float(y)))
    px = int(round((cx / 1000.0) * (sw - 1)))
    py = int(round((cy / 1000.0) * (sh - 1)))
    return px, py


def _get_window_title(hwnd: int) -> str:
    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buf, length + 1)
    return buf.value.strip()


def _get_window_app_name(hwnd: int) -> str:
    if not IS_WIN or not hwnd:
        return ""
    pid = wintypes.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    if not pid.value:
        return ""
    hproc = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
    if not hproc:
        return ""
    try:
        size = wintypes.DWORD(512)
        buf = ctypes.create_unicode_buffer(512)
        if kernel32.QueryFullProcessImageNameW(hproc, 0, buf, ctypes.byref(size)):
            return os.path.basename(buf.value)
    except Exception:
        pass
    finally:
        kernel32.CloseHandle(hproc)
    return ""


def _get_active_window_title() -> str:
    if not IS_WIN:
        return ""
    hwnd = user32.GetForegroundWindow()
    return _get_window_title(hwnd) if hwnd else ""


def list_windows() -> List[Dict[str, Any]]:
    """Return visible top-level desktop windows with titles and normalized bounds."""
    if IS_MAC:
        try:
            script = (
                'tell application "System Events"\n'
                '  set frontName to name of first application process whose frontmost is true\n'
                '  set outLines to {}\n'
                '  repeat with p in (application processes whose visible is true)\n'
                '    set pName to name of p\n'
                '    set wTitle to ""\n'
                '    try\n'
                '      if (count of windows of p) > 0 then set wTitle to name of window 1 of p\n'
                '    end try\n'
                '    set end of outLines to pName & "|||" & wTitle & "|||" & (pName is frontName)\n'
                '  end repeat\n'
                '  set AppleScript\'s text item delimiters to linefeed\n'
                '  return outLines as text\n'
                'end tell'
            )
            r = subprocess.run(["/usr/bin/osascript", "-e", script], capture_output=True, text=True, timeout=5)
            out: List[Dict[str, Any]] = []
            for idx, line in enumerate((r.stdout or "").splitlines()):
                parts = line.split("|||")
                if not parts or not parts[0].strip():
                    continue
                app = parts[0].strip()
                title = (parts[1].strip() if len(parts) > 1 else "") or app
                active = len(parts) > 2 and parts[2].strip().lower() == "true"
                out.append({
                    "hwnd": idx + 1,
                    "app": app,
                    "title": title,
                    "active": active,
                    "minimized": False,
                    "bounds_norm": [0, 0, 1000, 1000],
                })
            return out
        except Exception:
            return []
    if not IS_WIN:
        return []
    sw, sh = _screen_size()
    fg = user32.GetForegroundWindow()
    results: List[Dict[str, Any]] = []

    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def _cb(hwnd: int, _lp: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        title = _get_window_title(hwnd)
        if not title:
            return True
        rect = wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        w = rect.right - rect.left
        h = rect.bottom - rect.top
        minimized = bool(user32.IsIconic(hwnd))
        if not minimized and (w < 60 or h < 40):
            return True
        results.append({
            "hwnd": int(hwnd),
            "app": _get_window_app_name(hwnd),
            "title": title,
            "active": int(hwnd) == int(fg),
            "minimized": minimized,
            "bounds_norm": [
                max(0, min(1000, int(round(rect.left / sw * 1000)))),
                max(0, min(1000, int(round(rect.top / sh * 1000)))),
                max(0, min(1000, int(round(rect.right / sw * 1000)))),
                max(0, min(1000, int(round(rect.bottom / sh * 1000)))),
            ],
        })
        return True

    user32.EnumWindows(WNDENUMPROC(_cb), 0)
    return results


def focus_window(title_query: str) -> Dict[str, Any]:
    """Bring a visible window matching `title_query` (case-insensitive substring) to the foreground."""
    q = (title_query or "").strip().lower()
    if not q:
        return {"ok": False, "error": "Empty title_query."}
    if IS_MAC:
        wins = list_windows()
        target_app = ""
        for w in wins:
            if q == w["app"].lower() or q in w["app"].lower() or q in w["title"].lower():
                target_app = w["app"]
                break
        app_to_open = target_app or title_query.strip()
        try:
            r = subprocess.run(["/usr/bin/open", "-a", app_to_open], capture_output=True, text=True, timeout=6)
            if r.returncode == 0:
                time.sleep(0.25)
                return {"ok": True, "title": app_to_open, "active_after": app_to_open}
            return {"ok": False, "error": f"Could not focus '{app_to_open}': {(r.stderr or '').strip()}"}
        except Exception as e:
            return {"ok": False, "error": f"Failed to focus '{app_to_open}': {e}"}
    if not IS_WIN:
        return {"ok": False, "error": "Desktop window focus is supported on Windows and macOS hosts."}

    wins = list_windows()
    # Match against BOTH window title and executable app name (e.g. Antigravity.exe)
    scored: List[Tuple[int, Dict[str, Any]]] = []
    for w in wins:
        t = w["title"].lower()
        app = (w.get("app") or "").lower()
        app_stem = app[:-4] if app.endswith(".exe") else app
        combined = f"{app_stem} {t}".strip()
        if t == q or app_stem == q or app == q:
            score = 100
        elif t.startswith(q) or app_stem.startswith(q):
            score = 85
        elif q in t or q in app_stem:
            score = 65
        else:
            tokens = [tok for tok in q.split() if tok]
            if tokens and all(tok in combined for tok in tokens):
                score = 50
            else:
                continue
        if not w["minimized"]:
            score += 5
        scored.append((score, w))

    if not scored:
        summary = [f"{w.get('app') or '?'}: {w['title']}" for w in wins[:15]]
        return {"ok": False, "error": f"No open window matched '{title_query}'. Open windows: {summary}"}

    scored.sort(key=lambda x: x[0], reverse=True)
    target = scored[0][1]
    hwnd = target["hwnd"]

    try:
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, SW_RESTORE)
        else:
            user32.ShowWindow(hwnd, SW_SHOW)

        # Reliable Windows foreground activation (avoids taskbar-flash block)
        fg = user32.GetForegroundWindow()
        fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
        cur_tid = kernel32.GetCurrentThreadId()
        target_tid = user32.GetWindowThreadProcessId(hwnd, None)

        attached_fg = False
        attached_tgt = False
        if fg_tid and fg_tid != cur_tid:
            attached_fg = bool(user32.AttachThreadInput(cur_tid, fg_tid, True))
        if target_tid and target_tid != cur_tid:
            attached_tgt = bool(user32.AttachThreadInput(cur_tid, target_tid, True))

        try:
            # Brief Alt tap unlocks SetForegroundWindow if Windows foreground lock is active
            user32.keybd_event(0x12, 0, 0, 0)
            user32.keybd_event(0x12, 0, KEYEVENTF_KEYUP, 0)
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
        finally:
            if attached_tgt:
                user32.AttachThreadInput(cur_tid, target_tid, False)
            if attached_fg:
                user32.AttachThreadInput(cur_tid, fg_tid, False)

        time.sleep(0.35)
        return {
            "ok": True,
            "title": target["title"],
            "active_after": _get_active_window_title(),
            "bounds_norm": target["bounds_norm"],
        }
    except Exception as e:
        return {"ok": False, "error": f"Failed to focus '{target['title']}': {e}"}


def _encode_png_rgb(rgb_bytes: bytes, width: int, height: int) -> bytes:
    """Fast stdlib-only PNG encoder from tightly packed top-down RGB bytes."""
    stride = width * 3
    rows = bytearray()
    for y in range(height):
        rows.append(0)  # Filter type 0 (None)
        start = y * stride
        rows.extend(rgb_bytes[start : start + stride])

    def _chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", crc)

    ihdr = struct.pack("!IIBBBBB", width, height, 8, 2, 0, 0, 0)  # 8-bit RGB
    idat = zlib.compress(bytes(rows), level=6)
    return b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


def take_screenshot(max_width: int = 1280, as_jpeg: bool = False) -> Dict[str, Any]:
    """Capture the primary desktop screen as base64 PNG (Win32 BitBlt on Windows, screencapture on macOS)."""
    if IS_MAC:
        max_w = max(640, min(1920, int(max_width or 1280)))
        tmp_path = ""
        try:
            ext = ".jpg" if as_jpeg else ".png"
            fmt = "jpg" if as_jpeg else "png"
            with tempfile.NamedTemporaryFile(delete=False, suffix=ext) as tf:
                tmp_path = tf.name
            res = subprocess.run(["/usr/sbin/screencapture", "-x", "-t", fmt, tmp_path], capture_output=True, timeout=10)
            if res.returncode != 0 or not os.path.isfile(tmp_path):
                return {"ok": False, "error": "macOS Screen Recording permission needed (System Settings -> Privacy & Security -> Screen Recording)."}
            sips_cmd = ["/usr/bin/sips", "-Z", str(max_w)]
            if as_jpeg:
                sips_cmd += ["-s", "formatOptions", "72"]
            sips_cmd.append(tmp_path)
            subprocess.run(sips_cmd, capture_output=True, timeout=10)
            with open(tmp_path, "rb") as f:
                img_bytes = f.read()
            active = ""
            try:
                os_res = subprocess.run(
                    ["/usr/bin/osascript", "-e", 'tell application "System Events" to get name of first application process whose frontmost is true'],
                    capture_output=True, text=True, timeout=3,
                )
                active = (os_res.stdout or "").strip()
            except Exception:
                pass
            b64 = base64.b64encode(img_bytes).decode("ascii")
            out: Dict[str, Any] = {
                "ok": True,
                "active_window": active or "macOS Desktop",
                "mime_type": "image/jpeg" if as_jpeg else "image/png",
                "bytes": len(img_bytes),
            }
            out["png_b64"] = b64
            if as_jpeg:
                out["jpeg_b64"] = b64
            return out
        except Exception as e:
            return {"ok": False, "error": f"macOS screenshot failed: {e}"}
        finally:
            if tmp_path and os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass

    if not IS_WIN:
        return {"ok": False, "error": "Built-in screenshot capture is supported on Windows and macOS hosts."}

    sw, sh = _screen_size()
    max_w = max(640, min(1920, int(max_width or 1280)))
    if sw > max_w:
        scale = max_w / float(sw)
        dw = max_w
        dh = max(1, int(round(sh * scale)))
    else:
        dw, dh = sw, sh

    hdc_screen = user32.GetDC(0)
    hdc_mem = gdi32.CreateCompatibleDC(hdc_screen)
    hbm = gdi32.CreateCompatibleBitmap(hdc_screen, dw, dh)
    old_obj = gdi32.SelectObject(hdc_mem, hbm)
    try:
        gdi32.SetStretchBltMode(hdc_mem, HALFTONE)
        gdi32.SetBrushOrgEx(hdc_mem, 0, 0, None)
        if dw != sw or dh != sh:
            gdi32.StretchBlt(hdc_mem, 0, 0, dw, dh, hdc_screen, 0, 0, sw, sh, SRCCOPY)
        else:
            gdi32.BitBlt(hdc_mem, 0, 0, dw, dh, hdc_screen, 0, 0, SRCCOPY)

        bmi = BITMAPINFO()
        bmi.bmiHeader.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bmi.bmiHeader.biWidth = dw
        bmi.bmiHeader.biHeight = -dh  # top-down DIB
        bmi.bmiHeader.biPlanes = 1
        bmi.bmiHeader.biBitCount = 32
        bmi.bmiHeader.biCompression = BI_RGB

        buf_size = dw * dh * 4
        bgra = ctypes.create_string_buffer(buf_size)
        lines = gdi32.GetDIBits(hdc_mem, hbm, 0, dh, bgra, ctypes.byref(bmi), DIB_RGB_COLORS)
        if lines == 0:
            return {
                "ok": False,
                "error": "Screen capture unavailable while Windows desktop is locked or RDP is disconnected (shell, script, and file commands still work normally).",
            }

        raw = bgra.raw
        # Convert BGRA -> RGB cleanly using fast slice assignment
        rgb = bytearray(dw * dh * 3)
        rgb[0::3] = raw[2::4]  # R
        rgb[1::3] = raw[1::4]  # G
        rgb[2::3] = raw[0::4]  # B

        rgb_bytes = bytes(rgb)
        img_bytes = b""
        mime_type = "image/png"
        if as_jpeg:
            try:
                import io as _io
                from PIL import Image as _PILImage

                pil_img = _PILImage.frombytes("RGB", (dw, dh), rgb_bytes)
                buf = _io.BytesIO()
                pil_img.save(buf, format="JPEG", quality=76, optimize=True)
                img_bytes = buf.getvalue()
                # Guarantee frame stays comfortably under Cloudflare's 1 MiB WS limit even after base64 + E2EE
                if len(img_bytes) > 420_000:
                    buf2 = _io.BytesIO()
                    pil_img.save(buf2, format="JPEG", quality=62, optimize=True)
                    img_bytes = buf2.getvalue()
                mime_type = "image/jpeg"
            except Exception:
                img_bytes = b""

        if not img_bytes:
            img_bytes = _encode_png_rgb(rgb_bytes, dw, dh)
            mime_type = "image/png"

        b64 = base64.b64encode(img_bytes).decode("ascii")
        return {
            "ok": True,
            "screen_w": sw,
            "screen_h": sh,
            "img_w": dw,
            "img_h": dh,
            "active_window": _get_active_window_title(),
            "mime_type": mime_type,
            "png_b64": b64,
            "bytes": len(img_bytes),
        }
    except Exception as e:
        return {"ok": False, "error": f"Screenshot failed: {e}"}
    finally:
        gdi32.SelectObject(hdc_mem, old_obj)
        gdi32.DeleteObject(hbm)
        gdi32.DeleteDC(hdc_mem)
        user32.ReleaseDC(0, hdc_screen)


def click_at(x: float, y: float, button: str = "left", clicks: int = 1) -> Dict[str, Any]:
    """Click at normalized (0..1000, 0..1000) desktop coordinates."""
    if not IS_WIN:
        return {"ok": False, "error": "Desktop click is currently supported on Windows hosts."}
    px, py = _norm_to_px(x, y)
    btn = (button or "left").strip().lower()
    cnt = max(1, min(3, int(clicks or 1)))
    if btn == "right":
        down, up = MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP
    elif btn == "middle":
        down, up = MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP
    else:
        down, up = MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP

    user32.SetCursorPos(px, py)
    time.sleep(0.05)
    for _ in range(cnt):
        user32.mouse_event(down, 0, 0, 0, 0)
        time.sleep(0.03)
        user32.mouse_event(up, 0, 0, 0, 0)
        if cnt > 1:
            time.sleep(0.07)
    time.sleep(0.15)
    return {
        "ok": True,
        "norm": [int(round(float(x))), int(round(float(y)))],
        "px": [px, py],
        "button": btn,
        "clicks": cnt,
        "active_window": _get_active_window_title(),
    }


def _resolve_vk(key: str) -> Optional[int]:
    k = key.strip().lower()
    if k in VK_MAP:
        return VK_MAP[k]
    if len(k) == 1:
        ch = k.upper()
        if "A" <= ch <= "Z" or "0" <= ch <= "9":
            return ord(ch)
        res = user32.VkKeyScanW(ord(key[0]))
        if res != -1:
            return res & 0xFF
    return None


def press_key(keys: str) -> Dict[str, Any]:
    """Press a single key or shortcut combo like 'enter', 'ctrl+a', 'ctrl+v', 'cmd+n', 'escape'."""
    parts = [p.strip().lower() for p in (keys or "").split("+") if p.strip()]
    if not parts:
        return {"ok": False, "error": "Empty key specification."}
    if IS_MAC:
        mac_codes = {
            "enter": 36, "return": 36, "tab": 48, "space": 49,
            "backspace": 51, "delete": 51, "esc": 53, "escape": 53,
            "left": 123, "right": 124, "down": 125, "up": 126,
        }
        mod_map = {"cmd": "command down", "command": "command down", "win": "command down", "ctrl": "control down", "control": "control down", "alt": "option down", "option": "option down", "shift": "shift down"}
        mods = [mod_map[p] for p in parts[:-1] if p in mod_map]
        main_k = parts[-1]
        using_clause = f" using {{{', '.join(mods)}}}" if mods else ""
        if main_k in mac_codes:
            sc = f'tell application "System Events" to key code {mac_codes[main_k]}{using_clause}'
        elif len(main_k) == 1:
            esc_k = main_k.replace("\\", "\\\\").replace('"', '\\"')
            sc = f'tell application "System Events" to keystroke "{esc_k}"{using_clause}'
        else:
            return {"ok": False, "error": f"Unknown macOS key: '{main_k}'"}
        try:
            r = subprocess.run(["/usr/bin/osascript", "-e", sc], capture_output=True, text=True, timeout=5)
            if r.returncode != 0:
                return {"ok": False, "error": (r.stderr or "macOS Accessibility permission needed").strip()}
            return {"ok": True, "keys": "+".join(parts)}
        except Exception as e:
            return {"ok": False, "error": str(e)}
    if not IS_WIN:
        return {"ok": False, "error": "Key press is supported on Windows and macOS hosts."}

    vks: List[int] = []
    for p in parts:
        vk = _resolve_vk(p)
        if vk is None:
            return {"ok": False, "error": f"Unknown key: '{p}'"}
        vks.append(vk)

    for vk in vks:
        user32.keybd_event(vk, 0, 0, 0)
        time.sleep(0.02)
    time.sleep(0.03)
    for vk in reversed(vks):
        user32.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)
        time.sleep(0.02)
    time.sleep(0.12)
    return {"ok": True, "keys": "+".join(parts), "active_window": _get_active_window_title()}


def _get_clipboard_unicode() -> Optional[str]:
    for _ in range(3):
        if user32.OpenClipboard(0):
            try:
                h = user32.GetClipboardData(CF_UNICODETEXT)
                if not h:
                    return None
                ptr = kernel32.GlobalLock(h)
                if not ptr:
                    return None
                try:
                    return ctypes.wstring_at(ptr)
                finally:
                    kernel32.GlobalUnlock(h)
            finally:
                user32.CloseClipboard()
        time.sleep(0.03)
    return None


def _set_clipboard_unicode(text: str) -> bool:
    data = (text + "\0").encode("utf-16-le")
    for _ in range(5):
        if user32.OpenClipboard(0):
            try:
                user32.EmptyClipboard()
                hmem = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
                if not hmem:
                    return False
                ptr = kernel32.GlobalLock(hmem)
                if not ptr:
                    kernel32.GlobalFree(hmem)
                    return False
                try:
                    ctypes.memmove(ptr, data, len(data))
                finally:
                    kernel32.GlobalUnlock(hmem)
                if not user32.SetClipboardData(CF_UNICODETEXT, hmem):
                    kernel32.GlobalFree(hmem)
                    return False
                return True
            finally:
                user32.CloseClipboard()
        time.sleep(0.05)
    return False


def type_text(text: str, press_enter: bool = False) -> Dict[str, Any]:
    """Type Unicode text reliably into the focused desktop control via clipboard paste + optional Enter."""
    s = str(text or "")
    if not s:
        return {"ok": False, "error": "Empty text."}
    if IS_MAC:
        try:
            subprocess.run(["/usr/bin/pbcopy"], input=s.encode("utf-8"), timeout=5, check=True)
            time.sleep(0.06)
            paste_sc = 'tell application "System Events" to keystroke "v" using {command down}'
            r = subprocess.run(["/usr/bin/osascript", "-e", paste_sc], capture_output=True, text=True, timeout=5)
            if r.returncode != 0:
                return {"ok": False, "error": (r.stderr or "macOS Accessibility permission needed to type text").strip()}
            if press_enter:
                time.sleep(0.12)
                subprocess.run(["/usr/bin/osascript", "-e", 'tell application "System Events" to key code 36'], capture_output=True, timeout=5)
            return {"ok": True, "chars": len(s), "pressed_enter": bool(press_enter)}
        except Exception as e:
            return {"ok": False, "error": f"macOS type_text failed: {e}"}
    if not IS_WIN:
        return {"ok": False, "error": "Desktop text typing is supported on Windows and macOS hosts."}
    prev_clip = _get_clipboard_unicode()
    if not _set_clipboard_unicode(s):
        return {"ok": False, "error": "Could not open Windows clipboard."}
    time.sleep(0.05)
    press_key("ctrl+v")
    time.sleep(0.18)
    if press_enter:
        press_key("enter")
        time.sleep(0.2)
    if prev_clip is not None:
        _set_clipboard_unicode(prev_clip)
    return {
        "ok": True,
        "chars": len(s),
        "pressed_enter": bool(press_enter),
        "active_window": _get_active_window_title(),
    }


def scroll_at(x: float, y: float, delta: int = -3) -> Dict[str, Any]:
    """Scroll the mouse wheel at normalized (0..1000, 0..1000) coordinates. Negative = scroll down."""
    if not IS_WIN:
        return {"ok": False, "error": "Desktop scroll is currently supported on Windows hosts."}
    px, py = _norm_to_px(x, y)
    user32.SetCursorPos(px, py)
    time.sleep(0.04)
    wheel = int(delta) * 120
    user32.mouse_event(MOUSEEVENTF_WHEEL, 0, 0, ctypes.c_uint32(wheel).value, 0)
    time.sleep(0.15)
    return {"ok": True, "norm": [int(round(float(x))), int(round(float(y)))], "delta": int(delta)}
