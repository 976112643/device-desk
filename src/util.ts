import { useEffect, useReducer } from "react";

export type DeviceMirrorStatus =
  | "idle"
  | "starting"
  | "pushing"
  | "connecting"
  | "streaming"
  | "error"
  | "closed";

export function formatBytes(n: number): string {
  if (n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function joinPath(dir: string, name: string): string {
  if (dir === "/") return "/" + name;
  return dir.replace(/\/+$/, "") + "/" + name;
}

export function parentPath(p: string): string {
  if (p === "/") return "/";
  const segs = p.split("/").filter(Boolean);
  segs.pop();
  return "/" + segs.join("/");
}

export function errMsg(e: unknown): string {
  const s = e instanceof Error ? e.message : String(e);
  return s
    .replace(/^Error invoking remote method '[^']+':\s*/, "")
    .replace(/^Error:\s*/, "")
    .trim();
}

export function useForceUpdate(): () => void {
  const [, force] = useReducer((x: number) => x + 1, 0);
  return force;
}

/** 订阅某个窗口的键盘/生命周期辅助 */
export function useInterval(fn: () => void, ms: number | null) {
  useEffect(() => {
    if (ms === null) return;
    const t = setInterval(fn, ms);
    return () => clearInterval(t);
  }, [fn, ms]);
}