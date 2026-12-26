// 投屏右键菜单（主窗口里的投屏标签、独立投屏窗口共用）
import { useCallback, useEffect, useRef, useState } from "react";
import type { ControlMsg } from "@shared/types";
import { TOOL_DEFS } from "@shared/types";
import { api } from "./api";
import { hub } from "./mirror";
import { toast } from "./toast";
import { errMsg } from "./util";
import type { MenuItem } from "./components/ContextMenu";
import { TOOL_KEYS, TOOL_MENU_LABEL } from "./components/tools";
import { isNavCollapsed, setNavCollapsed } from "./navPref";

interface Options {
  /** 断开连接时（断开后）做什么，默认只断开投屏会话 */
  onDisconnect?: () => void;
}

export function useMirrorMenu(serial: string, options: Options = {}) {
  const [actual, setActual] = useState(false);
  const [screenOff, setScreenOff] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const optsRef = useRef(options);
  optsRef.current = options;

  const stateRef = useRef({ actual, screenOff, fullscreen, alwaysOnTop });
  stateRef.current = { actual, screenOff, fullscreen, alwaysOnTop };

  useEffect(() => {
    setActual(false);
    setScreenOff(false);
  }, [serial]);

  useEffect(() => {
    let alive = true;
    void api
      .invoke<boolean>("win:isFullscreen")
      .then((v) => {
        if (alive) setFullscreen(!!v);
      })
      .catch(() => {});
    void api
      .invoke<boolean>("win:isAlwaysOnTop")
      .then((v) => {
        if (alive) setAlwaysOnTop(!!v);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const sendCtrl = useCallback(async (s: string, msg: ControlMsg, okMsg?: string) => {
    try {
      const r = await api.invoke<{ ok: boolean; error?: string }>("mirror:control", s, msg);
      if (r?.ok) {
        if (okMsg) toast(okMsg);
      } else {
        toast(r?.error ?? "操作失败");
      }
      return !!r?.ok;
    } catch (e) {
      toast(`操作失败：${errMsg(e)}`);
      return false;
    }
  }, []);

  const buildMenu = useCallback((): MenuItem[] => {
    const s = serial;
    if (!s) return [];
    const st = stateRef.current;
    const mirror = hub.get(s);

    const togglePower = async () => {
      const m = hub.get(s);
      if (!m) {
        toast("投屏会话尚未启动");
        return;
      }
      const turningOff = !stateRef.current.screenOff;
      const r = await m.control({ kind: "power", on: !turningOff });
      if (r?.ok) {
        setScreenOff(turningOff);
        toast(turningOff ? "已关闭设备屏幕（省电，可继续投屏）" : "已点亮设备屏幕");
      } else {
        toast(`屏幕电源操作失败：${r?.error ?? "未知错误"}`);
      }
    };

    const toggleStayAwake = async () => {
      const m = hub.get(s);
      if (!m) {
        toast("投屏会话尚未启动");
        return;
      }
      const next = !m.stayAwake;
      const r = await m.control({ kind: "stayAwake", on: next });
      if (r?.ok) toast(next ? "已保持设备常亮" : "已取消保持唤醒");
      else toast(`操作失败：${r?.error ?? "未知错误"}`);
    };

    const takeShot = async () => {
      toast("正在截屏…");
      try {
        const r = await api.invoke<{ ok: boolean; path?: string; copied?: boolean; error?: string }>("shot:take", s);
        if (r?.ok) toast(r.copied ? `截图已保存并复制到剪贴板：${r.path}` : `截图已保存：${r.path}`);
        else toast(`截图失败：${r?.error ?? "未知错误"}`);
      } catch (e) {
        toast(`截图失败：${errMsg(e)}`);
      }
    };

    const toggleRecord = () => {
      const m = hub.get(s);
      if (!m) {
        toast("投屏会话尚未启动");
        return;
      }
      if (m.recording) m.stopRecording();
      else m.startRecording();
    };

    const openShotDir = async () => {
      try {
        const r = await api.invoke<{ ok: boolean; dir?: string; error?: string }>("shot:openDir");
        if (!r?.ok) toast(`打开截屏目录失败：${r?.error ?? "未知错误"}`);
      } catch (e) {
        toast(`打开截屏目录失败：${errMsg(e)}`);
      }
    };

    const disconnect = async () => {
      try {
        await hub.disconnect(s);
      } catch {}
      toast("已断开连接");
      optsRef.current.onDisconnect?.();
    };

    return [
      { group: "显示" },
      {
        ic: "⛶",
        label: st.fullscreen ? "退出全屏" : "全屏",
        act: () => {
          void api
            .invoke<boolean>("win:toggleFullscreen")
            .then((v) => setFullscreen(!!v))
            .catch(() => {});
        },
      },
      {
        ic: "⤢",
        label: st.actual ? "适应窗口" : "原始尺寸",
        act: () => setActual((a) => !a),
      },
      { ic: "⟳", label: "旋转屏幕", act: () => void sendCtrl(s, { kind: "rotate" }, "已旋转屏幕") },
      {
        ic: "▭",
        label: "底部导航键",
        checked: !isNavCollapsed(),
        act: () => setNavCollapsed(!isNavCollapsed()),
      },
      {
        ic: "📌",
        label: "窗口置顶",
        checked: st.alwaysOnTop,
        act: () => {
          void api
            .invoke<boolean>("win:setAlwaysOnTop", !st.alwaysOnTop)
            .then((v) => {
              setAlwaysOnTop(!!v);
              toast(v ? "窗口已置顶" : "已取消置顶");
            })
            .catch((e) => toast(`操作失败：${errMsg(e)}`));
        },
      },
      {
        ic: "🌙",
        label: st.screenOff ? "打开屏幕" : "关闭屏幕（省电）",
        act: () => void togglePower(),
      },
      {
        ic: "☀️",
        label: "保持唤醒",
        checked: !!mirror?.stayAwake,
        act: () => void toggleStayAwake(),
      },
      { sep: true },
      { group: "工具窗口" },
      ...TOOL_KEYS.map<MenuItem>((t) => ({
        ic: TOOL_DEFS[t]?.icon ?? "•",
        label: TOOL_MENU_LABEL[t],
        act: () => {
          void api.invoke("win:openTool", s, t).catch((e) => toast(`打开工具窗口失败：${errMsg(e)}`));
        },
      })),
      { sep: true },
      { group: "快捷操作" },
      { ic: "✂️", label: "截屏", act: () => void takeShot() },
      {
        ic: "🎬",
        label: mirror?.recording ? "停止录屏" : "开始录屏",
        act: () => toggleRecord(),
      },
      { ic: "📂", label: "查看截屏目录", act: () => void openShotDir() },
      { sep: true },
      { ic: "✕", label: "断开连接", danger: true, act: () => void disconnect() },
    ];
  }, [serial, sendCtrl]);

  return { buildMenu, actual };
}