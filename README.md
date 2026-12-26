# DeviceDesk · 设备投屏助手（Tauri 2 版）

Android 设备投屏与工具箱桌面应用（Windows 10/11 x64）的 Tauri 2 重写版：目标是与 Electron 版 1.3.2 功能对齐，同时保留 **单 exe 约 12MB、启动 0.1–0.4s** 的轻量形态。

前端复用 React 19 + TypeScript + Vite 界面与 `@yume-chan/scrcpy-decoder-webcodecs` 解码器；后端用 Rust 自研 scrcpy 4.1 协议客户端与 ADB 工具层，视频流经本地 WebSocket 送入 WebView 的 WebCodecs 解码渲染。

> 仓库分支说明：`tauri` = 本分支（Tauri 版，独立历史）；`main` = Electron 版（功能完整参考实现）。

## 截图

设备列表 / 投屏 + 右键菜单 / 键盘输入与剪贴板同步

| ![设备列表](docs/screenshots/home.png) | ![右键菜单](docs/screenshots/mirror-context-menu.png) | ![输入](docs/screenshots/input-and-clipboard.png) |
|---|---|---|

（以上为 0.2.0 开发中实测截图。）

## 当前状态（0.2.0，开发中）

0.1.0 MVP 已完成并验证：设备列表、投屏窗口、触控、键盘退格、底栏导航键、旋转与退出清理。
0.2.0 正在按 Electron 1.3.2 逐项对齐（源码结构已就位，处于开发/验证中，以实际构建与实测为准）：

- **单 exe 自包含**：`src-tauri/src/adb.rs` 用 `include_bytes!` 内嵌 `adb.exe`、`AdbWinApi.dll`、`AdbWinUsbApi.dll`、`scrcpy-server-v4.1`、`dd_icons.dex`，首次运行释放到 `%LOCALAPPDATA%\DeviceDeskTauri\runtime-<version>\`
- **多窗口**：主窗口（设备列表 + 标签页）/ 独立投屏窗口 / 工具窗口；同一设备多窗口共享会话、GOP 缓存补发
- **输入与剪贴板**：触控、滚轮、键盘输入（剪贴板粘贴、中文输入法、退格/回车/方向键/Ctrl 快捷键）、手机↔电脑剪贴板同步
- **底部导航键**：返回/主页/多任务/电源，可收起、右键唤出、持久化；整套右键菜单
- **旋转、截屏（自动复制剪贴板）、录屏、设置页**
- **工具箱**：设备信息、应用管理（dex 取应用名/图标、本地缓存、失败仅显示包名、清数据/卸载二次确认）、实时日志、文件浏览（上传 `adb exec-in` 流式+进度）、ADB 终端、性能监控、安装 APK、无线 ADB 连接与二维码配对

## 目录结构

```
src/                前端（React + TS）
  App.tsx / main.tsx
  components/       HomeView、MirrorView、MirrorWindow、TabStrip、TitleBar、StatusBar、
                    ContextMenu、AddDeviceDialog、SettingsDialog、ToolWindow、tools/*
  mirror.ts         投屏渲染、输入映射、WebCodecs 解码
  api.ts / toast.ts / util.ts / styles.css ...
  shared/types.ts   与后端共享的类型
src-tauri/          后端（Rust / Tauri 2）
  src/main.rs       入口
  src/lib.rs        窗口、AppState、IPC 注册
  src/adb.rs        内嵌运行时释放 + adb 命令封装
  src/devices.rs    设备发现与信息
  src/mirror.rs     scrcpy 4.1 会话管理（视频/控制通道）
  src/ws.rs         本地 WebSocket 推流
  src/appicons.rs   应用名/图标 dex 服务与缓存
  src/tools.rs      工具箱能力（文件/应用/日志/终端/性能/安装…）
  src/settings.rs   设置持久化
  src/ipc.rs        通用 IPC 命令
  resources/        adb.exe、AdbWinApi/UsbApi.dll、scrcpy-server-v4.1、dd_icons.dex（构建时内嵌）
  icons/            应用图标
```

不入库：`node_modules/`、`dist/`、`src-tauri/target/`、`src-tauri/gen/`、`shots/`、`*.log`。

## 环境要求

- Windows 10/11 x64，系统自带 **WebView2 Runtime**（Win11 自带，Win10 多数已有）
- Node.js 22+ 与 npm
- Rust stable（`x86_64-pc-windows-msvc`）+ MSVC Build Tools + Windows SDK
- 国内网络可在 `~/.cargo/config.toml` 配置 rsproxy 镜像；Rust 安装可用 `RUSTUP_DIST_SERVER=https://rsproxy.cn`

## 开发与构建

```powershell
npm install

npm run dev                           # 仅前端（vite，:1420）
npm run tauri dev                     # 开发模式运行
npx tsc --noEmit                      # 类型检查
npm run build                         # vite 构建前端

npm run tauri build -- --no-bundle    # release exe：src-tauri/target/release/device-desk-tauri.exe
```

- 发布产物为单个自包含 exe（内嵌 adb/scrcpy/dex），首次运行释放约 9MB 运行时到 `%LOCALAPPDATA%\DeviceDeskTauri\runtime-<version>\`，之后直接使用缓存。
- 如需 NSIS 安装包：`npm run tauri build`（`tauri.conf.json` 已配置 `nsis` / `installMode: currentUser`）。

## 已知事项

- 依赖系统 WebView2 Runtime（无运行时的极老系统需先安装）
- 与 Electron 版的功能对齐进度以分支最新提交与实测为准；设备端验证使用的 scrcpy-server 与 Electron 版一致（4.1）

## 许可

MIT。