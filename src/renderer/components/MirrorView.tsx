import { useEffect, useRef } from "react";
import type { DeviceInfo } from "@shared/types";
import { KEY_CODES, META_CTRL_ON } from "@shared/types";
import { useMirror } from "../mirror";
import { api } from "../api";
import { toast } from "../toast";
import { useNavCollapsed } from "../navPref";

interface Props {
  device: DeviceInfo;
  actual?: boolean;
  /** tab = 主窗口里的标签页；window = 独立投屏窗口（画面铺满窗口、FPS 叠在左上角、设备信息在标题栏） */
  variant?: "tab" | "window";
  onContextMenu: (e: React.MouseEvent, serial: string) => void;
}

function parseRes(res: string): { w: number; h: number } {
  const m = /(\d+)\s*[x×]\s*(\d+)/.exec(res);
  return m ? { w: parseInt(m[1]!, 10), h: parseInt(m[2]!, 10) } : { w: 1080, h: 2340 };
}

const STATUS_TEXT: Record<string, string> = {
  idle: "准备启动投屏…",
  starting: "正在启动投屏会话…",
  pushing: "正在推送 scrcpy-server 到设备…",
  connecting: "正在建立视频流连接…",
};

// Android KeyEvent keyCode
const KC_A = 29;
const KC_C = 31;
const KC_V = 50;
const KC_X = 52;

/** 电脑键盘功能键 → Android keyCode */
const SPECIAL_KEYS: Record<string, { code: number; label: string }> = {
  Backspace: { code: 67, label: "退格" },
  Delete: { code: 112, label: "删除" },
  Enter: { code: 66, label: "回车" },
  Escape: { code: 111, label: "ESC" },
  Tab: { code: 61, label: "Tab" },
  " ": { code: 62, label: "空格" },
  ArrowUp: { code: 19, label: "上" },
  ArrowDown: { code: 20, label: "下" },
  ArrowLeft: { code: 21, label: "左" },
  ArrowRight: { code: 22, label: "右" },
  Home: { code: 122, label: "Home" },
  End: { code: 123, label: "End" },
  PageUp: { code: 92, label: "PageUp" },
  PageDown: { code: 93, label: "PageDown" },
};

/* 导航键图标（线性 SVG，统一风格，电源键也是图标） */
const NAV_ICONS: Record<"back" | "home" | "recents" | "power" | "fold", React.ReactNode> = {
  back: (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round">
      <path d="M15.5 4.5 7 12l8.5 7.5z" />
    </svg>
  ),
  home: (
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.9">
      <circle cx="12" cy="12" r="7.5" />
    </svg>
  ),
  recents: (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round">
      <rect x="4.5" y="4.5" width="15" height="15" rx="2" />
    </svg>
  ),
  power: (
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
      <path d="M12 3.5v8" />
      <path d="M7.2 6.4a7.5 7.5 0 1 0 9.6 0" />
    </svg>
  ),
  fold: (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 9.5 12 15.5 18 9.5" />
    </svg>
  ),
};

function isEditableTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable;
}

