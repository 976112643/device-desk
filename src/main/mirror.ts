// 投屏会话管理：Tango ADB + scrcpy-server 4.1，视频包经 IPC 广播给各窗口用 WebCodecs 解码
// 会话按「查看者（窗口 webContents）」引用计数：有窗口在看就保持会话，全部离开后延迟一段时间停止
import type { Adb, AdbServerClient } from "@yume-chan/adb";
import { AdbScrcpyClient, AdbScrcpyOptions4_1 } from "@yume-chan/adb-scrcpy";
import {
  AndroidMotionEventAction,
  AndroidMotionEventButton,
  ScrcpyPointerId,
} from "@yume-chan/scrcpy";
import type { ControlMsg, MirrorEvent, MirrorPacket } from "../shared/types";
import { adb, shell, scrcpyServerFile } from "./adb";

const SERVER_PATH = "/data/local/tmp/scrcpy-server.jar";

function envNumber(name: string, def: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : def;
}

// 可通过环境变量微调：DEVICE_DESK_MAX_SIZE（0=设备原生分辨率） / DEVICE_DESK_BITRATE / DEVICE_DESK_MAX_FPS
const MIRROR_MAX_SIZE = envNumber("DEVICE_DESK_MAX_SIZE", 0);
const MIRROR_BITRATE = envNumber("DEVICE_DESK_BITRATE", 16_000_000);
const MIRROR_MAX_FPS = envNumber("DEVICE_DESK_MAX_FPS", 60);

/** 最后一个查看者离开后，延迟多久停止会话（给标签拆成独立窗口的切换留时间） */
const STOP_GRACE_MS = 2000;

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 读取物理主屏（mDisplayId=0）当前旋转，返回 0/1/2/3（对应 ROTATION_0/90/180/270），失败返回 null */
async function readDisplayRotation(serial: string): Promise<number | null> {
  try {
    const r = await shell(
      serial,
      `dumpsys window displays | grep -E "Display: mDisplayId|mCurrentRotation"`,
      { timeout: 6000 },
    );
    const txt = r.stdout || "";
    const toIndex = (deg: string) => Math.round(parseInt(deg, 10) / 90) % 4;
    const blocks = txt.split(/^\s*Display:\s*/m);
    for (const b of blocks) {
      if (/^mDisplayId=0\b/.test(b)) {
        const m = /mCurrentRotation=ROTATION_(\d+)/.exec(b);
        if (m) return toIndex(m[1]!);
      }
    }
    const m2 = /mCurrentRotation=ROTATION_(\d+)/.exec(txt);
    return m2 ? toIndex(m2[1]!) : null;
  } catch {
    return null;
  }
}

export type SessionStatus = "starting" | "pushing" | "connecting" | "streaming" | "closed" | "error";

class MirrorSession {
  readonly serial: string;
  status: SessionStatus = "starting";
  statusMessage: string | undefined;
  fps = 0;
  width = 0;
  height = 0;
  stayAwake = false;
  meta: { codec: number; deviceName?: string } | undefined;

  private adbInstance: Adb | undefined;
  private client: AdbScrcpyClient<AdbScrcpyOptions4_1> | undefined;
  private reader: ReadableStreamDefaultReader<any> | undefined;
  private stopping = false;
  private fpsCount = 0;
  private fpsTimer: NodeJS.Timeout | undefined;
  private clipSeq = 0n;
  /** 最近一次的 configuration 包（SPS/PPS）：新接入的窗口必须拿到它才能初始化解码器 */
  private lastConfig: Uint8Array | null = null;
  /** 自上一个关键帧起的数据包（含关键帧本身），用于给新窗口快速补一帧画面 */
  private gop: MirrorPacket[] = [];
  private gopBytes = 0;
  private static readonly GOP_MAX_BYTES = 8 * 1024 * 1024;
  private static readonly GOP_MAX_PACKETS = 600;
  /** 兜底强制旋转前记下的原始旋转设置，会话结束时恢复 */
  private forcedRotation: { origMode: string; origAccel: string; origUserRot: string; origIgnore: string; origRot: number } | null =
    null;

  constructor(
    serial: string,
    private readonly server: AdbServerClient,
    private readonly send: (ev: MirrorEvent) => void,
    private readonly onDead: () => void,
  ) {
    this.serial = serial;
  }

