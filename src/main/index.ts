// Electron 主进程入口：主窗口（设备列表）+ 独立 OS 子窗口（投屏 / 工具）、设备轮询、全部 IPC 服务注册
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, screen, shell as electronShell } from "electron";
import path from "node:path";
import fs from "node:fs";
import { adb, resourcesDir, startAdbServer } from "./adb";
import { AppIconService } from "./appicons";
import { DeviceManager } from "./devices";
import { MirrorManager } from "./mirror";
import { settingsView, updateSettings, type AppSettings } from "./settings";
import {
  LogcatManager,
  adbConnect,
  adbMdnsServices,
  adbPair,
  appAction,
  fsDelete,
  fsList,
  fsMkdir,
  fsPull,
  installApk,
  listApps,
  perfSample,
  pushFiles,
  saveRecording,
  saveTextFile,
  screenshotDir,
  takeScreenshot,
} from "./tools";
import { TOOL_DEFS, type ControlMsg, type MirrorEvent } from "../shared/types";

let mainWindow: BrowserWindow | null = null;
const childWindows = new Map<string, BrowserWindow>();
let deviceManager: DeviceManager;
let mirrorManager: MirrorManager;
let logcatManager: LogcatManager;
const appIconService = new AppIconService();
let pollTimer: NodeJS.Timeout | undefined;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

/* ============================================================ 窗口与消息 ============================================================ */

function indexHtml(): string {
  return path.join(app.getAppPath(), "dist", "renderer", "index.html");
}
function preloadFile(): string {
  return path.join(app.getAppPath(), "dist", "preload", "index.cjs");
}
function iconFile(): string | undefined {
  const f = path.join(resourcesDir(), "icon.ico");
  return fs.existsSync(f) ? f : undefined;
}
function webPreferences(): Electron.WebPreferences {
  return {
    preload: preloadFile(),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false,
    spellcheck: false,
    backgroundThrottling: false,
  };
}

/** 广播给所有窗口（主窗口 + 独立投屏/工具窗口） */
function broadcast(channel: string, payload: unknown) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

function sendToWebContents(wc: Electron.WebContents, channel: string, payload: unknown) {
  try {
    if (!wc.isDestroyed()) wc.send(channel, payload);
  } catch {}
}

function hardenWindow(win: BrowserWindow) {
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    minWidth: 780,
    minHeight: 520,
    frame: false,
    backgroundColor: "#0c0f15",
    show: false,
    title: "设备投屏助手",
    icon: iconFile(),
    webPreferences: webPreferences(),
  });
  Menu.setApplicationMenu(null);
  hardenWindow(mainWindow);
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  void mainWindow.loadFile(indexHtml());

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  mainWindow.webContents.on("did-finish-load", () => {
    void refreshDevicesAndNotify();
  });
}

/** 独立于设备列表窗口的真实系统窗口：每个投屏设备 / 每个工具各一个 */
function openChildWindow(
  key: string,
  opts: { w: number; h: number; minW: number; minH: number; title: string; query: Record<string, string> },
): BrowserWindow {
  const exist = childWindows.get(key);
  if (exist && !exist.isDestroyed()) {
    if (exist.isMinimized()) exist.restore();
    exist.show();
    exist.focus();
    return exist;
  }
  const win = new BrowserWindow({
    width: opts.w,
    height: opts.h,
    minWidth: opts.minW,
    minHeight: opts.minH,
    frame: false,
    backgroundColor: "#0c0f15",
    show: false,
    title: opts.title,
    icon: iconFile(),
    webPreferences: webPreferences(),
  });
  hardenWindow(win);
  win.once("ready-to-show", () => win.show());
  void win.loadFile(indexHtml(), { query: opts.query });
  win.on("closed", () => {
    if (childWindows.get(key) === win) childWindows.delete(key);
  });
  childWindows.set(key, win);
  return win;
}

