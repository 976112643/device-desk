<h1 align="center">DeviceDesk · 设备投屏助手 <sub>Tauri 2 版</sub></h1>

<p align="center">
  <b>Android 设备投屏与工具箱桌面应用的 Tauri 2 重写版</b><br/>
  与 Electron 版功能对齐 · 单 exe 约 12MB · 启动 0.1–0.4s
</p>

<p align="center">
  <img alt="version" src="https://img.shields.io/badge/version-0.2.0-blue?style=flat-square">
  <img alt="Tauri" src="https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri&logoColor=white">
  <img alt="Rust" src="https://img.shields.io/badge/Rust-stable-DEA584?style=flat-square&logo=rust&logoColor=white">
  <img alt="WebView2" src="https://img.shields.io/badge/WebView2-Chromium-0078D6?style=flat-square&logo=microsoftedge&logoColor=white">
  <img alt="scrcpy" src="https://img.shields.io/badge/scrcpy--server-4.1-00A98F?style=flat-square">
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D6?style=flat-square&logo=windows&logoColor=white">
  <img alt="license" src="https://img.shields.io/badge/license-MIT-2EA44F?style=flat-square">
</p>

> 前端复用 React 19 + TypeScript 界面与 `@yume-chan/scrcpy-decoder-webcodecs` 解码器；后端用 **Rust 自研 scrcpy 4.1 协议客户端**与 ADB 工具层，视频流经本地 WebSocket 送入 WebView 的 WebCodecs 硬解渲染。
>
> **分支说明**：`tauri` = 本分支（Tauri 版，独立历史）｜`main` = Electron 版（功能完整参考实现）

---

## 📸 界面预览

<p align="center">
  <img src="docs/screenshots/home.png" width="46%" alt="设备列表" />
  <img src="docs/screenshots/mirror-context-menu.png" width="46%" alt="投屏与右键菜单" />
</p>
<p align="center">
  <img src="docs/screenshots/input-and-clipboard.png" width="46%" alt="键盘输入与剪贴板同步" />
</p>

> 以上为 0.2.0 开发中实测截图。

---

## 🚦 当前状态（0.2.0，开发中）

- **0.1.0 MVP 已验证**：设备列表、独立投屏窗口、鼠标与键盘操作、底部导航键、旋转、退出清理
- **0.2.0 全面对齐 Electron 1.3.2（进行中）**：多标签与拖出窗口、多窗口共享投屏、键盘输入与剪贴板互通、底部导航键与右键菜单、旋转、截屏 / 录屏、设置页、各工具窗口、单实例运行、自定义错误页等，以分支最新提交与实测为准

## ✨ 特性一览

### 🧱 轻量小巧，快到起飞
- **约 12MB 的单 exe**（Electron 版约 117MB），0.1–0.4 秒极速启动
- 连接手机所需组件全部内置，首次运行自动释放到本地缓存，之后直接复用
- 仅依赖系统自带的 WebView2 运行环境，清爽不臃肿

### 🖥️ 投屏与窗口
- 主窗口管理设备列表与标签页，投屏可独立成窗，工具箱各功能也拥有专属窗口
- 同一台手机多窗口共享一路画面，新窗口即开即看，流畅不等待
- 无边框标题栏、画面自适应铺满、实时帧率呈现于左上角、手机形占位动画
- 加载异常时呈现统一风格的自定义错误页，体验不打折扣

### 🎮 输入与交互
- **鼠标即手指**：点击、长按、拖动、滚轮滑动一气呵成
- 键盘直接打字，支持中文输入法与常用快捷键
- 手机与电脑剪贴板无缝同步，复制粘贴来去自如
- 底部导航键（返回 / 主页 / 多任务 / 电源）可一键收起、右键随时唤出，状态自动记忆
- 完整右键菜单；一键旋转并与手机方向同步，退出时自动还原手机原来的设置

### 🧰 工具箱
- 设备信息、安装应用、上传文件等常用窗口一应俱全
- 应用管理：清晰呈现已安装应用的名称与图标，支持清除数据、卸载（二次确认）等操作
- 实时日志：按级别筛选，自动记住上次的筛选条件
- 设备文件：浏览、上传（进度清晰可见）、下载、新建、删除手机文件
- ADB 终端、性能监控（CPU / 内存 / 帧率）
- 无线 ADB 连接与扫码配对、设置页

---

## 📁 目录结构

