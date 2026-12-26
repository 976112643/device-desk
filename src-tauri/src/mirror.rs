// 投屏会话（Rust 侧）：adb forward + scrcpy-server 4.1 视频流解析，通过本地 WebSocket 推给 WebView（WebCodecs 解码）
use crate::adb::{adb_command, adb_shell, adb_text, scrcpy_server_file};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::process::Child;
use tokio::sync::{mpsc, Mutex};

const SERVER_PATH: &str = "/data/local/tmp/scrcpy-server.jar";
const GOP_MAX_BYTES: usize = 8 * 1024 * 1024;
const GOP_MAX_PACKETS: usize = 600;

pub enum ServerMsg {
    Text(String),
    /// 二进制帧：首字节 1=configuration(SPS/PPS) 2=P 帧 3=关键帧，后面是 H.264 原始数据
    Bin(Vec<u8>),
}

struct SessionInner {
    status: String,
    message: Option<String>,
    codec: Option<u32>,
    device_name: Option<String>,
    width: u32,
    height: u32,
    fps: u32,
    last_config: Option<Vec<u8>>,
    gop: Vec<Vec<u8>>,
    gop_bytes: usize,
    subs: Vec<(u64, mpsc::UnboundedSender<ServerMsg>)>,
    next_sub: u64,
}

struct ForcedRotation {
    orig_mode: String,
    orig_accel: String,
    orig_user_rot: String,
    orig_ignore: String,
    orig_rot: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ControlMsg {
    Touch {
        action: String,
        x: f64,
        y: f64,
        vw: u32,
        vh: u32,
    },
    Scroll {
        x: f64,
        y: f64,
        vw: u32,
        vh: u32,
        #[serde(rename = "scrollX")]
        scroll_x: f64,
        #[serde(rename = "scrollY")]
        scroll_y: f64,
    },
    Key {
        #[serde(rename = "keyCode")]
        key_code: u32,
        #[serde(rename = "metaState", default)]
        meta_state: u32,
    },
    Power {
        on: bool,
    },
    Rotate,
    Text {
        text: String,
    },
    Paste {
        text: String,
    },
    #[serde(rename = "stayAwake")]
    StayAwake {
        on: bool,
    },
}

pub struct MirrorSession {
    pub serial: String,
    manager: Weak<MirrorManager>,
    inner: Mutex<SessionInner>,
    ctrl_tx: Mutex<Option<mpsc::UnboundedSender<Vec<u8>>>>,
    stopping: AtomicBool,
    run_abort: Mutex<Option<tokio::task::AbortHandle>>,
    child: Mutex<Option<Child>>,
    forward_port: Mutex<Option<u16>>,
    forced_rotation: Mutex<Option<ForcedRotation>>,
    scid: std::sync::Mutex<String>,
    clip_seq: AtomicU64,
    frames: AtomicU32,
}

impl MirrorSession {
    fn new(serial: String, manager: Weak<MirrorManager>) -> Self {
        Self {
            serial,
            manager,
            inner: Mutex::new(SessionInner {
                status: "starting".into(),
                message: None,
                codec: None,
                device_name: None,
                width: 0,
                height: 0,
                fps: 0,
                last_config: None,
                gop: Vec::new(),
                gop_bytes: 0,
                subs: Vec::new(),
                next_sub: 0,
            }),
            ctrl_tx: Mutex::new(None),
            stopping: AtomicBool::new(false),
            run_abort: Mutex::new(None),
            child: Mutex::new(None),
            forward_port: Mutex::new(None),
            forced_rotation: Mutex::new(None),
            scid: std::sync::Mutex::new(String::new()),
            clip_seq: AtomicU64::new(0),
            frames: AtomicU32::new(0),
        }
    }

    async fn set_status(&self, status: &str, message: Option<String>) {
        {
            let mut inner = self.inner.lock().await;
            inner.status = status.to_string();
            inner.message = message.clone();
        }
        let mut v = json!({"kind":"status","status":status});
        if let Some(m) = &message {
            v["message"] = json!(m);
        }
        self.emit_text(v).await;
    }

