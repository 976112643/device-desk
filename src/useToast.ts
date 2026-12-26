// 每个窗口各自挂载一个 toast 处理器，返回当前要显示的文本
import { useEffect, useRef, useState } from "react";
import { setToastHandler } from "./toast";

export function useToast(): string | null {
  const [msg, setMsg] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    setToastHandler((m) => {
      setMsg(m);
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setMsg(null), 2800);
    });
    return () => {
      setToastHandler(null);
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, []);
  return msg;
}