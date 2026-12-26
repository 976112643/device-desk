; DeviceDesk 便携版启动器（带本机缓存）
; 首次运行：把内置的 7z 程序包（多线程解压，约几秒）解压到 %LOCALAPPDATA%\DeviceDesk\portable\<版本>，显示「正在初始化」窗口
; 之后运行：检测到缓存标记直接启动，不再重复解压
Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "1.3.1"
!endif
!ifndef SOURCE_DIR
  !define SOURCE_DIR "release\win-unpacked"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "release\DeviceDesk-${APP_VERSION}-portable.exe"
!endif
!ifndef ICON_FILE
  !define ICON_FILE "resources\icon.ico"
!endif
; 由 scripts/pack-portable.mjs 传入：已压缩好的 7z 程序包 与 7za.exe
!ifndef PAYLOAD_FILE
  !define PAYLOAD_FILE "build\payload.7z"
!endif
!ifndef SEVENZA_EXE
  !define SEVENZA_EXE "node_modules\7zip-bin\win\x64\7za.exe"
!endif

!define APP_EXE "DeviceDesk.exe"
!define CACHE_ROOT "$LOCALAPPDATA\DeviceDesk\portable"
!define CACHE_DIR "$LOCALAPPDATA\DeviceDesk\portable\${APP_VERSION}"

Name "设备投屏助手"
OutFile "${OUT_FILE}"
Icon "${ICON_FILE}"
RequestExecutionLevel user
; 7z 包已压缩，这里用非 solid 的 zlib，便于对 payload 使用 SetCompress off 原样存入（首次解压不用再解一层）
SetCompressor zlib
AutoCloseWindow true
ShowInstDetails show

VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey "ProductName" "设备投屏助手"
VIAddVersionKey "FileDescription" "设备投屏助手 便携版"
VIAddVersionKey "FileVersion" "${APP_VERSION}"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"

Var CmdArgs

!define MUI_PAGE_HEADER_TEXT "设备投屏助手 · 正在初始化"
!define MUI_PAGE_HEADER_SUBTEXT "首次运行需要把程序文件解压到本机缓存，请稍候（只需一次，之后启动直接秒开）"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${GetParameters} $CmdArgs
  ; 已有当前版本的本机缓存：静默直接启动
  IfFileExists "${CACHE_DIR}\.ready" 0 not_cached
    SetSilent silent
    Exec '"${CACHE_DIR}\${APP_EXE}" $CmdArgs'
    Quit
  not_cached:
FunctionEnd

Section "初始化"
  InitPluginsDir
  DetailPrint "正在准备初始化文件…"
  File "/oname=$PLUGINSDIR\7za.exe" "${SEVENZA_EXE}"
  ; 7z 包不要再让 NSIS 压缩一次（否则首次解压又变慢），直接原样存入
  SetCompress off
  File "/oname=$PLUGINSDIR\payload.7z" "${PAYLOAD_FILE}"
  SetCompress auto

  CreateDirectory "${CACHE_DIR}"
  DetailPrint "正在解压程序文件到：${CACHE_DIR}（约几秒）"
  ExecWait '"$PLUGINSDIR\7za.exe" x "$PLUGINSDIR\payload.7z" -o"${CACHE_DIR}" -y -bso0 -bsp0' $0
  StrCmp $0 "0" extract_ok
    MessageBox MB_ICONSTOP "初始化失败（错误码 $0）。请重试，或改用安装版。" /SD IDOK
    Abort
  extract_ok:

  ; 清理其它旧版本的缓存目录
  FindFirst $0 $1 "${CACHE_ROOT}\*"
  clean_loop:
    StrCmp $1 "" clean_done
    StrCmp $1 "${APP_VERSION}" clean_next
    StrCmp $1 "." clean_next
    StrCmp $1 ".." clean_next
    IfFileExists "${CACHE_ROOT}\$1\*.*" 0 clean_next
      RMDir /r "${CACHE_ROOT}\$1"
  clean_next:
    FindNext $0 $1
    Goto clean_loop
  clean_done:
  FindClose $0

  ; 写入版本标记：下次启动直接走缓存
  FileOpen $0 "${CACHE_DIR}\.ready" w
  FileWrite $0 "${APP_VERSION}"
  FileClose $0

  DetailPrint "初始化完成，正在启动…"
  Exec '"${CACHE_DIR}\${APP_EXE}" $CmdArgs'
  Sleep 300
  Quit
SectionEnd