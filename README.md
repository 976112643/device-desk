<h1 align="center">DeviceDesk · 设备投屏助手</h1>

<p align="center">
  <b>Android 设备投屏与工具箱桌面应用</b><br/>
  把手机画面、鼠标键盘、文件、应用、日志、终端装进一个 Windows 客户端
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-1.3.2-blue?style=flat-square">
  <img alt="Electron" src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white">
  <img alt="scrcpy" src="https://img.shields.io/badge/scrcpy--server-4.1-00A98F?style=flat-square">
  <img alt="Tango ADB" src="https://img.shields.io/badge/Tango%20ADB-3.0.0--beta.5-5A5A5A?style=flat-square">
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D6?style=flat-square&logo=windows&logoColor=white">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-2EA44F?style=flat-square">
</p>

> 基于 **scrcpy-server 4.1** + **Tango ADB** 实现，桌面壳使用 Electron 45 + React 19 + WebCodecs 硬件解码，并附带一套自研设备工具箱。
>
> **分支说明**：`main` = Electron 版（本分支，功能完整）｜`tauri` = Tauri 2 重写版（独立历史，单 exe 约 12MB）

---

## 📸 界面预览

<p align="center">
  <a href="docs/screenshots/mirror-tab.png"><img src="docs/screenshots/mirror-tab.png" height="330" alt="标签内投屏" /></a>
  &nbsp;&nbsp;
  <a href="docs/screenshots/mirror-floating-window.png"><img src="docs/screenshots/mirror-floating-window.png" height="330" alt="拖出独立投屏窗口" /></a>
</p>
<p align="center">
  <a href="docs/screenshots/home-devices.png"><img src="docs/screenshots/home-devices.png" height="260" alt="设备列表" /></a>
  &nbsp;&nbsp;
  <a href="docs/screenshots/home-empty.png"><img src="docs/screenshots/home-empty.png" height="260" alt="无设备状态" /></a>
</p>
<p align="center">
  <a href="docs/screenshots/apps-list.png"><img src="docs/screenshots/apps-list.png" height="260" alt="应用管理" /></a>
  &nbsp;&nbsp;
  <a href="docs/screenshots/apps-menu.png"><img src="docs/screenshots/apps-menu.png" height="260" alt="应用二级菜单" /></a>
</p>
<p align="center">
  <a href="docs/screenshots/mirror-connecting.png"><img src="docs/screenshots/mirror-connecting.png" height="260" alt="投屏启动占位" /></a>
  &nbsp;&nbsp;
  <a href="docs/screenshots/file-upload-progress.png"><img src="docs/screenshots/file-upload-progress.png" height="260" alt="文件上传进度" /></a>
</p>

---

## ✨ 功能特性

### 📱 设备与连接
- **设备列表**：USB / 无线设备自动刷新，展示型号、序列、分辨率、电量、IP；断连时保留缓存不闪空态
- **无线调试**：输入远程 ADB 地址连接；电脑显示配对二维码供手机扫码（mDNS 匹配后 `adb pair` / `adb connect`）
- **即开即用**：内置 `adb.exe` 与 `scrcpy-server`，无需安装系统 ADB

### 🖥️ 投屏与多窗口
- **多设备多标签**：浏览器式标签栏，标签按住拖出为独立 OS 窗口、可拖回；断开后标签保留设备名
- **会话共享**：同一设备的多个窗口共用一个 scrcpy 会话，缓存 configuration + 最近 GOP 补发，新窗口快速出画面；渲染层等待关键帧、丢弃 P 帧
- **自适应布局**：独立窗口画面铺满、随窗口缩放；设备信息只在标题栏，FPS 叠加左上角；启动中保留手机形占位框
- **持久化**：底部导航键收起状态、右键菜单显隐、日志筛选、截屏目录等均记忆

### 🎮 控制与输入
- 鼠标点击 / 长按 / 拖动 → 触摸；滚轮 → 滑动（rAF 合批）；键盘输入支持可打印字符（剪贴板粘贴）、中文输入法、退格、回车、方向键、Ctrl+A/C/X/V
- 底部悬浮导航键：**返回 / 主页 / 多任务 / 电源**（透明系统风 SVG，可收起，右键唤出）
- **剪贴板双向同步**：手机复制 → 电脑剪贴板；电脑 Ctrl+V → 手机粘贴
- **旋转**：原生 `rotateDevice` + 读取 `mCurrentRotation`，失败时强制旋转兜底，会话结束恢复原设置
- **截屏 / 录屏**：截屏自动复制到剪贴板并保存截屏目录（右键可打开）；录屏基于 `canvas.captureStream + MediaRecorder`

### 🧰 工具箱（独立功能窗口）
| 工具 | 说明 |
|---|---|
| 📦 应用管理 | 设备端 `app_process + 小 dex` 获取应用名与图标，本地按设备缓存；失败仅显示包名。支持停用/启用、清数据、卸载（二次确认）、安装 APK |
| 📋 实时日志 | logcat 流式查看，级别筛选 V/I/D/W/E/F（默认高亮 D/W/E/F），记住上次筛选 |
| 📁 设备文件 | 浏览 / 上传 / 下载 / 新建 / 删除；上传走 `adb exec-in` 二进制安全流，带进度、重试与失败汇总；下载带进度与完整文件名 |
| 💻 ADB 终端 | 直接执行 adb shell 命令 |
| 📈 性能监控 | CPU / 内存 / FPS 采样 |
| ℹ️ 设备信息 · 📥 安装应用 · ⬆️ 上传文件 | 其余常用能力窗口 |