    async fn emit_text(&self, v: Value) {
        let txt = v.to_string();
        let mut inner = self.inner.lock().await;
        inner
            .subs
            .retain(|(_, tx)| tx.send(ServerMsg::Text(txt.clone())).is_ok());
    }

    async fn emit_bin(&self, data: Vec<u8>) {
        let mut inner = self.inner.lock().await;
        inner
            .subs
            .retain(|(_, tx)| tx.send(ServerMsg::Bin(data.clone())).is_ok());
    }

    async fn close_subs(&self) {
        self.inner.lock().await.subs.clear();
    }

    pub async fn subscribe(&self) -> (u64, mpsc::UnboundedReceiver<ServerMsg>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let mut inner = self.inner.lock().await;
        inner.next_sub += 1;
        let id = inner.next_sub;
        let mut st = json!({"kind":"status","status":inner.status});
        if let Some(m) = &inner.message {
            st["message"] = json!(m);
        }
        let _ = tx.send(ServerMsg::Text(st.to_string()));
        if let Some(codec) = inner.codec {
            let _ = tx.send(ServerMsg::Text(
                json!({"kind":"meta","codec":codec,"deviceName":inner.device_name}).to_string(),
            ));
        }
        if inner.width > 0 && inner.height > 0 {
            let _ = tx.send(ServerMsg::Text(
                json!({"kind":"size","width":inner.width,"height":inner.height}).to_string(),
            ));
        }
        let _ = tx.send(ServerMsg::Text(
            json!({"kind":"fps","fps":inner.fps}).to_string(),
        ));
        if let Some(cfg) = &inner.last_config {
            let _ = tx.send(ServerMsg::Bin(cfg.clone()));
        }
        for g in &inner.gop {
            let _ = tx.send(ServerMsg::Bin(g.clone()));
        }
        inner.subs.push((id, tx));
        drop(inner);
        // 请求新的关键帧，让新接入的画面尽快出来
        let _ = self.send_ctrl(vec![17u8]).await;
        (id, rx)
    }

    pub async fn unsubscribe(&self, id: u64) {
        self.inner.lock().await.subs.retain(|(i, _)| *i != id);
    }

    async fn send_ctrl(&self, data: Vec<u8>) -> Result<(), String> {
        let g = self.ctrl_tx.lock().await;
        match g.as_ref() {
            Some(tx) => tx.send(data).map_err(|_| "控制通道已关闭".to_string()),
            None => Err("投屏会话未就绪".to_string()),
        }
    }

    async fn start(self: &Arc<Self>) {
        let s = self.clone();
        let handle = tokio::spawn(async move {
            let res = s.clone().run_inner().await;
            if let Err(e) = res {
                if !s.stopping.load(Ordering::SeqCst) {
                    s.cleanup_external().await;
                    s.set_status("error", Some(e)).await;
                    s.close_subs().await;
                    if let Some(m) = s.manager.upgrade() {
                        m.remove_if_same(&s.serial, &s).await;
                    }
                }
            }
        });
        *self.run_abort.lock().await = Some(handle.abort_handle());
    }

