import { useEffect, useState } from "react";
import type { PerfSample } from "@shared/types";
import { api } from "../../api";
import { errMsg } from "../../util";
import type { ToolProps } from "./types";

export function PerfTool({ serial }: ToolProps) {
  const [sample, setSample] = useState<PerfSample | null>(null);
  const [running, setRunning] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    let busy = false;
    let timer: number | undefined;
    const tick = async () => {
      if (busy || !alive) return;
      busy = true;
      try {
        const s = await api.invoke<PerfSample>("perf:sample", serial);
        if (alive) {
          setSample(s);
          setError("");
        }
      } catch (e) {
        if (alive) setError(errMsg(e));
      } finally {
        busy = false;
      }
    };
    void tick();
    if (running) timer = window.setInterval(() => void tick(), 1600);
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
    };
  }, [serial, running]);

  const s = sample;
  const memPct = s && s.memTotalGB > 0 ? Math.min(100, (s.memUsedGB / s.memTotalGB) * 100) : 0;

  return (
    <>
      <div className="toolbar">
        <span style={{ color: "var(--muted)", fontSize: 12 }}>实时采样 · 每 1.6 秒（/proc/stat + /proc/meminfo + dumpsys battery）</span>
        <span style={{ flex: 1 }} />
        <button className="btn ghost" onClick={() => setRunning((r) => !r)}>
          {running ? "⏸ 暂停" : "▶ 继续"}
        </button>
      </div>
      {!s ? (
        <div className="blank" style={{ flex: 1 }}>
          {error ? `采样失败：${error}` : "正在采样…"}
        </div>
      ) : (
        <>
          <div className="perf">
            <div className="pcards">
              <div className="pcard">
                <h4>CPU（全部核心）</h4>
                <b>{s.cpu}</b>
                <small>%</small>
                <div className="corebar">
                  {s.cores.slice(0, 16).map((v, i) => (
                    <i key={i} style={{ height: `${Math.max(6, Math.min(100, v))}%` }} title={`核心 ${i}: ${v}%`} />
                  ))}
                </div>
              </div>
              <div className="pcard">
                <h4>内存（已用 / 总计）</h4>
                <b>{s.memUsedGB.toFixed(1)}</b>
                <small>GB / {s.memTotalGB.toFixed(1)} GB</small>
                <div className="prog" style={{ marginTop: 14 }}>
                  <i style={{ width: `${memPct}%` }} />
                </div>
                <h4 style={{ marginTop: 14 }}>投屏视频帧率</h4>
                <b>{s.fps}</b>
                <small>FPS</small>
              </div>
            </div>
            <div className="pcard">
              <h4>电池温度 / 电量</h4>
              <b>{s.temp.toFixed(1)}</b>
              <small>℃</small>
              <span style={{ color: "var(--dim)", fontSize: 11.5, marginLeft: 12 }}>电量 {s.battery}%</span>
            </div>
          </div>
          <div className="fw-foot">
            <span>{running ? "采样中…" : "已暂停采样"}</span>
            <span>{error ? `最近一次失败：${error.slice(0, 60)}` : "数据来自设备端真实采样"}</span>
          </div>
        </>
      )}
    </>
  );
}