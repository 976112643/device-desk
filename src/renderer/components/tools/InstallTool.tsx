import { useEffect, useRef, useState } from "react";
import type { InstallEvent } from "@shared/types";
import { api } from "../../api";
import { toast } from "../../toast";
import { errMsg } from "../../util";
import type { ToolProps } from "./types";

interface LogLine {
  text: string;
  cls?: "ok" | "bad" | "cmd";
}

export function InstallTool({ serial }: ToolProps) {
  const [apk, setApk] = useState("");
  const [optR, setOptR] = useState(true);
  const [optD, setOptD] = useState(false);
  const [optG, setOptG] = useState(false);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [progress, setProgress] = useState(0);
  const [lines, setLines] = useState<LogLine[]>([]);
  const logRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    runningRef.current = running;
  }, [running]);

  useEffect(() => {
    const off = api.on("install:event", (ev: InstallEvent) => {
      if (!ev || ev.serial !== serial) return;
      if (ev.type === "log" && ev.line) {
        setLines((prev) => [...prev, { text: ev.line! }]);
      } else if (ev.type === "progress" && typeof ev.value === "number") {
        setProgress(ev.value);
      } else if (ev.type === "done") {
        runningRef.current = false;
        setRunning(false);
        if (ev.ok) setProgress(100);
        setLines((prev) => [
          ...prev,
          ev.ok
            ? { text: `✔ ${ev.message ?? "Success"}（耗时 ${ev.elapsed ?? 0}s）`, cls: "ok" }
            : { text: `✘ ${ev.message ?? "安装失败"}`, cls: "bad" },
        ]);
        toast(ev.ok ? "安装成功" : `安装失败：${ev.message ?? "未知错误"}`);
      }
    });
    return off;
  }, [serial]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const pick = async () => {
    try {
      const files = await api.invoke<string[]>("dialog:pickFiles", {
        filters: [{ name: "Android 应用", extensions: ["apk"] }],
        multi: false,
      });
      if (files && files.length) setApk(files[0]!);
    } catch (e) {
      toast(`选择文件失败：${errMsg(e)}`);
    }
  };

  const start = async () => {
    if (runningRef.current) return;
    const path = apk.trim();
    if (!path) {
      toast("请先选择 APK 文件");
      return;
    }
    runningRef.current = true;
    setRunning(true);
    setProgress(0);
    setLines([]);
    try {
      await api.invoke("install:run", serial, path, { r: optR, d: optD, g: optG });
    } catch (e) {
      runningRef.current = false;
      setRunning(false);
      toast(`启动安装失败：${errMsg(e)}`);
    }
  };

  return (
    <>
      <div className="tool-pad" style={{ flex: "none" }}>
        <div className="formrow">
          <label>APK 文件</label>
          <input
            className="inp mono"
            value={apk}
            onChange={(e) => setApk(e.target.value)}
            placeholder="选择或粘贴 .apk 文件路径"
          />
          <button className="btn sm" onClick={() => void pick()}>
            选择…
          </button>
        </div>
        <div className="formrow" style={{ gap: "6px 0", flexWrap: "wrap" }}>
          <label>安装选项</label>
          <span style={{ flex: 1, display: "flex", gap: 10, flexWrap: "wrap" }}>
            <label className="check">
              <input type="checkbox" checked={optR} onChange={(e) => setOptR(e.target.checked)} />
              覆盖安装并保留数据 (-r)
            </label>
            <label className="check">
              <input type="checkbox" checked={optD} onChange={(e) => setOptD(e.target.checked)} />
              允许版本降级 (-d)
            </label>
            <label className="check">
              <input type="checkbox" checked={optG} onChange={(e) => setOptG(e.target.checked)} />
              授予全部权限 (-g)
            </label>
          </span>
        </div>
        <div className="formrow">
          <label />
          <button className="btn primary" style={{ flex: "0 0 130px" }} onClick={() => void start()} disabled={running}>
            {running ? "安装中…" : "开始安装"}
          </button>
          <div className={`prog ${progress >= 100 ? "ok" : ""}`} style={{ marginLeft: 6 }}>
            <i style={{ width: `${progress}%` }} />
          </div>
        </div>
      </div>
      <pre className="console" ref={logRef}>
        <span className="cmd">$ adb -s {serial} install</span>
        {"\n"}
        {lines.length === 0 && !running ? <span style={{ color: "var(--dim)" }}>等待开始安装…</span> : null}
        {lines.map((l, i) => (
          <span key={i} className={l.cls ?? ""}>
            {i > 0 ? "\n" : ""}
            {l.text}
          </span>
        ))}
      </pre>
    </>
  );
}