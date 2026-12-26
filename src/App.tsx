import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DeviceInfo } from "@shared/types";
import { api } from "./api";
import { toast } from "./toast";
import { useToast } from "./useToast";
import { errMsg } from "./util";
import { hub } from "./mirror";
import { useMirrorMenu } from "./mirrorMenu";
import { TitleBar } from "./components/TitleBar";
import { StatusBar, type AppInfo } from "./components/StatusBar";
import { TabStrip, type TabDef } from "./components/TabStrip";
import { HomeView } from "./components/HomeView";
import { MirrorView } from "./components/MirrorView";
import { ContextMenu } from "./components/ContextMenu";
import { AddDeviceDialog } from "./components/AddDeviceDialog";
import { SettingsDialog, type SettingsView } from "./components/SettingsDialog";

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
    online: false,
  };
}

export function App() {
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [tabs, setTabs] = useState<TabDef[]>([{ id: "home" }]);
  const [active, setActive] = useState("home");
  const [ctx, setCtx] = useState<{ x: number; y: number } | null>(null);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [refreshSec, setRefreshSec] = useState(15);
  const toastMsg = useToast();
  /** 记住每台设备最近一次见到的型号名（断开后标签仍显示 Mi 10 而不是序列号） */
  const namesRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    for (const d of devices) {
      if (d.serial && d.model && d.model !== d.serial) namesRef.current.set(d.serial, d.model);
    }
  }, [devices]);

  /* ---------- 设置（设备刷新间隔等） ---------- */
  useEffect(() => {
    let alive = true;
    void api
      .invoke<SettingsView>("settings:get")
      .then((s) => {
        if (alive && s && typeof s.refreshSec === "number") setRefreshSec(s.refreshSec);
      })
      .catch(() => {});
    const off = api.on("settings:changed", (s: SettingsView) => {
      if (alive && s && typeof s.refreshSec === "number") setRefreshSec(s.refreshSec);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  /* ---------- 设备列表：首屏加载 + 事件推送 + 定时刷新 ---------- */
  useEffect(() => {
    let alive = true;
    void api
      .invoke<DeviceInfo[]>("devices:list")
      .then((list) => {
        if (alive && Array.isArray(list)) setDevices(list);
      })
      .catch(() => {});
    const off = api.on("devices:changed", (list: DeviceInfo[]) => {
      if (alive && Array.isArray(list)) setDevices(list);
    });
    const timer = window.setInterval(() => {
      void api.invoke("devices:refresh").catch(() => {});
    }, Math.max(3, refreshSec) * 1000);
    return () => {
      alive = false;
      off();
      window.clearInterval(timer);
    };
  }, [refreshSec]);

  useEffect(() => {
    let alive = true;
    void api
      .invoke<AppInfo>("app:info")
      .then((i) => {
        if (alive && i) setAppInfo(i);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const devMap = useMemo(() => {
    const m = new Map<string, DeviceInfo>();
    for (const d of devices) if (d.online !== false) m.set(d.serial, d);
    return m;
  }, [devices]);

  const deviceOf = useCallback(
    (serial: string): DeviceInfo => devMap.get(serial) ?? fallbackDevice(serial),
    [devMap],
  );

  /* ---------- 标签 ---------- */
  const openDevice = useCallback((serial: string) => {
    const title = devMap.get(serial)?.model ?? namesRef.current.get(serial);
    setTabs((prev) => {
      if (prev.some((t) => t.id === serial)) {
        return prev.map((t) => (t.id === serial && !t.title && title ? { ...t, title } : t));
      }
      return [...prev, { id: serial, serial, title }];
    });
    setActive(serial);
  }, [devMap]);

  const activateTab = useCallback((id: string) => {
    if (id === "home") {
      setActive("home");
      return;
    }
    setTabs((prev) => {
      if (prev.some((t) => t.id === id)) setActive(id);
      return prev;
    });
  }, []);

  const closeTab = useCallback(
    (id: string) => {
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx < 0) return;
      const next = tabs.filter((t) => t.id !== id);
      setTabs(next);
      if (active === id) setActive(next[Math.max(0, idx - 1)]?.id ?? "home");
      // 只是本窗口不再查看；若没有其它窗口在看，主进程延迟 2 秒后自动停止投屏会话
      void hub.dispose(id);
      const wasName = tabs.find((t) => t.id === id)?.title ?? namesRef.current.get(id) ?? id;
      toast(`已关闭 ${wasName} 标签`);
    },
    [tabs, active],
  );

  /* ---------- 把标签拖出 -> 打开真实的独立 OS 投屏窗口 ---------- */
  const detachTab = useCallback(
    (serial: string, x?: number, y?: number) => {
      const idx = tabs.findIndex((t) => t.id === serial);
      if (idx < 0) return;
      const next = tabs.filter((t) => t.id !== serial);
      setTabs(next);
      if (active === serial) setActive(next[Math.max(0, idx - 1)]?.id ?? "home");
      void api.invoke("win:openMirror", serial, { x, y }).catch((e) => toast(`打开独立窗口失败：${errMsg(e)}`));
    },
    [tabs, active],
  );

  /* ---------- 独立投屏窗口「收回」：主进程通知主窗口重新打开该设备标签 ---------- */
  useEffect(() => {
    const off = api.on("ui:openTab", (serial: string) => {
      if (typeof serial === "string" && serial) openDevice(serial);
    });
    return () => off();
  }, [openDevice]);

  const openTool = (tool: string, serial: string) => {
    void api.invoke("win:openTool", serial, tool).catch((e) => toast(`打开工具窗口失败：${errMsg(e)}`));
  };

  const refreshDevices = useCallback(async () => {
    try {
      const list = await api.invoke<DeviceInfo[]>("devices:refresh");
      if (Array.isArray(list)) setDevices(list);
      toast(`已刷新，发现 ${Array.isArray(list) ? list.length : 0} 台设备`);
    } catch (e) {
      toast(`刷新失败：${errMsg(e)}`);
    }
  }, []);

  /* ---------- 当前投屏标签的右键菜单 ---------- */
  const menuSerial = active !== "home" ? active : "";
  const menuApi = useMirrorMenu(menuSerial, {
    onDisconnect: () => {
      if (!menuSerial) return;
      const idx = tabs.findIndex((t) => t.id === menuSerial);
      if (idx >= 0) {
        const next = tabs.filter((t) => t.id !== menuSerial);
        setTabs(next);
        if (active === menuSerial) setActive(next[Math.max(0, idx - 1)]?.id ?? "home");
      }
    },
  });

  /* ---------- 渲染 ---------- */
  const activeDevice = active !== "home" ? deviceOf(active) : null;

  return (
    <div id="app">
      <TitleBar version={appInfo?.appVersion} onSettings={() => setSettingsOpen(true)} />
      <TabStrip
        tabs={tabs}
        active={active}
        devices={devMap}
        onActivate={activateTab}
        onClose={closeTab}
        onDetach={detachTab}
      />
      <main id="content">
        {active === "home" || !activeDevice ? (
          <HomeView
            devices={devices}
            onOpen={openDevice}
            onRefresh={refreshDevices}
            onAdd={() => setAddOpen(true)}
          />
        ) : (
          <MirrorView
            key={active}
            device={activeDevice}
            actual={menuApi.actual}
            onContextMenu={(e) => setCtx({ x: e.clientX, y: e.clientY })}
          />
        )}
      </main>

      <div id="toast" className={toastMsg ? "show" : ""}>
        {toastMsg ?? ""}
      </div>

      <StatusBar devices={devices} info={appInfo} />

      {ctx && menuSerial ? (
        <ContextMenu x={ctx.x} y={ctx.y} items={menuApi.buildMenu()} onClose={() => setCtx(null)} />
      ) : null}

      <AddDeviceDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onConnected={() => void refreshDevices()}
      />
      <SettingsDialog open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}