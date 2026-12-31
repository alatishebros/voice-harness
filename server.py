"""
VoiceHarness — Harness-Agnostic Phone Voice & Text Remote Control Server.

Run locally:
    python server.py
Run with instant HTTPS tunnel for phone microphone access from anywhere:
    python server.py --tunnel
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import secrets
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from aiohttp import WSMsgType, web

import desktop_gui
from adapters import HarnessSession, HarnessSpec, discover_harnesses, load_dotenv_file, pick_best_harness
from tunnel import QuickTunnel, get_local_lan_ip
from voice_engine import VoiceEngine, extract_repo_vocabulary

def get_data_dir() -> Path:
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


APP_DIR = Path(__file__).resolve().parent
DATA_DIR = get_data_dir()
WEB_DIR = APP_DIR / "web"
TOKEN_FILE = DATA_DIR / ".voiceharness_token"
CONFIG_FILE = DATA_DIR / "config.json"
HISTORY_FILE = DATA_DIR / ".voiceharness_history.json"


def load_archives(path: Path = HISTORY_FILE) -> List[Dict[str, Any]]:
    if not path.is_file():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return [x for x in data if isinstance(x, dict)][:30]
    except Exception:
        pass
    return []


def save_archives(archives: List[Dict[str, Any]], path: Path = HISTORY_FILE) -> None:
    try:
        trimmed = []
        for sess in (archives or [])[:30]:
            turns = []
            for t in (sess.get("turns") or [])[-40:]:
                t_copy = dict(t)
                raw = str(t_copy.get("raw_output") or "")
                if len(raw) > 24000:
                    t_copy["raw_output"] = raw[:24000] + "\n...[truncated]"
                turns.append(t_copy)
            trimmed.append({
                "id": sess.get("id") or uuid.uuid4().hex[:10],
                "ts": int(sess.get("ts") or time.time()),
                "title": str(sess.get("title") or "Voice session")[:80],
                "turns": turns,
            })
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(trimmed, indent=2), encoding="utf-8")
        os.replace(tmp, path)
    except Exception:
        pass


def restrict_file_permissions(path: Path) -> None:
    """Lock down sensitive local secret files to the current OS user only."""
    try:
        if not path.exists():
            return
        if os.name != "nt":
            os.chmod(path, 0o600)
            return
        user = (os.environ.get("USERNAME") or "").strip()
        if not user:
            return
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        subprocess.run(
            ["icacls", str(path), "/inheritance:r", "/grant:r", f"{user}:F"],
            capture_output=True,
            timeout=3,
            creationflags=flags,
        )
    except Exception:
        pass


def save_config(cfg: Dict[str, Any], path: Path = CONFIG_FILE) -> None:
    try:
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    except Exception:
        pass


def load_config() -> Dict[str, Any]:
    defaults: Dict[str, Any] = {
        "host": "0.0.0.0",
        "port": 8787,
        "default_workspace": str(Path.home() / "Documents"),
        "default_harness": "gemini_agent",
        "tts_voice": "Kore",
        "auto_summarize": True,
        "auto_speak": True,
        "trust_localhost": True,
        "agent_name": "Mic",
        "user_name": "",
        "wake_words": "",
        "safe_mode": False,
        "quick_chips": [
            {"label": "Is my BTC ALGO still running?", "prompt": "Check if my BTC algo script is still running and summarize its status"},
            {"label": "Open Notepad and write this down", "prompt": "Open Notepad on my PC and get ready to write down my notes"},
            {"label": "Open YouTube on Edge and play Yeezus", "prompt": "Open YouTube in Microsoft Edge and play Yeezus"},
            {"label": "Open Claude Code and stop the running agents", "prompt": "Open Claude Code in my active workspace and stop the running agents"},
            {"label": "Take a screenshot of my PC screen", "prompt": "Take a screenshot of my PC screen and tell me what is open right now"},
        ],
        "custom_harnesses": {},
    }
    if CONFIG_FILE.is_file():
        try:
            user_cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
            if isinstance(user_cfg, dict):
                defaults.update(user_cfg)
        except Exception as e:
            print(f"[VoiceHarness] Warning: failed to parse config.json: {e}")
    dirty = False
    # Auto-migrate legacy default "Big Mic" -> "Mic"
    if str(defaults.get("agent_name") or "").strip().lower() == "big mic":
        defaults["agent_name"] = "Mic"
        dirty = True
    # Auto-migrate legacy quick_chips labels so phones never revert to old prompt templates
    legacy_chip_map = {
        "is my btc algo running?": (
            "Is my BTC ALGO still running?",
            "Check if my BTC algo script is still running and summarize its status",
        ),
        "open claude code": (
            "Open Claude Code and stop the running agents",
            "Open Claude Code in my active workspace and stop the running agents",
        ),
        "open claude code and stop the running process": (
            "Open Claude Code and stop the running agents",
            "Open Claude Code in my active workspace and stop the running agents",
        ),
        "see my pc screen": (
            "Take a screenshot of my PC screen",
            "Take a screenshot of my PC screen and tell me what is open right now",
        ),
    }
    chips = defaults.get("quick_chips")
    if isinstance(chips, list):
        migrated_chips = []
        for c in chips:
            if isinstance(c, dict):
                lbl = str(c.get("label") or "").strip()
                hit = legacy_chip_map.get(lbl.lower())
                if hit:
                    migrated_chips.append({"label": hit[0], "prompt": hit[1]})
                    dirty = True
                else:
                    migrated_chips.append(c)
            else:
                migrated_chips.append(c)
        defaults["quick_chips"] = migrated_chips
    if dirty:
        save_config(defaults)
    return defaults


def load_or_create_token(rotate: bool = False) -> str:
    if not rotate and TOKEN_FILE.is_file():
        tok = TOKEN_FILE.read_text(encoding="utf-8").strip()
        if len(tok) >= 24:
            return tok
    tok = secrets.token_urlsafe(32)
    TOKEN_FILE.write_text(tok + "\n", encoding="utf-8")
    restrict_file_permissions(TOKEN_FILE)
    return tok


class VoiceHarnessApp:
    def __init__(self, cfg: Dict[str, Any], token: str, workspace: Optional[str] = None, harness: Optional[str] = None):
        self.cfg = cfg
        self.token = token
        self.harnesses: Dict[str, HarnessSpec] = discover_harnesses(cfg.get("custom_harnesses"))
        self.workspace: str = workspace or str(cfg.get("default_workspace") or os.getcwd())
        if not os.path.isdir(self.workspace):
            self.workspace = os.getcwd()

        chosen = pick_best_harness(self.harnesses, harness or str(cfg.get("default_harness") or "auto"))
        self.active_harness_id: str = chosen
        agent_name = str(cfg.get("agent_name") or "Mic").strip() or "Mic"
        user_name = str(cfg.get("user_name") or "").strip()
        self.session: HarnessSession = HarnessSession(
            chosen,
            self.harnesses[chosen],
            self.workspace,
            agent_name=agent_name,
            user_name=user_name,
        )
        self.voice: VoiceEngine = VoiceEngine(
            tts_voice=str(cfg.get("tts_voice") or "Kore"),
            agent_name=agent_name,
            user_name=user_name,
        )

        self.clients: Set[web.WebSocketResponse] = set()
        self.history: List[Dict[str, Any]] = []
        self.history_file: Path = Path(cfg.get("history_file") or HISTORY_FILE)
        self.archives: List[Dict[str, Any]] = load_archives(self.history_file)
        self.active_task: Optional[asyncio.Task] = None
        self.public_url: Optional[str] = None
        self.lan_url: str = f"http://{get_local_lan_ip()}:{int(cfg.get('port', 8787))}"
        self.local_url: str = f"http://127.0.0.1:{int(cfg.get('port', 8787))}"

    def is_authed(self, request: web.Request) -> bool:
        if (
            self.cfg.get("trust_localhost", True)
            and self.is_local_request(request)
            and not request.headers.get("CF-Connecting-IP")
            and not request.headers.get("X-Forwarded-For")
            and not request.headers.get("Forwarded")
        ):
            return True
        q_tok = request.query.get("token", "").strip()
        h_tok = request.headers.get("X-VoiceHarness-Token", "").strip()
        auth_hdr = request.headers.get("Authorization", "").strip()
        b_tok = auth_hdr[7:].strip() if auth_hdr.lower().startswith("bearer ") else ""
        c_tok = request.cookies.get("vh_token", "").strip()
        for cand in (q_tok, h_tok, b_tok, c_tok):
            if cand and secrets.compare_digest(cand, self.token):
                return True
        return False

    def is_local_request(self, request: web.Request) -> bool:
        peer = (request.remote or "").strip()
        return peer in ("127.0.0.1", "::1", "localhost")

    def state_payload(self) -> Dict[str, Any]:
        return {
            "active_harness": self.active_harness_id,
            "workspace": self.workspace,
            "running": self.session.running,
            "awaiting_approval": self.session.awaiting_approval,
            "gemini_ready": self.voice.gemini_ready,
            "auto_summarize": bool(self.cfg.get("auto_summarize", True)),
            "auto_speak": bool(self.cfg.get("auto_speak", True)),
            "tts_voice": self.voice.tts_voice,
            "agent_name": str(self.cfg.get("agent_name") or "Mic").strip() or "Mic",
            "user_name": str(self.cfg.get("user_name") or "").strip(),
            "wake_words": str(self.cfg.get("wake_words") or "").strip(),
            "vocab_count": len(extract_repo_vocabulary(self.workspace, max_terms=200)),
            "public_url": self.public_url,
            "lan_url": self.lan_url,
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

    async def broadcast(self, event: Dict[str, Any]) -> None:
        if not self.clients:
            return
        payload = json.dumps(event)
        dead: List[web.WebSocketResponse] = []
        for ws in list(self.clients):
            try:
                await ws.send_str(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)

    def switch_harness_or_workspace(self, harness_id: Optional[str] = None, workspace: Optional[str] = None) -> Dict[str, Any]:
        if self.session.running:
            return {"ok": False, "error": "Cannot switch while a command is running. Interrupt it first."}
        # Refresh installed harness discovery
        self.harnesses = discover_harnesses(self.cfg.get("custom_harnesses"))
        if workspace is not None and workspace.strip():
            w = os.path.expanduser(workspace.strip())
            if not os.path.isdir(w):
                return {"ok": False, "error": f"Workspace folder does not exist: {w}"}
            self.workspace = os.path.abspath(w)
        if harness_id is not None and harness_id.strip():
            hid = harness_id.strip()
            if hid not in self.harnesses:
                return {"ok": False, "error": f"Unknown harness: {hid}"}
            self.active_harness_id = hid
        self.session = HarnessSession(
            self.active_harness_id,
            self.harnesses[self.active_harness_id],
            self.workspace,
            agent_name=str(self.cfg.get("agent_name") or "Mic").strip() or "Mic",
            user_name=str(self.cfg.get("user_name") or "").strip(),
        )
        return {"ok": True, "state": self.state_payload()}

    async def start_prompt(self, prompt: str, source: str = "text") -> Dict[str, Any]:
        clean = (prompt or "").strip()
        if not clean:
            return {"ok": False, "error": "Empty prompt"}
        if self.session.running:
            return {"ok": False, "error": "Harness is currently busy. Tap Stop or wait for completion."}

        turn_id = uuid.uuid4().hex[:10]
        record: Dict[str, Any] = {
            "turn_id": turn_id,
            "ts": int(time.time()),
            "harness": self.active_harness_id,
            "harness_label": self.harnesses[self.active_harness_id].label,
            "workspace": self.workspace,
            "source": source,
            "prompt": clean,
            "raw_output": "",
            "summary": "",
            "summary_provider": "",
            "exit_code": None,
            "duration_sec": 0.0,
            "status": "running",
        }
        self.history.append(record)
        if len(self.history) > 100:
            self.history = self.history[-100:]

        async def _run():
            async def _emit(ev: Dict[str, Any]):
                if ev.get("type") == "chunk":
                    record["raw_output"] += ev.get("text", "")
                await self.broadcast(ev)

            result = await self.session.run_prompt(clean, turn_id, _emit)
            record["exit_code"] = result.get("exit_code", 0)
            record["duration_sec"] = result.get("duration_sec", 0.0)
            record["raw_output"] = result.get("raw_output", record["raw_output"])
            record["status"] = "cancelled" if result.get("cancelled") else ("ok" if record["exit_code"] == 0 else "error")

            if self.cfg.get("auto_summarize", True):
                sum_res = await asyncio.to_thread(
                    self.voice.summarize_output,
                    clean,
                    record["raw_output"],
                    int(record["exit_code"] or 0),
                    record["harness_label"],
                )
                record["summary"] = sum_res.get("summary", "")
                record["summary_provider"] = sum_res.get("provider", "fallback")

            await self.broadcast({
                "type": "turn_complete",
                "turn_id": turn_id,
                "record": record,
            })

        self.active_task = asyncio.create_task(_run())
        return {"ok": True, "turn_id": turn_id}

    # --- HTTP Handlers ---

    async def handle_index(self, request: web.Request) -> web.StreamResponse:
        q_tok = request.query.get("token", "").strip()
        if q_tok and secrets.compare_digest(q_tok, self.token):
            resp = web.HTTPFound("/")
            resp.set_cookie(
                "vh_token",
                self.token,
                path="/",
                httponly=True,
                samesite="Lax",
                max_age=60 * 60 * 24 * 30,
            )
            return resp
        return web.FileResponse(WEB_DIR / "index.html")

    async def handle_pair(self, request: web.Request) -> web.Response:
        if not self.is_local_request(request) and not self.is_authed(request):
            return web.json_response({"error": "Pairing page is local-only or requires token"}, status=403)
        base_url = self.public_url or self.lan_url
        pair_link = f"{base_url}/?token={self.token}"
        local_link = f"{self.local_url}/?token={self.token}"
        html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Pair Phone — Voice Harness</title>
<link rel="preconnect" href="https://fonts.googleapis.com"/>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600&display=swap" rel="stylesheet"/>
<style>
*{{box-sizing:border-box}}
body{{margin:0;min-height:100vh;padding:24px;display:flex;align-items:center;justify-content:center;background:#000000;color:#ffffff;font-family:"Inter",system-ui,-apple-system,sans-serif;-webkit-font-smoothing:antialiased}}
.card{{max-width:440px;width:100%;background:#0a0a0a;border:1px solid rgba(255,255,255,.12);border-radius:24px;padding:30px 26px;text-align:center;box-shadow:0 28px 80px rgba(0,0,0,.9)}}
.logo{{width:48px;height:48px;border-radius:50%;margin:0 auto 14px;display:flex;align-items:center;justify-content:center;background:#111;border:1px solid rgba(52,211,153,.4);color:#34d399;box-shadow:0 0 28px rgba(52,211,153,.22)}}
.logo svg{{width:22px;height:22px}}
h1{{margin:0 0 8px;font-size:22px;font-weight:600;letter-spacing:-.025em}}
p{{color:#71717a;font-size:13.5px;line-height:1.55;margin:10px 0 0}}
.badge{{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border-radius:999px;font-size:11.5px;font-weight:600;margin-top:4px;border:1px solid {"rgba(52,211,153,.32);background:rgba(52,211,153,.1);color:#34d399" if self.public_url else "rgba(255,255,255,.14);background:rgba(255,255,255,.05);color:#a1a1aa"}}}
.qr-wrap{{background:#ffffff;padding:16px;border-radius:18px;display:inline-block;margin:20px 0 16px}}
.qr-wrap img{{display:block;border-radius:6px}}
.link-row{{display:flex;gap:8px;align-items:center;background:#121214;border:1px solid rgba(255,255,255,.1);border-radius:999px;padding:6px 6px 6px 14px}}
.link-text{{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#a1a1aa;font-family:"JetBrains Mono",monospace;font-size:12px;text-decoration:none;text-align:left}}
.copy-btn{{border:none;border-radius:999px;padding:7px 14px;background:#ffffff;color:#000000;font-size:12px;font-weight:600;cursor:pointer;flex-shrink:0}}
.copy-btn:hover{{opacity:.88}}
.foot{{margin-top:16px;font-size:12.5px;color:#71717a}}
.foot a{{color:#ffffff;font-weight:500;text-decoration:none}}
.foot a:hover{{text-decoration:underline}}
</style></head><body><div class="card">
<div class="logo"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg></div>
<h1>Pair with Voice Harness</h1>
<div class="badge">{"HTTPS Public Tunnel Active · Mic Ready" if self.public_url else "LAN Mode · Use --tunnel for Phone Mic"}</div>
<p>Scan this QR code with your phone camera to connect instantly — no passwords required.</p>
<div class="qr-wrap"><img alt="Pairing QR" width="220" height="220" src="https://api.qrserver.com/v1/create-qr-code/?size=220x220&data={pair_link}"/></div>
<div class="link-row">
  <a class="link-text" id="pair-url" href="{pair_link}">{pair_link}</a>
  <button class="copy-btn" onclick="navigator.clipboard.writeText(document.getElementById('pair-url').href);this.textContent='Copied';setTimeout(()=>this.textContent='Copy',1500)">Copy</button>
</div>
<div class="foot">Testing on this PC? <a href="{local_link}">Open local app →</a></div>
</div></body></html>"""
        return web.Response(text=html, content_type="text/html")

    async def handle_api_state(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        if not self.session.running:
            load_dotenv_file(APP_DIR, override=True)
            self.harnesses = discover_harnesses(self.cfg.get("custom_harnesses"))
            if not self.voice.gemini_ready and (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY")):
                self.voice = VoiceEngine(tts_voice=str(self.cfg.get("tts_voice") or "Kore"))
        return web.json_response(self.state_payload())

    async def handle_api_rescan(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        if self.session.running:
            return web.json_response({"ok": False, "error": "Cannot rescan while running."}, status=400)
        load_dotenv_file(APP_DIR, override=True)
        self.harnesses = discover_harnesses(self.cfg.get("custom_harnesses"))
        self.voice = VoiceEngine(tts_voice=str(self.cfg.get("tts_voice") or "Kore"))
        best = pick_best_harness(self.harnesses, "auto")
        if best != self.active_harness_id:
            self.active_harness_id = best
            self.session = HarnessSession(best, self.harnesses[best], self.workspace)
        st = self.state_payload()
        await self.broadcast({"type": "state_update", "state": st})
        return web.json_response({"ok": True, "state": st})

    async def handle_api_select(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        body = await request.json()
        res = self.switch_harness_or_workspace(
            harness_id=body.get("harness"),
            workspace=body.get("workspace"),
        )
        if res.get("ok"):
            await self.broadcast({"type": "state_update", "state": res["state"]})
            return web.json_response(res)
        return web.json_response(res, status=400)

    async def handle_api_prompt(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        body = await request.json()
        res = await self.start_prompt(body.get("prompt", ""), source=str(body.get("source") or "text"))
        return web.json_response(res, status=200 if res.get("ok") else 400)

    async def handle_api_action(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        body = await request.json()
        action = str(body.get("action") or "").strip().lower()
        if action == "approve":
            ok = await self.session.send_stdin("y\n")
            await self.broadcast({"type": "action_ack", "action": "approve", "ok": ok})
            return web.json_response({"ok": ok})
        if action == "deny":
            ok = await self.session.send_stdin("n\n")
            await self.broadcast({"type": "action_ack", "action": "deny", "ok": ok})
            return web.json_response({"ok": ok})
        if action == "stdin":
            text = str(body.get("text") or "")
            ok = await self.session.send_stdin(text + ("\n" if not text.endswith("\n") else ""))
            return web.json_response({"ok": ok})
        if action == "interrupt":
            ok = await self.session.interrupt()
            await self.broadcast({"type": "action_ack", "action": "interrupt", "ok": ok})
            return web.json_response({"ok": ok})
        if action == "new_session":
            if self.session.running:
                return web.json_response({"ok": False, "error": "Cannot start new session while Voice is running."}, status=400)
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
            await self.broadcast({"type": "state_update", "state": self.state_payload()})
            return web.json_response({"ok": True, "state": self.state_payload()})
        if action == "delete_archive":
            aid = str(body.get("archive_id") or "").strip()
            self.archives = [a for a in self.archives if a.get("id") != aid]
            save_archives(self.archives, self.history_file)
            await self.broadcast({"type": "state_update", "state": self.state_payload()})
            return web.json_response({"ok": True})
        if action == "clear_archives":
            self.archives.clear()
            save_archives(self.archives, self.history_file)
            await self.broadcast({"type": "state_update", "state": self.state_payload()})
            return web.json_response({"ok": True})
        if action == "clear":
            self.history.clear()
            self.session.external_session_id = None
            await self.broadcast({"type": "state_update", "state": self.state_payload()})
            return web.json_response({"ok": True})
        return web.json_response({"ok": False, "error": f"Unknown action: {action}"}, status=400)

    async def handle_api_transcribe(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        audio_bytes = await request.read()
        mime = request.headers.get("Content-Type", "audio/webm").split(";")[0].strip()
        if not audio_bytes:
            return web.json_response({"ok": False, "error": "Empty audio payload"}, status=400)
        res = await asyncio.to_thread(self.voice.transcribe_audio, audio_bytes, mime, self.workspace)
        return web.json_response(res, status=200 if res.get("ok") else 422)

    async def handle_api_tts(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        body = await request.json()
        text = str(body.get("text") or "").strip()
        voice = body.get("voice")
        gender = body.get("gender")
        tone = body.get("tone")
        res = await asyncio.to_thread(self.voice.synthesize_speech, text, voice, gender, tone)
        return web.json_response(res)

    async def handle_api_voice_bank(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        body = await request.json()
        res = await asyncio.to_thread(
            self.voice.get_voice_bank,
            DATA_DIR / "voice_cache",
            body.get("gender"),
            body.get("tone"),
        )
        return web.json_response(res)

    async def handle_api_git_diff(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)

        def _git():
            try:
                st = subprocess.run(
                    ["git", "status", "-sb"],
                    cwd=self.workspace,
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                df = subprocess.run(
                    ["git", "diff", "--stat"],
                    cwd=self.workspace,
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                if st.returncode != 0:
                    return {"ok": False, "text": "Not a git repository."}
                out = (st.stdout or "").strip()
                if df.stdout and df.stdout.strip():
                    out += "\n\n" + df.stdout.strip()
                return {"ok": True, "text": out or "Working tree clean."}
            except Exception as e:
                return {"ok": False, "text": str(e)}

        return web.json_response(await asyncio.to_thread(_git))

    async def handle_api_screenshot(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        snap = await asyncio.to_thread(desktop_gui.take_screenshot, 1120)
        return web.json_response(snap)

    async def handle_api_refine(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"ok": False, "text": ""}, status=400)
        raw_txt = str(body.get("text") or "").strip()
        res = await asyncio.to_thread(self.voice.refine_transcript, raw_txt, self.workspace, DATA_DIR)
        return web.json_response(res)

    async def handle_api_profile(self, request: web.Request) -> web.Response:
        if not self.is_authed(request):
            return web.json_response({"error": "unauthorized"}, status=401)
        try:
            body = await request.json()
        except Exception:
            return web.json_response({"ok": False, "error": "Invalid JSON"}, status=400)
        if "agent_name" in body:
            self.cfg["agent_name"] = (str(body.get("agent_name") or "").strip()[:40]) or "Mic"
        if "user_name" in body:
            self.cfg["user_name"] = str(body.get("user_name") or "").strip()[:40]
        if "wake_words" in body:
            self.cfg["wake_words"] = str(body.get("wake_words") or "").strip()[:240]
        save_config(self.cfg)
        self.session.agent_name = self.cfg["agent_name"]
        self.session.user_name = self.cfg["user_name"]
        self.voice.agent_name = self.cfg["agent_name"]
        self.voice.user_name = self.cfg["user_name"]
        await self.broadcast({"type": "state_update", "state": self.state_payload()})
        return web.json_response({"ok": True, "state": self.state_payload()})

    async def handle_ws(self, request: web.Request) -> web.StreamResponse:
        if not self.is_authed(request):
            return web.Response(status=401, text="unauthorized")
        ws = web.WebSocketResponse(heartbeat=25.0)
        await ws.prepare(request)
        self.clients.add(ws)
        try:
            await ws.send_str(json.dumps({"type": "state_update", "state": self.state_payload()}))
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                try:
                    data = json.loads(msg.data)
                except Exception:
                    continue
                kind = data.get("type")
                if kind == "prompt":
                    res = await self.start_prompt(data.get("prompt", ""), source=str(data.get("source") or "text"))
                    if not res.get("ok"):
                        await ws.send_str(json.dumps({"type": "error", "error": res.get("error")}))
                elif kind == "approve":
                    await self.session.send_stdin("y\n")
                elif kind == "deny":
                    await self.session.send_stdin("n\n")
                elif kind == "interrupt":
                    await self.session.interrupt()
        finally:
            self.clients.discard(ws)
        return ws

    async def handle_api_list_dirs(self, request: web.Request) -> web.Response:
        if not self._is_authed(request):
            return web.json_response({"error": "Unauthorized"}, status=401)
        try:
            body = await request.json()
        except Exception:
            body = {}
        req_path = str(body.get("path") or "").strip()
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
            return web.json_response({"ok": False, "error": f"Permission denied: {base}", "path": base, "parent": parent, "dirs": [], "roots": [], "recent": []})
        dirs.sort(key=lambda x: x["name"].lower())
        home = Path.home()
        roots = []
        for lbl, p in [("Home", home), ("Desktop", home / "Desktop"), ("Documents", home / "Documents"), ("Downloads", home / "Downloads")]:
            if p.is_dir():
                roots.append({"label": lbl, "path": str(p)})
        if sys.platform == "win32":
            for drv in ("C:\\", "D:\\", "E:\\"):
                if os.path.isdir(drv):
                    roots.append({"label": drv.rstrip("\\"), "path": drv})
        recents = [str(p) for p in (self.cfg.get("recent_workspaces") or []) if isinstance(p, str) and os.path.isdir(p)][:6]
        return web.json_response({"ok": True, "path": base, "parent": parent, "dirs": dirs[:120], "roots": roots, "recent": recents, "workspace": self.workspace})

    def build_web_app(self) -> web.Application:
        app = web.Application(client_max_size=25 * 1024 * 1024)
        app.router.add_get("/", self.handle_index)
        app.router.add_get("/pair", self.handle_pair)
        app.router.add_get("/api/mode", lambda r: web.json_response({"mode": "direct", "ok": True}))
        app.router.add_get("/ws", self.handle_ws)
        app.router.add_get("/api/state", self.handle_api_state)
        app.router.add_post("/api/rescan", self.handle_api_rescan)
        app.router.add_post("/api/select", self.handle_api_select)
        app.router.add_post("/api/list-dirs", self.handle_api_list_dirs)
        app.router.add_post("/api/prompt", self.handle_api_prompt)
        app.router.add_post("/api/action", self.handle_api_action)
        app.router.add_post("/api/transcribe", self.handle_api_transcribe)
        app.router.add_post("/api/refine", self.handle_api_refine)
        app.router.add_post("/api/profile", self.handle_api_profile)
        app.router.add_post("/api/tts", self.handle_api_tts)
        app.router.add_post("/api/voice-bank", self.handle_api_voice_bank)
        app.router.add_get("/api/git-diff", self.handle_api_git_diff)
        app.router.add_get("/api/screenshot", self.handle_api_screenshot)
        app.router.add_static("/static", WEB_DIR)
        app.router.add_get("/manifest.json", lambda r: web.FileResponse(WEB_DIR / "manifest.json"))
        app.router.add_get("/icon-180.png", lambda r: web.FileResponse(WEB_DIR / "icon-180.png"))
        app.router.add_get("/apple-touch-icon.png", lambda r: web.FileResponse(WEB_DIR / "icon-180.png"))
        app.router.add_get("/icon-192.png", lambda r: web.FileResponse(WEB_DIR / "icon-192.png"))
        app.router.add_get("/icon-512.png", lambda r: web.FileResponse(WEB_DIR / "icon-512.png"))
        app.router.add_get("/sw.js", lambda r: web.FileResponse(WEB_DIR / "sw.js"))
        return app


async def run_server(args: argparse.Namespace) -> None:
    load_dotenv_file(APP_DIR)
    cfg = load_config()
    if args.port:
        cfg["port"] = args.port
    if args.host:
        cfg["host"] = args.host

    token = load_or_create_token(rotate=args.rotate_token)
    vh = VoiceHarnessApp(cfg, token, workspace=args.workspace, harness=args.harness)
    app = vh.build_web_app()

    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, str(cfg["host"]), int(cfg["port"]))
    await site.start()

    tunnel: Optional[QuickTunnel] = None
    if args.tunnel:
        print("[VoiceHarness] Starting Cloudflare HTTPS Quick Tunnel for mobile mic access...")
        tunnel = QuickTunnel(int(cfg["port"]))
        pub = await tunnel.start(timeout_sec=20.0)
        if pub:
            vh.public_url = pub
        else:
            print("[VoiceHarness] Warning: cloudflared tunnel did not return a URL within 20s; falling back to LAN.")

    avail = [s.label for s in vh.harnesses.values() if s.available]
    print("\n" + "=" * 70)
    print("  VOICEHARNESS READY")
    print("=" * 70)
    print(f"  Active Harness : {vh.harnesses[vh.active_harness_id].label} ({vh.active_harness_id})")
    print(f"  Available      : {', '.join(avail)}")
    print(f"  Workspace      : {vh.workspace}")
    print(f"  Gemini Voice   : {'ENABLED (Transcribe 1 + Gemini 4 + 3.8 TTS)' if vh.voice.gemini_ready else 'Browser Web Speech fallback (set GEMINI_API_KEY to upgrade)'}")
    print(f"  Local Pair URL : {vh.local_url}/pair")
    print(f"  LAN Pair URL   : {vh.lan_url}/?token={vh.token}")
    if vh.public_url:
        print(f"  PHONE HTTPS URL: {vh.public_url}/?token={vh.token}")
    print("=" * 70 + "\n")

    try:
        while True:
            await asyncio.sleep(3600)
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        if tunnel:
            await tunnel.stop()
        await runner.cleanup()


def main() -> None:
    parser = argparse.ArgumentParser(description="VoiceHarness — Universal Voice/Text Remote Control for Local AI Harnesses")
    parser.add_argument("--host", default=None, help="Bind host (default 0.0.0.0)")
    parser.add_argument("--port", type=int, default=None, help="Bind port (default 8787)")
    parser.add_argument("--workspace", default=None, help="Initial workspace folder")
    parser.add_argument("--harness", default=None, help="Initial harness id (default: gemini_agent)")
    parser.add_argument("--tunnel", action="store_true", help="Launch Cloudflare HTTPS quick tunnel for phone mic access from anywhere")
    parser.add_argument("--rotate-token", action="store_true", help="Generate a fresh pairing token")
    args = parser.parse_args()
    asyncio.run(run_server(args))


if __name__ == "__main__":
    main()
