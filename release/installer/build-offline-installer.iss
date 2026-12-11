; ElegantMusic 离线安装器（完整包）
; 与 build-online-installer.iss 共用同一个 AppId，两种包可以互相覆盖升级。
;
; 与在线安装器的分工：
; - 在线版（stub）：本体 ~2MB，安装时从 GitHub Release 下载 payload.7z；
; - 离线版（本文件）：把程序直接打进安装包，体积大但可以离线安装，
;   也是应用内「下载并安装」最省事的更新载体。
;
; 编译：ISCC build-offline-installer.iss
; 前置：先跑 npm run package，产物在 ../../out/MusicFree-win32-x64

; 显示名用新品牌
#define MyAppName "ElegantMusic"
#define MyAppVersion "1.0.0-beta.22"
#define MyAppPublisher "acientemple"
#define MyAppURL "https://github.com/baidudock/ElegantMusicDesktop"
; exe 名保持 MusicFree：更新器资产命名与覆盖安装都依赖它
#define MyAppExeName "MusicFree.exe"
; 安装目录保持旧值：改名会让新装落到别处，与既有安装版并存
#define MyAppInstallDir "MusicFree"

[Setup]
; 与在线安装器同一个 AppId：升级链不断，两种包可以互相覆盖。
; 这个 AppId 是本定制版安装器专属，发布后不得更改。
AppId={{D1286FEF-7F3B-40BA-8881-36005EE2895E}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
AppUpdatesURL={#MyAppURL}
DefaultDirName={autopf}\{#MyAppInstallDir}
DisableProgramGroupPage=yes
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\..\out\installer
OutputBaseFilename=MusicFreeSetup-{#MyAppVersion}
SetupIconFile=..\..\res\logo.ico
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
; Inno 6.7 官方安装包不含简中翻译，从 issrc 仓库取 unofficial 版放本地
Name: "chinesesimplified"; MessagesFile: "languages\ChineseSimplified.isl"

[CustomMessages]
english.LaunchApp=&Launch ElegantMusic
chinesesimplified.LaunchApp=启动 ElegantMusic(&L)

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
; portable 目录是便携版专属的运行时数据目录，装到安装版会让程序静默切到便携模式
; （userData 被重定向，用户的设置和歌单会「消失」），必须排除。
; 注意：Excludes 的多个模式要写在同一对引号里、用逗号分隔 ——
; 写成 "a", "b" 会被 Inno 的引号解析器判成语法错误。
Source: "..\..\out\MusicFree-win32-x64\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs; Excludes: "portable*, debug.log"

[Icons]
Name: "{autoprograms}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
; 没有 skipifsilent：应用内自动更新用 /VERYSILENT 静默跑这个安装器，
; 装完必须把程序拉起来，否则用户会以为更新把程序弄没了。
Filename: "{app}\{#MyAppExeName}"; Description: "{cm:LaunchApp}"; Flags: nowait postinstall

[UninstallDelete]
; 版本升级后可能残留的旧文件（rollback 目录等）
Type: filesandordirs; Name: "{app}\resources\app.bak-*"
Type: filesandordirs; Name: "{app}\resources\res.bak-*"