export function MirrorView({ device, actual, variant = "tab", onContextMenu }: Props) {
  const serial = device.serial;
  const mirror = useMirror(serial);
  const [navCollapsed, setNavCollapsed] = useNavCollapsed();
  const hostRef = useRef<HTMLDivElement>(null);
  const sinkRef = useRef<HTMLTextAreaElement>(null);
  const dragRef = useRef<number | null>(null);
  const mirrorRef = useRef(mirror);
  mirrorRef.current = mirror;
  const sizeRef = useRef({ w: 1080, h: 2340 });
  /** 连续输入的可打印字符先攒一下，合并成一次粘贴（避免每个字符都切一次手机剪贴板） */
  const typeBuf = useRef("");
  const typeTimer = useRef<number | null>(null);
  const composingRef = useRef(false);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    mirror.attach(el);
    return () => mirror.detach(el);
  }, [mirror]);

  /* ---------- 鼠标滚轮 → 手机触摸板滚动（支持横向） ---------- */
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    /** 滚轮像素增量 → scrcpy 滚动量（-1~1），约 4~5 格滚轮滚一屏内容 */
    const SCROLL_DIV = 450;
    let accX = 0;
    let accY = 0;
    let raf = 0;
    let lastX = 0;
    let lastY = 0;
    const flush = () => {
      raf = 0;
      const dx = accX;
      const dy = accY;
      accX = 0;
      accY = 0;
      if (!dx && !dy) return;
      const m = mirrorRef.current;
      const { w, h } = sizeRef.current;
      if (!w || !h) return;
      // 浏览器滚轮向下（deltaY > 0）对应页面向下滚动：scrcpy 用负的 scrollY 表示向下
      const sx = Math.max(-1, Math.min(1, -dx / SCROLL_DIV));
      const sy = Math.max(-1, Math.min(1, -dy / SCROLL_DIV));
      m.scroll(lastX, lastY, w, h, sx, sy);
    };
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const m = mirrorRef.current;
      if (m.status !== "streaming") return;
      const canvas = m.getCanvas();
      const rect = (canvas ?? el).getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const { w, h } = sizeRef.current;
      lastX = Math.max(0, Math.min(w - 1, ((ev.clientX - rect.left) / rect.width) * w));
      lastY = Math.max(0, Math.min(h - 1, ((ev.clientY - rect.top) / rect.height) * h));
      let dx = ev.deltaX;
      let dy = ev.deltaY;
      if (ev.deltaMode === 1) {
        dx *= 33;
        dy *= 33;
      } else if (ev.deltaMode === 2) {
        dx *= 400;
        dy *= 400;
      }
      accX += dx;
      accY += dy;
      if (!raf) raf = requestAnimationFrame(flush);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [serial]);

  const flushType = (m = mirrorRef.current) => {
    if (typeTimer.current !== null) {
      window.clearTimeout(typeTimer.current);
      typeTimer.current = null;
    }
    const buf = typeBuf.current;
    typeBuf.current = "";
    if (buf) void m.inputText(buf);
  };

  const queueType = (ch: string) => {
    typeBuf.current += ch;
    if (typeTimer.current !== null) window.clearTimeout(typeTimer.current);
    typeTimer.current = window.setTimeout(() => flushType(), 30);
  };

  const focusSink = () => {
    const el = sinkRef.current;
    if (el && document.activeElement !== el) {
      try {
        el.focus({ preventScroll: true });
      } catch {}
    }
  };

  /* ---------- 电脑端键盘 → 手机 ----------
   * - 可打印字符 / 退格 / 回车 / 方向键等直接输入到手机当前焦点输入框
   * - 中文等输入法组合通过隐藏的 textarea（.kb-sink）承接，compositionend 后整段输入
   * - Ctrl+C / Ctrl+X / Ctrl+A 转发给手机；Ctrl+V 把电脑剪贴板粘贴到手机
   */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const m = mirrorRef.current;
      const sink = sinkRef.current;
      const target = e.target as HTMLElement | null;
      if (target !== sink && isEditableTarget(target)) return; // 其它输入框（如对话框）
      if (document.querySelector(".dlg-mask")) return; // 有对话框打开时不往手机输入
      if (e.isComposing || e.keyCode === 229) return; // 输入法组合中，交给 textarea 的 composition 事件
      if (e.ctrlKey && !e.altKey && !e.metaKey) {
        const k = e.key.toLowerCase();
        if (k !== "v" && k !== "c" && k !== "x" && k !== "a") return;
        e.preventDefault();
        if (m.status !== "streaming") return;
        flushType(m);
        if (k === "v") {
          void (async () => {
            try {
              const clip = await api.invoke<string>("clipboard:readText");
              if (!clip) {
                toast("电脑剪贴板为空");
                return;
              }
              const ok = await m.pasteText(clip);
              if (ok) toast("已粘贴电脑剪贴板内容到手机");
            } catch (err) {
              toast(`粘贴失败：${err instanceof Error ? err.message : String(err)}`);
            }
          })();
        } else if (k === "c") {
          void m.sendKey(KC_C, "复制", META_CTRL_ON);
        } else if (k === "x") {
          void m.sendKey(KC_X, "剪切", META_CTRL_ON);
        } else if (k === "a") {
          void m.sendKey(KC_A, "全选", META_CTRL_ON);
        }
        return;
      }
      if (e.altKey || e.metaKey) return;
      if (m.status !== "streaming") return;
      const sp = SPECIAL_KEYS[e.key];
      if (sp) {
        e.preventDefault();
        flushType(m);
        void m.sendKey(sp.code, sp.label);
        return;
      }
      if (e.key.length === 1) {
        e.preventDefault();
        queueType(e.key);
      }
    };
    const onWindowFocus = () => focusSink();
    // 点击画面 / 按键后把焦点还给隐藏输入框（保持输入法可用）
    const onDocUp = () => {
      if (document.querySelector(".dlg-mask")) return;
      const a = document.activeElement as HTMLElement | null;
      if (!a || a === document.body || (a.tagName !== "INPUT" && a.tagName !== "TEXTAREA" && !a.isContentEditable)) {
        focusSink();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("focus", onWindowFocus);
    document.addEventListener("pointerup", onDocUp, true);
    focusSink();
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("focus", onWindowFocus);
      document.removeEventListener("pointerup", onDocUp, true);
      flushType();
    };
  }, [serial]);

  const res = parseRes(device.resolution);
  const vw = mirror.width || res.w;
  const vh = mirror.height || res.h;
  sizeRef.current = { w: vw, h: vh };
  const streaming = mirror.status === "streaming";
  const failed = mirror.status === "error" || mirror.status === "closed";

  const send = (action: "down" | "move" | "up", ev: React.PointerEvent) => {
    const canvas = mirror.getCanvas();
    const rect = (canvas ?? hostRef.current)?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const x = Math.max(0, Math.min(vw - 1, ((ev.clientX - rect.left) / rect.width) * vw));
    const y = Math.max(0, Math.min(vh - 1, ((ev.clientY - rect.top) / rect.height) * vh));
    mirror.touch(action, x, y, vw, vh);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if (mirror.status !== "streaming") return;
    e.preventDefault();
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {}
    dragRef.current = e.pointerId;
    send("down", e);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (dragRef.current !== e.pointerId) return;
    send("move", e);
  };
  const endDrag = (e: React.PointerEvent) => {
    if (dragRef.current !== e.pointerId) return;
    dragRef.current = null;
    send("up", e);
  };

  const tapKey = async (keyCode: number, label: string) => {
    await mirror.sendKey(keyCode, label);
  };

  return (
    <div
      className={`device-view ${actual ? "actual" : ""} ${variant === "window" ? "is-window" : ""}`}
      onContextMenu={(e) => {
        e.preventDefault();
        onContextMenu(e, serial);
      }}
    >
      {variant === "window" ? (
        <div className="fps-tag">
          {mirror.recording ? (
            <span className="rec-dot">
              <i />
              REC
            </span>
          ) : null}
          <span>
            <b>{mirror.fps}</b> FPS
          </span>
        </div>
      ) : null}

      <div className="stage-wrap">
        {/* 还没画面时先占一个与画面同尺寸、同边框的手机形占位框，看起来像只是还没出画面 */}
        {!streaming ? (
          <div
            className="stage-frame"
            style={{ "--ar": String(vw / vh), "--vw": String(vw), "--vh": String(vh) } as React.CSSProperties}
          />
        ) : null}
        <div
          className="stage"
          ref={hostRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        />
        {!streaming ? (
          <div className="dv-overlay">
            {failed ? (
              <>
                <div className="dv-msg err">
                  {mirror.status === "closed" ? "投屏已断开" : mirror.message || "投屏启动失败"}
                </div>
                <button
                  className="btn sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    void mirror.restart();
                  }}
                >
                  重新连接
                </button>
              </>
            ) : (
              <>
                <div className="spinner" />
                <div className="dv-msg">{STATUS_TEXT[mirror.status] ?? "正在启动投屏…"}</div>
              </>
            )}
          </div>
        ) : null}

        {/* 导航键：嵌在设备画面底部，系统透明风格；可收起，右键菜单可重新唤出（状态会记住） */}
        {!navCollapsed ? (
          <div
            className="dv-keys"
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
            }}
          >
          <button
            className="dk"
            title="返回"
            aria-label="返回"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void tapKey(KEY_CODES.Back, "返回键")}
          >
            {NAV_ICONS.back}
          </button>
          <button
            className="dk"
            title="主页"
            aria-label="主页"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void tapKey(KEY_CODES.Home, "主页键")}
          >
            {NAV_ICONS.home}
          </button>
          <button
            className="dk"
            title="多任务"
            aria-label="多任务"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void tapKey(KEY_CODES.AppSwitch, "多任务键")}
          >
            {NAV_ICONS.recents}
          </button>
          <button
            className="dk"
            title="电源键"
            aria-label="电源键"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void tapKey(KEY_CODES.Power, "电源键")}
          >
            {NAV_ICONS.power}
          </button>
            <i className="dk-div" />
            <button
              className="dk dk-fold"
              title="收起导航键（右键菜单可重新显示）"
              aria-label="收起导航键"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setNavCollapsed(true)}
            >
              {NAV_ICONS.fold}
            </button>
          </div>
        ) : null}
      </div>

      {/* 隐藏输入框：承接电脑输入法组合（中文等），不显示任何界面 */}
      <textarea
        ref={sinkRef}
        className="kb-sink"
        aria-hidden="true"
        tabIndex={-1}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={(e) => {
          composingRef.current = false;
          const el = e.currentTarget;
          const data = e.data || el.value;
          el.value = "";
          if (data) {
            flushType();
            void mirrorRef.current.inputText(data);
          }
        }}
        onInput={(e) => {
          const el = e.currentTarget;
          if (composingRef.current) return;
          const v = el.value;
          if (!v) return;
          el.value = "";
          flushType();
          void mirrorRef.current.inputText(v);
        }}
      />
    </div>
  );
}