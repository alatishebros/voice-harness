@echo off
title VoiceHarness — Phone Voice Remote for AI Harnesses
cd /d "%~dp0"
echo Starting VoiceHarness with Cloudflare HTTPS Tunnel (for phone microphone)...
python server.py --tunnel %*
pause
