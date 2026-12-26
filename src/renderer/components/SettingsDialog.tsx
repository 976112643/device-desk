import { useEffect, useState } from "react";
import { api } from "../api";
import { toast } from "../toast";
import { errMsg } from "../util";
import type { AppInfo } from "./StatusBar";

export interface SettingsView {
  refreshSec: number;
  /** 自定义截屏目录（空 = 使用默认目录） */
  screenshotDir: string;
  /** 实际生效的截屏 / 录屏保存目录 */
  effectiveScreenshotDir: string;
  defaultScreenshotDir: string;
}

const REFRESH_OPTIONS = [5, 10, 15, 30];

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [info, setInfo] = useState<AppInfo | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void Promise.all([
      api.invoke<SettingsView>("settings:get").catch(() => null),
      api.invoke<AppInfo>("app:info").catch(() => null),
    ]).then(([s, i]) => {
      if (!alive) return;
      if (s) setView(s);
      if (i) setInfo(i);
    });
    return () => {
      alive = false;
    };
  }, [open]);

  if (!open) return null;

  const apply = async (patch: { screenshotDir?: string; refreshSec?: number }, okMsg?: string) => {
    try {
      const v = await api.invoke<SettingsView>("settings:set", patch);
      if (v) setView(v);
      if (okMsg) toast(okMsg);
    } catch (e) {
      toast(`保存设置失败：${errMsg(e)}`);
    }
  };

  const pickDir = async () => {
    try {
      const dir = await api.invoke<string | null>("dialog:pickDirectory");
      if (dir) await apply({ screenshotDir: dir }, "截屏保存目录已更新");
    } catch (e) {
      toast(`选择目录失败：${errMsg(e)}`);
    }
  };

  const openDir = async () => {
    try {
      const r = await api.invoke<{ ok: boolean; error?: string }>("shot:openDir");
      if (!r?.ok) toast(`打开目录失败：${r?.error ?? "未知错误"}`);
    } catch (e) {
      toast(`打开目录失败：${errMsg(e)}`);
    }
  };

  return (
    <div
      className="dlg-mask"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="dlg set-dlg">
        <div className="dlg-head">
          设置
          <span className="dlg-x" title="关闭" onClick={onClose}>
            ✕
          </span>
        </div>
        <div className="dlg-body">
          <div className="set-sec">
            <div className="set-title">截屏 / 录屏保存目录</div>
            <div className="set-desc">截图（自动复制到剪贴板）与录屏文件都保存到这里</div>
            <div className="set-dir" title={view?.effectiveScreenshotDir ?? ""}>
              {view?.effectiveScreenshotDir ?? "加载中…"}
            </div>
            <div className="set-row">
              <button className="btn sm" onClick={() => void pickDir()}>
                更改目录…
              </button>
              <button className="btn sm" onClick={() => void openDir()}>
                打开目录
              </button>
              {view?.screenshotDir ? (
                <button className="btn sm ghost" onClick={() => void apply({ screenshotDir: "" }, "已恢复默认截屏目录")}>
                  恢复默认
                </button>
              ) : null}
            </div>
          </div>

          <div className="set-sec">
            <div className="set-title">设备列表自动刷新</div>
            <div className="set-desc">插拔设备仍会实时感知，这里是兜底的全量刷新间隔</div>
            <div className="set-row">
              {REFRESH_OPTIONS.map((s) => (
                <button
                  key={s}
                  className={`btn sm ${view?.refreshSec === s ? "on" : ""}`}
                  onClick={() => void apply({ refreshSec: s })}
                >
                  {s} 秒
                </button>
              ))}
            </div>
          </div>

          <div className="set-sec">
            <div className="set-title">关于</div>
            <div className="set-about">
              <span>版本</span>
              <b>v{info?.appVersion ?? "—"}</b>
              <span>Electron</span>
              <b>{info?.electron ?? "—"}</b>
              <span>adb</span>
              <b>{info?.adbVersion || "—"}</b>
              <span>scrcpy-server</span>
              <b>{info?.scrcpyServer ?? "—"}</b>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}