// 应用设置持久化（userData/settings.json）
import { app } from "electron";
import fs from "node:fs";
import path from "node:path";

export interface AppSettings {
  /** 截屏 / 录屏保存目录（留空 = 系统图片目录\DeviceDesk） */
  screenshotDir?: string;
  /** 设备列表自动刷新间隔（秒） */
  refreshSec?: number;
  /** 投屏画面底部导航键是否收起 */
  navCollapsed?: boolean;
}

export const DEFAULT_REFRESH_SEC = 15;

function settingsFile(): string {
  return path.join(app.getPath("userData"), "settings.json");
}

export function getSettings(): AppSettings {
  try {
    const obj = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
    if (obj && typeof obj === "object") {
      const out: AppSettings = {};
      if (typeof obj.screenshotDir === "string" && obj.screenshotDir.trim()) {
        out.screenshotDir = obj.screenshotDir.trim();
      }
      if (typeof obj.refreshSec === "number" && Number.isFinite(obj.refreshSec) && obj.refreshSec >= 3) {
        out.refreshSec = Math.round(obj.refreshSec);
      }
      if (typeof obj.navCollapsed === "boolean") {
        out.navCollapsed = obj.navCollapsed;
      }
      return out;
    }
  } catch {}
  return {};
}

export function updateSettings(patch: AppSettings): AppSettings {
  const next: AppSettings = { ...getSettings() };
  if (patch && "screenshotDir" in patch) {
    const v = typeof patch.screenshotDir === "string" ? patch.screenshotDir.trim() : "";
    if (v) next.screenshotDir = v;
    else delete next.screenshotDir;
  }
  if (patch && "refreshSec" in patch && typeof patch.refreshSec === "number" && Number.isFinite(patch.refreshSec)) {
    next.refreshSec = Math.max(3, Math.round(patch.refreshSec));
  }
  if (patch && "navCollapsed" in patch) {
    next.navCollapsed = !!patch.navCollapsed;
  }
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(next, null, 2), "utf8");
  } catch {}
  return next;
}

export function defaultScreenshotDir(): string {
  return path.join(app.getPath("pictures"), "DeviceDesk");
}

/** 实际生效的截屏目录（自定义优先，否则默认） */
export function resolvedScreenshotDir(): string {
  const s = getSettings();
  return s.screenshotDir && s.screenshotDir.trim() ? s.screenshotDir.trim() : defaultScreenshotDir();
}

/** 设置界面展示用视图 */
export function settingsView() {
  const s = getSettings();
  return {
    refreshSec: s.refreshSec ?? DEFAULT_REFRESH_SEC,
    screenshotDir: s.screenshotDir ?? "",
    effectiveScreenshotDir: resolvedScreenshotDir(),
    defaultScreenshotDir: defaultScreenshotDir(),
    navCollapsed: !!s.navCollapsed,
  };
}