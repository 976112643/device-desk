import { api } from "../api";

interface Props {
  version?: string;
  /** 自定义窗口标题（独立投屏 / 工具窗口用） */
  title?: string;
  icon?: string;
  subtitle?: string;
  /** 是否显示最大化按钮（工具窗口不需要） */
  maximize?: boolean;
  /** 主窗口：显示设置按钮 */
  onSettings?: () => void;
  /** 独立投屏窗口：显示「收回主窗口」按钮 */
  onReattach?: () => void;
}

export function TitleBar({ version, title, icon, subtitle, maximize = true, onSettings, onReattach }: Props) {
  // Tauri：无边框窗口的拖动要显式调用 startDragging（Electron 用 -webkit-app-region:drag）
  const startDrag = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest(".winbtns")) return;
    if (e.detail >= 2) return;
    void api.invoke("win:startDrag").catch(() => {});
  };
  const dblClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest(".winbtns")) return;
    if (!maximize) return;
    void api.invoke("win:toggleMaximize").catch(() => {});
  };
  return (
    <header className="titlebar" onMouseDown={startDrag} onDoubleClick={dblClick}>
      <div className="brand">
        {icon ? (
          <span className="tb-emoji">{icon}</span>
        ) : (
          <span className="logo">
            <svg viewBox="0 0 24 24">
              <rect x="7" y="2.5" width="10" height="19" rx="2.5" />
              <path d="M11 18.5h2" />
            </svg>
          </span>
        )}
        <span className="tb-title">{title ?? "设备投屏助手"}</span>
        {version ? <span className="badge">v{version}</span> : null}
        {subtitle ? <span className="tb-sub">{subtitle}</span> : null}
      </div>
      <div className="winbtns">
        {onReattach ? (
          <span className="tb-act" title="收回主窗口（放回标签栏）" onClick={onReattach}>
            ↩
          </span>
        ) : null}
        {onSettings ? (
          <span className="tb-act" title="设置" onClick={onSettings}>
            ⚙
          </span>
        ) : null}
        <span title="最小化" onClick={() => void api.invoke("win:minimize")}>
          ─
        </span>
        {maximize ? (
          <span title="最大化 / 还原" onClick={() => void api.invoke("win:toggleMaximize")}>
            □
          </span>
        ) : null}
        <span title="关闭" className="close" onClick={() => void api.invoke("win:close")}>
          ✕
        </span>
      </div>
    </header>
  );
}