// 独立投屏窗口（真实 OS 窗口）：独立于设备列表窗口，带自己的右键菜单与 toast
// 画面无留边距铺满窗口并随窗口缩放；设备信息在标题栏，FPS 叠在画面左上角；支持「收回」放回主窗口标签栏
import { useEffect, useRef, useState } from "react";
import type { DeviceInfo } from "@shared/types";
import { api } from "../api";
import { useMirror } from "../mirror";
import { useMirrorMenu } from "../mirrorMenu";
import { useToast } from "../useToast";
import { TitleBar } from "./TitleBar";
import { MirrorView } from "./MirrorView";
import { ContextMenu } from "./ContextMenu";

function fallbackDevice(serial: string): DeviceInfo {
  return {
    serial,
    model: serial,
    brand: "",
    android: "—",
    api: "—",
    conn: serial.includes(":") ? "wifi" : "usb",
    resolution: "—",
    density: "—",
    battery: 0,
    temp: "—",
    ip: serial.includes(":") ? serial.split(":")[0]! : "—",
    abi: "—",
    storage: "—",
    ram: "—",
    kernel: "—",
    patch: "—",
    uptime: "—",
    wakefulness: "—",
    online: true,
  };
}

export function MirrorWindow({ serial }: { serial: string }) {
  const [device, setDevice] = useState<DeviceInfo>(() => fallbackDevice(serial));
  const [ctx, setCtx] = useState<{ x: number; y: number } | null>(null);
  const toastMsg = useToast();
  const mirror = useMirror(serial);
  const menuApi = useMirrorMenu(serial, {
    onDisconnect: () => {
      void api.invoke("win:close");
    },
  });

  useEffect(() => {
    let alive = true;
    void api
      .invoke<DeviceInfo | null>("devices:info", serial)
      .then((d) => {
        if (alive && d && d.serial) setDevice(d);
      })
      .catch(() => {});
    const off = api.on("devices:changed", (list: DeviceInfo[]) => {
      if (!alive || !Array.isArray(list)) return;
      const d = list.find((x) => x.serial === serial);
      if (d) setDevice(d);
    });
    return () => {
      alive = false;
      off();
    };
  }, [serial]);

  // 标题栏显示设备信息；同时同步系统窗口标题（任务栏 / Alt+Tab）
  useEffect(() => {
    const t = `${device.model} · Android ${device.android} · ${serial}`;
    document.title = t;
    void api.invoke("win:setTitle", t).catch(() => {});
  }, [device.model, device.android, serial]);

  // 首次拿到画面尺寸、或横竖屏切换（如点击「旋转屏幕」）时，按画面比例调整窗口尺寸：
// 画面正好铺满窗口不留黑边，横屏时窗口也跟着横过来
  const lastLand = useRef<boolean | null>(null);
  useEffect(() => {
    const w = mirror.width;
    const h = mirror.height;
    if (!w || !h) return;
    const land = w > h;
    if (lastLand.current === land) return;
    lastLand.current = land;
    void api.invoke("win:fitAspect", w, h).catch(() => {});
  }, [mirror.width, mirror.height]);

  const reattach = () => {
    void api.invoke("win:reattachMirror", serial).catch(() => {});
  };

  return (
    <div id="app" className="win-mirror">
      <TitleBar
        title={`${device.model} · Android ${device.android}`}
        subtitle={serial}
        icon="📱"
        onReattach={reattach}
      />
      <main id="content">
        <MirrorView
          device={device}
          actual={menuApi.actual}
          variant="window"
          onContextMenu={(e) => setCtx({ x: e.clientX, y: e.clientY })}
        />
      </main>
      <div id="toast" className={toastMsg ? "show" : ""}>
        {toastMsg ?? ""}
      </div>
      {ctx ? <ContextMenu x={ctx.x} y={ctx.y} items={menuApi.buildMenu()} onClose={() => setCtx(null)} /> : null}
    </div>
  );
}