```
src/                前端（React 19 + TypeScript + Vite）
  App.tsx / main.tsx
  components/       HomeView、MirrorView、MirrorWindow、TabStrip、TitleBar、StatusBar、
                    ContextMenu、AddDeviceDialog、SettingsDialog、ToolWindow、tools/*
  mirror.ts         投屏渲染、输入映射、WebCodecs 解码
  api.ts / toast.ts / util.ts / styles.css …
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
docs/screenshots/    README 截图
```

> 不入库：`node_modules/`、`dist/`、`src-tauri/target/`、`src-tauri/gen/`、`shots/`、`*.log`

## 🧰 环境要求

- Windows 10/11 x64，系统自带 **WebView2 Runtime**（Win11 自带，Win10 多数已有）
- Node.js 22+ 与 npm
- Rust stable（`x86_64-pc-windows-msvc`）+ MSVC Build Tools + Windows SDK
- 国内网络可在 `~/.cargo/config.toml` 配置 rsproxy 镜像；安装 Rust 可用 `RUSTUP_DIST_SERVER=https://rsproxy.cn`

## 🚀 开发与构建

```powershell
git clone -b tauri git@gitee.com:id0911/device-desk.git
cd device-desk
npm install

npm run dev                           # 仅前端（vite，:1420）
npm run tauri dev                     # 开发模式运行
npx tsc --noEmit                      # 类型检查
npm run build                         # vite 构建前端

npm run tauri build -- --no-bundle    # release exe：src-tauri/target/release/device-desk-tauri.exe
npm run tauri build                   # NSIS 安装包（currentUser）
```

> release 构建加载内嵌前端资源，不依赖 `localhost:1420`；dev 模式才使用 vite 开发服务器。

## ⚠️ 已知事项

- 依赖系统 WebView2 Runtime（无运行时的极老系统需先安装）
- 与 Electron 版的功能对齐进度以分支最新提交与实测为准；设备端使用与 Electron 版一致的 `scrcpy-server 4.1`
- 应用名/图标 dex 与 Electron 版同源（`dd_icons.dex`，由 Electron 仓库 `tools/iconhelper` 编译同步）

---

## 🤝 开源致谢

本项目的实现离不开以下优秀开源项目，在此致谢（各项目版权归其作者所有）：

| 项目 | 用途 | 许可 |
|---|---|---|
| [Tauri](https://github.com/tauri-apps/tauri) | 桌面应用框架（Rust 后端 + WebView2 前端） | MIT / Apache-2.0 |
| [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy) | 投屏核心：`scrcpy-server` 4.1（视频推流、控制通道） | Apache-2.0 |
| [Tango ADB](https://github.com/yume-chan/ya-webadb)（`@yume-chan/scrcpy`、`@yume-chan/scrcpy-decoder-webcodecs`） | scrcpy 协议类型/选项与 WebCodecs H.264 解码渲染 | MIT |
| [React](https://github.com/facebook/react) | 界面框架 | MIT |
| [Vite](https://github.com/vitejs/vite) | 前端构建 | MIT |
| [TypeScript](https://github.com/microsoft/TypeScript) | 类型系统 | Apache-2.0 |
| [Android Platform-Tools (adb)](https://developer.android.com/tools/releases/platform-tools) | 内置 ADB 客户端 | Apache-2.0 |
| [node-qrcode](https://github.com/soldair/node-qrcode) | 无线调试配对二维码 | MIT |
| [Microsoft Edge WebView2](https://learn.microsoft.com/microsoft-edge/webview2/) | 系统 WebView 运行时 | Microsoft 许可 |
| Rust 生态（`tokio`、`tokio-tungstenite`、`serde`、`futures-util`、`arboard`、`flate2`、`rfd`、`chrono`、`base64`、`urlencoding`、`tauri-plugin-single-instance` 等） | 异步运行时、WebSocket、剪贴板、文件对话框、解压、单实例等 | MIT / Apache-2.0（各 crate 以其声明为准） |
| [Android SDK Build-Tools](https://developer.android.com/tools/releases/build-tools) | 编译 `dd_icons.dex`（d8，见 Electron 仓库 `tools/iconhelper`） | Android SDK License |

应用名/图标 dex 方案思路参考了社区开源实践：[BlassGO/App_Manager](https://github.com/BlassGO)、airadb、Deskport（均为各自作者作品）。

## 📄 许可

本项目基于 [MIT](./LICENSE) 许可开源。第三方组件的许可与版权见其各自仓库；内置 scrcpy 服务端的 Apache-2.0 许可见 [`src-tauri/resources/LICENSE-scrcpy.txt`](src-tauri/resources/LICENSE-scrcpy.txt)。