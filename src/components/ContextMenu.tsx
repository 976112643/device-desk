import { useEffect, useLayoutEffect, useRef, useState } from "react";

export interface MenuItem {
  sep?: boolean;
  group?: string;
  ic?: string;
  label?: string;
  key?: string;
  checked?: boolean;
  danger?: boolean;
  act?: () => void;
}

/** 菜单顶部的对象信息（图标 + 名称 + 副标题），不参与点击 */
export interface MenuHead {
  icon?: string;
  title: string;
  sub?: string;
}

interface Props {
  x: number;
  y: number;
  items: MenuItem[];
  head?: MenuHead;
  onClose: () => void;
}

export function ContextMenu({ x, y, items, head, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y, maxH: 0 });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    // 窗口高度不够时限制最大高度并允许滚动，避免底部菜单项（如“断开连接”）被裁掉点不到
    const maxH = Math.max(140, window.innerHeight - 8);
    setPos({
      left: Math.max(4, Math.min(x, window.innerWidth - w - 8)),
      top: Math.max(4, Math.min(y, window.innerHeight - Math.min(h, maxH) - 8)),
      maxH: h > maxH ? maxH : 0,
    });
  }, [x, y, items, head]);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  return (
    <div
      className="ctx"
      ref={ref}
      style={{ left: pos.left, top: pos.top, maxHeight: pos.maxH || undefined, overflowY: pos.maxH ? "auto" : undefined }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {head ? (
        <>
          <div className="c-head">
            <span className="c-head-ic">
              {head.icon ? (
                <img src={head.icon} alt="" draggable={false} />
              ) : (
                (head.title || head.sub || "?").slice(0, 1).toUpperCase()
              )}
            </span>
            <span className="c-head-tx">
              <b>{head.title}</b>
              {head.sub ? <small>{head.sub}</small> : null}
            </span>
          </div>
          <div className="c-sep" />
        </>
      ) : null}
      {items.map((it, i) => {
        if (it.sep) return <div className="c-sep" key={i} />;
        if (it.group) return <div className="c-group" key={i}>{it.group}</div>;
        return (
          <div
            key={i}
            className={`c-item ${it.danger ? "danger" : ""}`}
            onClick={() => {
              onClose();
              it.act?.();
            }}
          >
            <span className="ic">{it.ic ?? ""}</span>
            <span>{it.label}</span>
            {it.checked ? <span className="tick">✓</span> : null}
            {it.key ? <span className="key">{it.key}</span> : null}
          </div>
        );
      })}
    </div>
  );
}