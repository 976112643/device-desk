import { useEffect, useMemo, useRef, useState } from "react";
import type { LogRow } from "@shared/types";
import { api } from "../../api";
import { toast } from "../../toast";
import { errMsg } from "../../util";
import type { ToolProps } from "./types";

const LEVELS = ["V", "I", "D", "W", "E", "F"] as const;
const DEFAULT_LEVELS = new Set<string>(["D", "W", "E", "F"]);
const MAX_ROWS = 1200;
const MAX_SHOWN = 500;
/** 上次筛选（级别 / Tag / 关键字）保存在 localStorage，下次打开日志窗口自动恢复 */
const FILTER_STORE_KEY = "devicedesk.logcat.filter.v1";

interface SavedFilter {
  levels: string[];
  tagQ: string;
  kwQ: string;
}

function loadSavedFilter(): SavedFilter | null {
  try {
    const raw = localStorage.getItem(FILTER_STORE_KEY);
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== "object") return null;
    const rawLevels = Array.isArray(obj.levels) ? obj.levels : null;
    const levels = rawLevels
      ? rawLevels.filter((x: unknown): x is string => typeof x === "string" && (LEVELS as readonly string[]).includes(x))
      : [...DEFAULT_LEVELS];
    return {
      levels,
      tagQ: typeof obj.tagQ === "string" ? obj.tagQ : "",
      kwQ: typeof obj.kwQ === "string" ? obj.kwQ : "",
    };
  } catch {
    return null;
  }
}

function saveFilter(f: SavedFilter) {
  try {
    localStorage.setItem(FILTER_STORE_KEY, JSON.stringify(f));
  } catch {}
}

export function LogcatTool({ serial }: ToolProps) {
  const saved = useMemo(loadSavedFilter, []);
  const [rows, setRows] = useState<LogRow[]>([]);
  const [levels, setLevels] = useState<Set<string>>(() => new Set(saved?.levels ?? DEFAULT_LEVELS));
  const [tagQ, setTagQ] = useState(() => saved?.tagQ ?? "");
  const [kwQ, setKwQ] = useState(() => saved?.kwQ ?? "");
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const totalRef = useRef(0);

  // 筛选条件变化就记住，下次打开日志窗口恢复
  useEffect(() => {
    saveFilter({ levels: [...levels], tagQ, kwQ });
  }, [levels, tagQ, kwQ]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    totalRef.current = 0;
    setRows([]);
    const off = api.on("logcat:rows", (payload: { serial: string; rows: LogRow[] }) => {
      if (!payload || payload.serial !== serial) return;
      const incoming = payload.rows ?? [];
      if (!incoming.length) return;
      totalRef.current += incoming.length;
      if (pausedRef.current) return;
      setRows((prev) => {
        const next = prev.concat(incoming);
        return next.length > MAX_ROWS ? next.slice(next.length - MAX_ROWS) : next;
      });
    });
    void api.invoke("logcat:attach", serial).catch((e) => toast(`启动 logcat 失败：${errMsg(e)}`));
    return () => {
      off();
      void api.invoke("logcat:detach", serial).catch(() => {});
    };
  }, [serial]);

  const filtered = useMemo(() => {
    const tq = tagQ.trim().toLowerCase();
    const kq = kwQ.trim().toLowerCase();
    return rows.filter((r) => {
      if (!levels.has(r.lv)) return false;
      if (tq && !r.tag.toLowerCase().includes(tq)) return false;
      if (kq && !(`${r.tag} ${r.msg}`.toLowerCase().includes(kq))) return false;
      return true;
    });
  }, [rows, levels, tagQ, kwQ]);

  const shown = filtered.length > MAX_SHOWN ? filtered.slice(filtered.length - MAX_SHOWN) : filtered;

  useEffect(() => {
    if (paused) return;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [rows, paused, levels, tagQ, kwQ]);

  const toggleLevel = (lv: string) => {
    setLevels((prev) => {
      const next = new Set(prev);
      if (next.has(lv)) next.delete(lv);
      else next.add(lv);
      return next;
    });
  };

  const exportLogs = async () => {
    const text = filtered
      .map((r) => `${r.t} ${r.lv} ${r.tag}: ${r.msg}`)
      .join("\n");
    try {
      const res = await api.invoke<{ path: string; bytes: number } | null>(
        "dialog:saveText",
        `logcat_${serial.replace(/[^a-zA-Z0-9_.-]+/g, "_")}.txt`,
        text + "\n",
      );
      if (res) toast(`日志已导出：${res.path}`);
    } catch (e) {
      toast(`导出失败：${errMsg(e)}`);
    }
  };

  return (
    <>
      <div className="toolbar">
        {LEVELS.map((lv) => (
          <button
            key={lv}
            className={`chipbtn ${levels.has(lv) ? "on" : ""}`}
            data-lv={lv}
            onClick={() => toggleLevel(lv)}
          >
            {lv}
          </button>
        ))}
        <span className="tb-sep" />
        <input
          className="inp"
          value={tagQ}
          onChange={(e) => setTagQ(e.target.value)}
          placeholder="按 Tag 过滤（如 ActivityManager）"
          style={{ width: 190 }}
        />
        <input
          className="inp"
          value={kwQ}
          onChange={(e) => setKwQ(e.target.value)}
          placeholder="关键字搜索"
          style={{ width: 140 }}
        />
        <span className="tb-sep" />
        <button className="btn ghost" onClick={() => setPaused((p) => !p)}>
          {paused ? "▶ 继续" : "⏸ 暂停"}
        </button>
        <button
          className="btn ghost"
          onClick={() => {
            setRows([]);
            totalRef.current = 0;
          }}
        >
          清空
        </button>
        <button className="btn ghost" onClick={() => void exportLogs()}>
          导出
        </button>
      </div>
      <div className="loglist" ref={listRef}>
        {shown.length === 0 ? (
          <div className="blank">{paused ? "已暂停，继续后显示新日志" : "等待日志输出…"}</div>
        ) : (
          shown.map((r, i) => (
            <div className={`logrow lv-${r.lv}`} key={i}>
              <span className="lt">{r.t}</span>
              <span className="lv">{r.lv}</span>
              <span className="tag">{r.tag}</span>
              <span className="msg">{r.msg}</span>
            </div>
          ))
        )}
      </div>
      <div className="fw-foot">
        <span>adb -s {serial} logcat -v threadtime</span>
        <span>
          {paused ? "已暂停 · " : ""}
          显示 {shown.length} / 共 {totalRef.current} 行
          {filtered.length > MAX_SHOWN ? "（仅渲染最近 500 行）" : ""}
        </span>
      </div>
    </>
  );
}