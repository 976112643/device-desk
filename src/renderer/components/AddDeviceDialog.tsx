// 添加设备对话框：输入远程 ADB 地址，或生成无线调试配对二维码由手机扫描连接
import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import type { DeviceInfo, MdnsService } from "@shared/types";
import { api } from "../api";
import { toast } from "../toast";
import { errMsg } from "../util";

interface Props {
  open: boolean;
  onClose: () => void;
  onConnected: () => void;
}

// 与 Android Studio「通过 Wi-Fi 配对设备」二维码同一套格式与字符集：
// WIFI:T:ADB;S:<服务名>;P:<口令>;;
// 手机扫到后会用 S 作为实例名广播 _adb-tls-pairing._tcp，电脑端再按名字发现并 adb pair。
const STUDIO_CHARSET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()-+*/<>{}";
const ALNUM_CHARSET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function randomChars(n: number, charset: string): string {
  const buf = new Uint32Array(n);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < n; i++) out += charset[buf[i]! % charset.length]!;
  return out;
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const normName = (s: string) => s.trim().replace(/\.+$/, "");

export function AddDeviceDialog({ open, onClose, onConnected }: Props) {
  const [addr, setAddr] = useState("");
  const [busy, setBusy] = useState("");
  const [log, setLog] = useState<string[]>([]);

  // 电脑显示二维码 → 手机扫码配对
  const [qr, setQr] = useState<{ service: string; password: string; svg: string } | null>(null);
  const [qrWaiting, setQrWaiting] = useState(false);
  const qrTokenRef = useRef(0);
  const closedRef = useRef(false);

  // 手动配对（手机显示配对码）
  const [pairAddr, setPairAddr] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [showManual, setShowManual] = useState(false);

  const addLog = (line: string) => setLog((prev) => [...prev.slice(-8), line]);

  const cancelQr = () => {
    qrTokenRef.current++;
    setQrWaiting(false);
  };

  useEffect(() => {
    if (!open) {
      closedRef.current = true;
      qrTokenRef.current++;
      setQr(null);
      setQrWaiting(false);
      setBusy("");
      setLog([]);
    } else {
      closedRef.current = false;
      qrTokenRef.current++;
      setAddr("");
      setQr(null);
      setQrWaiting(false);
      setPairAddr("");
      setPairCode("");
      setShowManual(false);
      setLog([]);
    }
    return () => {
      qrTokenRef.current++;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy, onClose]);

  if (!open) return null;

  const readMdns = async (): Promise<MdnsService[]> => {
    try {
      const list = await api.invoke<MdnsService[]>("adb:mdns");
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };

  const connectAddr = async (raw?: string) => {
    const target = (raw ?? addr).trim();
    if (!target) {
      toast("请输入 ADB 地址，例如 192.168.1.100:5555");
      return;
    }
    if (busy || qrWaiting) return;
    setBusy("connect");
    setLog([]);
    addLog(`$ adb connect ${target}`);
    try {
      const r = await api.invoke<{ ok: boolean; output: string }>("adb:connect", target);
      addLog(r.output || (r.ok ? "connected" : "连接失败"));
      if (r.ok) {
        toast(`已连接 ${target}`);
        onConnected();
        onClose();
      } else {
        toast("连接失败，请检查地址与端口");
      }
    } catch (e) {
      addLog(errMsg(e));
      toast(`连接失败：${errMsg(e)}`);
    } finally {
      setBusy("");
    }
  };

  const waitAndPair = async (service: string, password: string, token: number) => {
    const alive = () => !closedRef.current && qrTokenRef.current === token;
    try {
      // 1. 等手机扫描二维码后广播的配对服务（实例名 = 二维码里的 S）
      let pairSvc: MdnsService | undefined;
      for (let i = 0; i < 180 && alive(); i++) {
        const list = await readMdns();
        if (!alive()) return;
        pairSvc = list.find(
          (s) => s.type.includes("_adb-tls-pairing") && normName(s.name) === normName(service),
        );
        if (pairSvc) break;
        await delay(800);
      }
      if (!alive()) return;
      if (!pairSvc) {
        addLog("等待超时：请确认手机已开启无线调试、停留在扫码配对页面，且与电脑在同一 Wi-Fi");
        setQrWaiting(false);
        return;
      }
      addLog(`$ adb pair ${pairSvc.host}:${pairSvc.port} ${password}`);
      const pr = await api.invoke<{ ok: boolean; output: string }>(
        "adb:pair",
        `${pairSvc.host}:${pairSvc.port}`,
        password,
      );
      if (!alive()) return;
      addLog(pr.output || (pr.ok ? "配对成功" : "配对失败"));
      if (!pr.ok) {
        toast("配对失败，请刷新二维码后重新扫描");
        setQrWaiting(false);
        return;
      }

      // 2. 配对成功后手机广播 _adb-tls-connect._tcp，找到同 IP 的端口再 adb connect
      addLog("配对成功，正在连接…");
      let connected = "";
      for (let i = 0; i < 24 && alive(); i++) {
        const list = await readMdns();
        if (!alive()) return;
        const conn = list.find((s) => s.type.includes("_adb-tls-connect") && s.host === pairSvc!.host);
        if (conn) {
          const target = `${conn.host}:${conn.port}`;
          const cr = await api.invoke<{ ok: boolean; output: string }>("adb:connect", target);
          if (!alive()) return;
          if (cr.ok) {
            addLog(`$ adb connect ${target}`);
            addLog(cr.output || "connected");
            connected = target;
            break;
          }
        }
        // adb 自带 mDNS 自动连接可能已经把设备连上了，隔几次查一下设备列表
        if (i > 0 && i % 3 === 0) {
          try {
            const devs = await api.invoke<DeviceInfo[]>("devices:refresh");
            if (!alive()) return;
            const hit = (Array.isArray(devs) ? devs : []).find((d) => d.serial.startsWith(`${pairSvc!.host}:`));
            if (hit) {
              connected = hit.serial;
              break;
            }
          } catch {
            // ignore
          }
        }
        await delay(800);
      }
      if (!alive()) return;
      setQrWaiting(false);
      if (!connected) {
        addLog("已配对，但暂未发现无线调试连接端口：请在手机「无线调试」页查看 IP 地址和端口，用上方远程地址手动连接");
        toast("已配对，未发现连接端口");
        return;
      }
      toast(`已连接 ${connected}`);
      onConnected();
      onClose();
    } catch (e) {
      if (!alive()) return;
      addLog(errMsg(e));
      toast(`扫码配对失败：${errMsg(e)}`);
      setQrWaiting(false);
    }
  };

  const startQr = async () => {
    if (busy) return;
    qrTokenRef.current++;
    setQrWaiting(false);
    const token = qrTokenRef.current;
    const service = "devicedesk-" + randomChars(10, ALNUM_CHARSET);
    const password = randomChars(12, STUDIO_CHARSET);
    const payload = `WIFI:T:ADB;S:${service};P:${password};;`;
    try {
      const svg = await QRCode.toString(payload, {
        type: "svg",
        margin: 1,
        width: 216,
        errorCorrectionLevel: "M",
      });
      if (closedRef.current || qrTokenRef.current !== token) return;
      setQr({ service, password, svg });
      setLog(["请用手机扫描二维码：设置 → 开发者选项 → 无线调试 → 使用二维码配对设备"]);
      setQrWaiting(true);
      void waitAndPair(service, password, token);
    } catch (e) {
      toast(`生成二维码失败：${errMsg(e)}`);
    }
  };

  const manualPair = async () => {
    if (busy || qrWaiting) return;
    setBusy("pair");
    try {
      addLog(`$ adb pair ${pairAddr.trim()} ${pairCode.trim()}`);
      const pr = await api.invoke<{ ok: boolean; output: string }>("adb:pair", pairAddr.trim(), pairCode.trim());
      addLog(pr.output || (pr.ok ? "配对成功" : "配对失败"));
      if (!pr.ok) {
        toast("配对失败");
        return;
      }
      addLog("配对成功，正在查找无线调试连接端口…");
      let connSvc: MdnsService | undefined;
      for (let i = 0; i < 10; i++) {
        const list = await readMdns();
        connSvc = list.find((s) => s.type.includes("_adb-tls-connect"));
        if (connSvc) break;
        await delay(800);
      }
      if (!connSvc) {
        addLog("未发现连接服务，请直接在「远程 ADB 地址」里填写手机的 IP:端口");
        return;
      }
      const target = `${connSvc.host}:${connSvc.port}`;
      const cr = await api.invoke<{ ok: boolean; output: string }>("adb:connect", target);
      addLog(cr.output || (cr.ok ? "connected" : "连接失败"));
      if (cr.ok) {
        toast(`已连接 ${target}`);
        onConnected();
        onClose();
      }
    } catch (e) {
      addLog(errMsg(e));
      toast(`配对失败：${errMsg(e)}`);
    } finally {
      if (!closedRef.current) setBusy("");
    }
  };

  return (
    <div className="dlg-mask" onPointerDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="dlg add-dlg">
        <div className="dlg-head">
          <span>＋ 添加设备</span>
          <span className="dlg-x" onClick={() => !busy && onClose()}>
            ✕
          </span>
        </div>
        <div className="dlg-body">
          <div className="add-sec">
            <div className="add-title">无线调试扫码配对</div>
            <div className="add-desc">点击生成二维码后，在手机上打开「开发者选项 → 无线调试 → 使用二维码配对设备」扫描下方二维码，会自动完成配对并连接（需电脑与手机在同一 Wi-Fi）</div>
            {qr ? (
              <div className="qr-card">
                <div className="qr-img" dangerouslySetInnerHTML={{ __html: qr.svg }} />
                <div className="qr-side">
                  <div className={`qr-status ${qrWaiting ? "" : "off"}`}>{qrWaiting ? "等待手机扫码…" : "已停止等待"}</div>
                  <div className="qr-meta">服务名 <code>{qr.service}</code></div>
                  <div className="qr-meta">口令 <code>{qr.password}</code></div>
                  <div className="add-row">
                    <button className="btn" disabled={!!busy} onClick={() => void startQr()}>
                      刷新二维码
                    </button>
                    {qrWaiting ? (
                      <button className="btn" onClick={cancelQr}>
                        停止等待
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : (
              <div className="add-row">
                <button
                  className="btn primary"
                  style={{ flex: "none", padding: "6px 16px" }}
                  disabled={!!busy}
                  onClick={() => void startQr()}
                >
                  生成配对二维码
                </button>
              </div>
            )}
          </div>

          <div className="add-sec">
            <div className="add-title">远程 ADB 地址</div>
            <div className="add-desc">手机开启「无线调试」后，在无线调试页面可查看 IP 地址和端口（也可用 adb tcpip 5555 后的局域网 IP:5555）</div>
            <div className="add-row">
              <input
                className="inp mono"
                style={{ flex: 1 }}
                placeholder="例如 192.168.1.100:5555"
                value={addr}
                onChange={(e) => setAddr(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void connectAddr();
                }}
                spellCheck={false}
              />
              <button
                className="btn primary"
                style={{ flex: "none", padding: "6px 16px" }}
                disabled={!!busy}
                onClick={() => void connectAddr()}
              >
                {busy === "connect" ? "连接中…" : "连接"}
              </button>
            </div>
          </div>

          <div className="add-sec">
            <div className="add-title link" onClick={() => setShowManual((v) => !v)}>
              {showManual ? "▾" : "▸"} 手动配对（手机「使用配对码配对设备」显示的地址 + 6 位配对码）
            </div>
            {showManual ? (
              <div className="add-row" style={{ marginTop: 8 }}>
                <input
                  className="inp mono"
                  style={{ flex: 1.4 }}
                  placeholder="配对地址 IP:端口"
                  value={pairAddr}
                  onChange={(e) => setPairAddr(e.target.value)}
                />
                <input
                  className="inp mono"
                  style={{ flex: 0.8 }}
                  placeholder="6 位配对码"
                  value={pairCode}
                  onChange={(e) => setPairCode(e.target.value)}
                />
                <button className="btn" disabled={!!busy} onClick={() => void manualPair()}>
                  配对并连接
                </button>
              </div>
            ) : null}
          </div>

          {log.length ? (
            <div className="add-log">
              {log.map((l, i) => (
                <div key={i}>{l}</div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}