### 📦 打包形态
- **便携版**：单 exe，首次运行 7za 多线程解压初始化，之后走本地缓存秒开
- **安装版**：NSIS 一键安装

---

## 🚀 快速开始

> 需要 **Windows 10/11 x64**，无需系统 ADB。

```powershell
git clone -b main git@gitee.com:id0911/device-desk.git
cd device-desk
npm install
npm run dev        # 构建并启动
```

## 🛠️ 开发与构建

```powershell
npm run typecheck  # tsc --noEmit 类型检查
npm run build      # esbuild 主进程 + vite 渲染层
npm run dev        # 构建并启动 Electron
```

### 打包

```powershell
# 国内网络建议设置镜像
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"

npm run pack:dir        # 生成 release/win-unpacked
npm run pack:portable   # 7za payload + NSIS 生成便携单 exe（约 3 分钟）
npm run pack:nsis       # 安装版
```

产物：`release/DeviceDesk-<version>-portable.exe`（便携版）、`release/DeviceDesk-<version>-setup.exe`（安装版）。便携版打包依赖 electron-builder 缓存中的 `7za.exe` 与 `makensis.exe`。

## 📁 目录结构

```
src/main/            主进程（TypeScript）
  index.ts           入口、窗口与 IPC
  mirror.ts          投屏会话管理（每设备共享会话、GOP 缓存、广播）
  tools.ts           工具箱能力（文件/应用/日志/终端/性能/安装/截屏…）
  appicons.ts        应用名/图标 dex 服务（推送、执行、拉取、缓存）
  devices.ts         设备列表与信息
  adb.ts             内置 adb.exe 封装
  settings.ts        设置持久化
  apkmeta.ts         旧版 APK 名称解析（已不引用，保留）
src/preload/         preload 桥接
src/renderer/        React 渲染层（组件、工具窗口、样式）
src/shared/          IPC 类型定义
resources/           adb.exe / scrcpy-server-v4.1 / dd_icons.dex / DLL / 图标 / 许可
tools/iconhelper/    应用名与图标 dex helper（Java 源码、build.ps1、README、预览图）
scripts/             build-main.mjs / pack-portable.mjs / test-mirror.mjs
build/               portable.nsi、图标
docs/screenshots/    README 截图
```

> 不入库：`node_modules/`、`dist/`、`release/`、`build/payload.7z`

## 🧩 应用名/图标 dex helper

`tools/iconhelper/` 提供 Java 源码与 `build.ps1`（javac + d8，需要 Android SDK build-tools）。编译产物 `classes.dex` 由 `scripts/build-main.mjs` 自动同步到 `resources/dd_icons.dex` 并随 `extraResources` 进包。

```bash
# 设备端运行方式
CLASSPATH=/data/local/tmp/dd_icons.dex app_process /system/bin com.devicedesk.iconhelper.IconHelper /data/local/tmp/dd_icons.zip 96
```

输出 `index.tsv`（包名、应用名、versionCode）与 96px PNG 图标，详见 [`tools/iconhelper/README.md`](tools/iconhelper/README.md)。

---

## 🤝 开源致谢

本项目的实现离不开以下优秀开源项目，在此致谢（各项目版权归其作者所有）：

| 项目 | 用途 | 许可 |
|---|---|---|
| [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy) | 投屏核心：`scrcpy-server` 4.1（视频推流、控制通道） | Apache-2.0 |
| [Tango ADB](https://github.com/yume-chan/ya-webadb)（`@yume-chan/adb`、`@yume-chan/adb-scrcpy`、`@yume-chan/scrcpy`、`@yume-chan/scrcpy-decoder-webcodecs` 等） | ADB 协议、scrcpy 协议封装与 WebCodecs H.264 解码渲染 | MIT |
| [Electron](https://github.com/electron/electron) | 桌面应用运行时 | MIT |
| [React](https://github.com/facebook/react) | 界面框架 | MIT |
| [Vite](https://github.com/vitejs/vite) / [esbuild](https://github.com/evanw/esbuild) | 前端构建、主进程打包 | MIT |
| [TypeScript](https://github.com/microsoft/TypeScript) | 类型系统 | Apache-2.0 |
| [electron-builder](https://github.com/electron-userland/electron-builder) | Windows 打包 | MIT |
| [Android Platform-Tools (adb)](https://developer.android.com/tools/releases/platform-tools) | 内置 ADB 客户端 | Apache-2.0 |
| [node-qrcode](https://github.com/soldair/node-qrcode) | 无线调试配对二维码 | MIT |
| [7-Zip](https://www.7-zip.org/) | 便携版 payload 压缩与解压（`7za`） | LGPL-2.1-or-later |
| [NSIS](https://nsis.sourceforge.io/) | 便携版启动器 / 安装包 | zlib/libpng |
| [Android SDK Build-Tools](https://developer.android.com/tools/releases/build-tools) | 编译 `dd_icons.dex`（d8） | Android SDK License |

应用名/图标 dex 方案思路参考了社区开源实践：[BlassGO/App_Manager](https://github.com/BlassGO)、airadb、Deskport（均为各自作者作品）。

## 📄 许可

本项目基于 [MIT](package.json) 许可开源。第三方组件的许可与版权见其各自仓库及 `resources/LICENSE-scrcpy.txt`。