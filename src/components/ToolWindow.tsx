// 独立工具窗口（真实 OS 窗口）：日志 / 设备信息 / 安装 / 上传 / 文件 / 应用 / 终端 / 性能
import { useEffect, useState } from "react";
import type { DeviceInfo } from "@shared/types";
import { TOOL_DEFS } from "@shared/types";
import { api } from "../api";
import { useToast } from "../useToast";
import { TitleBar } from "./TitleBar";
import { ToolHost } from "./tools";

export function ToolWindow({ serial, tool }: { serial: string; tool: string }) {
  const [device, setDevice] = useState<DeviceInfo | undefined>(undefined);
  const toastMsg = useToast();
  const def = TOOL_DEFS[tool];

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

  useEffect(() => {
    document.title = `${def?.title ?? "工具"} · ${device?.model ?? serial}`;
  }, [def, device?.model, serial]);

  return (
    <div id="app" className="win-tool">
      <TitleBar
        title={def?.title ?? "工具"}
        subtitle={`${device?.model ?? ""} ${serial}`.trim()}
        icon={def?.icon}
        maximize={false}
      />
      <div className="fw-body tool-win">
        <ToolHost tool={tool} serial={serial} device={device} />
      </div>
      <div id="toast" className={toastMsg ? "show" : ""}>
        {toastMsg ?? ""}
      </div>
    </div>
  );
}