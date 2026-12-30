@echo off
title VoiceHarness PC Host (Device ID + PIN)
cd /d "%~dp0"
if "%VOICEHARNESS_RELAY%"=="" set VOICEHARNESS_RELAY=wss://voiceharness.app/ws/host
python host_agent.py --relay %VOICEHARNESS_RELAY% %*
pause
