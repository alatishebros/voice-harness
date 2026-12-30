"""Full 3-party E2E test: Blind Relay <-> Outbound PC Host Agent <-> Phone Client (AES-256-GCM E2EE)."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path

from aiohttp import ClientSession, WSMsgType, web

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from adapters import HarnessSession
from e2ee import decrypt_json, derive_key, encrypt_json
from host_agent import HostAgent, generate_device_id, generate_pin
from relay import RelayServer, hash_pin, normalize_device_id
from server import load_config


async def _fake_gemini_agent(self, prompt: str, turn_id: str, emit):
    text = f"VH_RELAY_E2EE_99 ({prompt})\n"
    await emit({"type": "chunk", "turn_id": turn_id, "stream": "stdout", "text": text})
    return {"exit_code": 0, "raw_output": text, "duration_sec": 0.1, "cancelled": False}


async def run_tests() -> None:
    assert normalize_device_id("482917304") == "482-917-304"
    assert normalize_device_id("482-917-304") == "482-917-304"
    assert normalize_device_id("12345") == ""

    orig_run_gemini = HarnessSession._run_gemini_agent
    HarnessSession._run_gemini_agent = _fake_gemini_agent

    # 1. Start Relay Server on ephemeral port
    relay = RelayServer()
    app = relay.build_web_app()
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]
    http_base = f"http://127.0.0.1:{port}"
    ws_base = f"ws://127.0.0.1:{port}"
    print(f"  [INFO] Relay live on {http_base}")

    # 2. Start Outbound PC Host Agent with a 9-digit Device ID + 6-digit PIN (isolated temp history)
    tmp_hist_dir = tempfile.TemporaryDirectory()
    did = generate_device_id()
    pin = generate_pin()
    key = derive_key(did, pin)
    cfg = load_config()
    cfg["auto_summarize"] = True
    cfg["history_file"] = str(Path(tmp_hist_dir.name) / "history.json")
    agent = HostAgent(
        relay_ws_url=f"{ws_base}/ws/host",
        device_id=did,
        pin=pin,
        device_name="Home-Trading-PC",
        cfg=cfg,
        workspace=str(ROOT),
        harness="gemini_agent",
    )
    agent_task = asyncio.create_task(agent.run_forever(print_banner=False))

    try:
        async with ClientSession() as sess:
            # Wait until host registers on relay
            for _ in range(30):
                async with sess.get(f"{http_base}/api/device/{did}") as r:
                    info = await r.json()
                    if info.get("online"):
                        break
                await asyncio.sleep(0.1)
            assert info.get("online") is True and "device_name" not in info  # OpSec: never leak device_name pre-auth
            assert relay.hosts[did].e2ee is True
            assert relay.hosts[did].last_state == {}  # Relay stores ZERO plaintext state!
            print(f"  [PASS] PC Host registered on blind relay as {did} (E2EE=True, zero plaintext state, no pre-auth name leak)")

            # Check /api/mode reports relay
            async with sess.get(f"{http_base}/api/mode") as r:
                m = await r.json()
                assert m["mode"] == "relay" and m["online_hosts"] == 1
            print("  [PASS] /api/mode reports relay mode with 1 online host")

            # 3. Wrong PIN must be rejected
            async with sess.ws_connect(f"{ws_base}/ws/client") as bad_ws:
                await bad_ws.send_str(json.dumps({"type": "connect", "device_id": did, "pin": "000000"}))
                resp = json.loads(await bad_ws.receive_str())
                assert resp["type"] == "auth_failed"
            print("  [PASS] Wrong Pairing PIN cleanly rejected (auth_failed)")

            # 4. Phone connects with zero-knowledge client-side pin_hash
            async with sess.ws_connect(f"{ws_base}/ws/client") as phone_ws:
                await phone_ws.send_str(json.dumps({
                    "type": "connect",
                    "device_id": did,
                    "pin_hash": hash_pin(did, pin),
                }))
                conn_msg = json.loads(await phone_ws.receive_str())
                assert conn_msg["type"] == "connected"
                assert conn_msg["device_id"] == did
                assert conn_msg["e2ee"] is True

                # Initial state arrives E2EE-encrypted!
                raw_st = await asyncio.wait_for(phone_ws.receive_str(), timeout=5.0)
                env_st = json.loads(raw_st)
                assert env_st["type"] == "e2ee" and "Voice Harness" not in raw_st
                dec_st = decrypt_json(key, env_st)
                assert dec_st["type"] == "state_update"
                assert dec_st["state"]["active_harness"] == "gemini_agent"
                assert [h["id"] for h in dec_st["state"]["harnesses"]] == ["gemini_agent"]
                print(f"  [PASS] Phone paired with zero-knowledge pin_hash + AES-256-GCM state snapshot")

                # 5. Send E2EE-encrypted prompt -> Blind Relay -> PC Host -> E2EE chunks + summary back!
                enc_prompt = encrypt_json(key, {"type": "prompt", "prompt": "Check my workspace", "source": "voice"})
                assert "Check my workspace" not in json.dumps(enc_prompt)
                await phone_ws.send_str(json.dumps(enc_prompt))

                saw_chunk = False
                done_rec = None
                for _ in range(50):
                    raw = await asyncio.wait_for(phone_ws.receive(), timeout=30.0)
                    if raw.type != WSMsgType.TEXT:
                        continue
                    # Prove wire frame is opaque ciphertext (relay never sees plaintext)
                    assert "VH_RELAY_E2EE_99" not in raw.data
                    outer = json.loads(raw.data)
                    assert outer.get("type") == "e2ee"
                    ev = decrypt_json(key, outer)
                    if ev.get("type") == "chunk" and "VH_RELAY_E2EE_99" in ev.get("text", ""):
                        saw_chunk = True
                    elif ev.get("type") == "turn_complete":
                        done_rec = ev["record"]
                        break
                assert saw_chunk and done_rec is not None
                assert done_rec["exit_code"] == 0
                assert "VH_RELAY_E2EE_99" in done_rec["raw_output"]
                assert len(done_rec["summary"]) > 5
                print(f"  [PASS] Blind-Relay AES-256-GCM prompt stream + summary: '{done_rec['summary']}'")

                # 6. Encrypted git_diff RPC over Relay
                await phone_ws.send_str(json.dumps(encrypt_json(key, {"type": "git_diff", "req_id": "gd1"})))
                gd_msg = None
                for _ in range(10):
                    raw_s = await asyncio.wait_for(phone_ws.receive_str(), timeout=5.0)
                    outer = json.loads(raw_s)
                    ev = decrypt_json(key, outer) if outer.get("type") == "e2ee" else outer
                    if ev.get("req_id") == "gd1":
                        gd_msg = ev
                        break
                assert gd_msg is not None and gd_msg["type"] == "git_diff_result"
                print("  [PASS] Encrypted git_diff RPC over Relay verified")

                # 7. Disconnect PC Host -> Phone receives host_offline immediately
                agent.stop()
                agent_task.cancel()
                try:
                    await agent_task
                except (asyncio.CancelledError, Exception):
                    pass

                got_offline = False
                for _ in range(10):
                    raw = await asyncio.wait_for(phone_ws.receive(), timeout=5.0)
                    if raw.type == WSMsgType.TEXT and json.loads(raw.data).get("type") == "host_offline":
                        got_offline = True
                        break
                assert got_offline is True
                print("  [PASS] PC disconnect immediately notifies Phone (host_offline)")
    finally:
        HarnessSession._run_gemini_agent = orig_run_gemini
        agent.stop()
        if not agent_task.done():
            agent_task.cancel()
        await runner.cleanup()
        tmp_hist_dir.cleanup()

    print("\nALL 3-PARTY ZERO-KNOWLEDGE E2EE RELAY TESTS PASSED!")


if __name__ == "__main__":
    asyncio.run(run_tests())
