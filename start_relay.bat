@echo off
title VoiceHarness Relay Server (Zero-Knowledge 2-Way Hub)
cd /d "%~dp0"
python relay.py --port 8788 %*
pause