    async fn run_inner(self: Arc<Self>) -> Result<(), String> {
        let serial = self.serial.clone();
        let t0 = std::time::Instant::now();
        let t0_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        eprintln!("[timing] t0 unix_ms={t0_unix}");

        // 1) 推送 scrcpy-server
        self.set_status("pushing", None).await;
        let server_file = scrcpy_server_file();
        let push_args = vec![
            "-s".to_string(),
            serial.clone(),
            "push".to_string(),
            server_file.to_string_lossy().to_string(),
            SERVER_PATH.to_string(),
        ];
        let (code, out, err) = adb_text(&push_args, 30000).await?;
        if code != 0 {
            let msg = if err.trim().is_empty() { out.trim() } else { err.trim() };
            return Err(format!("推送 scrcpy-server 失败: {msg}"));
        }
        let _ = adb_shell(
            &serial,
            &format!("chmod 644 {SERVER_PATH}"),
            5000,
        )
        .await;
        if self.stopping.load(Ordering::SeqCst) {
            return Ok(());
        }

        // 2) adb forward + 启动 scrcpy-server
        self.set_status("connecting", None).await;
        let listener = std::net::TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("分配本地端口失败: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        drop(listener);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(1);
        let scid = format!("{:08x}", ((nanos as u32) & 0x7fff_ffff) | 1);
        *self.scid.lock().unwrap() = scid.clone();
        let fw_args = vec![
            "-s".to_string(),
            serial.clone(),
            "forward".to_string(),
            format!("tcp:{port}"),
            format!("localabstract:scrcpy_{scid}"),
        ];
        let (code, out, err) = adb_text(&fw_args, 8000).await?;
        if code != 0 {
            let msg = if err.trim().is_empty() { out.trim() } else { err.trim() };
            return Err(format!("adb forward 失败: {msg}"));
        }
        *self.forward_port.lock().await = Some(port);

        let shell_args = vec![
            "-s".to_string(),
            serial.clone(),
            "shell".to_string(),
            format!("CLASSPATH={SERVER_PATH}"),
            "app_process".to_string(),
            "/".to_string(),
            "com.genymobile.scrcpy.Server".to_string(),
            "4.1".to_string(),
            format!("scid={scid}"),
            "log_level=info".to_string(),
            "max_fps=60".to_string(),
            "video_bit_rate=16000000".to_string(),
            "audio=false".to_string(),
            "tunnel_forward=true".to_string(),
        ];
        let mut child = adb_command(&shell_args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("启动 scrcpy-server 失败: {e}"))?;
        let logs: Arc<std::sync::Mutex<Vec<String>>> = Arc::new(std::sync::Mutex::new(Vec::new()));
        if let Some(o) = child.stdout.take() {
            spawn_log_reader(o, logs.clone());
        }
        if let Some(e) = child.stderr.take() {
            spawn_log_reader(e, logs.clone());
        }
        *self.child.lock().await = Some(child);

        // 3) 连接视频 socket：adb forward 本地端口随时可连，但只有设备端 scrcpy-server 真正 listen 后
        //    才会收到它发送的 1 字节 dummy，所以以「读到 dummy 字节」为连接成功的标志，失败就重试
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        let mut video: TcpStream;
        loop {
            if self.stopping.load(Ordering::SeqCst) {
                return Ok(());
            }
            if tokio::time::Instant::now() > deadline {
                let tail = logs.lock().map(|l| l.join(" | ")).unwrap_or_default();
                return Err(if tail.is_empty() {
                    "连接 scrcpy 视频流超时".to_string()
                } else {
                    format!("连接 scrcpy 视频流超时（{tail}）")
                });
            }
            if let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)).await {
                let _ = s.set_nodelay(true);
                let mut b = [0u8; 1];
                if let Ok(Ok(_)) =
                    tokio::time::timeout(Duration::from_millis(600), s.read_exact(&mut b)).await
                {
                    video = s;
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(120)).await;
        }

        eprintln!("[timing] dummy(at {} ms) push+forward+server+video_connect", t0.elapsed().as_millis());
        // 4) 连接控制 socket（video 之后第二个连接；audio 已禁用）
        let ctrl_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let control = loop {
            if self.stopping.load(Ordering::SeqCst) {
                return Ok(());
            }
            match TcpStream::connect(("127.0.0.1", port)).await {
                Ok(s) => {
                    let _ = s.set_nodelay(true);
                    break s;
                }
                Err(_) => {
                    if tokio::time::Instant::now() > ctrl_deadline {
                        return Err("连接 scrcpy 控制通道超时".to_string());
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        };

        // 5) 读流头：64 字节设备名 + 4 字节 codec id
        let mut meta = [0u8; 68];
        match tokio::time::timeout(Duration::from_secs(10), video.read_exact(&mut meta)).await {
            Ok(Ok(_)) => {}
            Ok(Err(e)) => return Err(format!("读取视频流头失败: {e}")),
            Err(_) => return Err("读取视频流头超时".to_string()),
        }
        let name_raw = &meta[..64];
        let end = name_raw.iter().position(|&b| b == 0).unwrap_or(64);
        let device_name = String::from_utf8_lossy(&name_raw[..end]).to_string();
        let codec = u32::from_be_bytes([meta[64], meta[65], meta[66], meta[67]]);
        {
            let mut inner = self.inner.lock().await;
            inner.codec = Some(codec);
            inner.device_name = Some(device_name.clone());
        }
        self.emit_text(json!({"kind":"meta","codec":codec,"deviceName":device_name}))
            .await;
        self.set_status("streaming", None).await;
        eprintln!("[timing] meta(at {} ms) codec=0x{codec:08x}", t0.elapsed().as_millis());

        // 6) 控制通道写任务 + 读任务（读掉设备端消息，顺带探测断连）
        let (mut cr, mut cw) = control.into_split();
        let (ctx, mut crx) = mpsc::unbounded_channel::<Vec<u8>>();
        *self.ctrl_tx.lock().await = Some(ctx);
        tokio::spawn(async move {
            while let Some(buf) = crx.recv().await {
                if cw.write_all(&buf).await.is_err() {
                    break;
                }
                let _ = cw.flush().await;
            }
        });
        // 设备 → 电脑 的消息（控制 socket 反向读）：id=0 剪贴板（u32 BE 长度 + UTF-8 文本）；id=1 ack（8 字节）
        let clip_self = self.clone();
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            loop {
                let mut id_buf = [0u8; 1];
                if cr.read_exact(&mut id_buf).await.is_err() {
                    break;
                }
                match id_buf[0] {
                    0 => {
                        let mut lb = [0u8; 4];
                        if cr.read_exact(&mut lb).await.is_err() {
                            break;
                        }
                        let len = u32::from_be_bytes(lb) as usize;
                        if len > 16 * 1024 * 1024 {
                            break;
                        }
                        let mut data = vec![0u8; len];
                        if cr.read_exact(&mut data).await.is_err() {
                            break;
                        }
                        let text = String::from_utf8_lossy(&data).to_string();
                        if !text.is_empty() {
                            // 手机上的复制 → 直接写入电脑剪贴板 + 通知各窗口
                            let t = text.clone();
                            let _ = tokio::task::spawn_blocking(move || {
                                if let Ok(mut cb) = arboard::Clipboard::new() {
                                    let _ = cb.set_text(t);
                                }
                            })
                            .await;
                            clip_self
                                .emit_text(json!({"kind":"clipboard","text":text}))
                                .await;
                        }
                    }
                    1 => {
                        let mut ack = [0u8; 8];
                        if cr.read_exact(&mut ack).await.is_err() {
                            break;
                        }
                    }
                    _ => {
                        // 未知消息类型（长度未知）：继续读掉数据以探测断连
                        let mut buf = [0u8; 4096];
                        loop {
                            match cr.read(&mut buf).await {
                                Ok(0) | Err(_) => break,
                                Ok(_) => {}
                            }
                        }
                        break;
                    }
                }
            }
        });

        // 7) FPS 统计
        let fps_self = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                if fps_self.stopping.load(Ordering::SeqCst) {
                    break;
                }
                let n = fps_self.frames.swap(0, Ordering::SeqCst);
                fps_self.inner.lock().await.fps = n;
                fps_self.emit_text(json!({"kind":"fps","fps":n})).await;
            }
        });

