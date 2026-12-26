// 工具窗口的后端能力：logcat / 安装 / 上传 / 文件浏览 / 应用管理 / 性能采样 / 截屏 / 保存 / adb 网络连接
// （逐函数对齐 Electron 版 src/main/tools.ts 的行为与事件格式）
use crate::adb::{adb_command, adb_raw, adb_shell, adb_text, shq};
use crate::settings;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

pub fn safe_name(s: &str) -> String {
    let mut out = String::new();
    let mut last_us = false;
    for ch in s.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '.' || ch == '-' {
            out.push(ch);
            last_us = false;
        } else if !last_us {
            out.push('_');
            last_us = true;
        }
    }
    out
}

pub fn stamp() -> String {
    let now = chrono::Local::now();
    now.format("%Y%m%d-%H%M%S").to_string()
}

fn fmt_size(n: f64) -> String {
    if !n.is_finite() || n < 0.0 {
        return "0 B".into();
    }
    if n < 1024.0 {
        format!("{:.0} B", n)
    } else if n < 1048576.0 {
        format!("{:.1} KB", n / 1024.0)
    } else if n < 1073741824.0 {
        format!("{:.1} MB", n / 1048576.0)
    } else {
        format!("{:.2} GB", n / 1073741824.0)
    }
}

/* ============================================================ logcat ============================================================ */

fn map_level(lv: &str) -> &'static str {
    match lv {
        "V" => "V",
        "D" => "D",
        "I" => "I",
        "W" => "W",
        "E" => "E",
        "F" | "A" => "F",
        _ => "V",
    }
}

/// threadtime：`12-26 02:15:33.123  1234  1234 D TagName: message`
fn parse_log_line(line: &str) -> Option<(String, &'static str, String, String)> {
    let mut parts = line.split_whitespace();
    let date = parts.next()?;
    if date.len() != 5 || !date.contains('-') {
        return None;
    }
    let time = parts.next()?;
    if !time.contains(':') || time.len() < 8 {
        return None;
    }
    let pid = parts.next()?;
    let tid = parts.next()?;
    if !pid.chars().all(|c| c.is_ascii_digit()) || !tid.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let lv = parts.next()?;
    if lv.chars().count() != 1 || !lv.chars().next()?.is_ascii_alphabetic() {
        return None;
    }
    // 找到 level 之后的剩余部分
    let pos = line.find(lv)?;
    let rest = line[pos + lv.len()..].trim_start();
    let (tag, msg) = match rest.find(':') {
        Some(i) => (rest[..i].trim().to_string(), rest[i + 1..].trim_start().to_string()),
        None => (rest.trim().to_string(), String::new()),
    };
    Some((time.to_string(), map_level(lv), tag, msg))
}

struct LogcatState {
    procs: HashMap<String, tokio::task::AbortHandle>,
    viewers: HashMap<String, HashSet<String>>,
}

#[derive(Clone)]
pub struct LogcatManager {
    inner: Arc<StdMutex<LogcatState>>,
}

impl LogcatManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(StdMutex::new(LogcatState {
                procs: HashMap::new(),
                viewers: HashMap::new(),
            })),
        }
    }

    pub fn attach(&self, app: &AppHandle, serial: &str, viewer: &str) {
        {
            let mut st = self.inner.lock().unwrap();
            st.viewers
                .entry(serial.to_string())
                .or_default()
                .insert(viewer.to_string());
            if st.procs.contains_key(serial) {
                return;
            }
            let me = self.clone();
            let app = app.clone();
            let serial2 = serial.to_string();
            let handle = tokio::spawn(async move {
                logcat_task(app, serial2.clone(), me.clone()).await;
                me.inner.lock().unwrap().procs.remove(&serial2);
            });
            st.procs.insert(serial.to_string(), handle.abort_handle());
        }
    }

    pub fn detach(&self, serial: &str, viewer: &str) {
        let mut st = self.inner.lock().unwrap();
        if let Some(set) = st.viewers.get_mut(serial) {
            set.remove(viewer);
            if set.is_empty() {
                st.viewers.remove(serial);
                if let Some(h) = st.procs.remove(serial) {
                    h.abort();
                }
            }
        }
    }

    pub fn drop_viewer(&self, viewer: &str) {
        let mut st = self.inner.lock().unwrap();
        let mut stop: Vec<String> = Vec::new();
        for (serial, set) in st.viewers.iter_mut() {
            set.remove(viewer);
            if set.is_empty() {
                stop.push(serial.clone());
            }
        }
        for s in stop {
            st.viewers.remove(&s);
            if let Some(h) = st.procs.remove(&s) {
                h.abort();
            }
        }
    }

    pub fn stop_all(&self) {
        let mut st = self.inner.lock().unwrap();
        for (_, h) in st.procs.drain() {
            h.abort();
        }
        st.viewers.clear();
    }
}

fn flush_rows(app: &AppHandle, serial: &str, batch: &mut Vec<Value>) {
    if batch.is_empty() {
        return;
    }
    let rows: Vec<Value> = batch.drain(..).collect();
    let _ = app.emit("logcat:rows", json!({ "serial": serial, "rows": rows }));
}

fn push_log_line(batch: &mut Vec<Value>, line: &str) {
    if line.trim().is_empty() {
        return;
    }
    if let Some((t, lv, tag, msg)) = parse_log_line(line) {
        batch.push(json!({ "t": t, "lv": lv, "tag": tag, "msg": msg }));
    } else if let Some(last) = batch.last_mut() {
        let prev = last.get("msg").and_then(|v| v.as_str()).unwrap_or("").to_string();
        last["msg"] = json!(format!("{prev}\n{line}"));
    } else {
        batch.push(json!({ "t": "", "lv": "V", "tag": "", "msg": line }));
    }
}

