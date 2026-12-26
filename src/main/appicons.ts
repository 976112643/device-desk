// 应用信息（显示名 + 图标）：把 resources/dd_icons.dex 推到设备，用 app_process 批量导出 index.tsv + PNG，
// 拉回电脑后按设备缓存（userData/icon-cache/<serial>/），再通过 IPC 事件异步补发给渲染层。
// 任何一步失败都只写主进程日志并跳过（渲染层保持占位 / 包名），不弹错、不影响应用管理其它功能。
// 不拉 APK、不解析 APK：名称与图标全部来自 dex 输出的 index.tsv / <包名>.png。
import { app } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import type { AppEntry, AppMeta } from "../shared/types";
import { adb, ensureDir, resourcesDir } from "./adb";

const ICON_SIZE = 96;
const DEX_REMOTE = "/data/local/tmp/dd_icons.dex";
const ZIP_REMOTE = "/data/local/tmp/dd_icons.zip";
const CACHE_VERSION = 1;
const BATCH = 40;

function log(msg: string) {
  console.log(`[appicons] ${msg}`);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function safeSerial(serial: string): string {
  return String(serial).replace(/[^a-zA-Z0-9_.-]+/g, "_") || "device";
}

function dexFile(): string {
  return path.join(resourcesDir(), "dd_icons.dex");
}

function cacheDir(serial: string): string {
  return path.join(app.getPath("userData"), "icon-cache", safeSerial(serial));
}

function metaFile(dir: string): string {
  return path.join(dir, "icons.json");
}

function isPng(b: Buffer): boolean {
  return b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
}

function isPkgName(s: string): boolean {
  // 普通包名都是至少两段；framework 资源包 "android" 只有一段，也要收（不做路径分隔，安全）
  return /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/.test(s);
}

/* ============================================================ 缓存 ============================================================ */

interface CacheEntry {
  /** dex 导出的 versionCode（index.tsv 第三列），"0"/空 表示未知 */
  vc: string;
  /** 缓存目录内的 PNG 文件名；"" 表示该包没有可用图标（仍然缓存名称） */
  file: string;
  /** 应用显示名（index.tsv 第二列） */
  label: string;
}
interface CacheMeta {
  version: number;
  entries: Record<string, CacheEntry>;
}

function readCache(dir: string): CacheMeta | null {
  try {
    const obj = JSON.parse(fs.readFileSync(metaFile(dir), "utf8")) as CacheMeta;
    if (!obj || obj.version !== CACHE_VERSION || !obj.entries || typeof obj.entries !== "object") return null;
    return obj;
  } catch {
    return null;
  }
}

function iconValid(dir: string, e: CacheEntry | undefined): boolean {
  if (!e) return false;
  if (e.file === "") return true; // 已知无图标，但名称有效
  if (typeof e.file !== "string" || !/^[A-Za-z0-9_.@-]+$/.test(e.file)) return false;
  try {
    const p = path.join(dir, e.file);
    const st = fs.statSync(p);
    if (!st.isFile() || st.size < 64) return false;
    const fd = fs.openSync(p, "r");
    try {
      const head = Buffer.alloc(8);
      fs.readSync(fd, head, 0, 8, 0);
      return isPng(head);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function vcMatches(cached: string, live: string): boolean {
  if (!live) return true;
  if (!cached || cached === "0") return true;
  return cached === live;
}

function cacheValidFor(dir: string, cache: CacheMeta | null, apps: AppEntry[]): boolean {
  if (!cache) return false;
  for (const a of apps) {
    const e = cache.entries[a.pkg];
    if (!e || !vcMatches(e.vc, a.versionCode) || !iconValid(dir, e)) return false;
  }
  return true;
}

/* ============================================================ zip 解析（中央目录 + inflateRaw） ============================================================ */

function readZip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const minEocd = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("zip 损坏：找不到 EOCD");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error("zip 损坏：中央目录异常");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error("zip 损坏：本地文件头异常");
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataOff = localOff + 30 + lNameLen + lExtraLen;
    if (dataOff + compSize > buf.length) throw new Error("zip 损坏：数据越界");
    const comp = buf.subarray(dataOff, dataOff + compSize);
    if (method === 0) out.set(name, Buffer.from(comp));
    else if (method === 8) out.set(name, zlib.inflateRawSync(comp));
    else throw new Error(`zip 不支持的压缩方式：${method}`);
  }
  return out;
}

/** index.tsv：每行 `包名\t应用名\tversionCode` */
function parseIndex(text: string): Map<string, { label: string; vc: string }> {
  const m = new Map<string, { label: string; vc: string }>();
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const p = line.split("\t");
    if (!p[0] || !isPkgName(p[0])) continue;
    m.set(p[0], { label: (p[1] ?? "").trim(), vc: (p[2] ?? "").trim() });
  }
  return m;
}

/* ============================================================ 设备侧：推 dex → 运行 → 拉 zip → 写缓存 ============================================================ */

/** 设备端 dex 不存在或 MD5 不一致才重推（避免每次打开都传一遍） */
async function ensureDex(serial: string): Promise<void> {
  const local = dexFile();
  if (!fs.existsSync(local)) throw new Error(`缺少 ${local}`);
  const localMd5 = crypto.createHash("md5").update(fs.readFileSync(local)).digest("hex");
  let remoteMd5 = "";
  try {
    const chk = await adb(["-s", serial, "shell", `md5sum ${DEX_REMOTE}`], { timeout: 15000 });
    if (chk.code === 0) remoteMd5 = (/([0-9a-f]{32})/i.exec(chk.stdout)?.[1] ?? "").toLowerCase();
  } catch {}
  if (remoteMd5 === localMd5) return;
  log(`${serial}: 推送 dex（设备端 ${remoteMd5 || "不存在"} → ${localMd5}）`);
  const r = await adb(["-s", serial, "push", local, DEX_REMOTE], { timeout: 30000 });
  if (r.code !== 0) throw new Error(`push dex 失败：${(r.stderr || r.stdout).trim().slice(0, 160)}`);
}

/** 跑设备上的 IconHelper 并把 zip 拉回解析成 文件名→Buffer */
async function extractFromDevice(serial: string): Promise<Map<string, Buffer>> {
  await ensureDex(serial);
  const t0 = Date.now();
  const cmd = `CLASSPATH=${DEX_REMOTE} app_process /system/bin com.devicedesk.iconhelper.IconHelper ${ZIP_REMOTE} ${ICON_SIZE}`;
  const run = await adb(["-s", serial, "shell", cmd], { timeout: 90000 });
  const out = `${run.stdout}\n${run.stderr}`.trim();
  const m = /icons_ok=(\d+)\s+icons_fail=(\d+)/.exec(out);
  if (run.code !== 0 || !m) {
    throw new Error(`dex 执行失败（code=${run.code}）：${out.replace(/\s+/g, " ").slice(0, 200)}`);
  }
  log(`${serial}: dex 输出 ${m[0].replace(/\s+/g, " ")}，用时 ${Date.now() - t0}ms`);

  const dir = cacheDir(serial);
  ensureDir(dir);
  const zipLocal = path.join(dir, "_icons.zip");
  try {
    fs.rmSync(zipLocal, { force: true });
    const pulled = await adb(["-s", serial, "pull", ZIP_REMOTE, zipLocal], { timeout: 60000 });
    if (pulled.code !== 0 || !fs.existsSync(zipLocal)) {
      throw new Error(`pull zip 失败：${(pulled.stderr || pulled.stdout).trim().slice(0, 160)}`);
    }
    return readZip(await fsp.readFile(zipLocal));
  } finally {
    try {
      fs.rmSync(zipLocal, { force: true });
    } catch {}
  }
}

async function rebuildCache(serial: string): Promise<CacheMeta> {
  const dir = cacheDir(serial);
  const entries = await extractFromDevice(serial);
  const indexText = entries.get("index.tsv")?.toString("utf8");
  if (!indexText) throw new Error("zip 缺少 index.tsv");
  const index = parseIndex(indexText);
  if (index.size === 0) throw new Error("index.tsv 为空或格式异常");

  ensureDir(dir);
  const meta: CacheMeta = { version: CACHE_VERSION, entries: {} };
  for (const [pkg, row] of index) meta.entries[pkg] = { vc: row.vc, file: "", label: row.label };

  let ok = 0;
  for (const [name, data] of entries) {
    if (!name.endsWith(".png")) continue;
    const pkg = name.slice(0, -4);
    if (!isPkgName(pkg) || !isPng(data)) continue;
    const file = `${pkg}.png`;
    await fsp.writeFile(path.join(dir, file), data);
    const e = meta.entries[pkg] ?? { vc: "", label: "" };
    meta.entries[pkg] = { vc: e.vc, label: e.label, file };
    ok++;
  }
  if (ok === 0) throw new Error("zip 里没有可用 PNG");

  // 清掉不再属于当前缓存的文件
  try {
    const keep = new Set(Object.values(meta.entries).map((e) => e.file).filter(Boolean));
    keep.add("icons.json");
    for (const f of fs.readdirSync(dir)) {
      if (f !== "icons.json" && !keep.has(f)) fs.rmSync(path.join(dir, f), { force: true });
    }
  } catch {}

  const tmp = `${metaFile(dir)}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(meta));
  await fsp.rename(tmp, metaFile(dir));
  log(`${serial}: 缓存重建完成，${ok} 个图标 / ${index.size} 个包 → ${dir}`);
  return meta;
}

/* ============================================================ 对外服务 ============================================================ */

type Job = { apps: AppEntry[]; send: (apps: AppMeta[]) => void };

interface JobState {
  busy: boolean;
  next?: Job;
}

export class AppIconService {
  private states = new Map<string, JobState>();

  /**
   * 异步补发某台设备的应用名 + 图标（按批回调 AppMeta[]）。
   * 不抛错、不阻塞调用方：任何失败只进主进程日志。
   */
  request(serial: string, apps: AppEntry[], send: (apps: AppMeta[]) => void): void {
    let st = this.states.get(serial);
    if (!st) {
      st = { busy: false };
      this.states.set(serial, st);
    }
    if (st.busy) {
      st.next = { apps, send };
      return;
    }
    st.busy = true;
    void this.loop(serial, st, { apps, send });
  }

  private async loop(serial: string, st: JobState, first: Job): Promise<void> {
    let job: Job | undefined = first;
    while (job) {
      st.next = undefined;
      try {
        await this.serve(serial, job);
      } catch (e) {
        log(`${serial}: 跳过图标/应用名（${errText(e)}）`);
      }
      job = st.next;
    }
    st.busy = false;
  }

  private async serve(serial: string, job: Job): Promise<void> {
    const t0 = Date.now();
    const dir = cacheDir(serial);
    let cache = readCache(dir);
    let source: "cache" | "rebuilt" = "cache";
    if (!cacheValidFor(dir, cache, job.apps)) {
      source = "rebuilt";
      log(`${serial}: 缓存未命中/已过期，重新生成（${job.apps.length} 个应用）`);
      cache = await rebuildCache(serial);
    }
    if (!cache) return;

    let sent = 0;
    let batch: AppMeta[] = [];
    for (const a of job.apps) {
      const e = cache.entries[a.pkg];
      if (!e) continue;
      const item: AppMeta = { pkg: a.pkg };
      if (e.label && e.label !== a.pkg) item.label = e.label;
      if (e.file) {
        try {
          const buf = await fsp.readFile(path.join(dir, e.file));
          if (isPng(buf)) item.icon = `data:image/png;base64,${buf.toString("base64")}`;
        } catch {}
      }
      if (!item.label && !item.icon) continue;
      batch.push(item);
      sent++;
      if (batch.length >= BATCH) {
        job.send(batch);
        batch = [];
      }
    }
    if (batch.length) job.send(batch);
    log(`${serial}: ${source === "cache" ? "命中缓存" : "已重建"}，补发 ${sent}/${job.apps.length} 项，用时 ${Date.now() - t0}ms`);
  }
}