        // 8) 视频包循环
        let mut first_frame_logged = false;
        let mut hdr = [0u8; 12];
        loop {
            if self.stopping.load(Ordering::SeqCst) {
                return Ok(());
            }
            if let Err(e) = video.read_exact(&mut hdr).await {
                if e.kind() == std::io::ErrorKind::UnexpectedEof {
                    return Err("视频流已结束".to_string());
                }
                return Err(format!("读取视频流失败: {e}"));
            }
            let flags = hdr[0];
            if flags & 0x80 != 0 {
                // session 包：宽高直接编码在 12 字节头里（没有 payload）
                let w = u32::from_be_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]);
                let h = u32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]);
                {
                    let mut inner = self.inner.lock().await;
                    inner.width = w;
                    inner.height = h;
                }
                self.emit_text(json!({"kind":"size","width":w,"height":h})).await;
                continue;
            }
            let size = u32::from_be_bytes([hdr[8], hdr[9], hdr[10], hdr[11]]) as usize;
            if size == 0 || size > 64 * 1024 * 1024 {
                return Err("非法视频包大小".to_string());
            }
            let mut payload = vec![0u8; size];
            if let Err(e) = video.read_exact(&mut payload).await {
                if e.kind() == std::io::ErrorKind::UnexpectedEof {
                    return Err("视频流已结束".to_string());
                }
                return Err(format!("读取视频包失败: {e}"));
            }
            if flags & 0x40 != 0 {
                // configuration 包（SPS/PPS）
                let mut msg = Vec::with_capacity(1 + size);
                msg.push(1u8);
                msg.extend_from_slice(&payload);
                {
                    let mut inner = self.inner.lock().await;
                    inner.last_config = Some(msg.clone());
                }
                self.emit_bin(msg).await;
            } else {
                let kf = flags & 0x20 != 0;
                if !first_frame_logged {
                    first_frame_logged = true;
                    eprintln!(
                        "[timing] first_video_packet(at {} ms) keyframe={kf} size={size}",
                        t0.elapsed().as_millis()
                    );
                }
                self.frames.fetch_add(1, Ordering::SeqCst);
                let mut msg = Vec::with_capacity(1 + size);
                msg.push(if kf { 3u8 } else { 2u8 });
                msg.extend_from_slice(&payload);
                {
                    let mut inner = self.inner.lock().await;
                    if kf {
                        inner.gop.clear();
                        inner.gop_bytes = 0;
                        inner.gop_bytes += msg.len();
                        inner.gop.push(msg.clone());
                    } else if !inner.gop.is_empty() {
                        inner.gop_bytes += msg.len();
                        inner.gop.push(msg.clone());
                        if inner.gop.len() > GOP_MAX_PACKETS || inner.gop_bytes > GOP_MAX_BYTES {
                            inner.gop.clear();
                            inner.gop_bytes = 0;
                        }
                    }
                }
                self.emit_bin(msg).await;
            }
        }
    }

    async fn cleanup_external(&self) {
        if let Some(mut child) = self.child.lock().await.take() {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(1500), child.wait()).await;
        }
        if let Some(port) = self.forward_port.lock().await.take() {
            let args = vec![
                "-s".to_string(),
                self.serial.clone(),
                "forward".to_string(),
                "--remove".to_string(),
                format!("tcp:{port}"),
            ];
            let _ = adb_text(&args, 5000).await;
        }
        // 按 scid 精确清理设备端 scrcpy-server 进程，避免误杀其它会话
        let scid = self.scid.lock().unwrap().clone();
        if !scid.is_empty() {
            let _ = adb_shell(
                &self.serial,
                &format!("pkill -f scid={scid} 2>/dev/null; true"),
                4000,
            )
            .await;
        }
        self.restore_rotation().await;
    }

    pub async fn stop(&self) {
        if self.stopping.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(ab) = self.run_abort.lock().await.take() {
            ab.abort();
        }
        *self.ctrl_tx.lock().await = None;
        self.cleanup_external().await;
        self.set_status("closed", None).await;
        self.close_subs().await;
    }

    pub async fn control(&self, msg: ControlMsg) -> Result<(), String> {
        if self.stopping.load(Ordering::SeqCst) {
            return Err("投屏会话未就绪".to_string());
        }
        match msg {
            ControlMsg::Touch {
                action,
                x,
                y,
                vw,
                vh,
            } => self.send_ctrl(build_touch(&action, x, y, vw, vh)).await,
            ControlMsg::Scroll {
                x,
                y,
                vw,
                vh,
                scroll_x,
                scroll_y,
            } => {
                self.send_ctrl(build_scroll(x, y, vw, vh, scroll_x, scroll_y))
                    .await
            }
            ControlMsg::Key {
                key_code,
                meta_state,
            } => {
                let down = build_key(0, key_code, meta_state);
                let up = build_key(1, key_code, meta_state);
                self.send_ctrl(down).await?;
                tokio::time::sleep(Duration::from_millis(30)).await;
                self.send_ctrl(up).await
            }
            ControlMsg::Power { on } => self.send_ctrl(vec![10u8, if on { 1 } else { 0 }]).await,
            ControlMsg::Rotate => self.rotate().await,
            ControlMsg::Text { text } => {
                let mut b = Vec::with_capacity(5 + text.len());
                b.push(1u8);
                b.extend_from_slice(&(text.len() as u32).to_be_bytes());
                b.extend_from_slice(text.as_bytes());
                self.send_ctrl(b).await
            }
            ControlMsg::Paste { text } => {
                let seq = self.clip_seq.fetch_add(1, Ordering::SeqCst) + 1;
                let mut b = Vec::with_capacity(14 + text.len());
                b.push(9u8);
                b.extend_from_slice(&seq.to_be_bytes());
                b.push(1u8);
                b.extend_from_slice(&(text.len() as u32).to_be_bytes());
                b.extend_from_slice(text.as_bytes());
                self.send_ctrl(b).await
            }
            ControlMsg::StayAwake { on } => {
                let cmd = format!("svc power stayon {}", if on { "true" } else { "false" });
                adb_shell(&self.serial, &cmd, 8000).await.map(|_| ())
            }
        }
    }

    pub async fn fps(&self) -> u32 {
        self.inner.lock().await.fps
    }

    pub async fn status(&self) -> String {
        self.inner.lock().await.status.clone()
    }

    /// 旋转设备：优先 scrcpy 原生 rotateDevice；若界面固定方向导致无效，兜底强制旋转（会话结束恢复）
    async fn rotate(&self) -> Result<(), String> {
        let serial = self.serial.clone();
        let before = read_display_rotation(&serial).await;
        self.send_ctrl(vec![11u8]).await?;
        let Some(before) = before else {
            return Ok(());
        };
        let already_forced = self.forced_rotation.lock().await.is_some();
        let tries = if already_forced { 2 } else { 5 };
        let mut after = Some(before);
        for _ in 0..tries {
            tokio::time::sleep(Duration::from_millis(160)).await;
            after = read_display_rotation(&serial).await;
            if let Some(a) = after {
                if a != before {
                    self.emit_text(json!({"t":"rot","rot":a})).await;
                    return Ok(());
                }
            }
        }
        let target = if before % 2 == 0 { 1 } else { 0 };
        let ok = self.force_rotate(target).await;
        if ok {
            self.emit_text(json!({"t":"rot","rot":target})).await;
            return Ok(());
        }
        self.restore_rotation().await;
        Err("当前界面固定了屏幕方向，无法旋转（打开支持横屏的应用后再试）".to_string())
    }

    async fn force_rotate(&self, target: u32) -> bool {
        let serial = &self.serial;
        if self.forced_rotation.lock().await.is_none() {
            let prev = read_display_rotation(serial).await.unwrap_or(0);
            let snap_cmd = "echo \"MODE=$(wm user-rotation)\"; echo \"ACC=$(settings get system accelerometer_rotation)\"; echo \"UR=$(settings get system user_rotation)\"; echo \"IG=$(wm get-ignore-orientation-request)\"";
            let snap = adb_shell(serial, snap_cmd, 6000).await.unwrap_or_default();
            let field = |k: &str, def: &str| -> String {
                snap.lines()
                    .find_map(|l| l.strip_prefix(&format!("{k}=")))
                    .map(|v| v.trim().to_string())
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| def.to_string())
            };
            let fr = ForcedRotation {
                orig_mode: field("MODE", "free"),
                orig_accel: field("ACC", "1"),
                orig_user_rot: field("UR", "0"),
                orig_ignore: if field("IG", "false").eq_ignore_ascii_case("true") {
                    "true".into()
                } else {
                    "false".into()
                },
                orig_rot: prev,
            };
            *self.forced_rotation.lock().await = Some(fr);
        }
        let cmd = format!(
            "wm set-ignore-orientation-request true; wm user-rotation lock {target}; settings put system accelerometer_rotation 0; settings put system user_rotation {target}"
        );
        for _ in 0..2 {
            let _ = adb_shell(serial, &cmd, 8000).await;
            for _ in 0..16 {
                tokio::time::sleep(Duration::from_millis(120)).await;
                if read_display_rotation(serial).await == Some(target) {
                    return true;
                }
            }
        }
        false
    }

    async fn restore_rotation(&self) {
        let f = self.forced_rotation.lock().await.take();
        if let Some(f) = f {
            let mode = if f.orig_mode == "free" {
                "free".to_string()
            } else if f.orig_mode.starts_with("lock") {
                f.orig_mode.clone()
            } else {
                "free".to_string()
            };
            let cmd = format!(
                "wm set-ignore-orientation-request {}; wm user-rotation lock {}; settings put system accelerometer_rotation {}; settings put system user_rotation {}; sleep 0.5; wm user-rotation {}",
                f.orig_ignore, f.orig_rot, f.orig_accel, f.orig_user_rot, mode
            );
            let _ = adb_shell(&self.serial, &cmd, 8000).await;
        }
    }
}