async fn logcat_task(app: AppHandle, serial: String, _me: LogcatManager) {
    let args = vec![
        "-s".to_string(),
        serial.clone(),
        "logcat".to_string(),
        "-v".to_string(),
        "threadtime".to_string(),
        "-T".to_string(),
        "150".to_string(),
    ];
    let mut cmd = adb_command(&args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let mut b = vec![json!({"t":"","lv":"E","tag":"device-desk","msg":format!("logcat 进程错误: {e}")})];
            flush_rows(&app, &serial, &mut b);
            return;
        }
    };
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    if let Some(out) = child.stdout.take() {
        let tx = tx.clone();
        tokio::spawn(async move {
            let mut r = BufReader::new(out).lines();
            while let Ok(Some(l)) = r.next_line().await {
                if tx.send(l).is_err() {
                    break;
                }
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        let tx = tx.clone();
        tokio::spawn(async move {
            let mut r = BufReader::new(err).lines();
            while let Ok(Some(l)) = r.next_line().await {
                if tx.send(l).is_err() {
                    break;
                }
            }
        });
    }
    let mut batch: Vec<Value> = Vec::new();
    let mut tick = tokio::time::interval(Duration::from_millis(100));
    loop {
        tokio::select! {
            line = rx.recv() => {
                match line {
                    Some(line) => {
                        push_log_line(&mut batch, &line);
                        if batch.len() > 400 { flush_rows(&app, &serial, &mut batch); }
                    }
                    None => break,
                }
            }
            _ = tick.tick() => {
                if !batch.is_empty() { flush_rows(&app, &serial, &mut batch); }
            }
        }
    }
    let code = child.try_wait().ok().flatten().and_then(|s| s.code());
    batch.push(json!({"t":"","lv":"W","tag":"device-desk","msg":format!("logcat 已退出 (code={})", code.map(|c| c.to_string()).unwrap_or_else(|| "?".into()))}));
    flush_rows(&app, &serial, &mut batch);
    let _ = child.kill().await;
}

/* ============================================================ 安装 APK ============================================================ */

pub async fn install_apk(app: AppHandle, serial: String, apk: String, r: bool, d: bool, g: bool) {
    let started = Instant::now();
    let emit = |v: Value| {
        let _ = app.emit("install:event", v);
    };
    if !Path::new(&apk).exists() {
        emit(json!({"serial":serial,"type":"done","ok":false,"message":format!("文件不存在: {apk}")}));
        return;
    }
    let mut args = vec!["-s".to_string(), serial.clone(), "install".to_string()];
    if r {
        args.push("-r".into());
    }
    if d {
        args.push("-d".into());
    }
    if g {
        args.push("-g".into());
    }
    args.push(apk.clone());
    let flags = [if r { "-r" } else { "" }, if d { "-d" } else { "" }, if g { "-g" } else { "" }]
        .iter()
        .filter(|s| !s.is_empty())
        .cloned()
        .collect::<Vec<_>>()
        .join(" ");
    emit(json!({"serial":serial,"type":"log","line":format!("$ adb -s {serial} install {flags} {apk}")}));
    emit(json!({"serial":serial,"type":"progress","value":5}));

    let mut cmd = adb_command(&args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            emit(json!({"serial":serial,"type":"done","ok":false,"message":e.to_string()}));
            return;
        }
    };
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    if let Some(out) = child.stdout.take() {
        let tx = tx.clone();
        tokio::spawn(async move {
            let mut r = BufReader::new(out).lines();
            while let Ok(Some(l)) = r.next_line().await {
                if tx.send(l).is_err() {
                    break;
                }
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        let tx = tx.clone();
        tokio::spawn(async move {
            let mut r = BufReader::new(err).lines();
            while let Ok(Some(l)) = r.next_line().await {
                if tx.send(l).is_err() {
                    break;
                }
            }
        });
    }
    drop(tx);
    let mut out = String::new();
    let mut progress = 6.0f64;
    let mut ramp = tokio::time::interval(Duration::from_millis(250));
    loop {
        tokio::select! {
            line = rx.recv() => {
                match line {
                    Some(l) => {
                        let t = l.trim().to_string();
                        if !t.is_empty() { emit(json!({"serial":serial,"type":"log","line":t})); }
                        if t.to_lowercase().contains("performing streamed install") && progress < 20.0 {
                            progress = 20.0;
                            emit(json!({"serial":serial,"type":"progress","value":20}));
                        }
                        out.push_str(&l);
                        out.push('\n');
                    }
                    None => break,
                }
            }
            _ = ramp.tick() => {
                if progress < 90.0 {
                    progress += (92.0 - progress) * 0.06;
                    emit(json!({"serial":serial,"type":"progress","value":progress.round() as i64}));
                }
            }
        }
    }
    let code = child.wait().await.ok().and_then(|s| s.code()).unwrap_or(-1);
    let elapsed = (started.elapsed().as_secs_f64() * 10.0).round() / 10.0;
    let lower_has_failure = out.contains("Failure");
    let success = out.contains("Success") || (code == 0 && !lower_has_failure);
    let failure_msg = out
        .lines()
        .find(|l| l.contains("Failure"))
        .map(|l| l.trim().to_string());
    emit(json!({"serial":serial,"type":"progress","value":100}));
    let msg = if success {
        "Success".to_string()
    } else if let Some(f) = failure_msg {
        f
    } else if !out.trim().is_empty() {
        out.trim().to_string()
    } else {
        format!("adb 退出码 {code}")
    };
    emit(json!({"serial":serial,"type":"done","ok":success,"message":msg,"elapsed":elapsed}));
}

/* ============================================================ 上传文件（exec-in，二进制安全） ============================================================ */

async fn push_one_file(
    serial: &str,
    file: &str,
    remote: &str,
    size: u64,
    on_pct: &(dyn Fn(u32) + Send + Sync),
) -> (bool, String, u64) {
    let args = vec![
        "-s".to_string(),
        serial.to_string(),
        "exec-in".to_string(),
        format!("cat > {}", shq(remote)),
    ];
    let mut cmd = adb_command(&args);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (false, e.to_string(), 0),
    };
    let mut stdin = match child.stdin.take() {
        Some(s) => s,
        None => return (false, "无法打开 adb stdin".into(), 0),
    };
    // 读掉 stdout / stderr 防止管道写满阻塞
    let err_buf: Arc<StdMutex<String>> = Arc::new(StdMutex::new(String::new()));
    if let Some(mut so) = child.stdout.take() {
        tokio::spawn(async move {
            let mut b = [0u8; 4096];
            loop {
                match so.read(&mut b).await {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
        });
    }
    if let Some(mut se) = child.stderr.take() {
        let err_buf = err_buf.clone();
        tokio::spawn(async move {
            let mut b = [0u8; 4096];
            loop {
                match se.read(&mut b).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        err_buf.lock().unwrap().push_str(&String::from_utf8_lossy(&b[..n]));
                    }
                }
            }
        });
    }
    let mut f = match tokio::fs::File::open(file).await {
        Ok(f) => f,
        Err(e) => return (false, format!("读取本地文件失败：{e}"), 0),
    };
    let mut buf = vec![0u8; 64 * 1024];
    let mut sent: u64 = 0;
    let mut last_pct: i64 = -1;
    let mut write_err = String::new();
    loop {
        match f.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                sent += n as u64;
                let pct = if size > 0 { ((sent as f64 / size as f64) * 100.0).round().min(99.0) as i64 } else { 0 };
                if pct != last_pct {
                    last_pct = pct;
                    on_pct(pct as u32);
                }
                if let Err(e) = stdin.write_all(&buf[..n]).await {
                    write_err = e.to_string();
                    break;
                }
            }
            Err(e) => {
                write_err = format!("读取本地文件失败：{e}");
                break;
            }
        }
    }
    drop(stdin);
    let status = child.wait().await;
    let code = status.ok().and_then(|s| s.code()).unwrap_or(-1);
    if !write_err.is_empty() {
        return (false, write_err, sent);
    }
    let e = err_buf.lock().unwrap().trim().to_string();
    if code == 0 && sent >= size && e.is_empty() {
        (true, "已上传".into(), sent)
    } else {
        (false, format!("写入中断（{sent}/{size} 字节，退出码 {code}）{e}"), sent)
    }
}

pub async fn push_files(app: AppHandle, serial: String, files: Vec<String>, target_dir: String, id: String) {
    let emit = |v: Value| {
        let _ = app.emit("push:event", v);
    };
    let dir = if target_dir.trim().is_empty() {
        "/sdcard/Download".to_string()
    } else {
        target_dir.trim().to_string()
    };
    let clean_dir = dir.trim_end_matches('/').to_string();
    let clean_dir = if clean_dir.is_empty() { "/".to_string() } else { clean_dir };
    let mut failed: Vec<(String, String)> = Vec::new();
    let total = files.len();
    for (i, file) in files.iter().enumerate() {
        let name = Path::new(file)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| file.clone());
        if !Path::new(file).is_file() {
            emit(json!({"serial":serial,"id":id,"index":i,"type":"done","ok":false,"message":"文件不存在","path":file}));
            failed.push((name, "文件不存在".into()));
            continue;
        }
        let size = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
        let remote = if clean_dir == "/" {
            format!("/{name}")
        } else {
            format!("{clean_dir}/{name}")
        };
        emit(json!({"serial":serial,"id":id,"index":i,"type":"start","path":file,"line":name}));
        emit(json!({"serial":serial,"id":id,"index":i,"type":"log","line":format!("$ adb -s {serial} exec-in \"cat > '{remote}'\"")}));
        let mk = adb_shell(&serial, &format!("mkdir -p {}", shq(&clean_dir)), 10000).await;
        match mk {
            Ok(_) => {}
            Err(e) => {
                let reason = if e.trim().is_empty() { "无法创建目标目录".to_string() } else { e.clone() };
                emit(json!({"serial":serial,"id":id,"index":i,"type":"done","ok":false,"path":file,"message":reason}));
                failed.push((name, reason));
                continue;
            }
        }
        let mut ok = false;
        let mut reason = String::new();
        for attempt in 0..2 {
            if attempt > 0 {
                emit(json!({"serial":serial,"id":id,"index":i,"type":"log","line":format!("重试上传 {name}…")}));
            }
            let app_for_pct = app.clone();
            let serial_pct = serial.clone();
            let id_pct = id.clone();
            let on_pct = move |pct: u32| {
                let _ = app_for_pct.emit(
                    "push:event",
                    json!({"serial":serial_pct,"id":id_pct,"index":i,"type":"progress","value":pct}),
                );
            };
            let r = push_one_file(&serial, file, &remote, size, &on_pct).await;
            ok = r.0;
            reason = r.1;
            if ok {
                break;
            }
        }
        emit(json!({"serial":serial,"id":id,"index":i,"type":"progress","value": if ok {100} else {0}}));
        emit(json!({"serial":serial,"id":id,"index":i,"type":"done","ok":ok,"path":file,"message":reason}));
        if !ok {
            failed.push((name, reason));
        }
    }
    let ok_count = total - failed.len();
    let message = if failed.is_empty() {
        format!("已上传 {total} 个文件到 {dir}")
    } else {
        let (n, r) = &failed[0];
        let rs: String = r.chars().take(60).collect();
        format!("上传完成：成功 {ok_count} 个，失败 {} 个（{n}：{rs}）", failed.len())
    };
    emit(json!({"serial":serial,"id":id,"index":total,"type":"done","ok":failed.is_empty(),"message":message}));
}

