"""
VoiceHarness PC Host Agent — Zero-Knowledge Outbound Host Daemon.

Run on any PC (Windows / macOS / Linux):
    python host_agent.py --relay wss://your-relay.fly.dev/ws/host

On first run, automatically assigns a permanent 9-digit Device ID (e.g. 482-917-304)
and a 6-digit Pairing PIN (e.g. 741829). Enter those in the VoiceHarness Phone App
to connect from anywhere — zero router setup, zero expiring tunnel URLs.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import secrets
import socket
import ssl
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

from aiohttp import ClientSession, ClientTimeout, TCPConnector, WSMsgType

import desktop_gui
from adapters import HarnessSession, discover_harnesses, load_dotenv_file, pick_best_harness
from e2ee import decrypt_json, derive_key, e2ee_available, encrypt_json
from providers import apply_ai_config_to_env, load_ai_config, managed_api_post, save_ai_config
from relay import hash_host_secret, hash_pin
from server import DATA_DIR, HISTORY_FILE, load_archives, load_config, restrict_file_permissions, save_archives, save_config
from voice_engine import VoiceEngine, extract_repo_vocabulary

APP_DIR = DATA_DIR
DEVICE_FILE = DATA_DIR / ".voiceharness_device.json"
PIN_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def generate_device_id() -> str:
    n = secrets.randbelow(900_000_000) + 100_000_000
    s = str(n)
    return f"{s[0:3]}-{s[3:6]}-{s[6:9]}"


def generate_pin() -> str:
    # 8-character unambiguous alphanumeric PIN (~1.1 trillion combinations for strong E2EE & brute-force defense)
    return "".join(secrets.choice(PIN_ALPHABET) for _ in range(8))


def load_or_create_device_identity(
    rotate_pin: bool = False,
    custom_pin: Optional[str] = None,
    custom_name: Optional[str] = None,
    custom_relay: Optional[str] = None,
) -> Dict[str, str]:
    ident: Dict[str, str] = {}
    if DEVICE_FILE.is_file():
        try:
            ident = json.loads(DEVICE_FILE.read_text(encoding="utf-8"))
        except Exception:
            ident = {}
    if not ident.get("device_id"):
        ident["device_id"] = generate_device_id()
    if not ident.get("host_secret"):
        ident["host_secret"] = secrets.token_hex(32)
    if custom_pin:
        ident["pin"] = str(custom_pin).strip()
    elif rotate_pin or not ident.get("pin"):
        ident["pin"] = generate_pin()
    if custom_name:
        ident["device_name"] = custom_name.strip()[:64]
    elif not ident.get("device_name"):
        ident["device_name"] = socket.gethostname()[:64] or "My PC"
    if custom_relay is not None and str(custom_relay).strip():
        ident["relay_url"] = str(custom_relay).strip()
    DEVICE_FILE.write_text(json.dumps(ident, indent=2) + "\n", encoding="utf-8")
    restrict_file_permissions(DEVICE_FILE)
    return ident


class HostAgent:
    def __init__(
        self,
        relay_ws_url: str,
        device_id: str,
        pin: str,
        device_name: str,
        cfg: Dict[str, Any],
        workspace: Optional[str] = None,
        harness: Optional[str] = None,
        on_status: Optional[Any] = None,
        on_client_event: Optional[Any] = None,
        on_activity: Optional[Any] = None,
        on_usage_update: Optional[Any] = None,
        host_secret: str = "",
    ):
        self.relay_ws_url = relay_ws_url
        self.device_id = device_id
        self.pin = pin
        self.device_name = device_name
        self.host_secret = (host_secret or "").strip()
        self.host_secret_hash = hash_host_secret(device_id, self.host_secret) if self.host_secret else ""
        self.cfg = cfg
        self.on_status = on_status
        self.on_client_event = on_client_event
        self.on_activity = on_activity
        self.on_usage_update = on_usage_update
        self.on_turn_event = None  # Optional desktop GUI live feed callback(event_dict)
        self.e2ee_enabled = e2ee_available()
        self._e2ee_key: Optional[bytes] = derive_key(device_id, pin) if self.e2ee_enabled else None

        self.harnesses = discover_harnesses(cfg.get("custom_harnesses"))
        self.workspace = workspace or str(cfg.get("default_workspace") or os.getcwd())
        if not os.path.isdir(self.workspace):
            self.workspace = os.getcwd()

        chosen = pick_best_harness(self.harnesses, harness or str(cfg.get("default_harness") or "auto"))
        self.active_harness_id = chosen
        agent_name = str(cfg.get("agent_name") or "Mic").strip() or "Mic"
        user_name = str(cfg.get("user_name") or "").strip()
        safe_mode = bool(cfg.get("safe_mode", False))
        voice_lang = str(cfg.get("voice_lang") or "en-US").strip() or "en-US"
        self.session = HarnessSession(
            chosen,
            self.harnesses[chosen],
            self.workspace,
            agent_name=agent_name,
            user_name=user_name,
            safe_mode=safe_mode,
            device_id=self.device_id,
            host_secret_hash=self.host_secret_hash,
            voice_lang=voice_lang,
        )
        self.voice = VoiceEngine(
            tts_voice=str(cfg.get("tts_voice") or "Kore"),
            agent_name=agent_name,
            user_name=user_name,
            tts_gender=str(cfg.get("tts_gender") or "female"),
            tts_tone=str(cfg.get("tts_tone") or "calm"),
            voice_lang=voice_lang,
        )
        self.on_settings_change: Optional[Callable[[Dict[str, Any]], None]] = None
        self.history: List[Dict[str, Any]] = []
        self.history_file: Path = Path(cfg.get("history_file") or HISTORY_FILE)
        self.archives: List[Dict[str, Any]] = load_archives(self.history_file)
        self.connected_count: int = 0
        self.prompts_today: int = 0
        self.est_cost_usd: float = 0.0
        self.watchers: Dict[str, asyncio.Task] = {}
        self._stop_evt = asyncio.Event()
        self._stopped_flag = threading.Event()
        self._reconnect_evt: Optional[asyncio.Event] = None
        self._loop_ref: Optional[asyncio.AbstractEventLoop] = None
        self._ws = None
        self._ws_send_lock: Optional[asyncio.Lock] = None
        self._last_ack_idx: int = -1
        self._active_turn_id: str = ""
        self._last_completed_turn_id: str = ""
        self._online: bool = False
        self.app_version: str = ""

    def state_payload(self) -> Dict[str, Any]:
        ai_cfg = load_ai_config(APP_DIR)
        is_managed = str(ai_cfg.get("provider") or "").lower() in ("managed", "trial")
        return {
            "device_id": self.device_id,
            "device_name": self.device_name,
            "e2ee": self.e2ee_enabled,
            "active_harness": self.active_harness_id,
            "workspace": self.workspace,
            "running": self.session.running,
            "awaiting_approval": self.session.awaiting_approval,
            "gemini_ready": self.voice.gemini_ready,
            "is_managed": is_managed,
            "account_email": str(ai_cfg.get("account_email") or "").strip(),
            "auto_summarize": bool(self.cfg.get("auto_summarize", True)),
            "auto_speak": bool(self.cfg.get("auto_speak", True)),
            "tts_voice": self.voice.tts_voice,
            "tts_gender": self.voice.tts_gender,
            "tts_tone": self.voice.tts_tone,
            "voice_lang": self.voice.voice_lang,
            "agent_name": str(self.cfg.get("agent_name") or "Mic").strip() or "Mic",
            "user_name": str(self.cfg.get("user_name") or "").strip(),
            "wake_words": str(self.cfg.get("wake_words") or "").strip(),
            "safe_mode": bool(self.session.safe_mode),
            "quick_chips": self.cfg.get("quick_chips") or [],
            "prompts_today": self.prompts_today,
            "est_cost_usd": round(self.est_cost_usd, 4),
            "trial_remaining": self.session.trial_remaining,
            "active_watchers": list(self.watchers.keys()),
            "vocab_count": len(extract_repo_vocabulary(self.workspace, max_terms=200)),
            "harnesses": [
                {
                    "id": s.id,
                    "label": s.label,
                    "kind": s.kind,
                    "available": s.available,
                    "desktop_detected": s.desktop_detected,
                    "description": s.description,
                    "binary": s.binary,
                    "binary_path": s.binary_path,
                }
                for s in self.harnesses.values()
            ],
            "history": self.history[-40:],
            "archives": self.archives[:25],
        }

    async def _send(self, payload: Dict[str, Any]) -> None:
        if not self._ws or self._ws.closed:
            return
        if self._ws_send_lock is None:
            self._ws_send_lock = asyncio.Lock()
        if self.e2ee_enabled and self._e2ee_key:
            cid = payload.get("_client_id")
            inner = {k: v for k, v in payload.items() if k != "_client_id"}
            env = encrypt_json(self._e2ee_key, inner)
            if cid:
                env["_client_id"] = cid
            wire = json.dumps(env)
        else:
            wire = json.dumps(payload)
        async with self._ws_send_lock:
            ws = self._ws
            if not ws or ws.closed:
                return
            try:
                await asyncio.wait_for(ws.send_str(wire), timeout=8.0)
            except Exception:
                # Half-open/stalled socket: close immediately so run_forever reconnects cleanly
                try:
                    await ws.close()
                except Exception:
                    pass

    async def _handle_message(self, data: Dict[str, Any]) -> None:
        outer_cid = data.get("_client_id")
        if data.get("type") == "e2ee":
            if not self._e2ee_key:
                return
            try:
                data = decrypt_json(self._e2ee_key, data)
            except Exception:
                return
            if outer_cid and "_client_id" not in data:
                data["_client_id"] = outer_cid
        kind = data.get("type")
        cid = data.get("_client_id")
        req_id = data.get("req_id")

        if kind in ("client_connected", "client_disconnected"):
            self.connected_count = max(0, int(data.get("connected_count", 0)))
            if self.on_client_event:
                client_uid = str(data.get("client_uid") or data.get("client_id") or "")
                try:
                    self.on_client_event(
                        kind,
                        str(data.get("client_label") or "Phone"),
                        str(data.get("country") or ""),
                        self.connected_count,
                        client_uid,
                    )
                except TypeError:
                    try:
                        self.on_client_event(
                            kind,
                            str(data.get("client_label") or "Phone"),
                            str(data.get("country") or ""),
                            self.connected_count,
                        )
                    except Exception:
                        pass
                except Exception:
                    pass
            return

        if kind == "client_ping":
            await self._send({
                "type": "client_pong",
                "req_id": req_id,
                "running": bool(self.session.running),
                "active_turn_id": self._active_turn_id,
                "last_completed_turn_id": self._last_completed_turn_id,
                "ts": int(time.time()),
                "_client_id": cid,
            })
            return

        if kind in ("get_state", "rescan"):
            if not self.session.running:
                load_dotenv_file(APP_DIR, override=True)
                self.harnesses = discover_harnesses(self.cfg.get("custom_harnesses"))
                if kind == "rescan" or (not self.voice.gemini_ready and (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY"))):
                    self.voice = VoiceEngine(
                        tts_voice=str(self.cfg.get("tts_voice") or "Kore"),
                        agent_name=str(self.cfg.get("agent_name") or "Mic").strip() or "Mic",
                        user_name=str(self.cfg.get("user_name") or "").strip(),
                        tts_gender=str(self.cfg.get("tts_gender") or "female"),
                        tts_tone=str(self.cfg.get("tts_tone") or "calm"),
                    )
                best = pick_best_harness(self.harnesses, "gemini_agent")
                if best != self.active_harness_id or kind == "rescan":
                    self.active_harness_id = best
                    self.session = HarnessSession(
                        best,
                        self.harnesses[best],
                        self.workspace,
                        agent_name=str(self.cfg.get("agent_name") or "Mic").strip() or "Mic",
                        user_name=str(self.cfg.get("user_name") or "").strip(),
                        safe_mode=bool(self.cfg.get("safe_mode", False)),
                        device_id=self.device_id,
                        host_secret_hash=self.host_secret_hash,
                        voice_lang=self.voice.voice_lang,
                    )
            await self._send({"type": "state_update", "state": self.state_payload(), "_client_id": None if kind == "rescan" else cid})
            return

        if kind == "list_dirs":
            req_path = str(data.get("path") or "").strip()
            async def _do_list_dirs():
                def _scan():
                    try:
                        base = os.path.abspath(os.path.expanduser(req_path)) if req_path else os.path.abspath(self.workspace)
                        if not os.path.isdir(base):
                            base = os.path.abspath(self.workspace)
                        if not os.path.isdir(base):
                            base = str(Path.home())
                        parent = str(Path(base).parent)
                        if parent == base:
                            parent = ""
                        dirs = []
                        try:
                            with os.scandir(base) as it:
                                for entry in it:
                                    try:
                                        if not entry.is_dir(follow_symlinks=False):
                                            continue
                                        nm = entry.name
                                        if nm.startswith(".") or nm.startswith("$"):
                                            continue
                                        dirs.append({"name": nm, "path": entry.path})
                                    except OSError:
                                        continue
                        except PermissionError:
                            return {"ok": False, "error": f"Permission denied: {base}", "path": base, "parent": parent, "dirs": [], "roots": [], "recent": []}
                        dirs.sort(key=lambda x: x["name"].lower())
                        home = Path.home()
                        roots = []
                        for lbl, p in [
                            ("Home", home),
                            ("Desktop", home / "Desktop"),
                            ("Documents", home / "Documents"),
                            ("Downloads", home / "Downloads"),
                        ]:
                            if p.is_dir():
                                roots.append({"label": lbl, "path": str(p)})
                        if sys.platform == "win32":
                            for drv in ("C:\\", "D:\\", "E:\\"):
                                if os.path.isdir(drv):
                                    roots.append({"label": drv.rstrip("\\"), "path": drv})
                        recents = [
                            str(p) for p in (self.cfg.get("recent_workspaces") or [])
                            if isinstance(p, str) and os.path.isdir(p)
                        ][:6]
                        return {
                            "ok": True,
                            "path": base,
                            "parent": parent,
                            "dirs": dirs[:120],
                            "roots": roots,
                            "recent": recents,
                            "workspace": self.workspace,
                        }
                    except Exception as e:
                        return {"ok": False, "error": str(e), "dirs": [], "roots": [], "recent": []}
                res = await asyncio.to_thread(_scan)
                await self._send({"type": "list_dirs_result", "req_id": req_id, **res, "_client_id": cid})
            asyncio.create_task(_do_list_dirs())
            return

        if kind == "select":
            if self.session.running:
                await self._send({"type": "error", "error": "Cannot switch while running. Stop first.", "_client_id": cid})
                return
            self.harnesses = discover_harnesses(self.cfg.get("custom_harnesses"))
            ws_path = data.get("workspace")
            hid = data.get("harness")
            if ws_path is not None and str(ws_path).strip():
                w = os.path.expanduser(str(ws_path).strip())
                if not os.path.isdir(w):
                    await self._send({"type": "error", "error": f"Folder not found: {w}", "_client_id": cid})
                    return
                self.workspace = os.path.abspath(w)
                self.cfg["workspace"] = self.workspace
                rec = [p for p in (self.cfg.get("recent_workspaces") or []) if isinstance(p, str) and p != self.workspace]
                self.cfg["recent_workspaces"] = [self.workspace] + rec[:5]
                save_config(self.cfg)
                if self.on_settings_change:
                    try:
                        self.on_settings_change({"workspace": self.workspace})
                    except Exception:
                        pass
            if hid is not None and str(hid).strip():
                h_s = str(hid).strip()
                if h_s not in self.harnesses:
                    await self._send({"type": "error", "error": f"Unknown harness: {h_s}", "_client_id": cid})
                    return
                self.active_harness_id = h_s
            self.session = HarnessSession(
                self.active_harness_id,
                self.harnesses[self.active_harness_id],
                self.workspace,
                agent_name=str(self.cfg.get("agent_name") or "Mic").strip() or "Mic",
                user_name=str(self.cfg.get("user_name") or "").strip(),
                safe_mode=bool(self.cfg.get("safe_mode", False)),
                device_id=self.device_id,
                host_secret_hash=self.host_secret_hash,
                voice_lang=self.voice.voice_lang,
            )
            await self._send({"type": "state_update", "state": self.state_payload()})
            return

        if kind == "prompt":
            prompt = str(data.get("prompt") or "").strip()
            source = str(data.get("source") or "text")
            origin = str(data.get("origin") or ("phone" if cid else "desktop"))
            client_req_id = str(data.get("client_req_id") or "").strip()[:64]
            if not prompt:
                return
            if self.session.running:
                await self._send({"type": "error", "error": "Harness busy. Tap Stop first.", "_client_id": cid})
                return
            asyncio.create_task(self._run_prompt(prompt, source, origin=origin, client_req_id=client_req_id))
            return

        if kind == "approve":
            ok = await self.session.send_stdin("y\n")
            await self._send({"type": "action_ack", "action": "approve", "ok": ok})
            return

        if kind == "deny":
            ok = await self.session.send_stdin("n\n")
            await self._send({"type": "action_ack", "action": "deny", "ok": ok})
            return

        if kind == "interrupt":
            ok = await self.session.interrupt()
            await self._send({"type": "action_ack", "action": "interrupt", "ok": ok})
            return

        if kind == "new_session":
            if self.session.running:
                await self._send({"type": "error", "error": "Cannot start new session while Voice is running.", "_client_id": cid})
                return
            if self.history:
                first_prompt = str(self.history[0].get("prompt") or "Voice session").strip()
                self.archives.insert(0, {
                    "id": uuid.uuid4().hex[:10],
                    "ts": int(self.history[-1].get("ts") or time.time()),
                    "title": first_prompt[:80],
                    "turns": list(self.history),
                })
                self.archives = self.archives[:30]
                self.history.clear()
                save_archives(self.archives, self.history_file)
            self.session.external_session_id = None
            self.session.chat_messages.clear()
            if self.on_turn_event:
                try:
                    self.on_turn_event({"type": "session_cleared", "archives": list(self.archives)})
                except Exception:
                    pass
            await self._send({"type": "state_update", "state": self.state_payload()})
            return

        if kind == "restore_archive":
            if self.session.running:
                await self._send({"type": "error", "error": "Cannot load history while Voice is running.", "_client_id": cid})
                return
            aid = str(data.get("archive_id") or "").strip()
            target_arch = next((a for a in self.archives if a.get("id") == aid), None)
            if not target_arch:
                await self._send({"type": "state_update", "state": self.state_payload(), "_client_id": cid})
                return
            # Archive current non-empty conversation before restoring the selected one
            if self.history:
                first_prompt = str(self.history[0].get("prompt") or "Voice session").strip()
                self.archives.insert(0, {
                    "id": uuid.uuid4().hex[:10],
                    "ts": int(self.history[-1].get("ts") or time.time()),
                    "title": first_prompt[:80],
                    "turns": list(self.history),
                })
            self.archives = [a for a in self.archives if a.get("id") != aid][:30]
            restored_turns = [dict(t) for t in (target_arch.get("turns") or [])]
            self.history = restored_turns
            save_archives(self.archives, self.history_file)
            # Re-seed LLM conversation context so immediate follow-up prompts work naturally
            self.session.external_session_id = None
            self.session.chat_messages.clear()
            for t in restored_turns[-10:]:
                p_txt = str(t.get("prompt") or "").strip()
                a_txt = str(t.get("summary") or t.get("raw_output") or "").strip()
                if p_txt:
                    self.session.chat_messages.append({"role": "user", "content": p_txt})
                if a_txt:
                    self.session.chat_messages.append({"role": "assistant", "content": a_txt[:2000]})
            await self._send({"type": "state_update", "state": self.state_payload()})
            return

        if kind == "delete_archive":
            aid = str(data.get("archive_id") or "").strip()
            self.archives = [a for a in self.archives if a.get("id") != aid]
            save_archives(self.archives, self.history_file)
            await self._send({"type": "state_update", "state": self.state_payload()})
            return

        if kind == "clear_archives":
            self.archives.clear()
            save_archives(self.archives, self.history_file)
            await self._send({"type": "state_update", "state": self.state_payload()})
            return

        if kind == "clear":
            self.history.clear()
            self.session.external_session_id = None
            self.session.chat_messages.clear()
            if self.on_turn_event:
                try:
                    self.on_turn_event({"type": "session_cleared", "archives": list(self.archives)})
                except Exception:
                    pass
            await self._send({"type": "state_update", "state": self.state_payload()})
            return

        if kind == "git_diff":
            async def _do_git():
                def _git():
                    try:
                        st = subprocess.run(["git", "status", "-sb"], cwd=self.workspace, capture_output=True, text=True, timeout=5)
                        df = subprocess.run(["git", "diff", "--stat"], cwd=self.workspace, capture_output=True, text=True, timeout=5)
                        if st.returncode != 0:
                            return "Not a git repository."
                        out = (st.stdout or "").strip()
                        if df.stdout and df.stdout.strip():
                            out += "\n\n" + df.stdout.strip()
                        return out or "Working tree clean."
                    except Exception as e:
                        return str(e)
                txt = await asyncio.to_thread(_git)
                await self._send({"type": "git_diff_result", "req_id": req_id, "text": txt, "_client_id": cid})
            asyncio.create_task(_do_git())
            return

        if kind == "transcribe":
            b64 = str(data.get("audio_b64") or "")
            mime = str(data.get("mime_type") or "audio/webm")
            async def _do_transcribe():
                try:
                    raw = base64.b64decode(b64)
                except Exception:
                    raw = b""
                res = await asyncio.to_thread(self.voice.transcribe_audio, raw, mime, self.workspace)
                await self._send({"type": "transcribe_result", "req_id": req_id, **res, "_client_id": cid})
            asyncio.create_task(_do_transcribe())
            return

        if kind == "tts":
            text = str(data.get("text") or "")
            voice = data.get("voice")
            gender = data.get("gender")
            tone = data.get("tone")
            async def _do_tts():
                res = await asyncio.to_thread(self.voice.synthesize_speech, text, voice, gender, tone)
                await self._send({"type": "tts_result", "req_id": req_id, **res, "_client_id": cid})
            asyncio.create_task(_do_tts())
            return

        if kind == "get_voice_bank":
            gender = data.get("gender")
            tone = data.get("tone")
            category = data.get("category")
            async def _do_voice_bank():
                res = await asyncio.to_thread(
                    self.voice.get_voice_bank,
                    APP_DIR / "voice_cache",
                    gender,
                    tone,
                    category,
                )
                await self._send({"type": "voice_bank_result", "req_id": req_id, **res, "_client_id": cid})
            asyncio.create_task(_do_voice_bank())
            return

        if kind == "screen_peek":
            # Run off the WS reader loop & encode as fast ~100 KB JPEG (always well under Cloudflare 1 MiB WS limit!)
            async def _do_screen():
                snap = await asyncio.to_thread(desktop_gui.take_screenshot, 1120, True)
                await self._send({"type": "screen_peek_result", "req_id": req_id, **snap, "_client_id": cid})
            asyncio.create_task(_do_screen())
            return

        if kind == "refine_transcript":
            raw_txt = str(data.get("text") or "").strip()
            async def _do_refine():
                res = await asyncio.to_thread(self.voice.refine_transcript, raw_txt, self.workspace, APP_DIR)
                await self._send({"type": "refine_result", "req_id": req_id, **res, "_client_id": cid})
            asyncio.create_task(_do_refine())
            return

        if kind == "update_profile":
            if "agent_name" in data:
                self.cfg["agent_name"] = (str(data.get("agent_name") or "").strip()[:40]) or "Mic"
            if "user_name" in data:
                self.cfg["user_name"] = str(data.get("user_name") or "").strip()[:40]
            if "wake_words" in data:
                self.cfg["wake_words"] = str(data.get("wake_words") or "").strip()[:240]
            if "tts_gender" in data or "tts_tone" in data or "voice_lang" in data:
                g = str(data.get("tts_gender") or self.voice.tts_gender)
                t = str(data.get("tts_tone") or self.voice.tts_tone)
                vl = str(data.get("voice_lang") or self.voice.voice_lang)
                ng, nt, nv = self.voice.set_voice_prefs(g, t, vl)
                self.cfg["tts_gender"] = ng
                self.cfg["tts_tone"] = nt
                self.cfg["tts_voice"] = nv
                self.cfg["voice_lang"] = self.voice.voice_lang
                self.session.voice_lang = self.voice.voice_lang
            if isinstance(data.get("quick_chips"), list):
                cleaned_chips = []
                for item in data["quick_chips"][:6]:
                    if isinstance(item, dict) and str(item.get("label") or "").strip() and str(item.get("prompt") or "").strip():
                        cleaned_chips.append({
                            "label": str(item["label"]).strip()[:40],
                            "prompt": str(item["prompt"]).strip()[:240],
                        })
                if cleaned_chips:
                    self.cfg["quick_chips"] = cleaned_chips
            save_config(self.cfg)
            self.session.agent_name = self.cfg["agent_name"]
            self.session.user_name = self.cfg["user_name"]
            self.voice.agent_name = self.cfg["agent_name"]
            self.voice.user_name = self.cfg["user_name"]
            if self.on_settings_change:
                try:
                    self.on_settings_change({
                        "agent_name": self.cfg["agent_name"],
                        "user_name": self.cfg["user_name"],
                        "tts_gender": self.voice.tts_gender,
                        "tts_tone": self.voice.tts_tone,
                        "voice_lang": self.voice.voice_lang,
                    })
                except Exception:
                    pass
            await self._send({"type": "state_update", "state": self.state_payload()})
            return

        if kind == "managed_status":
            async def _do_managed_status():
                ai_cfg = load_ai_config(APP_DIR)
                tok = str(ai_cfg.get("session_token") or "")
                code, st = await asyncio.to_thread(
                    managed_api_post,
                    "/api/managed/status",
                    {"device_id": self.device_id, "session_token": tok},
                )
                if code == 0:
                    res = {"ok": False, "error": st.get("error") or "Network error"}
                else:
                    res = {"ok": True, "quota": st}
                await self._send({"type": "managed_status_result", "req_id": req_id, **res, "_client_id": cid})
            asyncio.create_task(_do_managed_status())
            return

        if kind == "managed_signup":
            clean_email = str(data.get("email") or "").strip().lower()
            clean_otp = "".join(ch for ch in str(data.get("otp") or "") if ch.isdigit())[:8]

            async def _do_managed_signup():
                payload: Dict[str, Any] = {"email": clean_email, "device_id": self.device_id}
                if clean_otp:
                    payload["otp"] = clean_otp
                code, res = await asyncio.to_thread(managed_api_post, "/api/managed/auth/signup", payload)
                if res.get("ok") and res.get("otp_required"):
                    out = {
                        "ok": True,
                        "otp_required": True,
                        "email": str(res.get("email") or clean_email),
                        "message": str(res.get("message") or f"Sent a 6-digit code to {clean_email}"),
                    }
                    await self._send({"type": "managed_signup_result", "req_id": req_id, **out, "_client_id": cid})
                    return
                if not res.get("ok") or not res.get("session_token"):
                    out = {"ok": False, "error": res.get("error") or f"Sign in failed (HTTP {code})"}
                    await self._send({"type": "managed_signup_result", "req_id": req_id, **out, "_client_id": cid})
                    return
                tok = str(res["session_token"])
                st = res.get("status") or {}
                ai_cfg = save_ai_config(
                    "managed",
                    "deepseek-chat",
                    "",
                    verified=True,
                    app_dir=APP_DIR,
                    session_token=tok,
                    account_email=str(st.get("email") or clean_email),
                )
                apply_ai_config_to_env(ai_cfg)
                self.session.trial_remaining = st.get("remaining") if isinstance(st, dict) else None
                if self.on_settings_change:
                    try:
                        self.on_settings_change({"account_email": str(ai_cfg.get("account_email") or ""), "quota": st})
                    except Exception:
                        pass
                await self._send({
                    "type": "managed_signup_result",
                    "req_id": req_id,
                    "ok": True,
                    "quota": st,
                    "account_email": str(ai_cfg.get("account_email") or clean_email),
                    "_client_id": cid,
                })
                await self._send({"type": "state_update", "state": self.state_payload()})

            asyncio.create_task(_do_managed_signup())
            return

        if kind == "watch_process":
            target = str(data.get("target") or "").strip()[:80]
            if target and target not in self.watchers:
                self.watchers[target] = asyncio.create_task(self._watch_process_loop(target))
                await self._send({"type": "state_update", "state": self.state_payload()})
            return

        if kind == "stop_watchers":
            for t in list(self.watchers.values()):
                t.cancel()
            self.watchers.clear()
            await self._send({"type": "state_update", "state": self.state_payload()})
            return

    def set_safe_mode(self, enabled: bool) -> None:
        self.cfg["safe_mode"] = bool(enabled)
        self.session.safe_mode = bool(enabled)
        save_config(self.cfg)

    def set_voice_prefs(self, gender: str, tone: str, voice_lang: Optional[str] = None) -> Tuple[str, str, str]:
        ng, nt, nv = self.voice.set_voice_prefs(gender, tone, voice_lang)
        self.cfg["tts_gender"] = ng
        self.cfg["tts_tone"] = nt
        self.cfg["tts_voice"] = nv
        self.cfg["voice_lang"] = self.voice.voice_lang
        self.session.voice_lang = self.voice.voice_lang
        save_config(self.cfg)
        return ng, nt, nv

    async def _watch_process_loop(self, target: str) -> None:
        """Proactive background watcher: alerts connected phones if a watched script/process stops."""
        def _is_running() -> bool:
            try:
                if os.name == "nt":
                    cmd = ["powershell", "-NoProfile", "-Command", f"(Get-CimInstance Win32_Process | Where-Object {{ $_.CommandLine -like '*{target}*' -or $_.Name -like '*{target}*' }}).Count"]
                else:
                    cmd = ["pgrep", "-f", target]
                r = subprocess.run(cmd, capture_output=True, text=True, timeout=6)
                if os.name == "nt":
                    return int((r.stdout or "0").strip() or "0") > 0
                return r.returncode == 0
            except Exception:
                return True

        try:
            was_running = await asyncio.to_thread(_is_running)
            while not self._stop_evt.is_set() and not self._stopped_flag.is_set():
                await asyncio.sleep(15.0)
                now_running = await asyncio.to_thread(_is_running)
                if was_running and not now_running:
                    await self._send({
                        "type": "proactive_alert",
                        "title": f"Watcher Alert · {target}",
                        "message": f"Heads up — {target} stopped running on {self.device_name}.",
                    })
                    break
                was_running = now_running
        except asyncio.CancelledError:
            pass
        finally:
            self.watchers.pop(target, None)

    def _pick_natural_ack(self, prompt: str) -> str:
        low = str(prompt or "").strip().lower()
        # Skip working acknowledgement for short pure greetings ("Hey Mic", "Hi Mic", "Hello")
        if len(low) <= 22 and any(
            low == g or low.startswith(g + " ")
            for g in ("hey mic", "hi mic", "hello mic", "hey mike", "yo mic", "hey", "hello", "hi")
        ) and len(low.split()) <= 3:
            return ""
        pool = [
            "I'll get right on that.",
            "On it right away.",
            "Sure thing, getting started now.",
            "Got it — taking care of that now.",
            "Right away, let me handle that for you.",
            "All set, working on it now.",
        ]
        idx = secrets.randbelow(len(pool))
        if idx == self._last_ack_idx:
            idx = (idx + 1) % len(pool)
        self._last_ack_idx = idx
        return pool[idx]

    async def _run_prompt(self, prompt: str, source: str, origin: str = "phone", client_req_id: str = "") -> None:
        turn_id = uuid.uuid4().hex[:10]
        self._active_turn_id = turn_id
        ack_text = self._pick_natural_ack(prompt)
        rec: Dict[str, Any] = {
            "turn_id": turn_id,
            "client_req_id": client_req_id,
            "ts": int(time.time()),
            "harness": self.active_harness_id,
            "harness_label": self.harnesses[self.active_harness_id].label,
            "workspace": self.workspace,
            "source": source,
            "origin": origin,
            "prompt": prompt,
            "ack_text": ack_text,
            "raw_output": "",
            "summary": "",
            "summary_provider": "",
            "exit_code": None,
            "duration_sec": 0.0,
            "status": "running",
            "step_status": ack_text or "Processing your request…",
            "step_trail": [],
        }
        self.history.append(rec)
        if len(self.history) > 100:
            self.history = self.history[-100:]

        started_mono = time.monotonic()
        last_progress_mono = started_mono
        recent_tools: List[str] = []
        stuck_reason = ""
        hb_stop = asyncio.Event()

        async def _emit(ev: Dict[str, Any]):
            nonlocal last_progress_mono, stuck_reason
            et = ev.get("type")
            last_progress_mono = time.monotonic()
            if et == "turn_start":
                ev = {**ev, "client_req_id": client_req_id}
                if ack_text and "ack_text" not in ev:
                    ev["ack_text"] = ack_text
            if et == "chunk":
                txt_chunk = str(ev.get("text") or "")
                rec["raw_output"] += txt_chunk
                if txt_chunk.startswith("[tool] "):
                    sig = txt_chunk.strip()[:120]
                    recent_tools.append(sig)
                    if len(recent_tools) > 8:
                        recent_tools.pop(0)
                    # Loop guard: 6 identical consecutive tool calls without progress
                    if len(recent_tools) >= 6 and len(set(recent_tools[-6:])) == 1 and not stuck_reason:
                        stuck_reason = "That request got stuck in a repeating loop and was stopped. Tap Retry to try again."
                        asyncio.create_task(self.session.interrupt())
            elif et == "step_status":
                st_txt = str(ev.get("text") or "").strip()
                if st_txt:
                    prev_st = rec.get("step_status") or ""
                    if prev_st and prev_st != st_txt and prev_st != "Thinking…" and prev_st not in rec["step_trail"]:
                        rec["step_trail"].append(prev_st)
                    rec["step_status"] = st_txt
            elif et == "screenshot" and ev.get("png_b64"):
                rec["screenshot_b64"] = ev.get("png_b64")
                rec["active_window"] = ev.get("active_window", "")
            if self.on_turn_event:
                try:
                    ev_copy = dict(ev)
                    ev_copy.setdefault("origin", origin)
                    ev_copy.setdefault("source", source)
                    self.on_turn_event(ev_copy)
                except Exception:
                    pass
            await self._send(ev)

        async def _heartbeat_and_timeout_loop():
            nonlocal stuck_reason
            try:
                while not hb_stop.is_set():
                    await asyncio.sleep(12.0)
                    if hb_stop.is_set():
                        break
                    now_m = time.monotonic()
                    elapsed = now_m - started_mono
                    silent = now_m - last_progress_mono
                    # True stuck/runaway timeout: >180s total OR >115s with zero progress
                    if elapsed > 180.0 or silent > 115.0:
                        stuck_reason = "That request took too long without finishing and timed out. Tap Retry to try again."
                        await self.session.interrupt()
                        break
                    await self._send({
                        "type": "turn_heartbeat",
                        "turn_id": turn_id,
                        "client_req_id": client_req_id,
                        "elapsed_sec": round(elapsed, 1),
                    })
            except asyncio.CancelledError:
                pass
            except Exception:
                pass

        hb_task = asyncio.create_task(_heartbeat_and_timeout_loop())

        if self.on_activity:
            try:
                self.on_activity(prompt)
            except Exception:
                pass
        try:
            result = await self.session.run_prompt(prompt, turn_id, _emit)
        finally:
            hb_stop.set()
            hb_task.cancel()
            self._active_turn_id = ""
            if self.on_activity:
                try:
                    self.on_activity("")
                except Exception:
                    pass
        self.prompts_today += 1
        tok_total = int((getattr(self.session, "session_tokens", None) or {}).get("total", 0))
        self.est_cost_usd += 0.0005 if self.session.spec.extra.get("provider") != "ollama" else 0.0
        if self.on_usage_update:
            try:
                self.on_usage_update(self.prompts_today, self.est_cost_usd, tok_total)
            except Exception:
                pass
        rec["exit_code"] = result.get("exit_code", 0)
        rec["duration_sec"] = result.get("duration_sec", 0.0)
        rec["raw_output"] = result.get("raw_output", rec["raw_output"])

        if stuck_reason:
            rec["status"] = "error"
            rec["summary"] = stuck_reason
            self._last_completed_turn_id = turn_id
            err_payload = {"type": "turn_complete", "turn_id": turn_id, "client_req_id": client_req_id, "origin": origin, "record": rec}
            if self.on_turn_event:
                try:
                    self.on_turn_event(err_payload)
                except Exception:
                    pass
            await self._send(err_payload)
            return

        final_status = "cancelled" if result.get("cancelled") else ("ok" if rec["exit_code"] == 0 else "error")

        if final_status == "cancelled":
            # Keep cancelled prompt cleanly logged in history & conversation thread
            rec["summary"] = "Stopped."
            rec["status"] = "cancelled"
            self._last_completed_turn_id = turn_id
            cancel_payload = {"type": "turn_complete", "turn_id": turn_id, "client_req_id": client_req_id, "origin": origin, "record": rec}
            if self.on_turn_event:
                try:
                    self.on_turn_event(cancel_payload)
                except Exception:
                    pass
            await self._send(cancel_payload)
            return

        from voice_engine import clean_spoken_reply
        direct_reply = clean_spoken_reply(str(result.get("assistant_reply") or ""))
        raw_clean = (rec["raw_output"] or "").strip()
        if direct_reply and (final_status == "ok" or result.get("quota_exceeded")):
            # Clean conversational reply directly from the AI — zero raw tool JSON or "Finished cleanly." noise!
            rec["summary"] = direct_reply
            rec["summary_provider"] = "direct"
            if result.get("quota_exceeded"):
                rec["quota_exceeded"] = True
        elif (
            final_status == "ok"
            and raw_clean
            and len(raw_clean) <= 280
            and "[tool]" not in raw_clean
            and "[vision]" not in raw_clean
        ):
            # Fast-path: short, clean direct answer needs no extra summarization LLM round-trip
            rec["summary"] = clean_spoken_reply(raw_clean) or raw_clean
            rec["summary_provider"] = "direct"
        elif self.cfg.get("auto_summarize", True):
            sres = await asyncio.to_thread(
                self.voice.summarize_output,
                prompt,
                rec["raw_output"],
                int(rec["exit_code"] or 0),
                rec["harness_label"],
            )
            rec["summary"] = sres.get("summary", "") or clean_spoken_reply(raw_clean)[:600]
            rec["summary_provider"] = sres.get("provider", "fallback")
        elif raw_clean:
            rec["summary"] = clean_spoken_reply(raw_clean)[:600] or raw_clean[:600]

        # Flip status to final_status ONLY after summary is populated so get_state never returns status="ok" with empty summary!
        rec["status"] = final_status

        # Bundle pre-synthesized Neural TTS (Gemini HD or Edge Neural Voices) for voice / phone turns so text & speech arrive together.
        # For typed desktop keyboard prompts, skip blocking on TTS so text replies appear immediately!
        tts_audio_b64 = ""
        tts_mime = "audio/wav"
        should_presynth = (origin == "phone" or source == "voice")
        if should_presynth and rec["summary"] and self.voice.tts_available and self.cfg.get("auto_speak", True):
            try:
                tres = await asyncio.wait_for(
                    asyncio.to_thread(self.voice.synthesize_speech, rec["summary"]),
                    timeout=6.0,
                )
                if tres and tres.get("ok") and tres.get("audio_b64"):
                    tts_audio_b64 = str(tres["audio_b64"])
                    tts_mime = str(tres.get("mime_type") or "audio/mpeg")
            except Exception:
                pass

        self._last_completed_turn_id = turn_id
        payload: Dict[str, Any] = {
            "type": "turn_complete",
            "turn_id": turn_id,
            "client_req_id": client_req_id,
            "origin": origin,
            "record": rec,
        }
        if tts_audio_b64:
            payload["tts_audio_b64"] = tts_audio_b64
            payload["tts_mime"] = tts_mime
        if self.on_turn_event:
            try:
                self.on_turn_event(payload)
            except Exception:
                pass
        await self._send(payload)

    def trigger_reconnect(self, force_drop: bool = False) -> None:
        """Thread-safe: wake the reconnect loop immediately (e.g. on Mac wake or Wi-Fi return)."""
        loop = self._loop_ref
        if not loop or loop.is_closed():
            return

        def _kick():
            if self._reconnect_evt is not None:
                self._reconnect_evt.set()
            if force_drop and self._ws is not None and not self._ws.closed:
                asyncio.create_task(self._ws.close())

        try:
            loop.call_soon_threadsafe(_kick)
        except Exception:
            pass

    async def run_forever(self, print_banner: bool = True) -> None:
        if print_banner:
            avail = [s.label for s in self.harnesses.values() if s.available]
            print("\n" + "=" * 62)
            print("  VOICEHARNESS PC HOST — ZERO-KNOWLEDGE 2-WAY RELAY CONNECTION")
            print("=" * 62)
            print(f"  Your Device ID :  {self.device_id}")
            print(f"  Pairing PIN    :  {self.pin}")
            print(f"  PC Name        :  {self.device_name}")
            print(f"  Active Harness :  {self.harnesses[self.active_harness_id].label}")
            print(f"  Available      :  {', '.join(avail)}")
            print(f"  Workspace      :  {self.workspace}")
            print(f"  Relay          :  {self.relay_ws_url}")
            print("=" * 62)
            print("  Open VoiceHarness on your phone & enter the Device ID + PIN.\n")

        self._loop_ref = asyncio.get_running_loop()
        self._reconnect_evt = asyncio.Event()
        backoff = 1.0

        async def _wait_backoff(seconds: float) -> None:
            if seconds <= 0 or self._stop_evt.is_set():
                return
            self._reconnect_evt.clear()
            stop_task = asyncio.create_task(self._stop_evt.wait())
            kick_task = asyncio.create_task(self._reconnect_evt.wait())
            try:
                await asyncio.wait({stop_task, kick_task}, timeout=seconds, return_when=asyncio.FIRST_COMPLETED)
            finally:
                stop_task.cancel()
                kick_task.cancel()

        while not self._stop_evt.is_set() and not self._stopped_flag.is_set():
            sep = "&" if "?" in self.relay_ws_url else "?"
            ws_url = f"{self.relay_ws_url}{sep}id={self.device_id}"
            conn_started = time.monotonic()
            close_code = None
            keepalive_task: Optional[asyncio.Task] = None
            # Fresh TCPConnector + ClientSession on EVERY attempt so macOS/Windows never reuse
            # stale DNS entries or half-dead BSD socket pools after Wi-Fi drops or sleep/wake!
            ssl_ctx: Any = True
            try:
                import certifi  # type: ignore
                ssl_ctx = ssl.create_default_context(cafile=certifi.where())
            except Exception:
                ssl_ctx = True
            connector = TCPConnector(ssl=ssl_ctx, ttl_dns_cache=0, force_close=True, enable_cleanup_closed=True)
            timeout = ClientTimeout(total=None, sock_connect=8.0, sock_read=None)
            try:
                async with ClientSession(connector=connector, timeout=timeout) as sess:
                    ws = await asyncio.wait_for(
                        sess.ws_connect(
                            ws_url,
                            heartbeat=15.0,
                            receive_timeout=32.0,
                            max_msg_size=25 * 1024 * 1024,
                        ),
                        timeout=12.0,
                    )
                    async with ws:
                        self._ws = ws
                        self._ws_send_lock = asyncio.Lock()
                        last_rx_mono = time.monotonic()
                        reg_payload: Dict[str, Any] = {
                            "type": "register",
                            "device_id": self.device_id,
                            "device_name": self.device_name,
                            "pin_hash": hash_pin(self.device_id, self.pin),
                            "e2ee": self.e2ee_enabled,
                            "version": self.app_version,
                            "os": "macos" if sys.platform == "darwin" else ("windows" if os.name == "nt" else "linux"),
                            "state": {} if self.e2ee_enabled else self.state_payload(),
                        }
                        if self.host_secret:
                            reg_payload["host_secret_hash"] = hash_host_secret(self.device_id, self.host_secret)
                        await asyncio.wait_for(ws.send_str(json.dumps(reg_payload)), timeout=8.0)

                        # App-level 12s JSON ping -> instant Cloudflare edge pong; also sends 5-min presence heartbeat!
                        async def _keepalive_loop():
                            tick = 0
                            try:
                                while not self._stop_evt.is_set() and not ws.closed:
                                    await asyncio.sleep(12.0)
                                    if self._stop_evt.is_set() or ws.closed:
                                        break
                                    if time.monotonic() - last_rx_mono > 26.0:
                                        print("[HostAgent] Relay silent >26s — forcing fresh reconnect")
                                        await ws.close()
                                        break
                                    tick += 1
                                    async with self._ws_send_lock:
                                        if ws.closed:
                                            break
                                        await asyncio.wait_for(ws.send_str('{"type":"ping"}'), timeout=6.0)
                                        if tick % 25 == 0:
                                            await asyncio.wait_for(ws.send_str('{"type":"heartbeat"}'), timeout=6.0)
                            except asyncio.CancelledError:
                                pass
                            except Exception:
                                try:
                                    await ws.close()
                                except Exception:
                                    pass

                        keepalive_task = asyncio.create_task(_keepalive_loop())

                        async for msg in ws:
                            last_rx_mono = time.monotonic()
                            if self._stop_evt.is_set() or self._stopped_flag.is_set():
                                break
                            if msg.type != WSMsgType.TEXT:
                                continue
                            if msg.data == '{"type":"pong"}':
                                continue
                            try:
                                data = json.loads(msg.data)
                            except Exception:
                                continue
                            if data.get("type") == "pong":
                                continue
                            if data.get("type") == "registered":
                                self._online = True
                                backoff = 1.0
                                print(f"[HostAgent] Online on relay as {self.device_id} ({self.device_name})")
                                if self.on_status:
                                    try:
                                        self.on_status("online", f"Online · {'AES-256 E2EE' if self.e2ee_enabled else 'Connected'}")
                                    except Exception:
                                        pass
                                continue
                            await self._handle_message(data)
                        close_code = ws.close_code

                # Clean close handling: update status & reconnect fast (capped at 4s unless replaced by another instance)
                self._online = False
                if not self._stop_evt.is_set() and not self._stopped_flag.is_set():
                    lived = time.monotonic() - conn_started
                    if close_code == 4002:
                        wait_s = 12.0
                    elif lived >= 15.0:
                        backoff = 1.0
                        wait_s = 1.0
                    else:
                        backoff = min(4.0, max(1.0, backoff * 1.5))
                        wait_s = backoff
                    if self.on_status:
                        try:
                            self.on_status("offline", "Reconnecting…")
                        except Exception:
                            pass
                    await _wait_backoff(wait_s)
            except asyncio.CancelledError:
                break
            except Exception as e:
                self._online = False
                if not self._stop_evt.is_set() and not self._stopped_flag.is_set():
                    print(f"[HostAgent] Relay disconnected ({e}) — reconnecting in {backoff:.0f}s...")
                    if self.on_status:
                        try:
                            self.on_status("offline", f"Reconnecting in {backoff:.0f}s…")
                        except Exception:
                            pass
                    await _wait_backoff(backoff)
                    backoff = min(4.0, max(1.0, backoff * 1.5))
            finally:
                if keepalive_task is not None:
                    keepalive_task.cancel()
                self._ws = None
                self._online = False

    def stop(self) -> None:
        self._stopped_flag.set()
        loop = self._loop_ref
        if loop and not loop.is_closed():
            def _shutdown():
                self._stop_evt.set()
                if self._reconnect_evt is not None:
                    self._reconnect_evt.set()
                if self._ws is not None and not self._ws.closed:
                    asyncio.create_task(self._ws.close())
            try:
                loop.call_soon_threadsafe(_shutdown)
                return
            except Exception:
                pass
        try:
            self._stop_evt.set()
        except Exception:
            pass


def main() -> None:
    parser = argparse.ArgumentParser(description="VoiceHarness PC Host Agent (9-Digit Device ID & PIN)")
    parser.add_argument("--relay", default=os.environ.get("VOICEHARNESS_RELAY", "wss://mic.voiceharness.ai/ws/host"), help="Relay WebSocket URL")
    parser.add_argument("--workspace", default=None, help="Initial workspace folder")
    parser.add_argument("--harness", default=None, help="Initial harness id")
    parser.add_argument("--name", default=None, help="Friendly PC name shown on phone")
    parser.add_argument("--pin", default=None, help="Set a custom Pairing PIN")
    parser.add_argument("--rotate-pin", action="store_true", help="Generate a fresh 8-char PIN")
    args = parser.parse_args()

    load_dotenv_file(APP_DIR)
    cfg = load_config()
    ident = load_or_create_device_identity(rotate_pin=args.rotate_pin, custom_pin=args.pin, custom_name=args.name)
    agent = HostAgent(
        relay_ws_url=args.relay,
        device_id=ident["device_id"],
        pin=ident["pin"],
        device_name=ident["device_name"],
        cfg=cfg,
        workspace=args.workspace,
        harness=args.harness,
        host_secret=ident.get("host_secret", ""),
    )
    try:
        asyncio.run(agent.run_forever())
    except KeyboardInterrupt:
        agent.stop()


if __name__ == "__main__":
    main()
