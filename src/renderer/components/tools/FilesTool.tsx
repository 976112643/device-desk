import { useCallback, useEffect, useRef, useState } from "react";
import type { FsEntry, PullEvent, PushEvent } from "@shared/types";
import { api } from "../../api";
import { toast } from "../../toast";
import { errMsg, formatBytes, joinPath, parentPath } from "../../util";
import type { ToolProps } from "./types";

interface OpState {
  kind: "upload" | "download" | "delete";
  state: "running" | "done" | "error";
  pct: number;
  loaded?: number;
  /** -1 表示总量未知 */
  total?: number;
  filesDone?: number;
  filesTotal?: number;
  name?: string;
  text: string;
}

export function FilesTool({ serial }: ToolProps) {
  const [path, setPath] = useState("/sdcard");
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState("");
  const [op, setOp] = useState<OpState | null>(null);
  const [newDir, setNewDir] = useState<string | null>(null);
  const [confirmDel, setConfirmDel] = useState(false);
  const pathRef = useRef(path);
  const uploadIdRef = useRef("");
  const uploadCountRef = useRef(0);
  const uploadNamesRef = useRef<string[]>([]);
  const uploadOkRef = useRef(0);
  const uploadFailRef = useRef<string[]>([]);
  const pullIdRef = useRef("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    pathRef.current = path;
  }, [path]);

  const load = useCallback(
    async (p: string) => {
      setLoading(true);
      setError("");
      try {
        const list = await api.invoke<FsEntry[]>("fs:list", serial, p);
        setEntries(list ?? []);
        setSelected(new Set());
      } catch (e) {
        setEntries([]);
        setSelected(new Set());
        setError(errMsg(e));
      } finally {
        setLoading(false);
      }
    },
    [serial],
  );

  useEffect(() => {
    void load(path);
    setConfirmDel(false);
    setNewDir(null);
  }, [path, load]);

  useEffect(() => {
    if (newDir !== null) setTimeout(() => inputRef.current?.focus(), 30);
  }, [newDir]);

  /* ---------- 上传进度（push:event） ---------- */
  useEffect(() => {
    const off = api.on("push:event", (ev: PushEvent) => {
      if (!ev || ev.serial !== serial || ev.id !== uploadIdRef.current) return;
      const total = uploadCountRef.current;
      if (ev.type === "done" && ev.index >= total) {
        setBusy("");
        uploadIdRef.current = "";
        const allOk = !!ev.ok;
        setOp({
          kind: "upload",
          state: allOk ? "done" : "error",
          pct: 100,
          filesDone: uploadOkRef.current,
          filesTotal: total,
          text: ev.message ?? (allOk ? "上传完成" : "上传失败"),
        });
        toast(ev.message ?? (allOk ? "上传完成" : "上传失败"));
        if (uploadOkRef.current > 0) void load(pathRef.current);
        return;
      }
      if (ev.type === "start") {
        setOp({
          kind: "upload",
          state: "running",
          pct: Math.round((ev.index / Math.max(1, total)) * 100),
          filesDone: uploadOkRef.current,
          filesTotal: total,
          name: ev.line || uploadNamesRef.current[ev.index],
          text: `正在上传 ${ev.line || uploadNamesRef.current[ev.index] || ""}`,
        });
      } else if (ev.type === "progress") {
        const v = ev.value ?? 0;
        setOp((prev) => ({
          kind: "upload",
          state: "running",
          pct: Math.min(99, Math.round(((ev.index + v / 100) / Math.max(1, total)) * 100)),
          filesDone: uploadOkRef.current,
          filesTotal: total,
          name: prev?.name,
          text: `正在上传 ${prev?.name ?? uploadNamesRef.current[ev.index] ?? ""}`,
        }));
      } else if (ev.type === "done") {
        if (ev.ok) {
          uploadOkRef.current++;
        } else {
          uploadFailRef.current.push(`${uploadNamesRef.current[ev.index] ?? `#${ev.index + 1}`}：${ev.message ?? "上传失败"}`);
        }
      }
    });
    return off;
  }, [serial, load]);

  /* ---------- 下载进度（pull:event） ---------- */
  useEffect(() => {
    const off = api.on("pull:event", (ev: PullEvent) => {
      if (!ev || ev.serial !== serial || ev.id !== pullIdRef.current) return;
      if (ev.type === "done") {
        pullIdRef.current = "";
        setOp({
          kind: "download",
          state: ev.ok ? "done" : "error",
          pct: 100,
          loaded: ev.loaded,
          total: ev.total,
          filesDone: ev.filesDone,
          filesTotal: ev.filesTotal,
          text: ev.message ?? (ev.ok ? "下载完成" : "下载失败"),
        });
        if (ev.message) toast(ev.message);
        return;
      }
      setOp((prev) => ({
        kind: "download",
        state: "running",
        pct: ev.value ?? prev?.pct ?? 0,
        loaded: ev.loaded ?? prev?.loaded,
        total: ev.total ?? prev?.total,
        filesDone: ev.filesDone ?? prev?.filesDone,
        filesTotal: ev.filesTotal ?? prev?.filesTotal,
        name: ev.name,
        text:
          ev.type === "file"
            ? ev.ok
              ? `已下载 ${ev.name ?? ""}`
              : `下载失败 ${ev.name ?? ""}：${ev.message ?? ""}`
            : `正在下载 ${ev.name ?? ""}`,
      }));
    });
    return off;
  }, [serial]);

  const toggle = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
    setConfirmDel(false);
  };

  const up = () => {
    if (path === "/") return;
    const p = parentPath(path);
    setPath(p.startsWith("/sdcard") || p === "/" ? p : "/sdcard");
  };

  const createDir = async () => {
    const name = (newDir ?? "").trim();
    if (!name) {
      setNewDir(null);
      return;
    }
    if (/[\\/]/.test(name)) {
      toast("文件夹名不能包含斜杠");
      return;
    }
    try {
      const r = await api.invoke<{ ok: boolean; error?: string }>("fs:mkdir", serial, joinPath(path, name));
      if (r?.ok) {
        toast(`已创建文件夹：${name}`);
        setNewDir(null);
        void load(path);
      } else {
        toast(`创建失败：${r?.error ?? "未知错误"}`);
      }
    } catch (e) {
      toast(`创建失败：${errMsg(e)}`);
    }
  };

  const upload = async () => {
    if (busy) return;
    let files: string[] | null = null;
    try {
      files = await api.invoke<string[]>("dialog:pickFiles", { multi: true });
    } catch (e) {
      toast(`选择文件失败：${errMsg(e)}`);
      return;
    }
    if (!files || !files.length) return;
    const id = `fs-${Date.now()}`;
    uploadIdRef.current = id;
    uploadCountRef.current = files.length;
    uploadNamesRef.current = files.map((f) => f.split(/[\\/]/).pop() || f);
    uploadOkRef.current = 0;
    uploadFailRef.current = [];
    setBusy(`正在上传 ${files.length} 个文件到 ${path}…`);
    setOp({
      kind: "upload",
      state: "running",
      pct: 0,
      filesDone: 0,
      filesTotal: files.length,
      text: `准备上传 ${files.length} 个文件…`,
    });
    try {
      await api.invoke("push:run", serial, files, path, id);
    } catch (e) {
      uploadIdRef.current = "";
      setBusy("");
      setOp({ kind: "upload", state: "error", pct: 100, text: `上传失败：${errMsg(e)}` });
      toast(`上传失败：${errMsg(e)}`);
    }
  };

  const pull = async () => {
    if (busy) return;
    if (selected.size === 0) {
      toast("请先勾选要下载的文件或文件夹");
      return;
    }
    let dir: string | null = null;
    try {
      dir = await api.invoke<string | null>("dialog:pickDirectory");
    } catch (e) {
      toast(`选择目录失败：${errMsg(e)}`);
      return;
    }
    if (!dir) return;
    const id = `pull-${Date.now()}`;
    pullIdRef.current = id;
    setBusy(`正在下载 ${selected.size} 项到 ${dir}…`);
    setOp({
      kind: "download",
      state: "running",
      pct: 0,
      loaded: 0,
      total: -1,
      filesDone: 0,
      filesTotal: 0,
      text: `准备下载 ${selected.size} 项…`,
    });
    try {
      await api.invoke("fs:pull", serial, [...selected].map((n) => joinPath(path, n)), dir, id);
    } catch (e) {
      pullIdRef.current = "";
      setOp({ kind: "download", state: "error", pct: 100, text: `下载失败：${errMsg(e)}` });
      toast(`下载失败：${errMsg(e)}`);
    } finally {
      setBusy("");
    }
  };

  const del = async () => {
    if (busy) return;
    if (selected.size === 0) {
      toast("请先勾选要删除的项目");
      return;
    }
    if (!confirmDel) {
      setConfirmDel(true);
      window.setTimeout(() => setConfirmDel(false), 3000);
      return;
    }
    setConfirmDel(false);
    setBusy(`正在删除 ${selected.size} 项…`);
    try {
      const r = await api.invoke<{ ok: boolean; error?: string }>(
        "fs:delete",
        serial,
        [...selected].map((n) => joinPath(path, n)),
      );
      if (r?.ok) toast(`已删除 ${selected.size} 项`);
      else toast(`删除失败：${r?.error ?? "未知错误"}`);
    } catch (e) {
      toast(`删除失败：${errMsg(e)}`);
    } finally {
      setBusy("");
      void load(path);
    }
  };

  const segs = path.split("/").filter(Boolean);
  let acc = "";

  /* 进度条下方的明细文字 */
  const opSub = (() => {
    if (!op) return "";
    const parts: string[] = [];
    if (op.kind === "download" || op.kind === "upload") {
      if (typeof op.filesTotal === "number" && op.filesTotal > 0) {
        parts.push(`${op.filesDone ?? 0}/${op.filesTotal} 个文件`);
      }
      if (op.kind === "download") {
        if (typeof op.total === "number" && op.total > 0) {
          parts.push(`${formatBytes(op.loaded ?? 0)} / ${formatBytes(op.total)}`);
        } else if (op.loaded) {
          parts.push(`已下载 ${formatBytes(op.loaded)}`);
        }
      }
    }
    return parts.join(" · ");
  })();

  return (
    <>
      <div className="toolbar">
        <button className="btn ghost" onClick={up} disabled={path === "/"}>
          ↑ 上一级
        </button>
        <button className="btn ghost" onClick={() => setNewDir("")}>
          ＋ 新建文件夹
        </button>
        <button className="btn ghost" onClick={() => void upload()} disabled={!!busy}>
          ⬆ 上传
        </button>
        <span className="tb-sep" />
        <button className="btn ghost" onClick={() => void pull()} disabled={!!busy}>
          ⬇ 下载到电脑
        </button>
        <button className="btn ghost" style={{ color: "#ff9a9a" }} onClick={() => void del()} disabled={!!busy}>
          {confirmDel ? `确认删除 ${selected.size} 项？` : "删除"}
        </button>
        <span style={{ flex: 1 }} />
        <button className="btn ghost" onClick={() => void load(path)} disabled={loading}>
          ↻
        </button>
        <span style={{ color: "var(--dim)", fontSize: 11.5 }}>{selected.size ? `已选择 ${selected.size} 项` : "未选择"}</span>
      </div>

      <div className="crumb">
        <b className={path === "/" ? "cur" : ""} onClick={() => setPath("/")}>
          /
        </b>
        {segs.map((s, i) => {
          acc += "/" + s;
          const p = acc;
          return (
            <span key={p} style={{ display: "inline-flex", alignItems: "center" }}>
              <i>›</i>
              <b className={i === segs.length - 1 ? "cur" : ""} onClick={() => setPath(p)}>
                {s}
              </b>
            </span>
          );
        })}
      </div>

      {newDir !== null ? (
        <div className="inline-edit">
          <span style={{ color: "var(--muted)", fontSize: 12 }}>新文件夹名称</span>
          <input
            ref={inputRef}
            className="inp"
            style={{ flex: 1 }}
            value={newDir}
            onChange={(e) => setNewDir(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void createDir();
              if (e.key === "Escape") setNewDir(null);
            }}
            placeholder="输入名称后回车"
          />
          <button className="btn sm" onClick={() => void createDir()}>
            创建
          </button>
          <button className="btn sm" onClick={() => setNewDir(null)}>
            取消
          </button>
        </div>
      ) : null}

      <div className="filelist">
        {loading ? (
          <div className="blank">正在读取 {path} …</div>
        ) : error ? (
          <div className="blank" style={{ color: "#ff9a9a" }}>
            无法读取目录：{error}
            <div style={{ marginTop: 10 }}>
              <button className="btn sm" onClick={() => void load(path)}>
                重试
              </button>
            </div>
          </div>
        ) : entries.length === 0 ? (
          <div className="blank">空目录</div>
        ) : (
          entries.map((it) => {
            const isSel = selected.has(it.name);
            return (
              <div
                key={it.name}
                className={`frow ${it.type === "dir" ? "dir" : ""} ${isSel ? "sel" : ""}`}
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest("input")) return;
                  toggle(it.name);
                }}
                onDoubleClick={() => {
                  if (it.type === "dir") setPath(joinPath(path, it.name));
                }}
              >
                <input
                  type="checkbox"
                  checked={isSel}
                  onChange={() => toggle(it.name)}
                  onClick={(e) => e.stopPropagation()}
                />
                <span className="fi">{it.type === "dir" ? "📁" : "📄"}</span>
                <span className="fn">{it.name}</span>
                <span className="fs">{it.type === "dir" ? "—" : formatBytes(it.size)}</span>
                <span className="ft">{it.mtime}</span>
              </div>
            );
          })
        )}
      </div>

      {op ? (
        <div className={`opbar ${op.state}`}>
          <div className="op-top">
            <span className="op-txt" title={op.text}>
              {op.state === "done" ? "✓ " : op.state === "error" ? "✕ " : ""}
              {op.text}
            </span>
            <span className="op-pct">
              {op.state === "running" ? `${op.pct}%` : op.state === "done" ? "已完成" : "失败"}
            </span>
          </div>
          <div className="op-bar">
            <i style={{ width: `${op.state === "running" ? Math.max(2, op.pct) : 100}%` }} />
          </div>
          {opSub ? <div className="op-sub">{opSub}</div> : null}
        </div>
      ) : null}

      <div className="fw-foot">
        <span>{busy ? busy : `共 ${entries.length} 项`}</span>
        <span>adb -s {serial} shell ls</span>
      </div>
    </>
  );
}