/* ============================================================ 文件浏览 ============================================================ */

fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    // 数字感知的简单自然排序（大小写不敏感）
    let al: Vec<char> = a.to_lowercase().chars().collect();
    let bl: Vec<char> = b.to_lowercase().chars().collect();
    let (mut i, mut j) = (0usize, 0usize);
    while i < al.len() && j < bl.len() {
        let ca = al[i];
        let cb = bl[j];
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            let mut ie = i;
            while ie < al.len() && al[ie].is_ascii_digit() {
                ie += 1;
            }
            let mut je = j;
            while je < bl.len() && bl[je].is_ascii_digit() {
                je += 1;
            }
            let na: String = al[i..ie].iter().collect();
            let nb: String = bl[j..je].iter().collect();
            let ta = na.trim_start_matches('0');
            let tb = nb.trim_start_matches('0');
            let ord = ta.len().cmp(&tb.len()).then(ta.cmp(tb));
            if ord != std::cmp::Ordering::Equal {
                return ord;
            }
            i = ie;
            j = je;
            continue;
        }
        if ca != cb {
            return ca.cmp(&cb);
        }
        i += 1;
        j += 1;
    }
    al.len().cmp(&bl.len()).then_with(|| a.cmp(b))
}

pub async fn fs_list(serial: &str, dir: &str) -> Result<Value, String> {
    let p = if dir.trim().is_empty() { "/sdcard".to_string() } else { dir.trim().to_string() };
    let list_target = if p.ends_with('/') { p.clone() } else { format!("{p}/") };
    let args = vec![
        "-s".to_string(),
        serial.to_string(),
        "shell".to_string(),
        format!("ls -la {}", shq(&list_target)),
    ];
    let (_, out, err) = adb_text(&args, 15000).await?;
    let err_t = err.trim().to_string();
    if out.trim().is_empty() && !err_t.is_empty() {
        return Err(err_t.trim_start_matches("ls: ").to_string());
    }
    let combined = format!("{out}{err}");
    for key in ["No such file or directory", "Permission denied", "Not a directory"] {
        if combined.contains(key) {
            let msg = if !err_t.is_empty() && !err_t.starts_with("total") {
                err_t.clone()
            } else {
                out.lines()
                    .find(|l| l.contains("No such") || l.contains("Permission") || l.contains("Not a directory"))
                    .unwrap_or("")
                    .trim()
                    .to_string()
            };
            let msg = msg.trim_start_matches("ls: ").to_string();
            return Err(if msg.is_empty() { "无法读取目录".to_string() } else { msg });
        }
    }
    let mut entries: Vec<(String, &'static str, i64, String)> = Vec::new();
    for line in out.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with("total ") {
            continue;
        }
        let parts: Vec<&str> = t.split_whitespace().collect();
        if parts.len() < 8 {
            continue;
        }
        let perm = parts[0];
        let first = perm.chars().next().unwrap_or(' ');
        if !"-dlcbps".contains(first) {
            continue;
        }
        let mut name = parts[7..].join(" ");
        if first == 'l' {
            if let Some(idx) = name.find(" -> ") {
                name = name[..idx].to_string();
            }
        }
        if name == "." || name == ".." || name.starts_with('.') {
            continue;
        }
        let is_dir = first == 'd' || first == 'l';
        let size: i64 = if is_dir { -1 } else { parts[4].parse::<i64>().unwrap_or(0) };
        let mtime = format!(
            "{} {}",
            parts.get(5).unwrap_or(&""),
            parts.get(6).unwrap_or(&"")
        )
        .trim()
        .to_string();
        entries.push((name, if is_dir { "dir" } else { "file" }, size, mtime));
    }
    entries.sort_by(|a, b| {
        if a.1 != b.1 {
            return if a.1 == "dir" { std::cmp::Ordering::Less } else { std::cmp::Ordering::Greater };
        }
        natural_cmp(&a.0, &b.0)
    });
    let arr: Vec<Value> = entries
        .into_iter()
        .map(|(name, ty, size, mtime)| json!({"name":name,"type":ty,"size":size,"mtime":mtime}))
        .collect();
    Ok(Value::Array(arr))
}

