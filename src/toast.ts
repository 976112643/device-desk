// 全局 toast：任何模块都可以调用 toast(msg)，由 App 挂载的处理器展示
let handler: ((msg: string) => void) | null = null;
let pending: string | null = null;

export function setToastHandler(fn: ((msg: string) => void) | null) {
  handler = fn;
  if (fn && pending) {
    const m = pending;
    pending = null;
    fn(m);
  }
}

export function toast(msg: string) {
  if (handler) handler(msg);
  else pending = msg;
}