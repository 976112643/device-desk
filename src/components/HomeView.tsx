import { useState } from "react";
import type { DeviceInfo } from "@shared/types";

interface Props {
  devices: DeviceInfo[];
  onOpen: (serial: string) => void;
  onRefresh: () => Promise<void> | void;
  onAdd: () => void;
}

export function HomeView({ devices, onOpen, onRefresh, onAdd }: Props) {
  const [refreshing, setRefreshing] = useState(false);
  const online = devices.filter((d) => d.online !== false);

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="view home">
      <div className="home-head">
        <div>
          <h1>设备列表</h1>
          <p>USB / 无线 ADB 设备，插拔自动刷新</p>
        </div>
        <div className="home-actions">
          <span className="pill-live">
            <i />
            {online.length} 台在线
          </span>
          <button className="btn sm" onClick={() => void refresh()} disabled={refreshing}>
            {refreshing ? "刷新中…" : "↻ 刷新"}
          </button>
        </div>
      </div>

      <div className="grid">
        {online.map((d) => (
          <div className="dev-card" key={d.serial} onClick={() => onOpen(d.serial)} title="点击打开投屏标签">
            <div className="dc-top">
              <div className="dc-avatar">
                <svg viewBox="0 0 24 24">
                  <rect x="7" y="2.5" width="10" height="19" rx="2.5" />
                  <path d="M11 18.5h2" />
                </svg>
              </div>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div className="dc-name">
                  <span className="dc-model">{d.model}</span>
                  <span className="chip android">A{d.android}</span>
                  <span className={`chip ${d.conn}`}>{d.conn === "usb" ? "USB" : "Wi-Fi"}</span>
                </div>
                <div className="dc-serial">{d.serial}</div>
              </div>
            </div>
            <div className="dc-meta">
              <div>
                <span className="k">分辨率</span>
                <b>{d.resolution.replace(/\s*×\s*/g, "×")}</b>
              </div>
              <div>
                <span className="k">电量</span>
                <span className={`batt ${d.battery < 30 ? "low" : ""}`}>
                  <span className="bar">
                    <i style={{ width: `${Math.max(0, Math.min(100, d.battery))}%` }} />
                  </span>
                  <b>{d.battery}%</b>
                </span>
              </div>
              <div>
                <span className="k">IP</span>
                <b>{d.ip || "—"}</b>
              </div>
              <div>
                <span className="k">系统</span>
                <b>API {d.api}</b>
              </div>
            </div>
          </div>
        ))}
        <div className="dev-card ghost-card" onClick={onAdd} title="输入远程 ADB 地址或扫码连接">
          <div className="ghost-plus">＋</div>
          <div style={{ fontSize: 12.5, color: "#9fb0ca" }}>添加设备</div>
          <div style={{ fontSize: 11 }}>远程 ADB 地址 / 扫码连接</div>
        </div>
      </div>
    </div>
  );
}