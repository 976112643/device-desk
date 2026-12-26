// 工具窗口的后端能力：logcat / 安装 / 上传 / 文件浏览 / 应用管理 / 性能采样 / 截屏 / 保存 / adb 网络连接
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import type {
  AppEntry,
  FsEntry,
  InstallEvent,
  LogRow,
  MdnsService,
  PerfSample,
  PullEvent,
  PushEvent,
} from "../shared/types";
import { adb, ensureDir, execAdbRaw, shq, shell, spawnAdb } from "./adb";
import { getSettings, resolvedScreenshotDir } from "./settings";

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function safeName(s: string): string {
  return s.replace(/[^a-zA-Z0-9_.-]+/g, "_");
}

function stamp(): string {
  const d = new Date();
  const p = (n: number, l = 2) => String(n).padStart(l, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/* ============================================================ logcat ============================================================ */

const LOGCAT_RE =
  /^(\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([A-Za-z])\s+(.*?)\s*:\s?(.*)$/;

function mapLevel(lv: string): LogRow["lv"] {
  switch (lv) {
    case "V":
    case "D":
    case "I":
    case "W":
    case "E":
    case "F":
      return lv;
    case "A":
      return "F";
    default:
      return "V";
  }
}

interface LogcatProc {
  proc: ChildProcess;
  buf: string;
  batch: LogRow[];
  timer: NodeJS.Timeout;
}

export class LogcatManager {
  private procs = new Map<string, LogcatProc>();
  private viewers = new Map<string, Set<number>>();

  constructor(private readonly emit: (serial: string, rows: LogRow[]) => void) {}

  /** 某个窗口开始查看该设备的日志（按查看者引用计数，最后一个离开才停止进程） */
  attach(serial: string, viewerId: number) {
    let set = this.viewers.get(serial);
    if (!set) {
      set = new Set();
      this.viewers.set(serial, set);
    }
    set.add(viewerId);
    this.start(serial);
  }

  detach(serial: string, viewerId: number) {
    const set = this.viewers.get(serial);
    if (!set) return;
    set.delete(viewerId);
    if (set.size === 0) {
      this.viewers.delete(serial);
      this.stop(serial);
    }
  }

  /** 窗口被销毁时清理它持有的全部查看者 */
  dropViewer(viewerId: number) {
    for (const [serial, set] of [...this.viewers]) {
      if (set.delete(viewerId) && set.size === 0) {
        this.viewers.delete(serial);
        this.stop(serial);
      }
    }
  }

  private start(serial: string) {
    if (this.procs.has(serial)) return;
    const proc = spawnAdb(["-s", serial, "logcat", "-v", "threadtime", "-T", "150"]);
    const entry: LogcatProc = {
      proc,
      buf: "",
      batch: [],
      timer: setInterval(() => this.flush(serial), 100),
    };
    this.procs.set(serial, entry);

    const onData = (chunk: Buffer) => {
      entry.buf += chunk.toString("utf8");
      const lines = entry.buf.split(/\r?\n/);
      entry.buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const m = LOGCAT_RE.exec(line);
        if (m) {
          entry.batch.push({
            t: m[2]!,
            lv: mapLevel(m[5]!),
            tag: m[6]!.trim(),
            msg: m[7]!,
          });
        } else if (entry.batch.length > 0) {
          // 续行（堆栈等）并入上一条
          entry.batch[entry.batch.length - 1]!.msg += "\n" + line;
        } else {
          entry.batch.push({ t: "", lv: "V", tag: "", msg: line });
        }
      }
      if (entry.batch.length > 400) this.flush(serial);
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.on("error", (e) => {
      entry.batch.push({ t: "", lv: "E", tag: "device-desk", msg: `logcat 进程错误: ${e.message}` });
      this.flush(serial);
    });
    proc.on("exit", (code) => {
      if (this.procs.get(serial) === entry) {
        entry.batch.push({
          t: "",
          lv: "W",
          tag: "device-desk",
          msg: `logcat 已退出 (code=${code ?? "?"})`,
        });
        this.flush(serial);
        this.stop(serial);
      }
    });
  }

  private flush(serial: string) {
    const entry = this.procs.get(serial);
    if (!entry || entry.batch.length === 0) return;
    const rows = entry.batch.splice(0, entry.batch.length);
    this.emit(serial, rows);
  }

  stop(serial: string) {
    const entry = this.procs.get(serial);
    if (!entry) return;
    this.procs.delete(serial);
    clearInterval(entry.timer);
    try {
      entry.proc.kill();
    } catch {}
  }

  stopAll() {
    for (const serial of [...this.procs.keys()]) this.stop(serial);
    this.viewers.clear();
  }
}

/* ============================================================ 安装 APK ============================================================ */

export async function installApk(
  serial: string,
  apkPath: string,
  opts: { r?: boolean; d?: boolean; g?: boolean },
  emit: (ev: InstallEvent) => void,
) {
  const started = Date.now();
  if (!fs.existsSync(apkPath)) {
    emit({ serial, type: "done", ok: false, message: `文件不存在: ${apkPath}` });
    return;
  }
  const args = ["-s", serial, "install"];
  if (opts.r) args.push("-r");
  if (opts.d) args.push("-d");
  if (opts.g) args.push("-g");
  args.push(apkPath);

  emit({ serial, type: "log", line: `$ adb -s ${serial} install ${[opts.r ? "-r" : "", opts.d ? "-d" : "", opts.g ? "-g" : ""].filter(Boolean).join(" ")} ${apkPath}`.replace(/\s+/g, " ") });
  emit({ serial, type: "progress", value: 5 });

  await new Promise<void>((resolve) => {
    const proc = spawnAdb(args);
    let out = "";
    let buf = "";
    let progress = 6;
    let finished = false;

    // adb install 流式安装期间没有百分比输出，这里按阶段做进度估算，最终结果以真实输出为准
    const ramp = setInterval(() => {
      if (progress < 90) {
        progress += (92 - progress) * 0.06;
        emit({ serial, type: "progress", value: Math.round(progress) });
      }
    }, 250);

    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      out += text;
      buf += text;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const l = line.trim();
        if (l) emit({ serial, type: "log", line: l });
        if (/performing streamed install/i.test(l) && progress < 20) {
          progress = 20;
          emit({ serial, type: "progress", value: progress });
        }
      }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);

    const finish = (code: number | null, spawnErr?: Error) => {
      if (finished) return;
      finished = true;
      clearInterval(ramp);
      if (buf.trim()) emit({ serial, type: "log", line: buf.trim() });
      const elapsed = ((Date.now() - started) / 1000).toFixed(1);
      if (spawnErr) {
        emit({ serial, type: "done", ok: false, message: spawnErr.message, elapsed: Number(elapsed) });
        resolve();
        return;
      }
      const success = /\bSuccess\b/.test(out) || (code === 0 && !/Failure/i.test(out));
      const failure = /Failure \[([^\]]+)\]\s*(.*)/.exec(out);
      emit({ serial, type: "progress", value: 100 });
      emit({
        serial,
        type: "done",
        ok: success,
        message: success ? "Success" : failure ? failure[0] : out.trim() || `adb 退出码 ${code}`,
        elapsed: Number(elapsed),
      });
      resolve();
    };
    proc.on("error", (e) => finish(null, e));
    proc.on("close", (code) => finish(code));
  });
}