pub async fn fs_mkdir(serial: &str, p: &str) -> Value {
    match adb_shell(serial, &format!("mkdir -p {}", shq(p)), 10000).await {
        Ok(out) => {
            // sh 里 mkdir 失败会写 stderr，用 adb_text 再确认一次退出码
            let args = vec!["-s".to_string(), serial.to_string(), "shell".to_string(), format!("mkdir -p {}", shq(p))];
            match adb_text(&args, 10000).await {
                Ok((code, o, e)) => {
                    let err = if !e.trim().is_empty() { e.trim().to_string() } else { o.trim().to_string() };
                    if code != 0 {
                        json!({"ok":false,"error": if err.is_empty() { "创建失败".into() } else { err }})
                    } else {
                        let _ = out;
                        json!({"ok":true})
                    }
                }
                Err(e) => json!({"ok":false,"error":e}),
            }
        }
        Err(e) => json!({"ok":false,"error":e}),
    }
}

pub async fn fs_delete(serial: &str, paths: Vec<String>) -> Value {
    if paths.is_empty() {
        return json!({"ok":true});
    }
    let list = paths.iter().map(|p| shq(p)).collect::<Vec<_>>().join(" ");
    let args = vec!["-s".to_string(), serial.to_string(), "shell".to_string(), format!("rm -rf {list}")];
    match adb_text(&args, 20000).await {
        Ok((code, o, e)) => {
            let err = e.trim().to_string();
            if code != 0 || !err.is_empty() {
                let m = if !err.is_empty() { err } else { o.trim().to_string() };
                json!({"ok":false,"error": if m.is_empty() { "删除失败".into() } else { m }})
            } else {
                json!({"ok":true})
            }
        }
        Err(e) => json!({"ok":false,"error":e}),
    }
}

/// 把设备上的单个文件流式读到本地（exec-out cat → 写本地文件），返回 (ok, 字节数, 错误)
async fn cat_to_local_file(
    serial: &str,
    remote: &str,
    local: &str,
    counter: &AtomicU64,
) -> (bool, u64, Option<String>) {
    let args = vec![
        "-s".to_string(),
        serial.to_string(),
        "exec-out".to_string(),
        format!("cat {}", shq(remote)),
    ];
    let mut cmd = adb_command(&args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (false, 0, Some(e.to_string())),
    };
    let mut stdout = match child.stdout.take() {
        Some(s) => s,
        None => return (false, 0, Some("无法读取 adb 输出".into())),
    };
    let err_buf: Arc<StdMutex<String>> = Arc::new(StdMutex::new(String::new()));
    if let Some(mut se) = child.stderr.take() {
        let err_buf = err_buf.clone();
        tokio::spawn(async move {
            let mut b = [0u8; 4096];
            loop {
                match se.read(&mut b).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => err_buf.lock().unwrap().push_str(&String::from_utf8_lossy(&b[..n])),
                }
            }
        });
    }
    let mut out = match tokio::fs::File::create(local).await {
        Ok(f) => f,
        Err(e) => {
            let _ = child.kill().await;
            return (false, 0, Some(format!("写入本地文件失败：{e}")));
        }
    };
    let mut bytes: u64 = 0;
    let mut buf = vec![0u8; 64 * 1024];
    let mut write_err: Option<String> = None;
    loop {
        match stdout.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                bytes += n as u64;
                counter.fetch_add(n as u64, Ordering::Relaxed);
                if let Err(e) = out.write_all(&buf[..n]).await {
                    write_err = Some(format!("写入本地文件失败：{e}"));
                    let _ = child.kill().await;
                    break;
                }
            }
            Err(e) => {
                write_err = Some(e.to_string());
                break;
            }
        }
    }
    let _ = out.flush().await;
    drop(out);
    let code = child.wait().await.ok().and_then(|s| s.code()).unwrap_or(-1);
    if let Some(e) = write_err {
        return (false, bytes, Some(e));
    }
    let e = err_buf.lock().unwrap().trim().to_string();
    if code == 0 && e.is_empty() {
        (true, bytes, None)
    } else {
        let msg = if !e.is_empty() { e } else { format!("读取设备文件失败（退出码 {code}）") };
        (false, bytes, Some(msg))
    }
}

