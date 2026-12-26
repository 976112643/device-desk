// 内置 adb.exe 的调用封装
import { execFile, spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { app } from "electron";

export function resourcesDir(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "resources")
    : path.join(app.getAppPath(), "resources");
}

export function adbExe(): string {
  return path.join(resourcesDir(), "adb.exe");
}

export function scrcpyServerFile(): string {
  return path.join(resourcesDir(), "scrcpy-server-v4.1");
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
  error?: string;
}

export function execAdbRaw(
  args: string[],
  opts: { binary?: boolean; timeout?: number; maxBuffer?: number } = {},
): Promise<{ stdout: Buffer | string; stderr: Buffer | string; code: number }> {
  return new Promise((resolve) => {
    execFile(
      adbExe(),
      args,
      {
        windowsHide: true,
        encoding: "buffer",
        timeout: opts.timeout ?? 20000,
        maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        let code = 0;
        if (err) {
          const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
          code = typeof e.code === "number" ? e.code : e.killed ? 124 : 1;
        }
        if (opts.binary) {
          resolve({ stdout: stdout as Buffer, stderr: stderr as Buffer, code });
        } else {
          resolve({
            stdout: (stdout as Buffer).toString("utf8"),
            stderr: (stderr as Buffer).toString("utf8"),
            code,
          });
        }
      },
    );
  });
}

/** 执行 adb 命令（文本输出） */
export async function adb(
  args: string[],
  opts: { timeout?: number } = {},
): Promise<ExecResult> {
  const r = await execAdbRaw(args, opts);
  return {
    stdout: r.stdout as string,
    stderr: r.stderr as string,
    code: r.code,
  };
}

/** 在指定设备上执行 adb shell 命令（返回 stdout+stderr 合并文本） */
export async function shell(
  serial: string,
  cmd: string,
  opts: { timeout?: number } = {},
): Promise<ExecResult> {
  const r = await adb(["-s", serial, "shell", cmd], { timeout: opts.timeout ?? 15000 });
  return r;
}

/** 启动 adb server（复用本机 5037 端口；adb 自带 server 管理） */
export function startAdbServer(): Promise<void> {
  return new Promise((resolve) => {
    const p = spawn(adbExe(), ["start-server"], { windowsHide: true });
    const timer = setTimeout(() => resolve(), 8000);
    p.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    p.on("error", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function spawnAdb(args: string[]): ChildProcess {
  return spawn(adbExe(), args, { windowsHide: true });
}

export function ensureDir(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
}

/** 单引号转义，用于设备端 sh 命令参数 */
export function shq(s: string): string {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

export function formatBytes(n: number): string {
  if (n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}