/* ============================================================ 上传文件（push，走 stdin 流，避免 adb push 的 Windows 非 ASCII 路径问题） ============================================================ */

/** 通过 adb 的二进制安全 stdin 通道 exec-in，把本地文件流式写入设备（支持中文文件名/目录、任意大小）
 *  注意：不能用 `adb shell "cat > ..."` 接 stdin —— Windows 上 adb shell 的 stdin 不是二进制安全/会被提前截断
 *  （实测百 KB 级就会 EPIPE、退出码仍为 0，设备端只写入几十字节），必须走 `adb exec-in`。 */
/** 把一个本地文件流式写入设备（一次尝试） */
function pushOneFile(
  serial: string,
  file: string,
  remote: string,
  size: number,
  onPct: (pct: number) => void,
): Promise<{ ok: boolean; message: string; sent: number }> {
  return new Promise((resolve) => {
    const proc = spawnAdb(["-s", serial, "exec-in", `cat > ${shq(remote)}`]);
    const rs = fs.createReadStream(file);
    let sent = 0;
    let err = "";
    let lastPct = -1;
    let finished = false;
    const done = (ok: boolean, message: string) => {
      if (finished) return;
      finished = true;
      try {
        rs.destroy();
      } catch {}
      resolve({ ok, message, sent });
    };
    rs.on("data", (chunk: Buffer | string) => {
      sent += chunk.length;
      const pct = size > 0 ? Math.min(99, Math.round((sent / size) * 100)) : 0;
      if (pct !== lastPct) {
        lastPct = pct;
        onPct(pct);
      }
    });
    rs.on("error", (e) => done(false, `读取本地文件失败：${e.message}`));
    proc.stderr?.on("data", (c: Buffer) => {
      err += c.toString("utf8");
    });
    proc.stdout?.on("data", () => {});
    proc.stdin?.on("error", () => {});
    proc.on("error", (e) => done(false, e.message));
    proc.on("close", (code) => {
      const e = err.trim();
      if (code === 0 && sent >= size && !e) done(true, "已上传");
      else done(false, e || `写入中断（${sent}/${size} 字节，退出码 ${code ?? "?"}）`);
    });
    rs.pipe(proc.stdin!);
  });
}