pub async fn fs_pull(
    serial: String,
    remote_paths: Vec<String>,
    local_dir: String,
    id: String,
    emit: Arc<dyn Fn(Value) + Send + Sync>,
) -> Value {
    let _ = std::fs::create_dir_all(&local_dir);
    let send = |ev: Value| {
        let mut v = ev;
        v["serial"] = json!(serial);
        v["id"] = json!(id);
        emit(v);
    };

    struct Task {
        remote: String,
        local: String,
        name: String,
        size: u64,
    }
    struct Plan {
        rp: String,
        base: String,
        kind: &'static str, // file | dir | none
        error: Option<String>,
        tasks: Vec<Task>,
        local_dirs: Vec<String>,
    }
    let mut plans: Vec<Plan> = Vec::new();

    for rp in &remote_paths {
        let clean = rp.trim_end_matches('/').to_string();
        let clean = if clean.is_empty() { "/".to_string() } else { clean };
        let base = clean.rsplit('/').next().unwrap_or("file").to_string();
        let base = if base.is_empty() { "file".to_string() } else { base };
        let probe = adb_shell(
            &serial,
            &format!(
                "if [ -d {} ]; then echo dir; elif [ -e {} ]; then echo file; else echo none; fi",
                shq(&clean),
                shq(&clean)
            ),
            10000,
        )
        .await;
        let kind = match probe {
            Ok(o) => o.trim().lines().last().unwrap_or("").trim().to_string(),
            Err(_) => "none".to_string(),
        };
        if kind == "none" {
            plans.push(Plan { rp: rp.clone(), base, kind: "none", error: Some("文件或目录不存在".into()), tasks: vec![], local_dirs: vec![] });
            continue;
        }
        if kind == "file" {
            let mut size = 0u64;
            if let Ok(o) = adb_shell(&serial, &format!("stat -c %s {}", shq(&clean)), 8000).await {
                size = o.trim().parse::<u64>().unwrap_or(0);
            }
            let local = format!("{}\\{}", local_dir.trim_end_matches(['\\', '/']), base);
            plans.push(Plan {
                rp: rp.clone(),
                base: base.clone(),
                kind: "file",
                error: None,
                tasks: vec![Task { remote: clean.clone(), local, name: base.clone(), size }],
                local_dirs: vec![],
            });
            continue;
        }
        // 目录：find 列出所有子目录与文件
        let list = adb_text(
            &vec![
                "-s".into(),
                serial.clone(),
                "shell".into(),
                format!("echo @@D; find {} -type d 2>/dev/null; echo @@F; find {} -type f 2>/dev/null", shq(&clean), shq(&clean)),
            ],
            60000,
        )
        .await;
        let (code, out) = match list {
            Ok((c, o, _e)) => (c, o),
            Err(e) => {
                plans.push(Plan { rp: rp.clone(), base, kind: "dir", error: Some(e), tasks: vec![], local_dirs: vec![] });
                continue;
            }
        };
        if code != 0 {
            plans.push(Plan { rp: rp.clone(), base, kind: "dir", error: Some("无法列出目录".into()), tasks: vec![], local_dirs: vec![] });
            continue;
        }
        let text = out.replace('\r', "");
        let mut d_part = String::new();
        let mut f_part = String::new();
        if let Some(idx) = text.find("@@F") {
            d_part = text[..idx].to_string();
            f_part = text[idx + 3..].to_string();
        }
        let d_part = d_part.trim_start_matches("@@D").trim_start_matches('\n').to_string();
        let dirs: Vec<String> = d_part.lines().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
        let files: Vec<String> = f_part.lines().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
        let root_local = format!("{}\\{}", local_dir.trim_end_matches(['\\', '/']), base);
        let mut local_dirs = vec![root_local.clone()];
        for d in &dirs {
            let rel = d.strip_prefix(&clean).unwrap_or("").trim_start_matches('/').to_string();
            if !rel.is_empty() {
                local_dirs.push(format!("{}\\{}", root_local, rel.replace('/', "\\")));
            }
        }
        let mut size_map: HashMap<String, u64> = HashMap::new();
        if let Ok((_, st, _)) = adb_text(
            &vec![
                "-s".into(),
                serial.clone(),
                "shell".into(),
                format!("find {} -type f -exec stat -c '%s|%n' {{}} \\; 2>/dev/null", shq(&clean)),
            ],
            30000,
        )
        .await
        {
            for line in st.replace('\r', "").lines() {
                if let Some(i) = line.find('|') {
                    if i > 0 {
                        if let Ok(n) = line[..i].trim().parse::<u64>() {
                            size_map.insert(line[i + 1..].trim().to_string(), n);
                        }
                    }
                }
            }
        }
        let mut tasks: Vec<Task> = Vec::new();
        for f in &files {
            let rel = f.strip_prefix(&clean).unwrap_or("").trim_start_matches('/').to_string();
            if rel.is_empty() {
                continue;
            }
            let local = format!("{}\\{}", root_local, rel.replace('/', "\\"));
            tasks.push(Task {
                remote: f.clone(),
                local,
                name: format!("{base}/{rel}"),
                size: *size_map.get(f).unwrap_or(&0),
            });
        }
        plans.push(Plan { rp: rp.clone(), base, kind: "dir", error: None, tasks, local_dirs });
    }

    let files_total: usize = plans.iter().map(|p| p.tasks.len()).sum();
    let total_bytes: u64 = plans.iter().flat_map(|p| p.tasks.iter()).map(|t| t.size).sum();
    let total_known = total_bytes > 0;
    let mut loaded: u64 = 0;
    let mut files_done: usize = 0;
    let mut last_emit: i64 = 0;
    let mut fails: Vec<(String, String)> = Vec::new();
    let mut results: Vec<Value> = Vec::new();

    let calc_pct = |loaded: u64, files_done: usize| -> u64 {
        if total_known {
            (((loaded as f64 / total_bytes as f64) * 100.0).round() as u64).min(99)
        } else if files_total > 0 {
            (((files_done as f64 / files_total as f64) * 100.0).round() as u64).min(99)
        } else {
            0
        }
    };
    let _ = &calc_pct;

    let total_field: i64 = if total_known { total_bytes as i64 } else { -1 };
    send(json!({"type":"start","value":0,"loaded":0,"total":total_field,"filesDone":0,"filesTotal":files_total}));

    for plan in &plans {
        if plan.kind == "none" {
            let err = plan.error.clone().unwrap_or_else(|| "下载失败".into());
            fails.push((plan.base.clone(), err.clone()));
            results.push(json!({"path":plan.rp,"ok":false,"output":err}));
            continue;
        }
        if let Some(err) = &plan.error {
            fails.push((plan.base.clone(), err.clone()));
            results.push(json!({"path":plan.rp,"ok":false,"output":err}));
            continue;
        }
        if plan.kind == "file" {
            let t = &plan.tasks[0];
            send(json!({"type":"start","name":t.name,"value":calc_pct(loaded, files_done),"loaded":loaded,"total":total_field,"filesDone":files_done,"filesTotal":files_total}));
            let counter = AtomicU64::new(loaded);
            let r = cat_to_local_file(&serial, &t.remote, &t.local, &counter).await;
            loaded = counter.load(Ordering::Relaxed);
            let pct = calc_pct(loaded, files_done);
            files_done += 1;
            if r.0 {
                results.push(json!({"path":plan.rp,"ok":true,"output":format!("已下载 {}（{} 字节）", t.name, r.1)}));
            } else {
                let msg = r.2.clone().unwrap_or_else(|| "下载失败".into());
                fails.push((t.name.clone(), msg.clone()));
                results.push(json!({"path":plan.rp,"ok":false,"output":msg}));
            }
            let mut ev = json!({"type":"file","name":t.name,"ok":r.0,"value":pct,"loaded":loaded,"total":total_field,"filesDone":files_done,"filesTotal":files_total});
            if let Some(e) = &r.2 {
                ev["message"] = json!(e);
            }
            send(ev);
            continue;
        }
        // 目录
        for d in &plan.local_dirs {
            let _ = std::fs::create_dir_all(d);
        }
        let mut dir_fails: Vec<String> = Vec::new();
        let mut pulled: usize = 0;
        for t in &plan.tasks {
            if let Some(parent) = Path::new(&t.local).parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            send(json!({"type":"start","name":t.name,"value":calc_pct(loaded, files_done),"loaded":loaded,"total":total_field,"filesDone":files_done,"filesTotal":files_total}));
            let counter = AtomicU64::new(loaded);
            let r = cat_to_local_file(&serial, &t.remote, &t.local, &counter).await;
            loaded = counter.load(Ordering::Relaxed);
            files_done += 1;
            if r.0 {
                pulled += 1;
            } else {
                let msg = r.2.clone().unwrap_or_else(|| "下载失败".into());
                dir_fails.push(format!("{}: {}", t.name, msg));
                fails.push((t.name.clone(), msg));
            }
            let mut ev = json!({"type":"file","name":t.name,"ok":r.0,"value":calc_pct(loaded, files_done),"loaded":loaded,"total":total_field,"filesDone":files_done,"filesTotal":files_total});
            if let Some(e) = &r.2 {
                ev["message"] = json!(e);
            }
            send(ev);
        }
        let (ok, output) = if dir_fails.is_empty() {
            (true, format!("已下载目录 {}（{pulled} 个文件）", plan.base))
        } else {
            (false, format!("部分文件下载失败：{}", dir_fails[0]))
        };
        results.push(json!({"path":plan.rp,"ok":ok,"output":output}));
    }

    let ok_all = results.iter().all(|r| r.get("ok").and_then(|v| v.as_bool()).unwrap_or(false));
    let ok_files = files_total.saturating_sub(fails.len());
    let summary = if !fails.is_empty() {
        let (n, e) = &fails[0];
        let es: String = e.chars().take(60).collect();
        format!("下载完成：成功 {ok_files} 个，失败 {} 个（{n}：{es}）", fails.len())
    } else {
        format!(
            "已下载 {files_total} 个文件（{}）到 {local_dir}",
            fmt_size(if total_known { total_bytes as f64 } else { loaded as f64 })
        )
    };
    let fails_json: Vec<Value> = fails.iter().map(|(n, e)| json!({"name":n,"error":e})).collect();
    send(json!({"type":"done","ok":ok_all,"value":100,"loaded":loaded,"total":total_field,"filesDone":files_done,"filesTotal":files_total,"message":summary,"fails":fails_json}));
    let _ = last_emit;
    json!({"ok":ok_all,"results":results})
}

