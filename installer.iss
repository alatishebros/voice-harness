; Inno Setup script for Voice Harness PC Host
; Packages the --onedir PyInstaller output (avoids --onefile temp extraction Defender heuristics)
; Compile with Inno Setup 6: iscc installer.iss

#define MyAppName "Voice Harness"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "Voice Harness"
#define MyAppURL "https://voiceharness.app"
#define MyAppExeName "VoiceHarnessHost.exe"

[Setup]
AppId={{8F5E3B21-6C94-4F0D-9A71-4B3C2E8D1A90}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
DefaultDirName={localappdata}\Programs\VoiceHarness
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=dist
OutputBaseFilename=VoiceHarnessSetup
SetupIconFile=assets\voiceharness.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "dist\VoiceHarnessHost\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchProgram,{#StringChange(MyAppName, '&', '&&')}}"; Flags: nowait postinstall skipifsilent