export async function pushFiles(
  serial: string,
  files: string[],
  targetDir: string,
  id: string,
  emit: (ev: PushEvent) => void,
) {
  const dir = targetDir.trim() || "/sdcard/Download";
  const cleanDir = dir.replace(/\/+$/, "") || "/";
  const failed: { name: string; reason: string }[] = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const name = path.basename(file);
    if (!fs.existsSync(file)) {
      emit({ serial, id, index: i, type: "done", ok: false, message: "文件不存在", path: file });
      failed.push({ name, reason: "文件不存在" });
      continue;
    }
    const size = fs.statSync(file).size;
    const remote = cleanDir === "/" ? `/${name}` : `${cleanDir}/${name}`;
    emit({ serial, id, index: i, type: "start", path: file, line: name });
    emit({ serial, id, index: i, type: "log", line: `$ adb -s ${serial} exec-in "cat > '${remote}'"` });

    try {
      const mk = await shell(serial, `mkdir -p ${shq(cleanDir)}`, { timeout: 10000 });
      if (mk.code !== 0) {
        const reason = (mk.stderr || mk.stdout || "无法创建目标目录").trim();
        emit({ serial, id, index: i, type: "done", ok: false, path: file, message: reason });
        failed.push({ name, reason });
        continue;
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      emit({ serial, id, index: i, type: "done", ok: false, path: file, message: reason });
      failed.push({ name, reason });
      continue;
    }

    // 传输出错时自动重试一次（偶发写入中断、USB 抖动）
    let ok = false;
    let reason = "";
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      if (attempt > 0) emit({ serial, id, index: i, type: "log", line: `重试上传 ${name}…` });
      const r = await pushOneFile(serial, file, remote, size, (pct) =>
        emit({ serial, id, index: i, type: "progress", value: pct }),
      );
      ok = r.ok;
      reason = r.message;
    }
    emit({ serial, id, index: i, type: "progress", value: ok ? 100 : 0 });
    emit({ serial, id, index: i, type: "done", ok, path: file, message: reason });
    if (!ok) failed.push({ name, reason });
  }
  const okCount = files.length - failed.length;
  emit({
    serial,
    id,
    index: files.length,
    type: "done",
    ok: failed.length === 0,
    message:
      failed.length === 0
        ? `已上传 ${files.length} 个文件到 ${dir}`
        : `上传完成：成功 ${okCount} 个，失败 ${failed.length} 个（${failed[0]!.name}：${failed[0]!.reason.slice(0, 60)}）`,
  });
}

/* ============================================================ 文件浏览 ============================================================ */

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, "zh-CN", { numeric: true, sensitivity: "base" });
}

export async function fsList(serial: string, dir: string): Promise<FsEntry[]> {
  const p = dir.trim() || "/sdcard";
  // 末尾补 "/"：/sdcard 等符号链接目录若不带斜杠，toybox ls 只会列出链接本身而不是目录内容
  const listTarget = p.endsWith("/") ? p : `${p}/`;
  const res = await shell(serial, `ls -la ${shq(listTarget)}`, { timeout: 15000 });
  const out = res.stdout;
  const err = (res.stderr || "").trim();
  if (!out.trim() && err) throw new Error(err.replace(/^ls:\s*/, ""));
  if (/No such file or directory|Permission denied|Not a directory/i.test(out + err)) {
    const msg = (err && !/^total/.test(err) ? err : out.split(/\r?\n/).find((l) => /No such|Permission|Not a directory/i.test(l)) || "").trim();
    throw new Error(msg.replace(/^ls:\s*/, "") || "无法读取目录");
  }
  const entries: FsEntry[] = [];
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("total ")) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 8) continue;
    const perm = parts[0]!;
    if (!/^[-dlcbps]/.test(perm)) continue;
    let name = parts.slice(7).join(" ");
    if (perm[0] === "l") {
      const idx = name.indexOf(" -> ");
      if (idx >= 0) name = name.slice(0, idx);
    }
    if (name === "." || name === ".." || name.startsWith(".")) continue;
    const type: FsEntry["type"] = perm[0] === "d" || perm[0] === "l" ? "dir" : "file";
    const size = type === "dir" ? -1 : parseInt(parts[4]!, 10) || 0;
    const mtime = `${parts[5] ?? ""} ${parts[6] ?? ""}`.trim();
    entries.push({ name, type, size, mtime });
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    return naturalCompare(a.name, b.name);
  });
  return entries;
}

