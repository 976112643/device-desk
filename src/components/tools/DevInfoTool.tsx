import { useCallback, useEffect, useState } from "react";
import type { DeviceInfo } from "@shared/types";
import { api } from "../../api";
import { toast } from "../../toast";
import { errMsg } from "../../util";
import type { ToolProps } from "./types";

async function copyText(text: string): Promise<boolean> {
  try {
    const ok = await api.invoke<boolean>("clipboard:writeText", text);
    if (ok) return true;
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function rowsOf(d: DeviceInfo): [string, string][] {
  return [
    ["设备名称", d.model],
    ["品牌", d.brand || "—"],
    ["序列号", d.serial],
    ["连接方式", d.conn === "usb" ? "USB 调试" : "无线 ADB（Wi-Fi）"],
    ["Android 版本", `Android ${d.android}（API ${d.api}）`],
    ["屏幕分辨率", d.resolution],
    ["屏幕密度", d.density],
    ["电池", `${d.battery}% · 当前温度 ${d.temp}`],
    ["存储空间", d.storage],
    ["内存", d.ram],
    ["IP 地址", d.ip || "—"],
    ["CPU ABI", d.abi],
    ["内核版本", d.kernel],
    ["安全补丁", d.patch],
    ["运行时间", d.uptime],
    ["电源状态", d.wakefulness],
  ];
}

export function DevInfoTool({ serial }: ToolProps) {
  const [info, setInfo] = useState<DeviceInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const r = await api.invoke<DeviceInfo | null>("devices:info", serial);
      if (r && r.serial) setInfo(r);
      else setError("无法获取设备信息，设备可能已断开");
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, [serial]);

  useEffect(() => {
    void load();
  }, [load]);

  const copyAll = async () => {
    if (!info) return;
    const text = rowsOf(info)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n");
    const ok = await copyText(text);
    toast(ok ? "已复制设备信息" : "复制失败");
  };

  return (
    <>
      <div className="toolbar">
        <span style={{ color: "var(--muted)", fontSize: 12 }}>设备属性（adb shell getprop / dumpsys）</span>
        <span style={{ flex: 1 }} />
        <button className="btn ghost" onClick={() => void copyAll()} disabled={!info}>
          复制
        </button>
        <button className="btn ghost" onClick={() => void load()} disabled={loading}>
          {loading ? "刷新中…" : "↻ 刷新"}
        </button>
      </div>
      {!info ? (
        <div className="blank" style={{ flex: 1 }}>
          {loading ? "正在读取设备信息…" : error || "暂无数据"}
        </div>
      ) : (
        <>
          <div className="kv">
            {rowsOf(info).map(([k, v]) => (
              <div key={k} style={{ display: "contents" }}>
                <div className="k">{k}</div>
                <div className="v">{k === "序列号" || k === "内核版本" || k === "CPU ABI" || k === "IP 地址" ? <code>{v}</code> : v}</div>
              </div>
            ))}
          </div>
          {error ? (
            <div className="fw-foot">
              <span style={{ color: "#ff9a9a" }}>刷新失败：{error}</span>
            </div>
          ) : null}
        </>
      )}
    </>
  );
}