  private setStatus(status: SessionStatus, message?: string) {
    this.status = status;
    this.statusMessage = message;
    this.send({ serial: this.serial, kind: "status", status, message });
  }

  private fail(e: unknown) {
    if (this.stopping) return;
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`[mirror] ${this.serial} error:`, msg);
    this.cleanup();
    void this.restoreRotation();
    this.setStatus("error", msg);
    this.onDead();
  }

  private cleanup() {
    if (this.fpsTimer) {
      clearInterval(this.fpsTimer);
      this.fpsTimer = undefined;
    }
    try {
      this.reader?.cancel().catch(() => {});
    } catch {}
    try {
      this.client?.close().catch(() => {});
    } catch {}
    try {
      this.adbInstance?.close().catch(() => {});
    } catch {}
    this.adbInstance = undefined;
    this.client = undefined;
  }

  /** 给新接入的窗口补发当前会话状态（codec / 尺寸 / fps） */
  snapshotEvents(): MirrorEvent[] {
    const out: MirrorEvent[] = [];
    out.push({ serial: this.serial, kind: "status", status: this.status, message: this.statusMessage });
    if (this.meta) {
      out.push({ serial: this.serial, kind: "meta", codec: this.meta.codec, deviceName: this.meta.deviceName });
    }
    if (this.width > 0 && this.height > 0) {
      out.push({ serial: this.serial, kind: "size", width: this.width, height: this.height });
    }
    out.push({ serial: this.serial, kind: "fps", fps: this.fps });
    // 解码器初始化所需的 configuration 包 + 最近一个 GOP，让新窗口立刻能解出画面
    if (this.lastConfig) {
      out.push({
        serial: this.serial,
        kind: "packet",
        ptype: "configuration",
        data: new Uint8Array(this.lastConfig),
      });
    }
    for (const p of this.gop) {
      out.push({ serial: this.serial, kind: "packet", ptype: p.ptype, kf: p.kf, data: new Uint8Array(p.data) });
    }
    return out;
  }

  /** 让编码器立即出一个关键帧（新窗口刚接入时能马上出画面） */
  requestKeyframe() {
    const controller = this.client?.controller;
    if (!controller || this.status !== "streaming") return;
    try {
      console.log(`[mirror] ${this.serial} requestKeyframe (viewers joined)`);
      void controller.resetVideo().catch(() => {});
    } catch {}
  }

  async start() {
    try {
      const serverFile = scrcpyServerFile();

      // 1) 用内置 adb.exe 推送 scrcpy-server 4.1（比 Tango sync 快很多）
      console.log(`[mirror] ${this.serial} push ${serverFile}`);
      this.setStatus("pushing");
      const push = await adb(["-s", this.serial, "push", serverFile, SERVER_PATH], {
        timeout: 30000,
      });
      if (push.code !== 0) {
        throw new Error(`推送 scrcpy-server 失败: ${(push.stderr || push.stdout).trim()}`);
      }
      await shell(this.serial, `chmod 644 ${SERVER_PATH}`, { timeout: 5000 });
      if (this.stopping) return;

      // 2) 建立 Tango Adb 连接并启动 scrcpy server（server 4.1，与库的 ScrcpyOptions4_1 匹配）
      this.setStatus("connecting");
      const adbInstance = await this.server.createAdb({ serial: this.serial });
      this.adbInstance = adbInstance;
      if (this.stopping) return;

      const options = new AdbScrcpyOptions4_1({
        video: true,
        audio: false,
        control: true,
        videoCodec: "h264",
        maxSize: MIRROR_MAX_SIZE,
        maxFps: MIRROR_MAX_FPS,
        videoBitRate: MIRROR_BITRATE,
        stayAwake: false,
        powerOn: true,
        cleanup: true,
      });

      const client = await AdbScrcpyClient.start(adbInstance, SERVER_PATH, options);
      this.client = client;
      if (this.stopping) {
        client.close().catch(() => {});
        return;
      }

      // 设备剪贴板同步（手机复制的内容自动推到电脑）
      const clipStream = client.clipboard as ReadableStream<string> | undefined;
      if (clipStream) {
        void (async () => {
          try {
            const clipReader = clipStream.getReader();
            for (;;) {
              const { done, value } = await clipReader.read();
              if (done) break;
              if (typeof value === "string" && value.length > 0 && !this.stopping) {
                this.send({ serial: this.serial, kind: "clipboard", text: value });
              }
            }
          } catch {
            // 剪贴板流异常不影响投屏
          }
        })();
      }

      const video = await client.videoStream;
      if (!video) throw new Error("scrcpy-server 未返回视频流");
      const meta = video.metadata;
      console.log(
        `[mirror] ${this.serial} started, codec=${meta.codec} device=${meta.deviceName ?? "?"}`,
      );
      this.meta = { codec: meta.codec, deviceName: meta.deviceName };
      this.send({
        serial: this.serial,
        kind: "meta",
        codec: meta.codec,
        deviceName: meta.deviceName,
      });
      this.setStatus("streaming");

      // scrcpy server 进程退出监视
      client.exited
        .then(() => {
          if (!this.stopping) this.fail(new Error("scrcpy-server 进程已退出"));
        })
        .catch(() => {});

      // 统计视频帧率（供性能监控/状态显示）
      this.fpsTimer = setInterval(() => {
        this.fps = this.fpsCount;
        this.fpsCount = 0;
        this.send({ serial: this.serial, kind: "fps", fps: this.fps });
      }, 1000);

      const reader = video.stream.getReader();
      this.reader = reader;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || this.stopping) continue;
        if (value.type === "session") {
          this.width = value.width;
          this.height = value.height;
          this.send({
            serial: this.serial,
            kind: "size",
            width: value.width,
            height: value.height,
          });
        } else if (value.type === "configuration") {
          const data = new Uint8Array(value.data);
          this.lastConfig = data;
          this.send({
            serial: this.serial,
            kind: "packet",
            ptype: "configuration",
            data,
          });
        } else if (value.type === "data") {
          const data = new Uint8Array(value.data);
          const kf = value.keyframe === true;
          this.fpsCount++;
          if (kf) {
            this.gop = [{ ptype: "data", data, kf: true }];
            this.gopBytes = data.byteLength;
          } else if (this.gop.length > 0) {
            this.gop.push({ ptype: "data", data, kf: false });
            this.gopBytes += data.byteLength;
            if (this.gop.length > MirrorSession.GOP_MAX_PACKETS || this.gopBytes > MirrorSession.GOP_MAX_BYTES) {
              // 超出上限就整体丢弃（不能只丢前面的帧，P 帧依赖前面的参考帧）
              this.gop = [];
              this.gopBytes = 0;
            }
          }
          this.send({
            serial: this.serial,
            kind: "packet",
            ptype: "data",
            kf,
            data,
          });
        }
      }
      if (!this.stopping) this.fail(new Error("视频流已结束"));
    } catch (e) {
      this.fail(e);
    }
  }

  async control(msg: ControlMsg): Promise<{ ok: boolean; error?: string }> {
    const controller = this.client?.controller;
    if (!controller || this.status !== "streaming") {
      return { ok: false, error: "投屏会话未就绪" };
    }
    try {
      switch (msg.kind) {
        case "touch": {
          const action =
            msg.action === "down"
              ? AndroidMotionEventAction.Down
              : msg.action === "move"
                ? AndroidMotionEventAction.Move
                : AndroidMotionEventAction.Up;
          const up = msg.action === "up";
          const clampX = Math.max(0, Math.min(msg.vw - 1, Math.round(msg.x)));
          const clampY = Math.max(0, Math.min(msg.vh - 1, Math.round(msg.y)));
          await controller.injectTouch({
            action,
            pointerId: ScrcpyPointerId.Finger,
            pointerX: clampX,
            pointerY: clampY,
            videoWidth: msg.vw,
            videoHeight: msg.vh,
            pressure: up ? 0 : 1,
            actionButton: up ? 0 : AndroidMotionEventButton.Primary,
            buttons: up ? 0 : AndroidMotionEventButton.Primary,
          });
          break;
        }
        case "scroll": {
          const clampX = Math.max(0, Math.min(msg.vw - 1, Math.round(msg.x)));
          const clampY = Math.max(0, Math.min(msg.vh - 1, Math.round(msg.y)));
          const sx = Math.max(-1, Math.min(1, msg.scrollX));
          const sy = Math.max(-1, Math.min(1, msg.scrollY));
          await controller.injectScroll({
            pointerX: clampX,
            pointerY: clampY,
            videoWidth: msg.vw,
            videoHeight: msg.vh,
            scrollX: sx,
            scrollY: sy,
            buttons: 0,
          });
          break;
        }
        case "key": {
          await controller.injectKeyPress(
            { keyCode: msg.keyCode as any, repeat: 0, metaState: (msg.metaState ?? 0) as any },
            30,
          );
          break;
        }
        case "power": {
          await controller.setDisplayPower(msg.on);
          break;
        }
        case "rotate": {
          await this.rotateDevice(controller);
          break;
        }
        case "text": {
          await controller.injectText(msg.text);
          break;
        }
        case "paste": {
          // 把文本写入设备剪贴板并触发粘贴（支持中文等非 ASCII 文本）
          this.clipSeq += 1n;
          await controller.setClipboard({ sequence: this.clipSeq, paste: true, content: msg.text });
          break;
        }
        case "stayAwake": {
          const r = await shell(this.serial, `svc power stayon ${msg.on ? "true" : "false"}`, {
            timeout: 5000,
          });
          if (r.code !== 0) return { ok: false, error: (r.stderr || r.stdout).trim() };
          this.stayAwake = msg.on;
          break;
        }
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * 旋转设备屏幕：优先用 scrcpy 原生旋转（不改动系统设置）；
   * 若当前界面固定了方向（竖屏 App、MIUI 桌面等）导致原生旋转无效，则兜底强制旋转
   * （忽略应用方向请求 + 锁定旋转），会话结束时恢复原始设置。
   */
  private async rotateDevice(controller: { rotateDevice(): Promise<unknown> }): Promise<void> {
    const before = await readDisplayRotation(this.serial);
    await controller.rotateDevice();
    if (before === null) return;
    // 旋转有过渡动画，轮询等待确认是否真的转过去了
    let after: number | null = before;
    // 原生旋转通常 1~2 个刷新周期内生效；已处于强制旋转模式时原生基本无效，少等一会
    const tries = this.forcedRotation ? 2 : 5;
    for (let i = 0; i < tries; i++) {
      await delay(160);
      after = await readDisplayRotation(this.serial);
      if (after !== null && after !== before) return; // 原生旋转成功
    }
    const target = before % 2 === 0 ? 1 : 0; // 竖屏(0/2) → 横屏(1)；横屏(1/3) → 竖屏(0)
    const ok = await this.forceRotate(target);
    console.log(`[mirror] ${this.serial} 原生旋转未生效，强制旋转 → ${target}: ${ok ? "成功" : "失败"}`);
    if (!ok) {
      // 没转成功：把改动过的系统旋转设置还原，不留副作用
      await this.restoreRotation();
      throw new Error("当前界面固定了屏幕方向，无法旋转（打开支持横屏的应用后再试）");
    }
  }

  private async forceRotate(target: number): Promise<boolean> {
    const serial = this.serial;
    if (!this.forcedRotation) {
      const prevRot = (await readDisplayRotation(serial)) ?? 0;
      try {
        // 合并成一条 shell 命令，一次往返读完当前旋转设置（比 4 次并发 adb 快很多）
        const snap = await shell(
          serial,
          `echo "MODE=$(wm user-rotation)"; echo "ACC=$(settings get system accelerometer_rotation)"; echo "UR=$(settings get system user_rotation)"; echo "IG=$(wm get-ignore-orientation-request)"`,
          { timeout: 6000 },
        );
        const field = (k: string, def: string) => {
          const m = new RegExp(`^${k}=(.*)$`, "m").exec(snap.stdout || "");
          return (m?.[1] ?? def).trim() || def;
        };
        this.forcedRotation = {
          origMode: field("MODE", "free"),
          origAccel: field("ACC", "1"),
          origUserRot: field("UR", "0"),
          origIgnore: /true/i.test(field("IG", "false")) ? "true" : "false",
          origRot: prevRot,
        };
      } catch {
        // 读取原状态失败也没关系，停止时按默认 free 恢复
        this.forcedRotation = { origMode: "free", origAccel: "1", origUserRot: "0", origIgnore: "false", origRot: prevRot };
      }
    }
    const cmd =
      `wm set-ignore-orientation-request true; wm user-rotation lock ${target}; ` +
      `settings put system accelerometer_rotation 0; settings put system user_rotation ${target}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await shell(serial, cmd, { timeout: 8000 });
      } catch {
        // ignore，下面统一校验
      }
      // 部分机型转屏过渡较慢（0.5～1.5 秒），轮询等待确认
      for (let i = 0; i < 16; i++) {
        await delay(120);
        const after = await readDisplayRotation(serial);
        if (after === target) return true;
      }
    }
    return false;
  }

  private async restoreRotation(): Promise<void> {
    const f = this.forcedRotation;
    if (!f) return;
    this.forcedRotation = null;
    const mode = f.origMode === "free" ? "free" : f.origMode.startsWith("lock") ? f.origMode : "free";
    // 先锁回原来的方向，避免恢复 free 后手机仍停在横屏；再还原原本的旋转模式
    const cmd =
      `wm set-ignore-orientation-request ${f.origIgnore}; wm user-rotation lock ${f.origRot}; ` +
      `settings put system accelerometer_rotation ${f.origAccel}; settings put system user_rotation ${f.origUserRot}; ` +
      `sleep 0.5; wm user-rotation ${mode}`;
    try {
      await shell(this.serial, cmd, { timeout: 8000 });
    } catch {}
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.cleanup();
    await this.restoreRotation();
    this.status = "closed";
    this.statusMessage = undefined;
    this.send({ serial: this.serial, kind: "status", status: "closed" });
    this.onDead();
  }
}

export class MirrorManager {
  private sessions = new Map<string, MirrorSession>();
  private viewers = new Map<string, Set<number>>();
  private stopTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly server: AdbServerClient,
    private readonly send: (ev: MirrorEvent) => void,
  ) {}

  /** 窗口接入某设备的投屏：会话不存在则启动；已存在则把当前状态单独补发给该窗口 */
  attach(serial: string, viewerId: number, privateSend?: (ev: MirrorEvent) => void): { ok: boolean; status: string } {
    const timer = this.stopTimers.get(serial);
    if (timer) {
      clearTimeout(timer);
      this.stopTimers.delete(serial);
    }
    let set = this.viewers.get(serial);
    if (!set) {
      set = new Set();
      this.viewers.set(serial, set);
    }
    set.add(viewerId);

    const existing = this.sessions.get(serial);
    if (existing) {
      if (privateSend) {
        for (const ev of existing.snapshotEvents()) privateSend(ev);
      }
      if (existing.status === "streaming") existing.requestKeyframe();
      return { ok: true, status: existing.status };
    }

    const session = new MirrorSession(serial, this.server, this.send, () => {
      if (this.sessions.get(serial) === session) this.sessions.delete(serial);
    });
    this.sessions.set(serial, session);
    void session.start();
    return { ok: true, status: "starting" };
  }

  detach(serial: string, viewerId: number) {
    const set = this.viewers.get(serial);
    if (!set) return;
    set.delete(viewerId);
    if (set.size > 0) return;
    // 最后一个查看者离开：延迟停止，避免标签拆出成新窗口时会话被立刻杀掉
    const old = this.stopTimers.get(serial);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      this.stopTimers.delete(serial);
      const cur = this.viewers.get(serial);
      if (cur && cur.size > 0) return;
      this.viewers.delete(serial);
      void this.stop(serial);
    }, STOP_GRACE_MS);
    this.stopTimers.set(serial, timer);
  }

  /** 某个窗口被销毁时，把它从所有设备的查看者里移除 */
  dropViewer(viewerId: number) {
    for (const [serial, set] of [...this.viewers]) {
      if (set.has(viewerId)) this.detach(serial, viewerId);
    }
  }

  async stop(serial: string) {
    const timer = this.stopTimers.get(serial);
    if (timer) {
      clearTimeout(timer);
      this.stopTimers.delete(serial);
    }
    const s = this.sessions.get(serial);
    if (!s) return { ok: true };
    this.sessions.delete(serial);
    await s.stop();
    return { ok: true };
  }

  async stopAll() {
    for (const t of this.stopTimers.values()) clearTimeout(t);
    this.stopTimers.clear();
    const all = [...this.sessions.values()];
    this.sessions.clear();
    this.viewers.clear();
    await Promise.all(all.map((s) => s.stop().catch(() => {})));
  }

  async control(serial: string, msg: ControlMsg) {
    const s = this.sessions.get(serial);
    if (!s) return { ok: false, error: "未找到投屏会话" };
    return s.control(msg);
  }

  getFps(serial: string): number {
    return this.sessions.get(serial)?.fps ?? 0;
  }

  getStatus(serial: string): string {
    return this.sessions.get(serial)?.status ?? "idle";
  }

  activeSerials(): string[] {
    return [...this.sessions.keys()];
  }
}