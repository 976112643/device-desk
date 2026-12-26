// 设备发现与信息采集：Tango AdbServerClient 枚举设备 + 内置 adb.exe 采集属性
import { AdbServerClient } from "@yume-chan/adb";
import { AdbServerNodeJsTcpConnector } from "@yume-chan/adb-server-node-tcp";
import type { DeviceInfo } from "../shared/types";
import { shell } from "./adb";

const INFO_CMD = [
  "echo @@model; getprop ro.product.model",
  "echo @@hwid; getprop ro.serialno",
  "echo @@brand; getprop ro.product.brand",
  "echo @@android; getprop ro.build.version.release",
  "echo @@api; getprop ro.build.version.sdk",
  "echo @@abi; getprop ro.product.cpu.abi",
  "echo @@kernel; uname -r",
  "echo @@patch; getprop ro.build.version.security_patch",
  "echo @@res; wm size",
  "echo @@den; wm density",
  "echo @@batt; dumpsys battery | grep -E 'level|temperature'",
  "echo @@mem; head -3 /proc/meminfo",
  "echo @@storage; df -h /data | tail -1",
  "echo @@ip; ip -4 addr show wlan0 2>/dev/null | grep inet",
  "echo @@wake; dumpsys power | grep -E 'mWakefulness='",
  "echo @@uptime; cat /proc/uptime",
  "echo @@end",
].join("; ");

function parseSections(out: string): Record<string, string> {
  const sections: Record<string, string[]> = {};
  let cur = "";
  for (const raw of out.split(/\r?\n/)) {
    const m = /^@@(\w+)\s*$/.exec(raw.trim());
    if (m) {
      cur = m[1]!;
      sections[cur] = [];
      continue;
    }
    if (cur) sections[cur]!.push(raw);
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(sections)) result[k] = v.join("\n").trim();
  return result;
}