/* ============================================================ 应用管理 ============================================================ */

pub async fn list_apps(serial: &str) -> Result<Value, String> {
    let a1 = vec!["-s".to_string(), serial.to_string(), "shell".to_string(), "pm list packages -3 --show-versioncode".to_string()];
    let a2 = vec![
        "-s".to_string(),
        serial.to_string(),
        "shell".to_string(),
        "dumpsys package | grep -E '^  Package \\[|versionName='".to_string(),
    ];
    let (r1, r2) = tokio::join!(adb_text(&a1, 30000), adb_text(&a2, 30000));
    let out1 = r1.map(|x| x.1).unwrap_or_default();
    let out2 = r2.map(|x| x.1).unwrap_or_default();

    let mut vc: Vec<(String, String)> = Vec::new();
    let mut vmap: HashMap<String, String> = HashMap::new();
    for line in out1.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("package:") {
            let mut it = rest.split_whitespace();
            if let Some(pkg) = it.next() {
                let mut code = String::new();
                for tok in it {
                    if let Some(c) = tok.strip_prefix("versionCode:") {
                        code = c.to_string();
                    }
                }
                if !code.is_empty() {
                    vc.push((pkg.to_string(), code));
                }
            }
        }
    }
    let mut cur = String::new();
    for line in out2.lines() {
        let t = line.trim_start();
        if let Some(rest) = t.strip_prefix("Package [") {
            if let Some(end) = rest.find(']') {
                cur = rest[..end].to_string();
                continue;
            }
        }
        if let Some(v) = t.strip_prefix("versionName=") {
            if !cur.is_empty() {
                vmap.insert(cur.clone(), v.trim().to_string());
            }
        }
    }
    let mut apps: Vec<(String, String, String)> = vc
        .into_iter()
        .map(|(pkg, code)| {
            let vn = vmap.get(&pkg).cloned().unwrap_or_default();
            (pkg, vn, code)
        })
        .collect();
    apps.sort_by(|a, b| natural_cmp(&a.0, &b.0));
    let arr: Vec<Value> = apps
        .into_iter()
        .map(|(pkg, vn, code)| json!({"pkg":pkg,"versionName":vn,"versionCode":code}))
        .collect();
    Ok(Value::Array(arr))
}

