# DeviceDesk · 设备投屏助手（Electron 版）

Android 设备投屏与工具箱桌面应用（Windows 10/11 x64）。

基于 **scrcpy-server 4.1** + **Tango ADB**（`@yume-chan/*`）实现，桌面壳使用 Electron 45 + React 19 + WebCodecs 硬件解码，附带一套自研的设备工具箱。

> 仓库分支说明：`main` = Electron 版（本分支）；`tauri` = Tauri 2 重写版（独立历史）。

## 截图

设备列表 / 无设备状态

| ![设备列表](docs/screenshots/home-devices.png) | ![无设备](docs/screenshots/home-empty.png) |
|---|---|

投屏启动占位 / 文件上传进度

| ![启动中](docs/screenshots/mirror-connecting.png) | ![上传进度](docs/screenshots/file-upload-progress.png) |
|---|---|

应用管理（dex 图标 + 名称）/ 二级操作菜单

| ![应用管理](docs/screenshots/apps-list.png) | ![二级菜单](docs/screenshots/apps-menu.png) |
|---|---|

## 功能

- **设备列表**：USB / 无线设备自动刷新，显示型号、序列、分辨率、电量、IP；断连时保留上次缓存不闪空态
- **无线调试**：输入远程 ADB 地址连接；电脑显示配对二维码供手机扫码（mDNS 匹配后 `adb pair` / `adb connect`）
- **投屏**：多设备多标签页；标签按住拖出为独立窗口、可拖回；同一设备多窗口共享一个 scrcpy 会话（configuration + GOP 缓存补发，新窗口快速出画面）；设备断开后标签保留设备名
- **控制**：鼠标点击 / 长按 / 拖动、滚轮映射为滑动、键盘输入（可打印字符走剪贴板粘贴、中文输入法、退格、回车、方向键、Ctrl+A/C/X/V）、手机↔电脑剪贴板同步
- **底部导航键**：返回 / 主页 / 多任务 / 电源，透明系统风图标，可收起、右键菜单唤出、状态持久化
- **旋转**：原生 `rotateDevice` + 读取 `mCurrentRotation` + 强制旋转兜底，会话结束恢复原设置
- **截屏 / 录屏**：截屏自动复制到剪贴板并保存截屏目录（右键可打开）；录屏基于 `canvas.captureStream + MediaRecorder`
- **工具箱**（独立功能窗口）：
  - 设备信息
  - 应用管理：设备端 `app_process + 小 dex` 获取应用名与图标（本地按设备缓存，失败仅显示包名），支持停用/启用、清数据、卸载（二次确认）、安装 APK；不拉 APK 解析
  - 实时日志：logcat 流式查看，级别筛选 V/I/D/W/E/F（默认高亮 D/W/E/F），记住上次筛选
  - 文件浏览：浏览 / 上传 / 下载 / 新建文件夹 / 删除；上传走 `adb exec-in` 二进制安全通道，带进度、重试与失败汇总；下载带进度与完整文件名
  - ADB 终端、性能监控、安装 APK、上传文件
- **设置页**：截屏目录、刷新间隔、底部导航键状态等持久化
- **便携版**：单 exe，首次运行解压初始化（7za 多线程），后续命中本地缓存秒开

## 目录结构

```
src/main/            主进程（TS）
  index.ts           入口、窗口与 IPC
  mirror.ts          投屏会话管理（每设备共享会话、GOP 缓存、广播）
  tools.ts           工具箱能力（文件/应用/日志/终端/性能/安装/截屏…）
  appicons.ts        应用名/图标 dex 服务（推送、执行、拉取、缓存）
  devices.ts         设备列表与信息
  adb.ts             内置 adb.exe 封装
  settings.ts        设置持久化
  apkmeta.ts         旧版 APK 名称解析（已不引用，保留文件）
src/preload/         preload
src/renderer/        React 渲染层（组件、工具窗口、样式）
src/shared/          IPC 类型定义
resources/           adb.exe / scrcpy-server-v4.1 / dd_icons.dex / DLL / 图标 / 许可
tools/iconhelper/    应用名与图标 dex helper（Java 源码、build.ps1、README、预览图）
scripts/             build-main.mjs（esbuild 主进程 + 同步 dex）、pack-portable.mjs（便携版打包）
build/               portable.nsi、图标
```

不入库：`node_modules/`、`dist/`、`release/`、`build/payload.7z`。

## 开发

需要 Windows 10/11 x64、Node.js（推荐 22+）。adb 与 scrcpy-server 已内置于 `resources/`，无需系统 ADB。

```powershell
npm install
npm run typecheck     # npx tsc --noEmit
npm run build         # esbuild 主进程 + vite 渲染层
npm run dev           # 构建并启动
```

### 打包

```powershell
# 国内网络建议设置
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"

npm run pack:dir        # 生成 release/win-unpacked
npm run pack:portable   # 7za 打包 payload.7z + NSIS 生成便携单 exe（约 3 分钟）
npm run pack:nsis       # 安装版
```

便携版产物：`release/DeviceDesk-<version>-portable.exe`。打包依赖 electron-builder 缓存中的 `7za.exe` 与 `makensis.exe`。

### 应用名/图标 dex helper

`tools/iconhelper/` 下有 Java 源码与 `build.ps1`（javac + d8，需 Android SDK build-tools），编译产物 `classes.dex` 由 `scripts/build-main.mjs` 自动同步到 `resources/dd_icons.dex` 并随 `extraResources` 进包。设备运行命令：

```
CLASSPATH=/data/local/tmp/dd_icons.dex app_process /system/bin com.devicedesk.iconhelper.IconHelper /data/local/tmp/dd_icons.zip 96
```

输出 `index.tsv`（包名、应用名、versionCode）与 96px PNG 图标；详见 `tools/iconhelper/README.md`。

## 许可

MIT（见 `package.json`）。`resources/LICENSE-scrcpy.txt` 为 scrcpy 相关许可说明。