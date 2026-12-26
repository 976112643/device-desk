import { useCallback, useEffect, useMemo, useState } from "react";
import type { AppEntry, AppMeta, AppsMetaEvent } from "@shared/types";
import { api } from "../../api";
import { toast } from "../../toast";
import { errMsg } from "../../util";
import { ContextMenu, type MenuItem } from "../ContextMenu";
import type { ToolProps } from "./types";

const ACTION_LABEL = {
  start: "启动",
  stop: "强制停止",
  clear: "清除数据",
  uninstall: "卸载",
} as const;

type Action = keyof typeof ACTION_LABEL;

function appName(a: AppEntry): string {
  return a.label || a.pkg;
}

/** 图标未到达时的字母占位（应用名 / 包名首字母） */
function appLetter(a: AppEntry): string {
  const base = (a.label || a.pkg || "").trim();
  return base ? base.slice(0, 1).toUpperCase() : "🧩";
}

function sortKey(a: AppEntry): string {
  return a.label || a.pkg;
}

export function AppsTool({ serial }: ToolProps) {
  const [apps, setApps] = useState<AppEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [q, setQ] = useState("");
  const [busyPkg, setBusyPkg] = useState("");
  const [menu, setMenu] = useState<{ x: number; y: number; app: AppEntry } | null>(null);
  const [confirm, setConfirm] = useState<{ app: AppEntry; action: "clear" | "uninstall" } | null>(null);

  // 主进程用 iconhelper dex 异步导出的应用名 + 图标（分批事件）：到达后合并进列表
  useEffect(() => {
    const off = api.on("apps:meta", (ev: AppsMetaEvent) => {
      if (!ev || ev.serial !== serial || !Array.isArray(ev.apps)) return;
      const patch = new Map<string, AppMeta>();
      for (const m of ev.apps) if (m && m.pkg) patch.set(m.pkg, m);
      if (patch.size === 0) return;
      setApps((prev) =>
        prev.map((a) => {
          const m = patch.get(a.pkg);
          if (!m) return a;
          return { ...a, label: m.label ?? a.label, icon: m.icon ?? a.icon };
        }),
      );
      setMenu((cur) => {
        if (!cur) return cur;
        const m = patch.get(cur.app.pkg);
        if (!m) return cur;
        return { ...cur, app: { ...cur.app, label: m.label ?? cur.app.label, icon: m.icon ?? cur.app.icon } };
      });
      setConfirm((cur) => {
        if (!cur) return cur;
        const m = patch.get(cur.app.pkg);
        if (!m) return cur;
        return {
          ...cur,
          app: { ...cur.app, label: m.label ?? cur.app.label, icon: m.icon ?? cur.app.icon },
        };
      });
    });
    return () => off();
  }, [serial]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const list = await api.invoke<AppEntry[]>("apps:list", serial);
      setApps(list ?? []);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  }, [serial]);

  useEffect(() => {
    setApps([]);
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const k = q.trim().toLowerCase();
    const base = !k
      ? apps
      : apps.filter(
          (a) =>
            a.pkg.toLowerCase().includes(k) ||
            (a.label ?? "").toLowerCase().includes(k) ||
            a.versionName.toLowerCase().includes(k),
        );
    return [...base].sort((a, b) => sortKey(a).localeCompare(sortKey(b), "zh-CN", { numeric: true, sensitivity: "base" }));
  }, [apps, q]);

  const act = async (a: AppEntry, action: Action) => {
    if (busyPkg) return;
    setBusyPkg(a.pkg);
    try {
      const r = await api.invoke<{ ok: boolean; output: string }>("apps:action", serial, action, a.pkg);
      if (r?.ok) {
        toast(`已${ACTION_LABEL[action]}：${appName(a)}`);
        if (action === "uninstall") void load();
      } else {
        toast(`${ACTION_LABEL[action]}失败：${(r?.output ?? "未知错误").slice(0, 90)}`);
      }
    } catch (e) {
      toast(`${ACTION_LABEL[action]}失败：${errMsg(e)}`);
    } finally {
      setBusyPkg("");
    }
  };

  const confirmRun = async () => {
    if (!confirm) return;
    const { app: a, action } = confirm;
    setConfirm(null);
    await act(a, action);
  };

  const buildItems = (a: AppEntry): MenuItem[] => [
    { ic: "▶", label: "启动", act: () => void act(a, "start") },
    { ic: "■", label: "强制停止", act: () => void act(a, "stop") },
    { sep: true },
    { ic: "🧹", label: "清除数据", act: () => setConfirm({ app: a, action: "clear" }) },
    { ic: "🗑", label: "卸载", danger: true, act: () => setConfirm({ app: a, action: "uninstall" }) },
  ];

  return (
    <>
      <div className="toolbar">
        <input
          className="inp"
          placeholder="搜索应用名、包名或版本"
          style={{ flex: 1 }}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button className="btn ghost" onClick={() => void load()} disabled={loading}>
          {loading ? "加载中…" : "↻ 刷新"}
        </button>
      </div>
      <div className="alist">
        {loading && apps.length === 0 ? (
          <div className="blank">正在读取已安装应用…</div>
        ) : error ? (
          <div className="blank" style={{ color: "#ff9a9a" }}>
            读取失败：{error}
            <div style={{ marginTop: 10 }}>
              <button className="btn sm" onClick={() => void load()}>
                重试
              </button>
            </div>
          </div>
        ) : filtered.length === 0 ? (
          <div className="blank">没有匹配的应用</div>
        ) : (
          filtered.map((a) => (
            <div
              className="arow"
              key={a.pkg}
              onContextMenu={(e) => {
                e.preventDefault();
                setMenu({ x: e.clientX, y: e.clientY, app: a });
              }}
            >
              <span className="ai">
                {a.icon ? <img src={a.icon} alt="" draggable={false} /> : appLetter(a)}
              </span>
              <span className="an">
                <span className="an-name">{appName(a)}</span>
                <small>
                  {a.label ? `${a.pkg} · ` : ""}
                  {a.versionName ? (/^v/i.test(a.versionName) ? a.versionName : `v${a.versionName}`) : "版本未知"}
                  {a.versionCode ? ` (${a.versionCode})` : ""}
                </small>
              </span>
              <button
                className="btn sm"
                disabled={busyPkg === a.pkg}
                onClick={(e) => {
                  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                  setMenu({ x: Math.max(8, r.right - 170), y: r.bottom + 2, app: a });
                }}
              >
                {busyPkg === a.pkg ? "处理中…" : "操作 ▾"}
              </button>
            </div>
          ))
        )}
      </div>
      <div className="fw-foot">
        <span>共 {apps.length} 个第三方应用</span>
        <span>adb shell pm list packages -3</span>
      </div>

      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={buildItems(menu.app)}
          head={{ icon: menu.app.icon, title: appName(menu.app), sub: menu.app.pkg }}
          onClose={() => setMenu(null)}
        />
      ) : null}

      {confirm ? (
        <div className="dlg-mask" onPointerDown={(e) => e.target === e.currentTarget && setConfirm(null)}>
          <div className="dlg confirm-dlg">
            <div className="dlg-head">
              <span>{confirm.action === "clear" ? "清除数据" : "卸载应用"}</span>
              <span className="dlg-x" onClick={() => setConfirm(null)}>
                ✕
              </span>
            </div>
            <div className="dlg-body">
              <div className="confirm-app">
                <span className="ai">
                  {confirm.app.icon ? <img src={confirm.app.icon} alt="" draggable={false} /> : appLetter(confirm.app)}
                </span>
                <span className="confirm-app-tx">
                  <b>{appName(confirm.app)}</b>
                  <span className="confirm-pkg">{confirm.app.pkg}</span>
                </span>
              </div>
              <div className="confirm-text">
                {confirm.action === "clear" ? (
                  <>
                    确定要清除「<b>{appName(confirm.app)}</b>」的全部数据吗？
                    <br />
                    <span className="warn">此操作不可恢复，应用的登录状态、设置等都会被清空。</span>
                  </>
                ) : (
                  <>
                    确定要从设备上卸载「<b>{appName(confirm.app)}</b>」吗？
                    <br />
                    <span className="warn">卸载后应用及其数据将被移除。</span>
                  </>
                )}
              </div>
              <div className="confirm-actions">
                <button className="btn" onClick={() => setConfirm(null)}>
                  取消
                </button>
                <button
                  className="btn danger"
                  onClick={() => {
                    void confirmRun();
                  }}
                >
                  确定{ACTION_LABEL[confirm.action]}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}