fn valid_pkg(pkg: &str) -> bool {
    if pkg.is_empty() {
        return false;
    }
    let mut segs = 0;
    for seg in pkg.split('.') {
        if seg.is_empty() || !seg.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return false;
        }
        segs += 1;
    }
    segs >= 2
}

pub async fn app_action(serial: &str, action: &str, pkg_raw: &str) -> Value {
    let pkg = pkg_raw.trim();
    if !valid_pkg(pkg) {
        return json!({"ok":false,"output":"非法包名"});
    }
    let cmd = match action {
        "start" => format!("monkey -p {pkg} -c android.intent.category.LAUNCHER 1"),
        "stop" => format!("am force-stop {pkg}"),
        "clear" => format!("pm clear {pkg}"),
        "uninstall" => format!("pm uninstall {pkg}"),
        _ => return json!({"ok":false,"output":"未知操作"}),
    };
    let args = vec!["-s".to_string(), serial.to_string(), "shell".to_string(), cmd];
    match adb_text(&args, 30000).await {
        Ok((code, o, e)) => {
            let output = format!("{o}\n{e}").trim().to_string();
            let ok = match action {
                "start" => output.contains("Events injected: 1") || {
                    let norm: String = output.split_whitespace().collect::<Vec<_>>().join(" ");
                    norm.contains("Events injected: 1")
                },
                "clear" | "uninstall" => output.contains("Success"),
                "stop" => code == 0 && !output.contains("Error") && !output.to_lowercase().contains("exception"),
                _ => code == 0,
            };
            let out = if output.is_empty() {
                if ok { "OK".to_string() } else { format!("退出码 {code}") }
            } else {
                output
            };
            json!({"ok":ok,"output":out})
        }
        Err(e) => json!({"ok":false,"output":e}),
    }
}

/* ============================================================ 性能监控 ============================================================ */

const PERF_CMD: &str = "cat /proc/stat; echo @@mem; head -3 /proc/meminfo; echo @@batt; dumpsys battery | grep -E 'level|temperature'";

struct CpuSamples {
    total: f64,
    idle: f64,
    cores: Vec<(i64, f64, f64)>,
}

fn parse_cpu(out: &str) -> CpuSamples {
    let mut total = 0.0;
    let mut idle = 0.0;
    let mut cores = Vec::new();
    for line in out.lines() {
        let t = line.trim();
        if !t.starts_with("cpu") {
            continue;
        }
        let mut it = t.split_whitespace();
        let name = it.next().unwrap_or("");
        let nums: Vec<f64> = it.map(|x| x.parse::<f64>().unwrap_or(0.0)).collect();
        let sum: f64 = nums.iter().take(8).sum();
        let idl = nums.get(3).copied().unwrap_or(0.0) + nums.get(4).copied().unwrap_or(0.0);
        if name == "cpu" {
            total = sum;
            idle = idl;
        } else if let Ok(id) = name[3..].parse::<i64>() {
            cores.push((id, sum, idl));
        }
    }
    CpuSamples { total, idle, cores }
}

fn pct(t1: f64, i1: f64, t2: f64, i2: f64) -> f64 {
    let dt = t2 - t1;
    let di = i2 - i1;
    if dt <= 0.0 {
        return 0.0;
    }
    ((1.0 - di / dt) * 100.0).round().clamp(0.0, 100.0)
}

fn find_num(s: &str, key: &str) -> Option<f64> {
    let i = s.find(key)?;
    let rest = &s[i + key.len()..];
    let num: String = rest
        .chars()
        .skip_while(|c| c.is_whitespace())
        .take_while(|c| c.is_ascii_digit() || *c == '-' || *c == '.')
        .collect();
    num.parse::<f64>().ok()
}

pub async fn perf_sample(serial: &str, fps: u32) -> Value {
    let a = adb_shell(serial, PERF_CMD, 8000).await.unwrap_or_default();
    tokio::time::sleep(Duration::from_millis(350)).await;
    let b = adb_shell(serial, PERF_CMD, 8000).await.unwrap_or_default();

    let sa = parse_cpu(&a);
    let sb = parse_cpu(&b);
    let cpu = pct(sa.total, sa.idle, sb.total, sb.idle);
    let cores: Vec<f64> = sb
        .cores
        .iter()
        .map(|(id, t, i)| {
            sa.cores
                .iter()
                .find(|(x, _, _)| x == id)
                .map(|(_, t0, i0)| pct(*t0, *i0, *t, *i))
                .unwrap_or(0.0)
        })
        .collect();

    let batt_part = b.split("@@batt").nth(1).unwrap_or("");
    let mem_part = b.split("@@mem").nth(1).unwrap_or("").split("@@batt").next().unwrap_or("");
    let tot_kb = find_num(mem_part, "MemTotal:").unwrap_or(0.0);
    let avail_kb = find_num(mem_part, "MemAvailable:").unwrap_or(0.0);
    let level = find_num(batt_part, "level:").unwrap_or(0.0);
    let temp = find_num(batt_part, "temperature:").unwrap_or(0.0);
    json!({
        "cpu": cpu,
        "cores": cores,
        "memUsedGB": ((tot_kb - avail_kb) / 1048576.0).max(0.0),
        "memTotalGB": tot_kb / 1048576.0,
        "battery": level as i64,
        "temp": temp / 10.0,
        "fps": fps,
    })
}

/* ============================================================ 截屏 / 保存 ============================================================ */

pub async fn take_screenshot(serial: &str) -> Result<Value, String> {
    let dir = settings::ensure_screenshot_dir()?;
    let file = format!("{}\\screenshot_{}_{}.png", dir.trim_end_matches(['\\', '/']), safe_name(serial), stamp());
    let args = vec!["-s".to_string(), serial.to_string(), "exec-out".to_string(), "screencap".to_string(), "-p".to_string()];
    let r = adb_raw(&args, 20000).await?;
    let is_png = r.code == 0 && r.stdout.len() > 100 && r.stdout[0] == 0x89 && r.stdout[1] == 0x50 && r.stdout[2] == 0x4e && r.stdout[3] == 0x47;
    if is_png {
        std::fs::write(&file, &r.stdout).map_err(|e| format!("写入截图失败: {e}"))?;
        return Ok(json!({"path":file,"bytes":r.stdout.len()}));
    }
    let tmp = "/sdcard/.devicedesk_shot.png";
    let s1 = adb_text(&vec!["-s".into(), serial.to_string(), "shell".into(), format!("screencap -p {tmp}")], 20000).await?;
    if s1.0 != 0 {
        let m = if !s1.2.trim().is_empty() { s1.2.trim().to_string() } else { s1.1.trim().to_string() };
        return Err(if m.is_empty() { "screencap 失败".into() } else { m });
    }
    let counter = AtomicU64::new(0);
    let pulled = cat_to_local_file(serial, tmp, &file, &counter).await;
    let _ = adb_shell(serial, &format!("rm -f {tmp}"), 5000).await;
    if !pulled.0 {
        return Err(pulled.2.unwrap_or_else(|| "拉取截图失败".into()));
    }
    Ok(json!({"path":file,"bytes":pulled.1}))
}