export async function fsMkdir(serial: string, p: string): Promise<{ ok: boolean; error?: string }> {
  const res = await shell(serial, `mkdir -p ${shq(p)}`, { timeout: 10000 });
  const err = (res.stderr || res.stdout || "").trim();
  if (res.code !== 0) return { ok: false, error: err || "创建失败" };
  return { ok: true };
}

export async function fsDelete(serial: string, paths: string[]): Promise<{ ok: boolean; error?: string }> {
  if (!paths.length) return { ok: true };
  const res = await shell(serial, `rm -rf ${paths.map(shq).join(" ")}`, { timeout: 20000 });
  const err = (res.stderr || "").trim();
  if (res.code !== 0 || err) return { ok: false, error: err || res.stdout.trim() || "删除失败" };
  return { ok: true };
}

/** 把设备上的单个文件流式读到本地（exec-out cat → 写文件流），保留中文原名与后缀 */
function catToLocalFile(
  serial: string,
  remoteFile: string,
  localFile: string,
  onBytes?: (n: number) => void,
): Promise<{ ok: boolean; bytes: number; error?: string }> {
  return new Promise((resolve) => {
    const out = fs.createWriteStream(localFile);
    const proc = spawnAdb(["-s", serial, "exec-out", `cat ${shq(remoteFile)}`]);
    let err = "";
    let bytes = 0;
    let settled = false;
    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      resolve({ ok, bytes, error });
    };
    proc.stderr?.on("data", (c: Buffer) => {
      err += c.toString("utf8");
    });
    proc.stdout?.on("data", (c: Buffer) => {
      bytes += c.length;
      onBytes?.(c.length);
      if (!out.write(c)) proc.stdout?.pause();
    });
    out.on("drain", () => proc.stdout?.resume());
    out.on("error", (e) => {
      try {
        proc.kill();
      } catch {}
      finish(false, `写入本地文件失败：${e.message}`);
    });
    proc.on("error", (e) => {
      out.end();
      finish(false, e.message);
    });
    proc.on("close", (code) => {
      out.end(() => {
        const e = err.trim();
        if (code === 0 && !e) finish(true);
        else finish(false, e || `读取设备文件失败（退出码 ${code ?? "?"}）`);
      });
    });
  });
}

