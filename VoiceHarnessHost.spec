# -*- mode: python ; coding: utf-8 -*-

a = Analysis(
    ['host_gui.py'],
    pathex=[],
    binaries=[],
    datas=[('assets/voiceharness.ico', 'assets'), ('assets/voiceharness.png', 'assets'), ('build/desktop_ui_min', 'desktop_ui')],
    hiddenimports=[
        'pystray._win32',
        'cryptography',
        'qrcode',
        'providers',
        'e2ee',
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['tkinter', 'webview', 'pythonnet', 'clr_loader'],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='VoiceHarnessHost',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    version='version_info.txt',
    icon=['assets/voiceharness.ico'],
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name='VoiceHarnessHost',
)