fn spawn_log_reader<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    r: R,
    logs: Arc<std::sync::Mutex<Vec<String>>>,
) {
    tokio::spawn(async move {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let mut lines = BufReader::new(r).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if let Ok(mut l) = logs.lock() {
                l.push(line);
                if l.len() > 30 {
                    l.remove(0);
                }
            }
        }
    });
}

async fn read_display_rotation(serial: &str) -> Option<u32> {
    let txt = adb_shell(
        serial,
        "dumpsys window displays | grep -E \"Display: mDisplayId|mCurrentRotation\"",
        6000,
    )
    .await
    .ok()?;
    parse_rotation(&txt)
}

fn parse_rotation(txt: &str) -> Option<u32> {
    let mut in_main = false;
    let mut fallback = None;
    for raw in txt.lines() {
        let line = raw.trim();
        if line.starts_with("Display:") {
            in_main = line.contains("mDisplayId=0");
        }
        if let Some(i) = line.find("mCurrentRotation=ROTATION_") {
            let rest = &line[i + "mCurrentRotation=ROTATION_".len()..];
            let deg: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(deg) = deg.parse::<u32>() {
                let idx = (deg / 90) % 4;
                if in_main {
                    return Some(idx);
                }
                if fallback.is_none() {
                    fallback = Some(idx);
                }
            }
        }
    }
    fallback
}

