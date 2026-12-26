import { useRef } from "react";
import type { DeviceInfo } from "@shared/types";
import { useMirror } from "../mirror";

export interface TabDef {
  id: string;
  serial?: string;
  /** 打开标签时记住的设备型号名（设备断开后仍用它显示） */
  title?: string;
}

function TabDot({ serial }: { serial: string }) {
  const mirror = useMirror(serial);
  const bad = mirror.status === "error" || mirror.status === "closed";
  return <span className={`t-dot ${bad ? "err" : ""}`} />;
}

interface Props {
  tabs: TabDef[];
  active: string;
  devices: Map<string, DeviceInfo>;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  /** 按住标签往任意方向拖动即拆成独立窗口（带上拖出时的鼠标位置，窗口就近打开） */
  onDetach: (serial: string, x?: number, y?: number) => void;
}

export function TabStrip({ tabs, active, devices, onActivate, onClose, onDetach }: Props) {
  const stripRef = useRef<HTMLDivElement>(null);

  const beginDrag = (e: React.PointerEvent, serial: string) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest(".t-close")) return;
    const sx = e.clientX;
    const sy = e.clientY;
    let fired = false;
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    const onMove = (ev: PointerEvent) => {
      if (fired) return;
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 8) return;
      fired = true;
      cleanup();
      onDetach(serial, ev.clientX, ev.clientY);
    };
    const onUp = () => {
      cleanup();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  return (
    <div className="tabstrip" ref={stripRef}>
      {tabs.map((t) => {
        if (!t.serial) {
          return (
            <div
              key="home"
              className={`tab ${active === "home" ? "active" : ""}`}
              onClick={() => onActivate("home")}
            >
              <span className="t-ico">
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <rect x="3" y="4" width="18" height="12" rx="2" />
                  <path d="M8 20h8M12 16v4" />
                </svg>
              </span>
              <span className="t-name">设备列表</span>
            </div>
          );
        }
        const name = devices.get(t.serial)?.model ?? t.title ?? t.serial;
        return (
          <div
            key={t.id}
            className={`tab ${active === t.id ? "active" : ""}`}
            title="按住拖动可拆成独立窗口"
            onClick={() => onActivate(t.id)}
            onPointerDown={(e) => beginDrag(e, t.serial!)}
          >
            <TabDot serial={t.serial} />
            <span className="t-name">{name}</span>
            <span
              className="t-close"
              title="关闭"
              onClick={(e) => {
                e.stopPropagation();
                onClose(t.id);
              }}
            >
              ×
            </span>
          </div>
        );
      })}
      <div className="tabfill" />
    </div>
  );
}