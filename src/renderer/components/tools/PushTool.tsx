import { useEffect, useRef, useState } from "react";
import type { PushEvent } from "@shared/types";
import { api } from "../../api";
import { toast } from "../../toast";
import { errMsg } from "../../util";
import type { ToolProps } from "./types";

interface QFile {
  path: string;
  name: string;
  pct: number;
  state: "pending" | "uploading" | "done" | "error";
  msg?: string;
}

function baseName(p: string): string {
  return p.split(/[\\/]/).pop() || p;
}

export function PushTool({ serial }: ToolProps) {
  const [target, setTarget] = useState("/sdcard/Download");
  const [files, setFiles] = useState<QFile[]>([]);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const opIdRef = useRef("");
  const countRef = useRef(0);

  useEffect(() => {
    const off = api.on("push:event", (ev: PushEvent) => {
      if (!ev || ev.serial !== serial || ev.id !== opIdRef.current) return;
      if (ev.type === "done" && ev.index >= countRef.current) {
        runningRef.current = false;
        setRunning(false);
        toast(ev.ok ? (ev.message ?? "上传完成") : (ev.message ?? "部分文件上传失败"));
        return;
      }
      setFiles((prev) =>
        prev.map((f, i) => {
          if (i !== ev.index) return f;
          if (ev.type === "start") return { ...f, state: "uploading", pct: Math.max(f.pct, 2) };
          if (ev.type === "progress")
            return {
              ...f,
              pct: ev.value ?? f.pct,
              state: (ev.value ?? 0) >= 100 ? "done" : "uploading",
            };
          if (ev.type === "log" && ev.line) return { ...f, msg: ev.line };
          if (ev.type === "done")
            return {
              ...f,
              state: ev.ok ? "done" : "error",
              pct: ev.ok ? 100 : f.pct,
              msg: ev.message ?? f.msg,
            };
          return f;
        }),
      );
    });
    return off;
  }, [serial]);

  const pick = async () => {
    try {
      const picked = await api.invoke<string[]>("dialog:pickFiles", { multi: true });
      if (!picked || !picked.length) return;
      setFiles((prev) => {
        const exists = new Set(prev.map((f) => f.path));
        const add = picked
          .filter((p) => !exists.has(p))
          .map((p) => ({ path: p, name: baseName(p), pct: 0, state: "pending" as const }));
        return [...prev, ...add];
      });
    } catch (e) {
      toast(`选择文件失败：${errMsg(e)}`);
    }
  };

  const start = async () => {
    if (runningRef.current) return;
    if (!files.length) {
      toast("请先选择要上传的文件");
      return;
    }
    if (files.some((f) => f.state === "uploading")) return;
    const id = `push-${Date.now()}`;
    opIdRef.current = id;
    countRef.current = files.length;
    runningRef.current = true;
    setRunning(true);
    setFiles((prev) => prev.map((f) => ({ ...f, pct: 0, state: "pending", msg: undefined })));
    try {
      await api.invoke("push:run", serial, files.map((f) => f.path), target.trim() || "/sdcard/Download", id);
    } catch (e) {
      runningRef.current = false;
      setRunning(false);
      toast(`上传失败：${errMsg(e)}`);
    }
  };

  return (
    <>
      <div className="toolbar">
        <span style={{ color: "var(--muted)", fontSize: 12 }}>目标目录</span>
        <input className="inp mono" value={target} onChange={(e) => setTarget(e.target.value)} style={{ flex: 1 }} />
        <button className="btn sm" onClick={() => void pick()}>
          选择文件…
        </button>
      </div>
      <div className="dropzone" onClick={() => void pick()}>
        点击选择文件（可多选）
      </div>
      <div className="qlist">
        {files.length === 0 ? (
          <div className="blank">还没有待上传的文件</div>
        ) : (
          files.map((f, i) => (
            <div className="qrow" key={f.path + i} title={f.path}>
              <span className="fi">📄</span>
              <span className="fname">{f.name}</span>
              {f.msg ? <span className="qmsg">{f.msg}</span> : null}
              <div className={`prog ${f.state === "done" ? "ok" : ""}`} style={{ width: 110 }}>
                <i style={{ width: `${f.pct}%` }} />
              </div>
              <span className="pct">{f.state === "error" ? "失败" : `${f.pct}%`}</span>
            </div>
          ))
        )}
      </div>
      <div className="fw-foot">
        <span>{files.length} 个文件 · adb -s {serial} push</span>
        <button className="btn primary" style={{ padding: "2px 16px", fontSize: 12 }} onClick={() => void start()} disabled={running}>
          {running ? "上传中…" : "开始上传"}
        </button>
      </div>
    </>
  );
}