fn build_touch(action: &str, x: f64, y: f64, vw: u32, vh: u32) -> Vec<u8> {
    let (a, up) = match action {
        "down" => (0u8, false),
        "move" => (2u8, false),
        _ => (1u8, true),
    };
    let w = vw.max(1);
    let h = vh.max(1);
    let x = x.round().clamp(0.0, (w - 1) as f64) as i32;
    let y = y.round().clamp(0.0, (h - 1) as f64) as i32;
    let mut b = Vec::with_capacity(32);
    b.push(2u8);
    b.push(a);
    b.extend_from_slice(&(-2i64 as u64).to_be_bytes()); // ScrcpyPointerId.Finger
    b.extend_from_slice(&(x as u32).to_be_bytes());
    b.extend_from_slice(&(y as u32).to_be_bytes());
    b.extend_from_slice(&(w.min(65535) as u16).to_be_bytes());
    b.extend_from_slice(&(h.min(65535) as u16).to_be_bytes());
    b.extend_from_slice(&(if up { 0u16 } else { 0xffffu16 }).to_be_bytes());
    b.extend_from_slice(&(if up { 0u32 } else { 1u32 }).to_be_bytes()); // actionButton
    b.extend_from_slice(&(if up { 0u32 } else { 1u32 }).to_be_bytes()); // buttons
    b
}

