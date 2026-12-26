import { useEffect, useRef, useState } from "react";
import { api } from "../../api";
import { errMsg } from "../../util";
import type { ToolProps } from "./types";

interface TermLine {
  cls?: "cmd" | "out" | "err";
  text: string;
}

export function ShellTool({ serial, device }: ToolProps) {
  const [lines, setLines] = useState<TermLine[]>([{ cls: "cmd", text: `# adb -s ${serial} shell（uid=shell，无 root）` }]);
  const [cmd, setCmd] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [history, setHistory] = useState<string[]>([]);
  const [hIdx, setHIdx] = useState(-1);
  const outRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    outRef.current?.scrollTo({ top: outRef.current.scrollHeight });
  }, [lines]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const run = async (raw?: string) => {
    const c = (raw ?? cmd).trim();
    if (!c || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setCmd("");
    setHistory((h) => [...h.filter((x) => x !== c), c]);
    setHIdx(-1);
    setLines((prev) => [...prev, { cls: "cmd", text: `shell:/ $ ${c}` }]);
    try {
      const r = await api.invoke<{ ok: boolean; code: number; output: string; elapsed: number }>(
        "shell:run",
        serial,
        c,
      );
      const out = (r.output ?? "").replace(/\r/g, "").trimEnd();
      const add: TermLine[] = out
        ? out.split("\n").map((t) => ({ cls: r.ok ? "out" : "err", text: t }) as TermLine)
        : [{ cls: r.ok ? "out" : "err", text: r.ok ? "" : `(退出码 ${r.code})` }];
      setLines((prev) => [...prev, ...add]);
    } catch (e) {
      setLines((prev) => [...prev, { cls: "err", text: errMsg(e) }]);
    } finally {
      busyRef.current = false;
      setBusy(false);
      inputRef.current?.focus();
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      void run();
    } else if (e.key === "ArrowUp") {
      if (!history.length) return;
      e.preventDefault();
      const next = hIdx < 0 ? history.length - 1 : Math.max(0, hIdx - 1);
      setHIdx(next);
      setCmd(history[next] ?? "");
    } else if (e.key === "ArrowDown") {
      if (hIdx < 0) return;
      e.preventDefault();
      const next = hIdx + 1;
      if (next >= history.length) {
        setHIdx(-1);
        setCmd("");
      } else {
        setHIdx(next);
        setCmd(history[next] ?? "");
      }
    }
  };

  return (
    <div className="term">
      <div className="term-out" ref={outRef}>
        {lines.map((l, i) => (
          <div key={i} className={l.cls} style={{ minHeight: l.text ? undefined : "1em" }}>
            {l.text}
          </div>
        ))}
      </div>
      <div className="term-in">
        <span>shell:/ $</span>
        <input
          ref={inputRef}
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={busy}
          placeholder={busy ? "执行中…" : "adb shell 命令，回车执行"}
          spellCheck={false}
          autoComplete="off"
        />
      </div>
      <div className="fw-foot">
        <span>{device?.model ?? serial} · adb shell</span>
        <span>↑↓ 历史命令</span>
      </div>
    </div>
  );
}