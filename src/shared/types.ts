// 主进程与渲染进程共享的数据结构

export interface DeviceInfo {
  serial: string;
  model: string;
  brand: string;
  android: string;
  api: string;
  conn: "usb" | "wifi";
  resolution: string; // "1080 × 2340"
  density: string; // "440 dpi"
  battery: number; // 0-100
  temp: string; // "33.4℃"
  ip: string;
  abi: string;
  storage: string; // "已用 28G / 共 107G"
  ram: string; // "4.2 GB / 7.4 GB"
  kernel: string;
  patch: string;
  uptime: string;
  wakefulness: string;
  online: boolean;
  /** 设备硬件序列号（ro.serialno），USB / ip:port / mDNS 多条传输指向同一台机器时用它去重 */
  hwid?: string;
}

export type MirrorPacket = {
  ptype: "configuration" | "data";
  data: Uint8Array;
  kf?: boolean;
};

export type MirrorEvent =
  | { serial: string; kind: "status"; status: "starting" | "pushing" | "connecting" | "streaming" | "closed" | "error"; message?: string }
  | { serial: string; kind: "meta"; codec: number; deviceName?: string }
  | { serial: string; kind: "size"; width: number; height: number }
  | ({ serial: string; kind: "packet" } & MirrorPacket)
  | { serial: string; kind: "fps"; fps: number }
  | { serial: string; kind: "clipboard"; text: string };

export type ControlMsg =
  | { kind: "touch"; action: "down" | "move" | "up"; x: number; y: number; vw: number; vh: number }
  // 滚轮映射为触摸板滚动（scrollX / scrollY 范围 -1~1）
  | { kind: "scroll"; x: number; y: number; vw: number; vh: number; scrollX: number; scrollY: number }
  | { kind: "key"; keyCode: number; metaState?: number }
  | { kind: "power"; on: boolean }
  | { kind: "rotate" }
  | { kind: "text"; text: string }
  // 将文本写入设备剪贴板并粘贴到当前输入框（支持中文等非 ASCII 文本）
  | { kind: "paste"; text: string }
  | { kind: "stayAwake"; on: boolean };

export interface LogRow {
  t: string; // "16:40:12.345"
  lv: "V" | "D" | "I" | "W" | "E" | "F";
  tag: string;
  msg: string;
}

export interface FsEntry {
  name: string;
  type: "dir" | "file";
  size: number; // bytes, -1 for dir
  mtime: string; // "2026-12-25 16:35"
}

export interface AppEntry {
  pkg: string;
  versionName: string;
  versionCode: string;
  /** 应用显示名（由图标/应用信息 dex 的 index.tsv 异步补发，未到达时为空） */
  label?: string;
  /** 应用图标 data URL（由图标/应用信息 dex 的 PNG 异步补发，未到达时为空） */
  icon?: string;
}

/** 应用管理：异步补发的单个应用的显示名 + 图标 */
export interface AppMeta {
  pkg: string;
  label?: string;
  icon?: string;
}

/** 主进程 → 渲染层： apps:list 返回之后分批补发的应用名 + 图标 */
export interface AppsMetaEvent {
  serial: string;
  apps: AppMeta[];
}

export interface MdnsService {
  name: string;
  type: string; // "_adb-tls-pairing._tcp" | "_adb-tls-connect._tcp" ...
  host: string;
  port: number;
}

export interface PerfSample {
  cpu: number; // 0-100
  cores: number[]; // each 0-100
  memUsedGB: number;
  memTotalGB: number;
  battery: number;
  temp: number; // ℃
  fps: number; // video stream fps
}

export interface InstallEvent {
  serial: string;
  type: "log" | "progress" | "done";
  line?: string;
  value?: number;
  ok?: boolean;
  message?: string;
  elapsed?: number;
}

export interface PushEvent {
  serial: string;
  id: string;
  index: number;
  type: "start" | "progress" | "log" | "done";
  value?: number;
  line?: string;
  ok?: boolean;
  message?: string;
  path?: string;
}

/** 从设备下载到电脑（fs:pull）的进度事件 */
export interface PullEvent {
  serial: string;
  id: string;
  type: "start" | "progress" | "file" | "done";
  /** 当前正在处理的文件名（相对路径） */
  name?: string;
  /** 总体进度 0-100（总量未知时按已完成文件数估算） */
  value?: number;
  loaded?: number;
  total?: number;
  filesDone?: number;
  filesTotal?: number;
  ok?: boolean;
  message?: string;
  fails?: { name: string; error: string }[];
}

export interface ToolWindowDef {
  w: number;
  h: number;
  title: string;
  icon: string;
}

export const TOOL_DEFS: Record<string, ToolWindowDef> = {
  logcat: { icon: "📜", title: "实时日志 (logcat)", w: 800, h: 470 },
  devinfo: { icon: "ℹ️", title: "设备信息", w: 480, h: 560 },
  install: { icon: "📦", title: "安装应用", w: 540, h: 420 },
  push: { icon: "⬆️", title: "上传文件", w: 540, h: 440 },
  files: { icon: "📁", title: "设备文件浏览", w: 690, h: 490 },
  apps: { icon: "🧩", title: "应用管理", w: 590, h: 460 },
  shell: { icon: "⌨️", title: "ADB 终端", w: 600, h: 400 },
  perf: { icon: "📈", title: "性能监控", w: 540, h: 450 },
};

export const KEY_CODES = {
  Home: 3,
  Back: 4,
  Power: 26,
  Copy: 278,
  Cut: 277,
  Paste: 279,
  PowerOrWakeup: 224,
  AppSwitch: 187,
  Wakeup: 224,
} as const;

/** AndroidKeyEventMeta：Ctrl 按下 */
export const META_CTRL_ON = 0x1000;

export interface ElectronApi {
  invoke: (channel: string, ...args: any[]) => Promise<any>;
  on: (channel: string, cb: (payload: any) => void) => () => void;
  platform: string;
}

declare global {
  interface Window {
    desktop: ElectronApi;
  }
}