// 底部导航键「收起 / 展开」偏好：持久化到主进程 settings.json，所有窗口实时同步
import { useEffect, useReducer } from "react";
import { api } from "./api";

let collapsed = false;

export function isNavCollapsed(): boolean {
  return collapsed;
}

const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

function apply(v: unknown) {
  const next = !!v;
  if (next === collapsed) return;
  collapsed = next;
  emit();
}

export function setNavCollapsed(v: boolean) {
  if (v === collapsed) return;
  collapsed = v;
  emit();
  void api
    .invoke<{ navCollapsed?: boolean }>("settings:set", { navCollapsed: v })
    .then((s) => {
      if (s && typeof s.navCollapsed === "boolean") apply(s.navCollapsed);
    })
    .catch(() => {});
}

/** 返回 [是否收起, 设置收起]；打开投屏视图时自动读取已记住的状态，并监听其它窗口的修改 */
export function useNavCollapsed(): [boolean, (v: boolean) => void] {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    subs.add(force);
    const off = api.on("settings:changed", (s: { navCollapsed?: boolean } | undefined) => {
      if (s && typeof s.navCollapsed === "boolean") apply(s.navCollapsed);
    });
    void api
      .invoke<{ navCollapsed?: boolean }>("settings:get")
      .then((s) => {
        if (s && typeof s.navCollapsed === "boolean") apply(s.navCollapsed);
      })
      .catch(() => {});
    return () => {
      subs.delete(force);
      off();
    };
  }, []);
  return [collapsed, setNavCollapsed];
}