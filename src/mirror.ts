// 投屏会话（渲染进程侧）：接收主进程转发的 H.264 包，用 WebCodecs 解码并渲染到 canvas
import { useSyncExternalStore } from "react";
import { AutoCanvasRenderer, WebCodecsVideoDecoder } from "@yume-chan/scrcpy-decoder-webcodecs";
import type { ScrcpyVideoCodecId, ScrcpyVideoStreamPacket } from "@yume-chan/scrcpy";
import type { ControlMsg, MirrorEvent, MirrorPacket } from "@shared/types";
import { api } from "./api";
import { toast } from "./toast";

export type MirrorStatus =
  | "idle"
  | "starting"
  | "pushing"
  | "connecting"
  | "streaming"
  | "error"
  | "closed";

const MAX_INJECT_TEXT = 2000;

export class DeviceMirror {
  readonly serial: string;
  status: MirrorStatus = "idle";
  message = "";
  width = 0;
  height = 0;
  fps = 0;
  codec = 0;
  recording = false;
  stayAwake = false;

  private renderer: AutoCanvasRenderer | null = null;
  private decoder: WebCodecsVideoDecoder | null = null;
  private writer: WritableStreamDefaultWriter<ScrcpyVideoStreamPacket> | null = null;
  private stopTypeSub: (() => void) | null = null;
  private hostEl: HTMLElement | null = null;
  private pending: MirrorPacket[] = [];
  /** 解码器（重新）配置后，必须等到一个关键帧才能开始解码，之前的 P 帧直接丢弃 */
  private needKey = true;
  private listeners = new Set<() => void>();
  private version = 0;
  private running = false;
  private disposed = false;
  private rec: MediaRecorder | null = null;
  private recChunks: Blob[] = [];
  /** 最近一次由电脑写入手机剪贴板的文本（设备回传同一内容时不再提示） */
  private lastPushedClip: string | null = null;
  /** Tauri 版：视频包 / 事件走本地 WebSocket（Rust 侧每个 WS 连接就是一个查看者） */
  private ws: WebSocket | null = null;

  constructor(serial: string) {
    this.serial = serial;
  }

