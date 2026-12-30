"""
VoiceHarness Relay — Zero-Knowledge 2-Way Blind Rendezvous Server.

Deploy ONCE to any public HTTPS host (Fly.io, Render, Railway, VPS) — or run
locally for testing:
    python relay.py --port 8788

How it works:
  1. PC Host Agent connects outbound to `wss://<relay>/ws/host` and registers
     its permanent 9-digit Device ID (e.g. `482-917-304`) + salted PIN hash.
  2. Phone App opens `https://<relay>/` (single universal PWA for all users),
     enters the PC's Device ID + PIN (or taps a saved PC), and connects over
     `wss://<relay>/ws/client`.
  3. Relay authenticates the PIN (with brute-force rate limiting) and bridges
     2-way JSON frames between Phone <-> PC Host with zero router port-forwarding
     and zero code stored on the relay.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import hmac
import json
import os
import re
import time
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

from aiohttp import WSMsgType, web

APP_DIR = Path(__file__).resolve().parent
WEB_DIR = APP_DIR / "web"
DEVICE_ID_RE = re.compile(r"^\d{3}-\d{3}-\d{3}$")


def normalize_device_id(raw: str) -> str:
    digits = re.sub(r"\D", "", str(raw or ""))
    if len(digits) != 9:
        return ""
    return f"{digits[0:3]}-{digits[3:6]}-{digits[6:9]}"


def hash_pin(device_id: str, pin: str) -> str:
    return hashlib.sha256(f"vh-pin-v1:{device_id}:{pin.strip()}".encode("utf-8")).hexdigest()


def hash_host_secret(device_id: str, host_secret: str) -> str:
    return hashlib.sha256(f"vh-host-v1:{device_id}:{host_secret.strip()}".encode("utf-8")).hexdigest()


@dataclass
class HostConnection:
    device_id: str
    device_name: str
    pin_hash: str
    ws: web.WebSocketResponse
    host_secret_hash: str = ""
    e2ee: bool = False
    connected_at: float = field(default_factory=time.time)
    last_state: Dict[str, Any] = field(default_factory=dict)
    clients: Set[web.WebSocketResponse] = field(default_factory=set)


class RelayServer:
    def __init__(self, max_failed_per_min: int = 8, max_device_failed_per_5min: int = 12):
        self.hosts: Dict[str, HostConnection] = {}
        self.host_secrets: Dict[str, str] = {}
        self.client_to_device: Dict[web.WebSocketResponse, str] = {}
        self.failed_attempts: Dict[str, List[float]] = defaultdict(list)
        self.device_failed_attempts: Dict[str, List[float]] = defaultdict(list)
        self.max_failed_per_min = max_failed_per_min
        self.max_device_failed_per_5min = max_device_failed_per_5min

    def _is_rate_limited(self, ip: str, device_id: str = "") -> bool:
        now = time.time()
        window = [t for t in self.failed_attempts[ip] if now - t < 60.0]
        self.failed_attempts[ip] = window
        if len(window) >= self.max_failed_per_min:
            return True
        if device_id:
            dwin = [t for t in self.device_failed_attempts[device_id] if now - t < 300.0]
            self.device_failed_attempts[device_id] = dwin
            if len(dwin) >= self.max_device_failed_per_5min:
                return True
        return False

    def _record_failure(self, ip: str, device_id: str = "") -> None:
        now = time.time()
        self.failed_attempts[ip].append(now)
        if device_id:
            self.device_failed_attempts[device_id].append(now)

    async def handle_health(self, request: web.Request) -> web.Response:
        return web.json_response({
            "mode": "relay",
            "ok": True,
            "online_hosts": len(self.hosts),
            "connected_phones": len(self.client_to_device),
        })

    async def handle_device_presence(self, request: web.Request) -> web.Response:
        did = normalize_device_id(request.match_info.get("device_id", ""))
        if not did:
            return web.json_response({"online": False, "error": "Invalid Device ID"}, status=400)
        host = self.hosts.get(did)
        if not host or host.ws.closed:
            return web.json_response({"device_id": did, "online": False})
        # OpSec: do not leak device_name before PIN authentication
        return web.json_response({
            "device_id": did,
            "online": True,
        })

    async def handle_ws_host(self, request: web.Request) -> web.StreamResponse:
        ws = web.WebSocketResponse(heartbeat=25.0, max_msg_size=25 * 1024 * 1024)
        await ws.prepare(request)

        did = ""
        host_conn: Optional[HostConnection] = None

        try:
            # First frame MUST be `register`
            first = await asyncio.wait_for(ws.receive(), timeout=15.0)
            if first.type != WSMsgType.TEXT:
                await ws.close(code=4000, message=b"register required")
                return ws
            reg = json.loads(first.data)
            if reg.get("type") != "register":
                await ws.close(code=4001, message=b"expected register")
                return ws

            did = normalize_device_id(reg.get("device_id", ""))
            pin_hash = str(reg.get("pin_hash") or "").strip()
            host_secret_hash = str(reg.get("host_secret_hash") or "").strip()
            device_name = str(reg.get("device_name") or "My PC").strip()[:64]
            if not did or len(pin_hash) < 32:
                await ws.send_str(json.dumps({"type": "error", "error": "Invalid device_id or pin_hash"}))
                await ws.close()
                return ws

            # OpSec: bind host_secret_hash to Device ID so imposters cannot hijack it
            bound_secret = self.host_secrets.get(did, "")
            if bound_secret:
                if not host_secret_hash or not hmac.compare_digest(bound_secret, host_secret_hash):
                    await ws.send_str(json.dumps({"type": "error", "error": "Host secret mismatch — Device ID owned by another PC"}))
                    await ws.close(code=4006, message=b"host secret mismatch")
                    return ws
            elif len(host_secret_hash) == 64:
                self.host_secrets[did] = host_secret_hash

            # Replace any stale socket for same Device ID; kick old phones if PIN rotated
            prev = self.hosts.get(did)
            existing_clients: Set[web.WebSocketResponse] = set()
            if prev and prev.ws is not ws:
                pin_changed = not hmac.compare_digest(prev.pin_hash, pin_hash)
                if pin_changed:
                    for cws in list(prev.clients):
                        try:
                            await cws.send_str(json.dumps({"type": "auth_failed", "error": "PC Pairing PIN was rotated. Re-enter new PIN."}))
                            await cws.close(code=4005, message=b"pin rotated")
                        except Exception:
                            pass
                        self.client_to_device.pop(cws, None)
                else:
                    existing_clients = set(prev.clients)
                try:
                    await prev.ws.close(code=4002, message=b"replaced by newer connection")
                except Exception:
                    pass

            host_conn = HostConnection(
                device_id=did,
                device_name=device_name,
                pin_hash=pin_hash,
                ws=ws,
                host_secret_hash=host_secret_hash,
                e2ee=bool(reg.get("e2ee", False)),
                last_state={} if reg.get("e2ee") else (reg.get("state") or {}),
                clients=existing_clients,
            )
            self.hosts[did] = host_conn
            await ws.send_str(json.dumps({"type": "registered", "device_id": did, "e2ee": host_conn.e2ee}))

            # Notify any waiting reconnected clients that host is back online
            for cws in list(host_conn.clients):
                try:
                    await cws.send_str(json.dumps({
                        "type": "host_online",
                        "device_id": did,
                        "device_name": device_name,
                        "e2ee": host_conn.e2ee,
                        "state": host_conn.last_state,
                    }))
                    if host_conn.e2ee:
                        await ws.send_str(json.dumps({"type": "get_state", "_client_id": getattr(cws, "_vh_cid", None)}))
                except Exception:
                    host_conn.clients.discard(cws)

            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                try:
                    data = json.loads(msg.data)
                except Exception:
                    continue
                mtype = data.get("type")
                if mtype == "ping":
                    await ws.send_str(json.dumps({"type": "pong"}))
                    continue
                if mtype == "kick_clients":
                    for cws in list(host_conn.clients):
                        try:
                            await cws.send_str(json.dumps({"type": "auth_failed", "error": "Disconnected by PC Host."}))
                            await cws.close(code=4005, message=b"kicked by host")
                        except Exception:
                            pass
                        self.client_to_device.pop(cws, None)
                    host_conn.clients.clear()
                    continue
                if mtype == "state_update" and isinstance(data.get("state"), dict):
                    host_conn.last_state = data["state"]

                # If message targets a specific phone client_id, route only to it; else broadcast to paired phones
                target_cid = data.get("_client_id")
                dead: List[web.WebSocketResponse] = []
                for cws in list(host_conn.clients):
                    if target_cid and getattr(cws, "_vh_cid", None) != target_cid:
                        continue
                    try:
                        await cws.send_str(msg.data)
                    except Exception:
                        dead.append(cws)
                for d in dead:
                    host_conn.clients.discard(d)
                    self.client_to_device.pop(d, None)

        except (asyncio.TimeoutError, Exception):
            pass
        finally:
            if did and self.hosts.get(did) is host_conn:
                self.hosts.pop(did, None)
                if host_conn:
                    for cws in list(host_conn.clients):
                        try:
                            await cws.send_str(json.dumps({"type": "host_offline", "device_id": did}))
                        except Exception:
                            pass
                        self.client_to_device.pop(cws, None)
        return ws

    async def handle_ws_client(self, request: web.Request) -> web.StreamResponse:
        ws = web.WebSocketResponse(heartbeat=25.0, max_msg_size=25 * 1024 * 1024)
        await ws.prepare(request)
        fwd = (request.headers.get("Fly-Client-IP") or request.headers.get("X-Forwarded-For") or "").split(",")[0].strip()
        peer_ip = fwd or (request.remote or "unknown").strip()
        cid = f"c_{id(ws)}"
        setattr(ws, "_vh_cid", cid)

        did = ""
        try:
            # First frame MUST be `connect` with device_id + pin
            first = await asyncio.wait_for(ws.receive(), timeout=20.0)
            if first.type != WSMsgType.TEXT:
                await ws.close()
                return ws
            req = json.loads(first.data)
            if req.get("type") != "connect":
                await ws.send_str(json.dumps({"type": "auth_failed", "error": "Expected connect message"}))
                await ws.close()
                return ws

            did = normalize_device_id(req.get("device_id", ""))
            if self._is_rate_limited(peer_ip, did):
                await ws.send_str(json.dumps({"type": "auth_failed", "error": "Too many failed PIN attempts. Wait before retrying."}))
                await ws.close()
                return ws

            pin = str(req.get("pin") or "").strip()
            provided_hash = str(req.get("pin_hash") or "").strip()
            host = self.hosts.get(did)
            if not did or not host or host.ws.closed:
                await ws.send_str(json.dumps({"type": "auth_failed", "error": f"PC {did or '(invalid)'} is offline."}))
                await ws.close()
                return ws

            expected = host.pin_hash
            provided = provided_hash if len(provided_hash) == 64 else hash_pin(did, pin)
            if not hmac.compare_digest(expected, provided):
                self._record_failure(peer_ip, did)
                await ws.send_str(json.dumps({"type": "auth_failed", "error": "Incorrect Pairing PIN."}))
                await ws.close()
                return ws

            client_label = str(req.get("client_label") or "Phone").strip()[:48] or "Phone"
            setattr(ws, "_vh_label", client_label)
            host.clients.add(ws)
            self.client_to_device[ws] = did
            await ws.send_str(json.dumps({
                "type": "connected",
                "device_id": did,
                "device_name": host.device_name,
                "e2ee": host.e2ee,
                "state": host.last_state,
            }))
            # Notify host of connected device + ask for fresh state snapshot
            try:
                await host.ws.send_str(json.dumps({
                    "type": "client_connected",
                    "client_id": cid,
                    "client_label": client_label,
                    "connected_count": len(host.clients),
                }))
                await host.ws.send_str(json.dumps({"type": "get_state", "_client_id": cid}))
            except Exception:
                pass

            # Forward all phone commands -> PC Host
            async for msg in ws:
                if msg.type != WSMsgType.TEXT:
                    continue
                cur_host = self.hosts.get(did)
                if not cur_host or cur_host.ws.closed:
                    await ws.send_str(json.dumps({"type": "host_offline", "device_id": did}))
                    continue
                try:
                    data = json.loads(msg.data)
                except Exception:
                    continue
                data["_client_id"] = cid
                await cur_host.ws.send_str(json.dumps(data))

        except (asyncio.TimeoutError, Exception):
            pass
        finally:
            self.client_to_device.pop(ws, None)
            if did and did in self.hosts:
                self.hosts[did].clients.discard(ws)
                try:
                    await self.hosts[did].ws.send_str(json.dumps({
                        "type": "client_disconnected",
                        "client_id": cid,
                        "client_label": getattr(ws, "_vh_label", "Phone"),
                        "connected_count": len(self.hosts[did].clients),
                    }))
                except Exception:
                    pass
        return ws

    async def handle_download_page(self, request: web.Request) -> web.Response:
        dl_url = os.environ.get("VOICEHARNESS_DOWNLOAD_URL", "").strip()
        host_url = f"{request.scheme}://{request.host}"
        ws_proto = "wss" if request.scheme == "https" else "ws"
        relay_ws = f"{ws_proto}://{request.host}/ws/host"
        btn_html = (
            f'<a class="btn" href="{dl_url}">Download VoiceHarnessHost.exe</a>'
            if dl_url
            else '<a class="btn" href="/">Open Web App →</a>'
        )
        html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Get PC Host — Voice Harness</title>
<link rel="preconnect" href="https://fonts.googleapis.com"/>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@500;600&display=swap" rel="stylesheet"/>
<style>
*{{box-sizing:border-box}}
body{{margin:0;min-height:100vh;padding:24px;display:flex;align-items:center;justify-content:center;background:#000;color:#fff;font-family:"Inter",system-ui,sans-serif;-webkit-font-smoothing:antialiased}}
.card{{max-width:480px;width:100%;background:#0a0a0a;border:1px solid rgba(255,255,255,.12);border-radius:24px;padding:30px 26px;box-shadow:0 28px 80px rgba(0,0,0,.9)}}
.kicker{{font-size:10.5px;font-weight:700;letter-spacing:.18em;color:#34d399;text-transform:uppercase}}
h1{{margin:8px 0 8px;font-size:24px;font-weight:600;letter-spacing:-.025em}}
p{{margin:0 0 18px;color:#8a8a93;font-size:13.5px;line-height:1.55}}
.steps{{display:flex;flex-direction:column;gap:10px;margin:0 0 22px}}
.step{{display:flex;gap:12px;align-items:flex-start;background:#121214;border:1px solid rgba(255,255,255,.08);border-radius:14px;padding:12px 14px}}
.num{{width:24px;height:24px;border-radius:50%;background:rgba(52,211,153,.14);color:#34d399;font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center;flex-shrink:0}}
.step b{{display:block;font-size:13px;color:#fff;margin-bottom:2px}}
.step span{{font-size:12px;color:#8a8a93;line-height:1.4}}
.code{{margin-top:6px;display:block;font-family:"JetBrains Mono",monospace;font-size:11.5px;color:#38bdf8;word-break:break-all}}
.btn{{display:block;text-align:center;text-decoration:none;background:#fff;color:#000;border-radius:999px;padding:12px 18px;font-size:13.5px;font-weight:600}}
.btn:hover{{opacity:.9}}
.back{{display:block;text-align:center;margin-top:14px;color:#8a8a93;font-size:12.5px;text-decoration:none}}
.back:hover{{color:#fff}}
</style></head><body><div class="card">
<div class="kicker">VOICE HARNESS PC HOST</div>
<h1>Connect your Windows PC</h1>
<p>Bring your own AI API key (Gemini, OpenAI, Claude, DeepSeek, Grok, or local Ollama). End-to-end AES-256-GCM encrypted.</p>
<div class="steps">
  <div class="step"><div class="num">1</div><div><b>Run VoiceHarnessHost.exe</b><span>Pick your AI model and verify your own API key locally on your PC.</span></div></div>
  <div class="step"><div class="num">2</div><div><b>Point Host to this Relay</b><span>Use this Relay WebSocket address in the host app:</span><code class="code">{relay_ws}</code></div></div>
  <div class="step"><div class="num">3</div><div><b>Scan QR or enter Device ID + PIN</b><span>Open <code style="color:#fff">{host_url}</code> on your phone to connect with Voice.</span></div></div>
</div>
{btn_html}
<a class="back" href="/">← Back to Connect Screen</a>
</div></body></html>"""
        return web.Response(text=html, content_type="text/html")

    def build_web_app(self) -> web.Application:
        @web.middleware
        async def security_headers(request: web.Request, handler):
            resp = await handler(request)
            if isinstance(resp, web.StreamResponse) and not isinstance(resp, web.WebSocketResponse):
                resp.headers.setdefault("X-Content-Type-Options", "nosniff")
                resp.headers.setdefault("X-Frame-Options", "DENY")
                resp.headers.setdefault("Referrer-Policy", "no-referrer")
                resp.headers.setdefault("Permissions-Policy", "microphone=(self)")
            return resp

        app = web.Application(client_max_size=25 * 1024 * 1024, middlewares=[security_headers])
        app.router.add_get("/", lambda r: web.FileResponse(WEB_DIR / "index.html"))
        app.router.add_get("/download", self.handle_download_page)
        app.router.add_get("/healthz", self.handle_health)
        app.router.add_get("/api/mode", self.handle_health)
        app.router.add_get("/api/device/{device_id}", self.handle_device_presence)
        app.router.add_get("/ws/host", self.handle_ws_host)
        app.router.add_get("/ws/client", self.handle_ws_client)
        app.router.add_static("/static", WEB_DIR)
        app.router.add_get("/manifest.json", lambda r: web.FileResponse(WEB_DIR / "manifest.json"))
        app.router.add_get("/sw.js", lambda r: web.FileResponse(WEB_DIR / "sw.js"))
        return app


async def run_relay(host: str, port: int) -> None:
    relay = RelayServer()
    app = relay.build_web_app()
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, host, port)
    await site.start()
    print("\n" + "=" * 68)
    print("  VOICEHARNESS RELAY SERVER READY (Zero-Knowledge 2-Way E2EE Bridge)")
    print("=" * 68)
    print(f"  Phone Web App : http://{host}:{port}/")
    print(f"  Host Endpoint : ws://{host}:{port}/ws/host")
    print(f"  Phone WS      : ws://{host}:{port}/ws/client")
    print("=" * 68 + "\n")
    try:
        while True:
            await asyncio.sleep(3600)
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        await runner.cleanup()


def main() -> None:
    parser = argparse.ArgumentParser(description="VoiceHarness Public Relay Server")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8788")))
    args = parser.parse_args()
    asyncio.run(run_relay(args.host, args.port))


if __name__ == "__main__":
    main()