function fmtSize(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

export async function fsPull(
  serial: string,
  remotePaths: string[],
  localDir: string,
  id = "",
  emit?: (ev: PullEvent) => void,
): Promise<{ ok: boolean; results: { path: string; ok: boolean; output: string }[] }> {
  ensureDir(localDir);
  const send = (ev: Omit<PullEvent, "serial" | "id">) => {
    try {
      emit?.({ serial, id, ...ev });
    } catch {}
  };

  interface Task {
    remote: string;
    local: string;
    name: string;
    size: number;
  }
  interface Plan {
    rp: string;
    base: string;
    kind: "file" | "dir" | "none";
    error?: string;
    tasks: Task[];
    localDirs: string[];
    pulls: number; // 需要处理的文件数（目录会先建好空目录）
  }
  const plans: Plan[] = [];

  // 第一步：探测每个条目的类型、大小，列出目录内所有文件，统计总量
  for (const rp of remotePaths) {
    const clean = rp.replace(/\/+$/, "") || "/";
    const base = clean.split("/").pop() || "file";
    try {
      const probe = await shell(
        serial,
        `if [ -d ${shq(clean)} ]; then echo dir; elif [ -e ${shq(clean)} ]; then echo file; else echo none; fi`,
        { timeout: 10000 },
      );
      const kind = probe.stdout.trim().split(/\r?\n/).pop() ?? "";
      if (kind === "none") {
        plans.push({ rp, base, kind: "none", error: "文件或目录不存在", tasks: [], localDirs: [], pulls: 0 });
        continue;
      }
      if (kind === "file") {
        let size = 0;
        try {
          const sz = await shell(serial, `stat -c %s ${shq(clean)}`, { timeout: 8000 });
          size = parseInt(sz.stdout.trim(), 10) || 0;
        } catch {}
        plans.push({
          rp,
          base,
          kind: "file",
          tasks: [{ remote: clean, local: path.join(localDir, base), name: base, size }],
          localDirs: [],
          pulls: 1,
        });
        continue;
      }
      // 目录：先用 find 列出所有子目录与文件
      const list = await shell(
        serial,
        `echo @@D; find ${shq(clean)} -type d 2>/dev/null; echo @@F; find ${shq(clean)} -type f 2>/dev/null`,
        { timeout: 60000 },
      );
      if (list.code !== 0) {
        plans.push({
          rp,
          base,
          kind: "dir",
          error: (list.stderr || list.stdout || "无法列出目录").trim(),
          tasks: [],
          localDirs: [],
          pulls: 0,
        });
        continue;
      }
      const text = list.stdout.replace(/\r/g, "");
      const [dPart = "", fPart = ""] = text.split("@@F");
      const dirs = dPart
        .replace(/^@@D\s*\n?/, "")
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const files = fPart
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      const rootLocal = path.join(localDir, base);
      const localDirs = [rootLocal];
      for (const d of dirs) {
        const rel = d.slice(clean.length).replace(/^\/+/, "");
        if (rel) localDirs.push(path.join(rootLocal, ...rel.split("/")));
      }
      // 尽力取每个文件的大小（拿不到就按 0 处理，总体进度退化为按文件数）
      const sizeMap = new Map<string, number>();
      try {
        const st = await shell(serial, `find ${shq(clean)} -type f -exec stat -c '%s|%n' {} \\; 2>/dev/null`, {
          timeout: 30000,
        });
        for (const line of st.stdout.replace(/\r/g, "").split("\n")) {
          const idx = line.indexOf("|");
          if (idx <= 0) continue;
          const n = parseInt(line.slice(0, idx), 10);
          if (Number.isFinite(n)) sizeMap.set(line.slice(idx + 1).trim(), n);
        }
      } catch {}
      const tasks: Task[] = [];
      for (const f of files) {
        const rel = f.slice(clean.length).replace(/^\/+/, "");
        if (!rel) continue;
        tasks.push({
          remote: f,
          local: path.join(rootLocal, ...rel.split("/")),
          name: `${base}/${rel}`,
          size: sizeMap.get(f) ?? 0,
        });
      }
      plans.push({ rp, base, kind: "dir", tasks, localDirs, pulls: tasks.length });
    } catch (e) {
      plans.push({
        rp,
        base,
        kind: "none",
        error: e instanceof Error ? e.message : String(e),
        tasks: [],
        localDirs: [],
        pulls: 0,
      });
    }
  }

  const filesTotal = plans.reduce((a, p) => a + p.tasks.length, 0);
  const totalBytes = plans.reduce((a, p) => a + p.tasks.reduce((b, t) => b + (t.size || 0), 0), 0);
  const totalKnown = totalBytes > 0;

  let loaded = 0;
  let filesDone = 0;
  let lastEmit = 0;
  const fails: { name: string; error: string }[] = [];
  const results: { path: string; ok: boolean; output: string }[] = [];

  const calcPct = (extraBytes = 0) => {
    if (totalKnown) return Math.min(99, Math.round(((loaded + extraBytes) / totalBytes) * 100));
    if (filesTotal > 0) return Math.min(99, Math.round((filesDone / filesTotal) * 100));
    return 0;
  };
  const pushProgress = (name: string, force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 100) return;
    lastEmit = now;
    send({
      type: "progress",
      name,
      value: calcPct(),
      loaded,
      total: totalKnown ? totalBytes : -1,
      filesDone,
      filesTotal,
    });
  };

  send({ type: "start", value: 0, loaded: 0, total: totalKnown ? totalBytes : -1, filesDone: 0, filesTotal });

  // 第二步：逐个条目流式拉取，实时上报进度
  for (const plan of plans) {
    if (plan.kind === "none") {
      results.push({ path: plan.rp, ok: false, output: plan.error || "下载失败" });
      fails.push({ name: plan.base, error: plan.error || "下载失败" });
      continue;
    }
    if (plan.error) {
      fails.push({ name: plan.base, error: plan.error });
      results.push({ path: plan.rp, ok: false, output: plan.error });
      continue;
    }
    if (plan.kind === "file") {
      const t = plan.tasks[0]!;
      send({ type: "start", name: t.name, value: calcPct(), loaded, total: totalKnown ? totalBytes : -1, filesDone, filesTotal });
      const r = await catToLocalFile(serial, t.remote, t.local, (n) => {
        loaded += n;
        pushProgress(t.name);
      });
      filesDone++;
      if (r.ok) {
        results.push({ path: plan.rp, ok: true, output: `已下载 ${t.name}（${r.bytes} 字节）` });
      } else {
        const msg = r.error || "下载失败";
        fails.push({ name: t.name, error: msg });
        results.push({ path: plan.rp, ok: false, output: msg });
      }
      send({ type: "file", name: t.name, ok: r.ok, message: r.ok ? undefined : r.error, value: calcPct(), loaded, total: totalKnown ? totalBytes : -1, filesDone, filesTotal });
      continue;
    }
    // 目录
    for (const d of plan.localDirs) ensureDir(d);
    const dirFails: string[] = [];
    let pulled = 0;
    for (const t of plan.tasks) {
      ensureDir(path.dirname(t.local));
      send({ type: "start", name: t.name, value: calcPct(), loaded, total: totalKnown ? totalBytes : -1, filesDone, filesTotal });
      const r = await catToLocalFile(serial, t.remote, t.local, (n) => {
        loaded += n;
        pushProgress(t.name);
      });
      filesDone++;
      if (r.ok) {
        pulled++;
      } else {
        const msg = r.error || "下载失败";
        dirFails.push(`${t.name}: ${msg}`);
        fails.push({ name: t.name, error: msg });
      }
      send({ type: "file", name: t.name, ok: r.ok, message: r.ok ? undefined : r.error, value: calcPct(), loaded, total: totalKnown ? totalBytes : -1, filesDone, filesTotal });
    }
    results.push({
      path: plan.rp,
      ok: dirFails.length === 0,
      output: dirFails.length ? `部分文件下载失败：${dirFails[0]}` : `已下载目录 ${plan.base}（${pulled} 个文件）`,
    });
  }

  const okAll = results.every((x) => x.ok);
  const okFiles = filesTotal - fails.length;
  const summary = fails.length
    ? `下载完成：成功 ${Math.max(0, okFiles)} 个，失败 ${fails.length} 个（${fails[0]!.name}：${fails[0]!.error.slice(0, 60)}）`
    : `已下载 ${filesTotal} 个文件（${fmtSize(totalBytes > 0 ? totalBytes : loaded)}）到 ${localDir}`;
  send({
    type: "done",
    ok: okAll,
    value: 100,
    loaded,
    total: totalKnown ? totalBytes : -1,
    filesDone,
    filesTotal,
    message: summary,
    fails,
  });
  return { ok: okAll, results };
}

