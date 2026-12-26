import type { DeviceInfo } from "@shared/types";
import { AppsTool } from "./AppsTool";
import { DevInfoTool } from "./DevInfoTool";
import { FilesTool } from "./FilesTool";
import { InstallTool } from "./InstallTool";
import { LogcatTool } from "./LogcatTool";
import { PerfTool } from "./PerfTool";
import { PushTool } from "./PushTool";
import { ShellTool } from "./ShellTool";

export type ToolKey = "logcat" | "devinfo" | "install" | "push" | "files" | "apps" | "shell" | "perf";

export const TOOL_KEYS: ToolKey[] = ["logcat", "devinfo", "install", "push", "files", "apps", "shell", "perf"];

export const TOOL_MENU_LABEL: Record<ToolKey, string> = {
  logcat: "实时日志",
  devinfo: "设备信息",
  install: "安装应用",
  push: "上传文件",
  files: "设备文件浏览",
  apps: "应用管理",
  shell: "ADB 终端",
  perf: "性能监控",
};

interface Props {
  tool: string;
  serial: string;
  device?: DeviceInfo;
}

export function ToolHost({ tool, serial, device }: Props) {
  switch (tool) {
    case "logcat":
      return <LogcatTool serial={serial} device={device} />;
    case "devinfo":
      return <DevInfoTool serial={serial} device={device} />;
    case "install":
      return <InstallTool serial={serial} device={device} />;
    case "push":
      return <PushTool serial={serial} device={device} />;
    case "files":
      return <FilesTool serial={serial} device={device} />;
    case "apps":
      return <AppsTool serial={serial} device={device} />;
    case "shell":
      return <ShellTool serial={serial} device={device} />;
    case "perf":
      return <PerfTool serial={serial} device={device} />;
    default:
      return <div className="blank">未知工具窗口</div>;
  }
}