function openMirrorWindow(serial: string, anchor?: { x: number; y: number }): BrowserWindow {
  const key = `mirror:${serial}`;
  const exist = childWindows.get(key);
  if (exist && !exist.isDestroyed()) {
    if (exist.isMinimized()) exist.restore();
    exist.show();
    exist.focus();
    return exist;
  }
  const d = deviceManager.getCached(serial);
  // 像浏览器把标签拖出那样：新窗口标题栏正好落在鼠标下方（鼠标停在标题文字附近），
  // 窗口高度按鼠标下方剩余空间收缩，保证标题不会因为贴底被顶走
  let pos = { x: undefined as number | undefined, y: undefined as number | undefined };
  let initH = 860;
  try {
    const pt = anchor ?? screen.getCursorScreenPoint();
    const wa = screen.getDisplayNearestPoint(pt).workArea;
    const x = Math.max(wa.x, Math.min(pt.x - 72, wa.x + wa.width - 460));
    const y = Math.max(wa.y, Math.min(pt.y - 16, wa.y + wa.height - 480));
    const yy = Math.round(y);
    pos = { x: Math.round(x), y: yy };
    initH = Math.max(480, Math.min(860, wa.y + wa.height - yy));
  } catch {}
  const win = openChildWindow(key, {
    w: 460,
    h: initH,
    minW: 320,
    minH: 460,
    title: `${d?.model ?? serial} · 投屏`,
    query: { win: "mirror", serial },
  });
  try {
    if (pos.x !== undefined && pos.y !== undefined) win.setPosition(pos.x, pos.y);
  } catch {}
  return win;
}

function openToolWindow(serial: string, tool: string): BrowserWindow | null {
  const def = TOOL_DEFS[tool];
  if (!def) return null;
  const d = deviceManager.getCached(serial);
  return openChildWindow(`tool:${tool}:${serial}`, {
    w: def.w,
    h: def.h + 38,
    minW: 380,
    minH: 280,
    title: `${def.title} · ${d?.model ?? serial}`,
    query: { win: "tool", serial, tool },
  });
}

async function refreshDevicesAndNotify() {
  try {
    const list = await deviceManager.refreshAll();
    broadcast("devices:changed", list);
    return list;
  } catch {
    return [];
  }
}

function startPolling() {
  let busy = false;
  pollTimer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      if (await deviceManager.pollChanged()) {
        await refreshDevicesAndNotify();
      }
    } catch {
      // ignore
    } finally {
      busy = false;
    }
  }, 2000);
}

/* ============================================================ IPC ============================================================ */

