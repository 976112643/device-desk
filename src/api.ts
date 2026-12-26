// Tauri 桥：与 Electron 版 preload 完全同形 —— api.invoke(channel, ...args) → Rust `ipc` 命令分发；
// api.on(channel, cb) → Tauri 事件（后端用 app.emit(channel, payload) 广播，channel 名与 Electron 版一一对应）
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** 把二进制参数（录屏数据等）转成 base64 字符串带标记，避免 Tauri 的 JSON 序列化把 Uint8Array 变成超大数字数组 */
function toBase64(u8: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    s += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(s);
}

function normalizeArg(v: any): any {
  if (v instanceof Uint8Array) return { __b64: toBase64(v) };
  if (v instanceof ArrayBuffer) return { __b64: toBase64(new Uint8Array(v)) };
  return v;
}

export const api = {
  invoke<T = any>(channel: string, ...args: any[]): Promise<T> {
    return tauriInvoke<T>("ipc", { channel, args: args.map(normalizeArg) });
  },
  on(channel: string, cb: (payload: any) => void): () => void {
    let disposed = false;
    let un: (() => void) | null = null;
    void listen(channel, (ev) => {
      if (!disposed) cb(ev.payload);
    }).then((u) => {
      if (disposed) u();
      else un = u;
    });
    return () => {
      disposed = true;
      try {
        un?.();
      } catch {
        // ignore
      }
    };
  },
  platform: "win32",
};