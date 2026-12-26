// 预加载脚本：只暴露受限的 IPC 桥（invoke + 事件订阅）
import { contextBridge, ipcRenderer } from "electron";

const desktop = {
  invoke: (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args),
  on: (channel: string, cb: (payload: any) => void) => {
    const listener = (_event: unknown, payload: any) => cb(payload);
    ipcRenderer.on(channel, listener as any);
    return () => {
      ipcRenderer.removeListener(channel, listener as any);
    };
  },
  platform: process.platform,
};

contextBridge.exposeInMainWorld("desktop", desktop);