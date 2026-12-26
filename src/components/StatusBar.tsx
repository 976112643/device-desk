import type { DeviceInfo } from "@shared/types";

export interface AppInfo {
  appVersion: string;
  electron: string;
  chrome: string;
  node: string;
  adbVersion: string;
  scrcpyServer: string;
  maxSize: string;
}

export function StatusBar({ devices, info }: { devices: DeviceInfo[]; info: AppInfo | null }) {
  const online = devices.filter((d) => d.online !== false);
  const usb = online.filter((d) => d.conn === "usb").length;
  const wifi = online.length - usb;
  return (
    <footer className="statusbar">
      <div className="l">
        <i className={online.length ? "" : "off"} />
        {online.length
          ? `adb 已连接 · ${online.length} 台设备（${usb} USB · ${wifi} 无线）`
          : "adb 已就绪 · 未发现设备，请用 USB 连接并开启「USB 调试」"}
      </div>
      <div>
        <code>scrcpy-server {info?.scrcpyServer ?? "4.1"}</code>
        {info?.adbVersion ? ` · adb ${info.adbVersion}` : ""}
        {info?.electron ? ` · ${info.electron}` : ""}
      </div>
    </footer>
  );
}