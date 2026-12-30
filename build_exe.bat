@echo off
cd /d "%~dp0"
echo ============================================================
echo   Building VoiceHarnessHost.exe (BYOK Setup + QR + Tray App)
echo ============================================================
pip install -r requirements.txt -r requirements-desktop.txt
if %ERRORLEVEL% NEQ 0 (
    echo Failed to install dependencies.
    pause
    exit /b 1
)
pyinstaller --noconfirm --onedir --windowed --noupx --name "VoiceHarnessHost" ^
    --icon="assets\voiceharness.ico" ^
    --version-file="version_info.txt" ^
    --add-data "assets\voiceharness.ico;assets" ^
    --hidden-import=pystray._win32 ^
    --hidden-import=PIL._tkinter_finder ^
    --hidden-import=cryptography ^
    --hidden-import=qrcode ^
    --hidden-import=providers ^
    --hidden-import=e2ee ^
    host_gui.py
if %ERRORLEVEL% EQU 0 (
    echo.
    echo SUCCESS! Clean folder build created at: dist\VoiceHarnessHost\VoiceHarnessHost.exe
    echo Why --onedir + --noupx + version_info.txt?
    echo   PyInstaller --onefile unpacks into %%TEMP%% at runtime, which triggers Windows Defender ML false positives.
    echo   Use Inno Setup ^(iscc installer.iss^) to package dist\VoiceHarnessHost\ into VoiceHarnessSetup.exe.
    echo NOTE: No .env or API keys are bundled — users enter ^& verify their own key on first launch.
) else (
    echo Build failed.
)
pause
