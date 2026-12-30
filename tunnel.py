"""
Network & Cloudflare Quick Tunnel helper for VoiceHarness.

Mobile Safari and Chrome block microphone capture on plain http:// LAN IPs.
Launching `cloudflared tunnel --url http://127.0.0.1:<port>` gives an instant
public HTTPS URL with zero router port-forwarding and zero account setup.
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import socket
from typing import Optional

TRY_CF_RE = re.compile(r"(https://[a-zA-Z0-9-]+\.trycloudflare\.com)")


def get_local_lan_ip() -> str:
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def find_cloudflared() -> Optional[str]:
    found = shutil.which("cloudflared")
    if found:
        return found
    for candidate in (
        r"C:\Program Files\cloudflared\cloudflared.exe",
        r"C:\Program Files (x86)\cloudflared\cloudflared.exe",
        "/usr/local/bin/cloudflared",
        "/opt/homebrew/bin/cloudflared",
    ):
        if os.path.isfile(candidate):
            return candidate
    return None


class QuickTunnel:
    def __init__(self, port: int):
        self.port = port
        self.proc: Optional[asyncio.subprocess.Process] = None
        self.public_url: Optional[str] = None

    async def start(self, timeout_sec: float = 20.0) -> Optional[str]:
        exe = find_cloudflared()
        if not exe:
            return None
        self.proc = await asyncio.create_subprocess_exec(
            exe,
            "tunnel",
            "--no-autoupdate",
            "--url",
            f"http://127.0.0.1:{self.port}",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )

        found_evt = asyncio.Event()

        async def _watch(stream):
            if stream is None:
                return
            while True:
                line = await stream.readline()
                if not line:
                    break
                txt = line.decode("utf-8", errors="ignore")
                m = TRY_CF_RE.search(txt)
                if m and not self.public_url:
                    self.public_url = m.group(1)
                    found_evt.set()

        asyncio.create_task(_watch(self.proc.stdout))
        asyncio.create_task(_watch(self.proc.stderr))

        try:
            await asyncio.wait_for(found_evt.wait(), timeout=timeout_sec)
        except asyncio.TimeoutError:
            pass
        return self.public_url

    async def stop(self) -> None:
        if self.proc and self.proc.returncode is None:
            try:
                self.proc.terminate()
                await asyncio.wait_for(self.proc.wait(), timeout=5.0)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