fn signed_scroll(v: f64) -> i16 {
    // scrcpy 3.3+：发送前先除以 16，再按 -1..1 → i16 定点（1 → 0x7fff）
    let v = (v / 16.0).clamp(-1.0, 1.0);
    if v == 1.0 {
        0x7fff
    } else {
        (v * 32768.0) as i16
    }
}

fn build_scroll(x: f64, y: f64, vw: u32, vh: u32, sx: f64, sy: f64) -> Vec<u8> {
    let w = vw.max(1);
    let h = vh.max(1);
    let x = x.round().clamp(0.0, (w - 1) as f64) as i32;
    let y = y.round().clamp(0.0, (h - 1) as f64) as i32;
    let mut b = Vec::with_capacity(21);
    b.push(3u8);
    b.extend_from_slice(&(x as u32).to_be_bytes());
    b.extend_from_slice(&(y as u32).to_be_bytes());
    b.extend_from_slice(&(w.min(65535) as u16).to_be_bytes());
    b.extend_from_slice(&(h.min(65535) as u16).to_be_bytes());
    b.extend_from_slice(&signed_scroll(sx).to_be_bytes());
    b.extend_from_slice(&signed_scroll(sy).to_be_bytes());
    b.extend_from_slice(&0u32.to_be_bytes());
    b
}