/* ============================================================ 应用管理 ============================================================ */

/**
 * 只取包名/版本号/版本名，尽快返回（首屏只显示包名 + 字母占位）。
 * 应用显示名和图标统一由 appicons.ts 调设备上的 iconhelper dex 导出（index.tsv + PNG）后
 * 通过 "apps:meta" 事件异步补发；dex 不可用时名称保持包名，不再解析设备上的 APK。
 */
export async function listApps(serial: string): Promise<AppEntry[]> {
  const [r1, r2] = await Promise.all([
    shell(serial, "pm list packages -3 --show-versioncode", { timeout: 30000 }),
    shell(serial, "dumpsys package | grep -E '^  Package \\[|versionName='", { timeout: 30000 }),
  ]);

  const versionCodes = new Map<string, string>();
  for (const line of r1.stdout.split(/\r?\n/)) {
    const m = /^package:(\S+)\s+versionCode:(\d+)/.exec(line.trim());
    if (m) versionCodes.set(m[1]!, m[2]!);
  }

  const versionNames = new Map<string, string>();
  let cur = "";
  for (const line of r2.stdout.split(/\r?\n/)) {
    const mp = /^\s+Package \[([^\]]+)\]/.exec(line);
    if (mp) {
      cur = mp[1]!;
      continue;
    }
    const mv = /^\s+versionName=(.*)$/.exec(line);
    if (mv && cur) versionNames.set(cur, mv[1]!.trim());
  }

  const apps: AppEntry[] = [...versionCodes.keys()].map((pkg) => ({
    pkg,
    versionName: versionNames.get(pkg) ?? "",
    versionCode: versionCodes.get(pkg) ?? "",
  }));

  apps.sort((a, b) => naturalCompare(a.pkg, b.pkg));
  return apps;
}