  /* ---------- 订阅（useSyncExternalStore） ---------- */
  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  };
  getVersion = (): number => this.version;
  private bump() {
    this.version++;
    for (const cb of this.listeners) cb();
  }

  /* ---------- canvas 挂载 ---------- */
  attach(host: HTMLElement) {
    this.hostEl = host;
    this.placeCanvas();
    this.bump();
  }
  detach(host: HTMLElement) {
    if (this.hostEl === host) this.hostEl = null;
  }
  private placeCanvas() {
    const canvas = this.renderer?.canvas as HTMLCanvasElement | undefined;
    if (canvas && this.hostEl && canvas.parentElement !== this.hostEl) {
      canvas.style.touchAction = "none";
      this.hostEl.appendChild(canvas);
    }
  }
  getCanvas(): HTMLCanvasElement | null {
    return (this.renderer?.canvas as HTMLCanvasElement | undefined) ?? null;
  }
  get isSupported(): boolean {
    return WebCodecsVideoDecoder.isSupported;
  }

  /* ---------- 生命周期（attach / detach：向主进程登记/注销本窗口这个查看者） ---------- */
  async start() {
    if (this.running || this.disposed) return;
    if (!WebCodecsVideoDecoder.isSupported) {
      this.status = "error";
      this.message = "当前环境不支持 WebCodecs 视频解码";
      this.bump();
      return;
    }
    this.running = true;
    this.status = "starting";
    this.message = "";
    this.bump();
    try {
      const r = await api.invoke<{ ok: boolean; status?: string; error?: string; port?: number }>("mirror:attach", this.serial);
      if (!r?.ok) {
        this.status = "error";
        this.message = r?.error ?? "启动投屏失败";
        this.running = false;
        this.bump();
      } else {
        if (r.status && (this.status as MirrorStatus) !== "streaming" && r.status !== "error") {
          this.status = r.status as MirrorStatus;
          this.bump();
        }
        if (r.port) this.connectWs(r.port);
      }
    } catch (e) {
      this.status = "error";
      this.message = e instanceof Error ? e.message : String(e);
      this.running = false;
      this.bump();
    }
  }

  /** 连上 Rust 侧本地 WebSocket：文本帧 = MirrorEvent(kind)，二进制帧首字节 1=config 2=P 3=关键帧 */
  private connectWs(port: number) {
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?serial=${encodeURIComponent(this.serial)}`);
      ws.binaryType = "arraybuffer";
      this.ws = ws;
      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        if (typeof ev.data === "string") {
          try {
            this.onEvent(JSON.parse(ev.data) as MirrorEvent);
          } catch {
            // ignore malformed event
          }
        } else if (ev.data instanceof ArrayBuffer) {
          const buf = new Uint8Array(ev.data);
          if (buf.length < 2) return;
          const kind = buf[0];
          const data = buf.subarray(1);
          if (kind === 1) {
            this.onEvent({ serial: this.serial, kind: "packet", ptype: "configuration", data });
          } else {
            this.onEvent({ serial: this.serial, kind: "packet", ptype: "data", kf: kind === 3, data });
          }
        }
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        if (!this.disposed && this.status !== "error" && this.status !== "closed") {
          this.status = "closed";
          this.message = "";
          this.bump();
        }
      };
    } catch {
      // ignore
    }
  }

  private closeWs() {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.onclose = null;
        ws.onmessage = null;
        ws.close();
      } catch {
        // ignore
      }
    }
  }

  async restart() {
    await this.stopSession(true);
    this.disposed = false;
    await this.start();
  }

  private teardown() {
    this.running = false;
    this.teardownDecoder();
    this.width = 0;
    this.height = 0;
    this.fps = 0;
    this.pending = [];
  }

  private async stopSession(explicit: boolean) {
    this.teardown();
    this.closeWs();
    try {
      await api.invoke(explicit ? "mirror:stop" : "mirror:detach", this.serial);
    } catch {}
    this.status = "closed";
    this.bump();
  }

  /** 本窗口不再查看该设备（关标签 / 关窗口）：只是注销查看者，主进程在没人看时才真正停会话 */
  async dispose() {
    this.disposed = true;
    this.stopRecordingInternal();
    await this.stopSession(false);
  }

  /* ---------- 主进程事件 ---------- */
  onEvent(ev: MirrorEvent) {
    if (this.disposed && ev.kind !== "status") return;
    switch (ev.kind) {
      case "status": {
        if (ev.status === "closed" && this.disposed) return;
        this.status = ev.status;
        if (ev.message !== undefined) this.message = ev.message;
        if (ev.status === "streaming") {
          this.message = "";
          this.running = true;
        }
        this.bump();
        break;
      }
      case "meta": {
        this.codec = ev.codec;
        this.setupDecoder();
        this.bump();
        break;
      }
      case "size": {
        this.width = ev.width;
        this.height = ev.height;
        this.bump();
        break;
      }
      case "fps": {
        this.fps = ev.fps;
        this.bump();
        break;
      }
      case "packet": {
        this.feed({ ptype: ev.ptype, data: ev.data, kf: ev.kf });
        break;
      }
      case "clipboard": {
        // 主进程已把手机剪贴板写入电脑剪贴板；避免把电脑自己刚写入的内容再提示一遍
        if (this.lastPushedClip !== null && ev.text === this.lastPushedClip) {
          this.lastPushedClip = null;
        } else {
          this.lastPushedClip = null;
          toast("手机复制的内容已同步到电脑剪贴板");
        }
        break;
      }
    }
  }

  private setupDecoder() {
    this.teardownDecoder();
    this.needKey = true;
    try {
      const renderer = new AutoCanvasRenderer();
      this.renderer = renderer;
      this.stopTypeSub = renderer.onTypeChanged(() => {
        this.placeCanvas();
        this.bump();
      });
      const decoder = new WebCodecsVideoDecoder({
        codec: this.codec as unknown as ScrcpyVideoCodecId,
        renderer,
        hardwareAcceleration: "no-preference",
        optimizeForLatency: true,
      });
      this.decoder = decoder;
      this.writer = decoder.writable.getWriter();
      this.placeCanvas();
      const pend = this.pending.splice(0);
      for (const p of pend) this.writePacket(p);
    } catch (e) {
      this.status = "error";
      this.message = `初始化解码器失败: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  private teardownDecoder() {
    try {
      this.stopTypeSub?.();
    } catch {}
    this.stopTypeSub = null;
    try {
      this.writer?.releaseLock();
    } catch {}
    this.writer = null;
    try {
      this.decoder?.dispose();
    } catch {}
    this.decoder = null;
    const canvas = this.renderer?.canvas as HTMLElement | undefined;
    canvas?.remove();
    try {
      this.renderer?.dispose();
    } catch {}
    this.renderer = null;
  }

  private feed(pkt: MirrorPacket) {
    if (!this.writer) {
      if (this.pending.length < 300) this.pending.push(pkt);
      return;
    }
    this.writePacket(pkt);
  }

  private writePacket(pkt: MirrorPacket) {
    // 配置包（SPS/PPS）到达后需要重新等关键帧；关键帧到来前丢弃 P 帧，否则 WebCodecs 解码管线会直接报错停摆
    if (pkt.ptype === "configuration") {
      this.needKey = true;
    } else if (this.needKey) {
      if (pkt.kf !== true) return;
      this.needKey = false;
    }
    const w = this.writer;
    if (w) {
      const packet: ScrcpyVideoStreamPacket =
        pkt.ptype === "configuration"
          ? { type: "configuration", data: pkt.data }
          : { type: "data", data: pkt.data, keyframe: pkt.kf === true };
      w.write(packet).catch(() => {});
      return;
    }
    // 解码器正在重建（如新配置包到达），暂存数据包避免丢失关键帧
    if (this.pending.length < 300) this.pending.push(pkt);
  }

  /* ---------- 控制 ---------- */
  control(msg: ControlMsg): Promise<{ ok: boolean; error?: string }> {
    return api.invoke("mirror:control", this.serial, msg).then((r) => {
      if (r?.ok && msg.kind === "stayAwake") {
        this.stayAwake = msg.on;
        this.bump();
      }
      return r;
    });
  }
  touch(action: "down" | "move" | "up", x: number, y: number, vw: number, vh: number) {
    if (this.status !== "streaming") return;
    void api.invoke("mirror:control", this.serial, {
      kind: "touch",
      action,
      x,
      y,
      vw,
      vh,
    } satisfies ControlMsg);
  }
  /** 鼠标滚轮 → 手机触摸板滚动 */
  scroll(x: number, y: number, vw: number, vh: number, scrollX: number, scrollY: number) {
    if (this.status !== "streaming") return;
    void api.invoke("mirror:control", this.serial, {
      kind: "scroll",
      x,
      y,
      vw,
      vh,
      scrollX,
      scrollY,
    } satisfies ControlMsg).catch(() => {});
  }
  async sendKey(keyCode: number, label?: string, metaState?: number): Promise<boolean> {
    const msg: ControlMsg = metaState ? { kind: "key", keyCode, metaState } : { kind: "key", keyCode };
    const r = await this.control(msg);
    if (!r?.ok) {
      toast(`${label ?? "按键"}发送失败：${r?.error ?? "未知错误"}`);
      return false;
    }
    return true;
  }

  /** 把文本写入手机剪贴板并立即粘贴（Ctrl+V） */
  async pasteText(text: string): Promise<boolean> {
    if (!text) return true;
    const chunk = text.length > MAX_INJECT_TEXT ? text.slice(0, MAX_INJECT_TEXT) : text;
    this.lastPushedClip = chunk;
    try {
      const r = await this.control({ kind: "paste", text: chunk });
      if (!r?.ok) {
        this.lastPushedClip = null;
        toast(`粘贴失败：${r?.error ?? "未知错误"}`);
      }
      return !!r?.ok;
    } catch (e) {
      this.lastPushedClip = null;
      toast(`粘贴失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /** 把文字输入到手机：统一走「写入设备剪贴板 + 粘贴」（中文/ASCII 都可靠；injectText 在部分 ROM 上会出现首字符错位），失败再退回 injectText */
  async inputText(text: string): Promise<boolean> {
    if (!text) return true;
    const chunk = text.length > MAX_INJECT_TEXT ? text.slice(0, MAX_INJECT_TEXT) : text;
    this.lastPushedClip = chunk;
    try {
      const r = await this.control({ kind: "paste", text: chunk });
      if (r?.ok) return true;
    } catch {
      // 继续尝试 injectText
    }
    this.lastPushedClip = null;
    try {
      const r = await this.control({ kind: "text", text: chunk });
      if (r?.ok) return true;
      toast(`输入文字失败：${r?.error ?? "未知错误"}`);
      return false;
    } catch (e) {
      toast(`输入文字失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /* ---------- 录屏 ---------- */
  private stopRecordingInternal() {
    try {
      if (this.rec && this.rec.state !== "inactive") this.rec.stop();
    } catch {}
  }

  startRecording(): boolean {
    if (this.recording) return true;
    const canvas = this.getCanvas();
    if (!canvas) {
      toast("画面尚未就绪，无法录屏");
      return false;
    }
    try {
      const stream = canvas.captureStream(30);
      const candidates = [
        "video/mp4;codecs=avc1.42E01E",
        "video/mp4",
        "video/webm;codecs=vp9",
        "video/webm;codecs=vp8",
        "video/webm",
      ];
      const mime = candidates.find((m) => MediaRecorder.isTypeSupported(m));
      const rec = new MediaRecorder(
        stream,
        mime ? { mimeType: mime, videoBitsPerSecond: 8_000_000 } : undefined,
      );
      this.recChunks = [];
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) this.recChunks.push(e.data);
      };
      rec.onstop = () => {
        const chunks = this.recChunks;
        this.recChunks = [];
        const type = rec.mimeType || mime || "video/webm";
        const ext = type.includes("mp4") ? "mp4" : "webm";
        this.recording = false;
        this.rec = null;
        this.bump();
        void (async () => {
          try {
            const blob = new Blob(chunks, { type });
            const buf = new Uint8Array(await blob.arrayBuffer());
            const r = await api.invoke<{ ok: boolean; path?: string; error?: string }>(
              "record:save",
              this.serial,
              ext,
              buf,
            );
            if (r?.ok) toast(`录屏已保存：${r.path}`);
            else toast(`保存录屏失败：${r?.error ?? "未知错误"}`);
          } catch (e) {
            toast(`保存录屏失败：${e instanceof Error ? e.message : String(e)}`);
          }
        })();
      };
      rec.start(1000);
      this.rec = rec;
      this.recording = true;
      this.bump();
      toast("开始录屏");
      return true;
    } catch (e) {
      toast(`开始录屏失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  stopRecording() {
    if (!this.recording) return;
    try {
      this.rec?.stop();
    } catch (e) {
      toast(`停止录屏失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

class MirrorHub {
  private mirrors = new Map<string, DeviceMirror>();
  private inited = false;

  init() {
    if (this.inited) return;
    this.inited = true;
    api.on("mirror:event", (ev: MirrorEvent) => {
      if (!ev || !ev.serial) return;
      // 事件广播到所有窗口，只处理本窗口已订阅的设备
      const m = this.mirrors.get(ev.serial);
      if (m) m.onEvent(ev);
    });
  }

  ensure(serial: string): DeviceMirror {
    let m = this.mirrors.get(serial);
    if (!m) {
      m = new DeviceMirror(serial);
      this.mirrors.set(serial, m);
      void m.start();
    }
    return m;
  }

  get(serial: string): DeviceMirror | undefined {
    return this.mirrors.get(serial);
  }

  /** 本窗口释放对该设备的查看（不强制停止主进程会话） */
  async dispose(serial: string) {
    const m = this.mirrors.get(serial);
    if (!m) return;
    this.mirrors.delete(serial);
    await m.dispose();
  }

  /** 明确断开：直接结束主进程里的投屏会话 */
  async disconnect(serial: string) {
    const m = this.mirrors.get(serial);
    if (m) {
      m.stopRecording();
      this.mirrors.delete(serial);
    }
    try {
      await api.invoke("mirror:stop", serial);
    } catch {}
  }
}

export const hub = new MirrorHub();
hub.init();

/** 在组件中获取并订阅某台设备的投屏实例（首次调用会自动启动投屏） */
export function useMirror(serial: string): DeviceMirror {
  const mirror = hub.ensure(serial);
  useSyncExternalStore(mirror.subscribe, mirror.getVersion, mirror.getVersion);
  return mirror;
}