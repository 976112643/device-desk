import type { DeviceInfo } from "@shared/types";

export interface ToolProps {
  serial: string;
  device?: DeviceInfo;
}