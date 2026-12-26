// 渲染进程对 preload 桥的封装
import type { ElectronApi } from "@shared/types";

function bridge(): ElectronApi {
  return window.desktop;
}

export const api = {
  invoke<T = any>(channel: string, ...args: any[]): Promise<T> {
    return bridge().invoke(channel, ...args) as Promise<T>;
  },
  on(channel: string, cb: (payload: any) => void): () => void {
    return bridge().on(channel, cb);
  },
};