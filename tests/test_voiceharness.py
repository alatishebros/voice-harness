"""End-to-end async test suite for VoiceHarness (Gemini 4 Hydrogen only)."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path

from aiohttp import ClientSession, CookieJar, WSMsgType, web

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from adapters import HarnessSession, discover_harnesses, looks_like_approval_prompt, strip_ansi
from server import VoiceHarnessApp, load_archives, load_config
from voice_engine import extract_repo_vocabulary, fallback_summarize


async def _fake_gemini_agent(self, prompt: str, turn_id: str, emit):
    if "SLEEP_TEST" in prompt:
        for _ in range(40):
            if self._cancel_requested:
                return {"exit_code": 0, "raw_output": "cancelled\n", "duration_sec": 0.2, "cancelled": True}
            await asyncio.sleep(0.05)
        return {"exit_code": 0, "raw_output": "done\n", "duration_sec": 2.0, "cancelled": False}
    text = f"VOICEHARNESS_LIVE_OK_42 ({prompt})\n"
    await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": text})
    return {"exit_code": 0, "raw_output": text, "duration_sec": 0.1, "cancelled": False}


async def run_tests() -> None:
    # 1. Pure unit checks
    assert strip_ansi("\x1b[32mPASS\x1b[0m") == "PASS"
    assert looks_like_approval_prompt("Allow running bash command? [y/N]") is True
    assert looks_like_approval_prompt("Do you want to proceed with this edit?") is True
    assert looks_like_approval_prompt("All 15 tests passed cleanly.") is False
    assert "42 tests passed" in fallback_summarize("test", "line1\n42 tests passed", 0)

    discovered = discover_harnesses()
    assert list(discovered.keys()) == ["gemini_agent"], f"Expected only gemini_agent, got {list(discovered.keys())}"
    assert discovered["gemini_agent"].label == "Voice Harness"

    vocab = extract_repo_vocabulary(str(ROOT), max_terms=100)
    assert "server.py" in vocab and "adapters" in vocab and "Antigravity" in vocab
    print(f"  [PASS] Unit checks (Hydrogen-only discovery, ANSI strip, approval detector, repo vocab n={len(vocab)})")

    orig_run_gemini = HarnessSession._run_gemini_agent
    HarnessSession._run_gemini_agent = _fake_gemini_agent

    # 2. Spin up real HTTP + WS server on ephemeral port (isolated temp history file)
    tmp_hist_dir = tempfile.TemporaryDirectory()
    tmp_hist_file = Path(tmp_hist_dir.name) / "history.json"
    cfg = load_config()
    cfg["auto_summarize"] = True
    cfg["trust_localhost"] = True
    cfg["history_file"] = str(tmp_hist_file)
    token = "test_secret_token_1234567890abcdef"
    vh = VoiceHarnessApp(cfg, token=token, workspace=str(ROOT), harness="gemini_agent")
    app = vh.build_web_app()

    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    print(f"  [INFO] Test server live on {base}")

    try:
        async with ClientSession(cookie_jar=CookieJar(unsafe=True)) as sess:
            # 2a. Localhost auto-trust works directly, while proxied/tunnel requests without token are blocked (401)
            async with sess.get(f"{base}/api/state") as r:
                assert r.status == 200, f"Expected localhost auto-trust 200, got {r.status}"
            async with sess.get(f"{base}/api/state", headers={"X-Forwarded-For": "203.0.113.5"}) as r:
                assert r.status == 401, f"Expected proxied 401, got {r.status}"
            async with sess.get(f"{base}/api/state", headers={"CF-Connecting-IP": "203.0.113.5"}) as r:
                assert r.status == 401, f"Expected Cloudflare tunnel 401, got {r.status}"
            print("  [PASS] Localhost auto-trust works & proxied/tunnel requests blocked without token (401)")

            # 2b. Pairing redirect sets HttpOnly cookie & grants access
            async with sess.get(f"{base}/?token={token}", allow_redirects=False) as r:
                assert r.status == 302
                assert "vh_token" in r.cookies
            async with sess.get(f"{base}/api/state") as r:
                assert r.status == 200
                st = await r.json()
                assert st["active_harness"] == "gemini_agent"
                assert [h["id"] for h in st["harnesses"]] == ["gemini_agent"]
                assert st["harnesses"][0]["label"] == "Voice Harness"
            print("  [PASS] Pairing cookie auth + Hydrogen-only harness list verified")

            # 2c. PWA static assets + /pair page
            for path in ("/manifest.json", "/sw.js", "/static/styles.css", "/static/app.js", "/pair"):
                async with sess.get(f"{base}{path}") as r:
                    assert r.status == 200, f"{path} failed with {r.status}"
            print("  [PASS] Mobile PWA assets & /pair QR page served (200)")

            # 2d. End-to-end WebSocket prompt execution + streaming + summary
            async with sess.ws_connect(f"{base}/ws?token={token}") as ws:
                first = json.loads(await ws.receive_str())
                assert first["type"] == "state_update"

                await ws.send_str(json.dumps({"type": "prompt", "prompt": "Say hello", "source": "voice"}))

                saw_start = False
                saw_chunk = False
                completed_rec = None
                for _ in range(50):
                    msg = await asyncio.wait_for(ws.receive(), timeout=30.0)
                    if msg.type != WSMsgType.TEXT:
                        continue
                    ev = json.loads(msg.data)
                    if ev["type"] == "turn_start":
                        saw_start = True
                    elif ev["type"] == "chunk" and "VOICEHARNESS_LIVE_OK_42" in ev.get("text", ""):
                        saw_chunk = True
                    elif ev["type"] == "turn_complete":
                        completed_rec = ev["record"]
                        break

                assert saw_start and saw_chunk and completed_rec is not None
                assert completed_rec["exit_code"] == 0
                assert "VOICEHARNESS_LIVE_OK_42" in completed_rec["raw_output"]
                assert len(completed_rec["summary"]) > 5
                print(f"  [PASS] Live WS prompt stream + summary: '{completed_rec['summary']}'")

            # 2d-bis. New session archives active conversation & resets to clean home state
            async with sess.post(f"{base}/api/action", json={"action": "new_session"}) as r:
                assert r.status == 200
                ns = await r.json()
                assert ns["ok"] is True
                assert ns["state"]["history"] == []
                assert len(ns["state"]["archives"]) == 1
                assert ns["state"]["archives"][0]["title"] == "Say hello"
                arch_id = ns["state"]["archives"][0]["id"]
            # Verify disk persistence across restarts
            persisted = load_archives(tmp_hist_file)
            assert len(persisted) == 1 and persisted[0]["id"] == arch_id
            async with sess.post(f"{base}/api/action", json={"action": "delete_archive", "archive_id": arch_id}) as r:
                assert r.status == 200
            assert load_archives(tmp_hist_file) == []
            async with sess.get(f"{base}/api/state") as r:
                st_after = await r.json()
                assert st_after["archives"] == []
            print("  [PASS] New session archives turns to disk History & clears back to Home cleanly")

            # 2e. Workspace switch validation
            with tempfile.TemporaryDirectory() as td:
                async with sess.post(f"{base}/api/select", json={"workspace": td}) as r:
                    assert r.status == 200
                    d = await r.json()
                    assert d["ok"] is True and os.path.samefile(d["state"]["workspace"], td)
            # Restore valid workspace after temp dir cleanup
            async with sess.post(f"{base}/api/select", json={"workspace": str(ROOT)}) as r:
                assert r.status == 200
            async with sess.post(f"{base}/api/select", json={"workspace": "Z:\\definitely_nonexistent_dir_xyz"}) as r:
                assert r.status == 400
            print("  [PASS] Workspace switcher accepts valid paths & rejects invalid paths")

            # 2f. Interrupt long-running agent turn cleanly
            async with sess.post(f"{base}/api/prompt", json={"prompt": "SLEEP_TEST"}) as r:
                assert r.status == 200
            await asyncio.sleep(0.2)
            async with sess.post(f"{base}/api/action", json={"action": "interrupt"}) as r:
                assert r.status == 200
                d = await r.json()
                assert d["ok"] is True
            await asyncio.sleep(0.3)
            async with sess.get(f"{base}/api/state") as r:
                st2 = await r.json()
                assert st2["running"] is False
            print("  [PASS] Interrupt cancels active Hydrogen turn cleanly")
    finally:
        HarnessSession._run_gemini_agent = orig_run_gemini
        await runner.cleanup()
        tmp_hist_dir.cleanup()

    print("\nALL VOICEHARNESS END-TO-END TESTS PASSED!")


if __name__ == "__main__":
    asyncio.run(run_tests())