function registerIpc() {
  /* ---------- 窗口控制（作用于发起调用的那个窗口） ---------- */
  const callerWin = (e: Electron.IpcMainInvokeEvent): BrowserWindow | null =>
    BrowserWindow.fromWebContents(e.sender);
  ipcMain.handle("win:minimize", (e) => callerWin(e)?.minimize());
  ipcMain.handle("win:toggleMaximize", (e) => {
    const w = callerWin(e);
    if (!w) return false;
    if (w.isMaximized()) w.unmaximize();
    else w.maximize();
    return w.isMaximized();
  });
  ipcMain.handle("win:close", (e) => callerWin(e)?.close());
  ipcMain.handle("win:toggleFullscreen", (e) => {
    const w = callerWin(e);
    if (!w) return false;
    const next = !w.isFullScreen();
    w.setFullScreen(next);
    return next;
  });
  ipcMain.handle("win:isFullscreen", (e) => callerWin(e)?.isFullScreen() ?? false);
  ipcMain.handle("win:setAlwaysOnTop", (e, flag: boolean) => {
    const w = callerWin(e);
    if (!w) return false;
    w.setAlwaysOnTop(!!flag);
    return w.isAlwaysOnTop();
  });
  ipcMain.handle("win:isAlwaysOnTop", (e) => callerWin(e)?.isAlwaysOnTop() ?? false);
  ipcMain.handle("win:openMirror", (e, serial: string, pos?: { x?: number; y?: number }) => {
    let anchor: { x: number; y: number } | undefined;
    if (pos && typeof pos.x === "number" && typeof pos.y === "number") {
      const src = callerWin(e);
      const b = src?.getBounds();
      if (b) anchor = { x: b.x + pos.x, y: b.y + pos.y };
    }
    openMirrorWindow(serial, anchor);
    return { ok: true };
  });
  ipcMain.handle("win:setTitle", (e, title: string) => {
    callerWin(e)?.setTitle(String(title ?? ""));
    return true;
  });
  ipcMain.handle("win:getSize", (e) => callerWin(e)?.getSize() ?? [0, 0]);
  ipcMain.handle("win:setSize", (e, w: number, h: number) => {
    const win = callerWin(e);
    if (!win) return false;
    win.setSize(Math.max(100, Math.round(w)), Math.max(100, Math.round(h)));
    return true;
  });
  /** 按画面宽高比调整窗口内容区尺寸（去掉黑边，画面正好铺满窗口；限制在当前屏幕工作区内） */
  ipcMain.handle("win:fitAspect", (e, w: number, h: number) => {
    const win = callerWin(e);
    if (!win || !(w > 0 && h > 0)) return false;
    try {
      const b = win.getBounds();
      const wa = screen.getDisplayMatching(b).workArea;
      const aspect = w / h;
      const [, ch] = win.getContentSize();
      const titleH = Math.max(0, b.height - ch);
      // 0.6 倍屏宽 / 0.88 倍屏高为上限，同时不超出当前窗口左上角右侧/下方的剩余空间（拖出窗口时标题要留在鼠标下）
      const maxW = Math.max(200, Math.round(Math.min(wa.width * 0.6, wa.x + wa.width - b.x)));
      const maxH = Math.max(260, Math.round(Math.min(wa.height * 0.88, wa.y + wa.height - b.y)));
      let contentH = Math.max(200, Math.round(maxH * 0.94) - titleH);
      let contentW = Math.round(contentH * aspect);
      if (contentW > maxW) {
        contentW = maxW;
        contentH = Math.round(contentW / aspect);
      }
      const minW = 280;
      const minH = 300;
      if (contentW < minW) {
        contentW = minW;
        contentH = Math.round(contentW / aspect);
      }
      if (contentH < minH) {
        contentH = minH;
        contentW = Math.round(contentH * aspect);
      }
      if (contentW > maxW) {
        contentW = maxW;
        contentH = Math.round(contentW / aspect);
      }
      win.setContentSize(Math.max(200, contentW), Math.max(200, contentH));
      return true;
    } catch {
      return false;
    }
  });
  /** 独立投屏窗口的「收回」：在主窗口打开该设备标签，然后关掉当前独立窗口 */
  ipcMain.handle("win:reattachMirror", async (e, serial: string) => {
    const self = callerWin(e);
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      await refreshDevicesAndNotify();
      sendToWebContents(mainWindow.webContents, "ui:openTab", serial);
    }
    if (self && self === childWindows.get(`mirror:${serial}`)) {
      // 等主窗口接上投屏（2 秒宽限期）后再关闭自己
      setTimeout(() => {
        try {
          if (!self.isDestroyed()) self.close();
        } catch {}
      }, 120);
    }
    return { ok: true };
  });
  ipcMain.handle("win:openTool", (_e, serial: string, tool: string) => {
    const w = openToolWindow(serial, tool);
    return { ok: !!w };
  });

  /* ---------- 设备 ---------- */
  ipcMain.handle("devices:list", async () => {
    const cached = deviceManager.getAllCached();
    if (cached.length === 0) return refreshDevicesAndNotify();
    return cached.filter((d) => d.online);
  });
  ipcMain.handle("devices:refresh", () => refreshDevicesAndNotify());
  ipcMain.handle("devices:info", async (_e, serial: string) => {
    try {
      return await deviceManager.getInfo(serial);
    } catch {
      return deviceManager.getCached(serial) ?? null;
    }
  });

  /* ---------- 投屏（按窗口引用计数） ---------- */
  ipcMain.handle("mirror:attach", (e, serial: string) => {
    const wc = e.sender;
    return mirrorManager.attach(serial, wc.id, (ev: MirrorEvent) => {
      sendToWebContents(wc, "mirror:event", ev);
    });
  });
  ipcMain.handle("mirror:detach", (e, serial: string) => {
    mirrorManager.detach(serial, e.sender.id);
    return { ok: true };
  });
  ipcMain.handle("mirror:stop", (_e, serial: string) => mirrorManager.stop(serial));
  ipcMain.handle("mirror:control", (_e, serial: string, msg: ControlMsg) =>
    mirrorManager.control(serial, msg),
  );
  ipcMain.handle("mirror:fps", (_e, serial: string) => mirrorManager.getFps(serial));

  /* ---------- 工具：logcat ---------- */
  ipcMain.handle("logcat:attach", (e, serial: string) => {
    logcatManager.attach(serial, e.sender.id);
    return { ok: true };
  });
  ipcMain.handle("logcat:detach", (e, serial: string) => {
    logcatManager.detach(serial, e.sender.id);
    return { ok: true };
  });

  /* ---------- 工具：安装 APK ---------- */
  ipcMain.handle(
    "install:run",
    (_e, serial: string, apkPath: string, opts: { r?: boolean; d?: boolean; g?: boolean }) => {
      void installApk(serial, apkPath, opts, (ev) => broadcast("install:event", ev));
      return { started: true };
    },
  );

  /* ---------- 工具：上传文件 ---------- */
  ipcMain.handle(
    "push:run",
    (_e, serial: string, files: string[], targetDir: string, id: string) => {
      void pushFiles(serial, files, targetDir, id, (ev) => broadcast("push:event", ev));
      return { started: true };
    },
  );

  /* ---------- 工具：文件浏览 ---------- */
  ipcMain.handle("fs:list", (_e, serial: string, p: string) => fsList(serial, p));
  ipcMain.handle("fs:mkdir", (_e, serial: string, p: string) => fsMkdir(serial, p));
  ipcMain.handle("fs:delete", (_e, serial: string, paths: string[]) => fsDelete(serial, paths));
  ipcMain.handle("fs:pull", (e, serial: string, paths: string[], localDir: string, id?: string) =>
    fsPull(serial, paths, localDir, id ?? "", (ev) => {
      if (!e.sender.isDestroyed()) e.sender.send("pull:event", ev);
    }),
  );

  /* ---------- 工具：应用管理 ---------- */
  ipcMain.handle("apps:list", async (e, serial: string) => {
    // 列表（包名/版本）立即返回；应用名 + 图标由 dex 异步导出后经 "apps:meta" 事件分批补发，不阻塞首屏
    const list = await listApps(serial);
    const wc = e.sender;
    try {
      appIconService.request(serial, list, (meta) =>
        sendToWebContents(wc, "apps:meta", { serial, apps: meta }),
      );
    } catch (err) {
      console.log("[appicons] request failed:", err);
    }
    return list;
  });
  ipcMain.handle(
    "apps:action",
    (_e, serial: string, action: "start" | "stop" | "clear" | "uninstall", pkg: string) =>
      appAction(serial, action, pkg),
  );

  /* ---------- 工具：性能监控 ---------- */
  ipcMain.handle("perf:sample", (_e, serial: string) =>
    perfSample(serial, mirrorManager.getFps(serial)),
  );

  /* ---------- 工具：ADB 终端 ---------- */
  ipcMain.handle("shell:run", async (_e, serial: string, cmd: string) => {
    const started = Date.now();
    const r = await adb(["-s", serial, "shell", cmd], { timeout: 60000 });
    return {
      ok: r.code === 0,
      code: r.code,
      output: `${r.stdout}${r.stderr}`,
      elapsed: Date.now() - started,
    };
  });

  /* ---------- 快捷操作：截屏（保存 + 自动复制到剪贴板）/ 录屏保存 / 打开截屏目录 ---------- */
  ipcMain.handle("shot:take", async (_e, serial: string) => {
    try {
      const r = await takeScreenshot(serial);
      let copied = false;
      try {
        const img = nativeImage.createFromPath(r.path);
        if (!img.isEmpty()) {
          // Electron 45 的 clipboard 为异步 API（ClipboardItem + Blob）
          const png = fs.readFileSync(r.path);
          const blob = new Blob([new Uint8Array(png)], { type: "image/png" });
          await clipboard.write([new ClipboardItem({ "image/png": blob })]);
          copied = true;
        }
      } catch {}
      return { ok: true, ...r, copied };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle("shot:openDir", async () => {
    try {
      const dir = screenshotDir();
      const err = await electronShell.openPath(dir);
      return { ok: !err, dir, error: err || undefined };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle("record:save", (_e, serial: string, ext: string, data: Uint8Array) => {
    try {
      const r = saveRecording(serial, ext, data);
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  /* ---------- 剪贴板（供电脑→手机粘贴 / 手机→电脑同步） ---------- */
  ipcMain.handle("clipboard:readText", async () => {
    try {
      return String((await clipboard.readText()) ?? "");
    } catch {
      return "";
    }
  });
  ipcMain.handle("clipboard:writeText", async (_e, text: string) => {
    try {
      await clipboard.writeText(String(text ?? ""));
      return true;
    } catch {
      return false;
    }
  });

  /* ---------- adb 网络连接：远程地址 / 扫码配对 ---------- */
  ipcMain.handle("adb:connect", (_e, addr: string) => adbConnect(addr));
  ipcMain.handle("adb:pair", (_e, addr: string, code: string) => adbPair(addr, code));
  ipcMain.handle("adb:mdns", () => adbMdnsServices());

  /* ---------- 对话框 / 文件 ---------- */
  ipcMain.handle(
    "dialog:pickFiles",
    async (e, opts: { filters?: { name: string; extensions: string[] }[]; multi?: boolean }) => {
      const parent = callerWin(e) ?? mainWindow;
      if (!parent) return [];
      const r = await dialog.showOpenDialog(parent, {
        properties: opts.multi ? ["openFile", "multiSelections"] : ["openFile"],
        filters: opts.filters,
      });
      return r.canceled ? [] : r.filePaths;
    },
  );
  ipcMain.handle("dialog:pickDirectory", async (e) => {
    const parent = callerWin(e) ?? mainWindow;
    if (!parent) return null;
    const r = await dialog.showOpenDialog(parent, { properties: ["openDirectory", "createDirectory"] });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });
  ipcMain.handle("dialog:saveText", async (e, defaultName: string, content: string) => {
    const parent = callerWin(e) ?? mainWindow;
    if (!parent) return null;
    const r = await dialog.showSaveDialog(parent, {
      defaultPath: path.join(app.getPath("documents"), defaultName),
      filters: [
        { name: "文本文件", extensions: ["txt", "log"] },
        { name: "所有文件", extensions: ["*"] },
      ],
    });
    if (r.canceled || !r.filePath) return null;
    return saveTextFile(r.filePath, content);
  });
  ipcMain.handle("app:showInFolder", (_e, p: string) => {
    electronShell.showItemInFolder(p);
    return true;
  });

  /* ---------- 设置 ---------- */
  ipcMain.handle("settings:get", () => settingsView());
  ipcMain.handle("settings:set", (_e, patch: AppSettings) => {
    updateSettings(patch ?? {});
    const v = settingsView();
    broadcast("settings:changed", v);
    return v;
  });

  /* ---------- 环境信息 ---------- */
  ipcMain.handle("app:info", async () => {
    const v = await adb(["version"]).catch(() => ({ stdout: "" }));
    const adbVer = /Version\s+([\d.]+)/.exec((v as { stdout: string }).stdout)?.[1] ?? "";
    return {
      appVersion: app.getVersion(),
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      adbVersion: adbVer,
      scrcpyServer: "4.1",
      maxSize: process.env.DEVICE_DESK_MAX_SIZE ?? "0",
    };
  });
}

app.whenReady().then(async () => {
  await startAdbServer();
  deviceManager = new DeviceManager();
  mirrorManager = new MirrorManager(deviceManager.getServer(), (ev: MirrorEvent) => {
    if (ev.kind === "clipboard") {
      // 手机上的复制 → 直接写入电脑剪贴板，同时通知各窗口
      clipboard.writeText(ev.text).catch(() => {});
      broadcast("mirror:event", ev);
      return;
    }
    if (ev.kind === "packet") {
      broadcast("mirror:event", { serial: ev.serial, kind: "packet", ptype: ev.ptype, data: ev.data, kf: ev.kf });
    } else {
      broadcast("mirror:event", ev);
    }
  });
  logcatManager = new LogcatManager((serial, rows) => broadcast("logcat:rows", { serial, rows }));

  registerIpc();
  createMainWindow();
  startPolling();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on("web-contents-created", (_e, wc) => {
  wc.on("destroyed", () => {
    try {
      mirrorManager?.dropViewer(wc.id);
    } catch {}
    try {
      logcatManager?.dropViewer(wc.id);
    } catch {}
  });
});

app.on("window-all-closed", () => {
  if (pollTimer) clearInterval(pollTimer);
  logcatManager?.stopAll();
  void mirrorManager?.stopAll();
  app.quit();
});

app.on("before-quit", () => {
  if (pollTimer) clearInterval(pollTimer);
  logcatManager?.stopAll();
  void mirrorManager?.stopAll();
});

// 只保留一个便携实例运行；防止未捕获异常导致进程静默退出
process.on("uncaughtException", (e) => {
  console.error("[main uncaught]", e);
});
process.on("unhandledRejection", (e) => {
  console.error("[main unhandledRejection]", e);
});