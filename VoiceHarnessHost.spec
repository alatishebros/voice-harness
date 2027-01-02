# -*- mode: python ; coding: utf-8 -*-
from PyInstaller.utils.hooks import collect_data_files, collect_submodules

datas = [('assets/voiceharness.ico', 'assets'), ('assets/voiceharness.png', 'assets'), ('desktop_ui', 'desktop_ui')]
datas += collect_data_files('certifi')
hiddenimports = ['pystray._win32', 'cryptography', 'qrcode', 'providers', 'e2ee', 'voice_engine', 'edge_tts', 'desktop_gui', 'adapters', 'server', 'host_agent']
hiddenimports += collect_submodules('edge_tts')


a = Analysis(
    ['host_gui.py'],
    pathex=[],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['tkinter', 'webview'],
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