export async function appAction(
  serial: string,
  action: "start" | "stop" | "clear" | "uninstall",
  pkgRaw: string,
): Promise<{ ok: boolean; output: string }> {
  const pkg = pkgRaw.trim();
  if (!/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+$/.test(pkg)) {
    return { ok: false, output: "非法包名" };
  }
  let cmd = "";
  switch (action) {
    case "start":
      cmd = `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`;
      break;
    case "stop":
      cmd = `am force-stop ${pkg}`;
      break;
    case "clear":
      cmd = `pm clear ${pkg}`;
      break;
    case "uninstall":
      cmd = `pm uninstall ${pkg}`;
      break;
  }
  const r = await shell(serial, cmd, { timeout: 30000 });
  const output = `${r.stdout}\n${r.stderr}`.trim();
  let ok = r.code === 0;
  if (action === "start") ok = /Events injected:\s*1/.test(output);
  if (action === "clear" || action === "uninstall") ok = /Success/.test(output);
  if (action === "stop") ok = r.code === 0 && !/Error|Exception/i.test(output);
  return { ok, output: output || (ok ? "OK" : `退出码 ${r.code}`) };
}

/* ============================================================ 性能监控 ============================================================ */

const PERF_CMD =
  "cat /proc/stat; echo @@mem; head -3 /proc/meminfo; echo @@batt; dumpsys battery | grep -E 'level|temperature'";

interface CpuSamples {
  total: number;
  idle: number;
  cores: { id: number; total: number; idle: number }[];
}

function parseCpu(out: string): CpuSamples {
  let total = 0;
  let idle = 0;
  const cores: CpuSamples["cores"] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^(cpu\d*)\s+(.*)$/.exec(line.trim());
    if (!m) continue;
    const nums = m[2]!.trim().split(/\s+/).map((x) => parseInt(x, 10) || 0);
    // user nice system idle iowait irq softirq steal
    const sum = nums.slice(0, 8).reduce((a, b) => a + b, 0);
    const idl = (nums[3] ?? 0) + (nums[4] ?? 0);
    if (m[1] === "cpu") {
      total = sum;
      idle = idl;
    } else {
      cores.push({ id: parseInt(m[1]!.slice(3), 10), total: sum, idle: idl });
    }
  }
  return { total, idle, cores };
}

export async function perfSample(serial: string, fps: number): Promise<PerfSample> {
  const a = await shell(serial, PERF_CMD, { timeout: 8000 });
  await delay(350);
  const b = await shell(serial, PERF_CMD, { timeout: 8000 });

  const sA = parseCpu(a.stdout);
  const sB = parseCpu(b.stdout);
  const pct = (t1: number, i1: number, t2: number, i2: number) => {
    const dt = t2 - t1;
    const di = i2 - i1;
    if (dt <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((1 - di / dt) * 100)));
  };
  const cpu = pct(sA.total, sA.idle, sB.total, sB.idle);
  const cores = sB.cores.map((c) => {
    const prev = sA.cores.find((x) => x.id === c.id);
    return prev ? pct(prev.total, prev.idle, c.total, c.idle) : 0;
  });

  const battPart = b.stdout.split("@@batt")[1] ?? "";
  const memPart = (b.stdout.split("@@mem")[1] ?? "").split("@@batt")[0] ?? "";
  const totKB = parseInt(/MemTotal:\s*(\d+)/.exec(memPart)?.[1] ?? "0", 10);
  const availKB = parseInt(/MemAvailable:\s*(\d+)/.exec(memPart)?.[1] ?? "0", 10);
  const lv = /level:\s*(\d+)/.exec(battPart);
  const tp = /temperature:\s*(-?\d+)/.exec(battPart);

  return {
    cpu,
    cores,
    memUsedGB: Math.max(0, (totKB - availKB) / 1048576),
    memTotalGB: totKB / 1048576,
    battery: lv ? parseInt(lv[1]!, 10) : 0,
    temp: tp ? parseInt(tp[1]!, 10) / 10 : 0,
    fps,
  };
}

/* ============================================================ 截屏 / 保存 ============================================================ */

export function screenshotDir(): string {
  const dir = resolvedScreenshotDir();
  ensureDir(dir);
  return dir;
}