/// 把 PNG 写入 Windows 剪贴板（用 PowerShell / STA 线程调 System.Windows.Forms.Clipboard.SetImage）
pub async fn copy_png_to_clipboard(path: String) -> bool {
    let ps = format!(
        "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $img=[System.Drawing.Image]::FromFile('{}'); [System.Windows.Forms.Clipboard]::SetImage($img); $img.Dispose()",
        path.replace('\'', "''")
    );
    let mut cmd = tokio::process::Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", &ps]);
    cmd.stdout(Stdio::null()).stderr(Stdio::null()).stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    match tokio::time::timeout(Duration::from_millis(8000), cmd.status()).await {
        Ok(Ok(s)) => s.success(),
        _ => false,
    }
}

pub fn save_recording(serial: &str, ext: &str, data: Vec<u8>) -> Value {
    let custom = settings::custom_screenshot_dir();
    let dir = if !custom.is_empty() {
        custom
    } else {
        settings::videos_dir().to_string_lossy().to_string()
    };
    let _ = std::fs::create_dir_all(&dir);
    let safe_ext: String = ext.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let safe_ext = if safe_ext.is_empty() { "webm".to_string() } else { safe_ext.to_lowercase() };
    let file = format!("{}\\record_{}_{}.{}", dir.trim_end_matches(['\\', '/']), safe_name(serial), stamp(), safe_ext);
    match std::fs::write(&file, &data) {
        Ok(_) => json!({"ok":true,"path":file,"bytes":data.len()}),
        Err(e) => json!({"ok":false,"error":e.to_string()}),
    }
}

pub fn save_text_file(path: &str, content: &str) -> Value {
    match std::fs::write(path, content.as_bytes()) {
        Ok(_) => json!({"path":path,"bytes":content.len()}),
        Err(e) => json!({"error": e.to_string()}),
    }
}

/* ============================================================ adb 网络连接：远程地址 / 配对 / mDNS ============================================================ */

fn valid_hostport(addr: &str) -> bool {
    let idx = match addr.rfind(':') {
        Some(i) => i,
        None => return false,
    };
    let host = &addr[..idx];
    let port = &addr[idx + 1..];
    if host.is_empty() || port.is_empty() || port.len() > 5 || !port.chars().all(|c| c.is_ascii_digit()) {
        return false;
    }
    if port.parse::<u32>().map(|n| n > 65535 || n == 0).unwrap_or(true) {
        return false;
    }
    host.chars().all(|c| c.is_ascii_alphanumeric() || "_.-[]".contains(c))
}

pub async fn adb_connect(addr_raw: &str) -> Value {
    let mut addr = addr_raw.trim().to_string();
    let lower = addr.to_lowercase();
    if lower.starts_with("adb connect ") {
        addr = addr[12..].trim().to_string();
    }
    if !valid_hostport(&addr) {
        return json!({"ok":false,"output":"地址格式应为 IP:端口，例如 192.168.1.100:5555"});
    }
    let args = vec!["connect".to_string(), addr];
    match adb_text(&args, 15000).await {
        Ok((code, o, e)) => {
            let output = format!("{o}{e}").trim().to_string();
            let l = output.to_lowercase();
            let ok = (l.contains("connected to")) && !l.contains("cannot connect") && !l.contains("failed to connect") && !l.contains("unable to connect") && !l.contains("refused");
            json!({"ok":ok,"output": if output.is_empty() { if ok { "connected".into() } else { format!("adb 退出码 {code}") } } else { output }})
        }
        Err(e) => json!({"ok":false,"output":e}),
    }
}

pub async fn adb_pair(addr_raw: &str, code_raw: &str) -> Value {
    let addr = addr_raw.trim().to_string();
    let code = code_raw.trim().to_string();
    if !valid_hostport(&addr) {
        return json!({"ok":false,"output":"配对地址格式不正确"});
    }
    if code.is_empty() || code.len() > 64 || code.chars().any(|c| c.is_whitespace() || (c as u32) < 0x20) {
        return json!({"ok":false,"output":"配对码格式不正确"});
    }
    let args = vec!["pair".to_string(), addr, code];
    match adb_text(&args, 25000).await {
        Ok((_code, o, e)) => {
            let output = format!("{o}{e}").trim().to_string();
            json!({"ok": output.to_lowercase().contains("successfully paired"), "output": output})
        }
        Err(e) => json!({"ok":false,"output":e}),
    }
}

pub async fn adb_mdns_services() -> Value {
    let args = vec!["mdns".to_string(), "services".to_string()];
    let out = adb_text(&args, 8000).await.map(|x| x.1).unwrap_or_default();
    let mut list: Vec<Value> = Vec::new();
    for line in out.lines() {
        let t = line.trim();
        if !t.contains("_adb-tls-") {
            continue;
        }
        let tokens: Vec<&str> = t.split_whitespace().collect();
        let type_idx = match tokens.iter().position(|x| x.starts_with("_adb-tls-")) {
            Some(i) => i,
            None => continue,
        };
        let ty = tokens[type_idx];
        let host_port = tokens[tokens.len() - 1];
        let (host, port) = match host_port.rfind(':') {
            Some(i) => (&host_port[..i], &host_port[i + 1..]),
            None => continue,
        };
        let port: u32 = match port.parse() {
            Ok(p) => p,
            Err(_) => continue,
        };
        let name = if type_idx > 0 { tokens[..type_idx].join(" ") } else { host_port.to_string() };
        list.push(json!({"name":name,"type":ty,"host":host,"port":port}));
    }
    Value::Array(list)
}