function fmtUptime(raw: string): string {
  const sec = parseFloat(raw.trim().split(/\s+/)[0] || "0");
  if (!isFinite(sec) || sec <= 0) return "—";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分钟`;
}

export function minimalInfo(serial: string): DeviceInfo {
  return {
    serial,
    model: serial,
    brand: "",
    android: "—",
    api: "—",
    conn: serial.includes(":") ? "wifi" : "usb",
    resolution: "—",
    density: "—",
    battery: 0,
    temp: "—",
    ip: serial.includes(":") ? serial.split(":")[0]! : "—",
    abi: "—",
    storage: "—",
    ram: "—",
    kernel: "—",
    patch: "—",
    uptime: "—",
    wakefulness: "—",
    online: true,
  };
}

export async function fetchDeviceInfo(serial: string): Promise<DeviceInfo> {
  const base = minimalInfo(serial);
  const res = await shell(serial, INFO_CMD, { timeout: 12000 });
  const s = parseSections(res.stdout);
  if (res.code !== 0 && !s.model) {
    throw new Error((res.stderr || res.stdout || "adb 获取设备信息失败").trim());
  }

  const info: DeviceInfo = { ...base };
  if (s.model) info.model = s.model.split("\n")[0]!.trim();
  if (s.hwid) {
    const hw = s.hwid.split("\n")[0]!.trim();
    if (hw && !/\s/.test(hw)) info.hwid = hw;
  }
  if (s.brand) info.brand = s.brand.split("\n")[0]!.trim();
  if (s.android) info.android = s.android.split("\n")[0]!.trim();
  if (s.api) info.api = s.api.split("\n")[0]!.trim();
  if (s.abi) info.abi = s.abi.split("\n")[0]!.trim();
  if (s.kernel) info.kernel = s.kernel.split("\n")[0]!.trim();
  if (s.patch) info.patch = s.patch.split("\n")[0]!.trim();
  if (s.wake) {
    const m = /mWakefulness=(\w+)/.exec(s.wake);
    info.wakefulness = m ? m[1]! : "—";
  }
  if (s.uptime) info.uptime = fmtUptime(s.uptime);

  // 分辨率：优先 Override size，其次 Physical size
  if (s.res) {
    const ov = /Override size:\s*(\d+)x(\d+)/.exec(s.res);
    const ph = /Physical size:\s*(\d+)x(\d+)/.exec(s.res);
    const m = ov || ph;
    if (m) info.resolution = `${m[1]} × ${m[2]}`;
  }
  if (s.den) {
    const m = /(?:Override|Physical) density:\s*(\d+)/.exec(s.den);
    if (m) info.density = `${m[1]} dpi`;
  }
  if (s.batt) {
    const lv = /level:\s*(\d+)/.exec(s.batt);
    const tp = /temperature:\s*(-?\d+)/.exec(s.batt);
    if (lv) info.battery = parseInt(lv[1]!, 10);
    if (tp) info.temp = `${(parseInt(tp[1]!, 10) / 10).toFixed(1)}℃`;
  }
  if (s.mem) {
    const tot = /MemTotal:\s*(\d+)/.exec(s.mem);
    const avail = /MemAvailable:\s*(\d+)/.exec(s.mem);
    const free = /MemFree:\s*(\d+)/.exec(s.mem);
    if (tot) {
      const totalGB = parseInt(tot[1]!, 10) / 1048576;
      const availKB = avail ? parseInt(avail[1]!, 10) : free ? parseInt(free[1]!, 10) : 0;
      const usedGB = totalGB - availKB / 1048576;
      info.ram = `${usedGB.toFixed(1)} GB / ${totalGB.toFixed(1)} GB`;
    }
  }
  if (s.storage) {
    const line = s.storage.split("\n").find((l) => l.trim().length > 0);
    if (line) {
      const t = line.trim().split(/\s+/);
      // Filesystem Size Used Avail Use% Mounted
      if (t.length >= 5) info.storage = `已用 ${t[2]} / 共 ${t[1]}`;
    }
  }
  if (s.ip) {
    const m = /inet\s+(\d+\.\d+\.\d+\.\d+)/.exec(s.ip);
    if (m) info.ip = m[1]!;
  }
  return info;
}

/** 同一台设备多条传输时的代表优先级：USB(0) → ip:port(1) → mDNS 自动连接(2) */
function transportRank(serial: string): number {
  if (/_adb-tls-connect|\s/.test(serial)) return 2;
  if (/^.+:\d+$/.test(serial)) return 1;
  return 0;
}

/** 设备管理：枚举 + 缓存 + 热插拔轮询 */
export class DeviceManager {
  private server: AdbServerClient;
  private cache = new Map<string, DeviceInfo>();
  private lastKey = "";

  constructor() {
    this.server = new AdbServerClient(
      new AdbServerNodeJsTcpConnector({ host: "127.0.0.1", port: 5037 }),
    );
  }

  getServer(): AdbServerClient {
    return this.server;
  }

  /** 向 adb server 查询当前在线设备 serial 列表 */
  async listOnlineSerials(): Promise<string[]> {
    const devs = await this.server.getDevices();
    return devs.filter((d) => d.state === "device").map((d) => d.serial);
  }

  private refreshing: Promise<DeviceInfo[]> | null = null;

  /** 重新采集全部在线设备的信息（单飞：并发调用复用同一次刷新） */
  refreshAll(): Promise<DeviceInfo[]> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.doRefreshAll().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefreshAll(): Promise<DeviceInfo[]> {
    let serials: string[];
    try {
      serials = await this.listOnlineSerials();
    } catch {
      // adb server 偶发查询失败（如正在推送文件/启动会话）时保留上一次的列表，不要清空成“无设备”
      return [...this.cache.values()].filter((d) => d.online);
    }
    this.lastKey = serials.slice().sort().join("|");
    const results = await Promise.all(
      serials.map(async (serial) => {
        try {
          const info = await fetchDeviceInfo(serial);
          info.online = true;
          this.cache.set(serial, info);
          return info;
        } catch {
          const old = this.cache.get(serial);
          if (old) {
            old.online = true;
            return old;
          }
          return minimalInfo(serial);
        }
      }),
    );
    // 同一台手机可能同时有多条传输：USB、adb connect 的 ip:port、adb 自带 mDNS 自动连接的
    // adb-xxx._adb-tls-connect._tcp（甚至重开无线调试后残留的旧端口）。按硬件序列号合并成一张卡片，
    // 代表优先 USB → ip:port → mDNS。
    const byDevice = new Map<string, DeviceInfo>();
    for (const info of results) {
      if (!info.online) continue;
      const key = info.hwid ? `hw:${info.hwid}` : `serial:${info.serial}`;
      const cur = byDevice.get(key);
      if (!cur || transportRank(info.serial) < transportRank(cur.serial)) byDevice.set(key, info);
    }
    const visible = new Set([...byDevice.values()].map((d) => d.serial));
    for (const [serial, info] of this.cache) info.online = visible.has(serial);
    return [...byDevice.values()].sort((a, b) => a.serial.localeCompare(b.serial));
  }

  /** 轮询：返回 true 表示设备集合发生变化 */
  async pollChanged(): Promise<boolean> {
    try {
      const serials = await this.listOnlineSerials();
      const key = serials.slice().sort().join("|");
      if (key !== this.lastKey) return true;
      // 在线集合没变时也刷新单台的状态? 不需要
      return false;
    } catch {
      return false;
    }
  }

  async getInfo(serial: string): Promise<DeviceInfo> {
    const info = await fetchDeviceInfo(serial);
    info.online = true;
    this.cache.set(serial, info);
    return info;
  }

  getCached(serial: string): DeviceInfo | undefined {
    return this.cache.get(serial);
  }

  getAllCached(): DeviceInfo[] {
    return [...this.cache.values()];
  }
}