export async function takeScreenshot(serial: string): Promise<{ path: string; bytes: number }> {
  const dir = screenshotDir();
  const file = path.join(dir, `screenshot_${safeName(serial)}_${stamp()}.png`);

  // 先试 exec-out（快）；若二进制被 Windows 管道破坏则回退到设备端写文件再流式拉回
  const r = await execAdbRaw(["-s", serial, "exec-out", "screencap", "-p"], {
    binary: true,
    timeout: 20000,
  });
  const buf = r.stdout as Buffer;
  const isPng =
    r.code === 0 &&
    buf.length > 100 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47;
  if (isPng) {
    fs.writeFileSync(file, buf);
    return { path: file, bytes: buf.length };
  }

  const tmp = "/sdcard/.devicedesk_shot.png";
  const s1 = await shell(serial, `screencap -p ${tmp}`, { timeout: 20000 });
  if (s1.code !== 0) throw new Error((s1.stderr || s1.stdout || "screencap 失败").trim());
  const pulled = await catToLocalFile(serial, tmp, file);
  await shell(serial, `rm -f ${tmp}`, { timeout: 5000 });
  if (!pulled.ok) throw new Error(pulled.error || "拉取截图失败");
  return { path: file, bytes: pulled.bytes };
}

export function saveRecording(
  serial: string,
  ext: string,
  data: Uint8Array,
): { path: string; bytes: number } {
  let dir: string;
  const custom = getSettings().screenshotDir;
  if (custom && custom.trim()) {
    dir = custom.trim();
  } else {
    let base: string;
    try {
      base = app.getPath("videos");
    } catch {
      base = app.getPath("pictures");
    }
    dir = path.join(base, "DeviceDesk");
  }
  ensureDir(dir);
  const safeExt = (ext || "webm").replace(/[^a-z0-9]/gi, "") || "webm";
  const file = path.join(dir, `record_${safeName(serial)}_${stamp()}.${safeExt}`);
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  fs.writeFileSync(file, buf);
  return { path: file, bytes: buf.length };
}

export function saveTextFile(filePath: string, content: string): { path: string; bytes: number } {
  fs.writeFileSync(filePath, content, "utf8");
  return { path: filePath, bytes: Buffer.byteLength(content, "utf8") };
}

/* ============================================================ adb 网络连接：远程地址 / 配对 / mDNS ============================================================ */

export async function adbConnect(addrRaw: string): Promise<{ ok: boolean; output: string }> {
  const addr = addrRaw.trim().replace(/^adb\s+connect\s+/i, "");
  if (!/^[a-zA-Z0-9_.\-\[\]:]+:\d{1,5}$/.test(addr)) {
    return { ok: false, output: "地址格式应为 IP:端口，例如 192.168.1.100:5555" };
  }
  const r = await adb(["connect", addr], { timeout: 15000 });
  const output = `${r.stdout}${r.stderr}`.trim();
  const ok = /(^|\n)\s*(connected to|already connected to)/i.test(output) && !/cannot connect|failed to connect|unable to connect|refused/i.test(output);
  return { ok, output: output || (ok ? "connected" : `adb 退出码 ${r.code}`) };
}

export async function adbPair(addrRaw: string, codeRaw: string): Promise<{ ok: boolean; output: string }> {
  const addr = addrRaw.trim();
  const code = codeRaw.trim();
  if (!/^[a-zA-Z0-9_.\-\[\]:]+:\d{1,5}$/.test(addr)) return { ok: false, output: "配对地址格式不正确" };
  // 配对码既可能是手机的 6 位数字，也可能是扫码配对时随机生成的 12 位口令（与 Android Studio 一致）
  if (!code || code.length > 64 || /[\s\u0000-\u001f]/.test(code)) return { ok: false, output: "配对码格式不正确" };
  const r = await adb(["pair", addr, code], { timeout: 25000 });
  const output = `${r.stdout}${r.stderr}`.trim();
  return { ok: /Successfully paired/i.test(output), output };
}

export async function adbMdnsServices(): Promise<MdnsService[]> {
  const r = await adb(["mdns", "services"], { timeout: 8000 });
  const out = `${r.stdout}`;
  const list: MdnsService[] = [];
  for (const line of out.split(/\r?\n/)) {
    const t = line.trim();
    if (!t.includes("_adb-tls-")) continue;
    const tokens = t.split(/\s+/);
    const typeIdx = tokens.findIndex((x) => x.startsWith("_adb-tls-"));
    if (typeIdx < 0) continue;
    const type = tokens[typeIdx]!;
    const hostPort = tokens[tokens.length - 1]!;
    const m = /^([^:]+):(\d+)$/.exec(hostPort);
    if (!m) continue;
    const name = tokens.slice(0, typeIdx).join(" ") || hostPort;
    list.push({ name, type, host: m[1]!, port: parseInt(m[2]!, 10) });
  }
  return list;
}