fn build_key(action: u8, key_code: u32, meta_state: u32) -> Vec<u8> {
    let mut b = Vec::with_capacity(14);
    b.push(0u8);
    b.push(action);
    b.extend_from_slice(&key_code.to_be_bytes());
    b.extend_from_slice(&0u32.to_be_bytes()); // repeat
    b.extend_from_slice(&meta_state.to_be_bytes());
    b
}

// ============ 会话管理 ============

pub struct MirrorManager {
    pub ws_port: u16,
    sessions: Mutex<HashMap<String, Arc<MirrorSession>>>,
}

impl MirrorManager {
    pub fn new(ws_port: u16) -> Self {
        Self {
            ws_port,
            sessions: Mutex::new(HashMap::new()),
        }
    }

    pub async fn get_or_start(self: &Arc<Self>, serial: &str) -> Arc<MirrorSession> {
        let mut map = self.sessions.lock().await;
        if let Some(s) = map.get(serial) {
            return s.clone();
        }
        let s = Arc::new(MirrorSession::new(serial.to_string(), Arc::downgrade(self)));
        map.insert(serial.to_string(), s.clone());
        drop(map);
        s.start().await;
        s
    }

    pub async fn get(&self, serial: &str) -> Option<Arc<MirrorSession>> {
        self.sessions.lock().await.get(serial).cloned()
    }

    pub async fn remove_if_same(self: &Arc<Self>, serial: &str, s: &Arc<MirrorSession>) {
        let mut map = self.sessions.lock().await;
        let same = map.get(serial).map(|cur| Arc::ptr_eq(cur, s)).unwrap_or(false);
        if same {
            map.remove(serial);
        }
    }

    pub async fn maybe_stop(self: &Arc<Self>, serial: &str, grace_ms: u64) {
        tokio::time::sleep(Duration::from_millis(grace_ms)).await;
        let s = { self.sessions.lock().await.remove(serial) };
        if let Some(s) = s {
            if s.inner.lock().await.subs.is_empty() {
                s.stop().await;
            } else {
                self.sessions.lock().await.insert(serial.to_string(), s);
            }
        }
    }

    pub async fn stop_all(&self) {
        let all: Vec<Arc<MirrorSession>> = {
            let mut m = self.sessions.lock().await;
            m.drain().map(|(_, v)| v).collect()
        };
        for s in all {
            s.stop().await;
        }
    }
}

// ============ 窗口 label ↔ serial ============

pub fn mirror_label(serial: &str) -> String {
    let hex: String = serial.bytes().map(|b| format!("{b:02x}")).collect();
    format!("mirror-{hex}")
}

pub fn label_to_serial(label: &str) -> Option<String> {
    let hex = label.strip_prefix("mirror-")?;
    if hex.len() % 2 != 0 || hex.is_empty() {
        return None;
    }
    let mut bytes = Vec::with_capacity(hex.len() / 2);
    let hb = hex.as_bytes();
    let mut i = 0;
    while i < hb.len() {
        let s = std::str::from_utf8(&hb[i..i + 2]).ok()?;
        bytes.push(u8::from_str_radix(s, 16).ok()?);
        i += 2;
    }
    String::from_utf8(bytes).ok()
}