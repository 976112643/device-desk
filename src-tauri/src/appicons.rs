// 应用信息（显示名 + 图标）：把 resources/dd_icons.dex 推到设备，用 app_process 批量导出 index.tsv + PNG，
// 拉回电脑后按设备缓存（%APPDATA%\DeviceDeskTauri\icon-cache\<serial>\），再通过事件 apps:meta 分批补发。
// 与 Electron 版 src/main/appicons.ts 对齐：任何一步失败只写日志并跳过；名称图标只来自 dex，不回退 APK 解析。
use crate::adb::{adb_raw, adb_shell, dd_icons_dex_file};
use crate::settings;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Read;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

const ICON_SIZE: u32 = 96;
const DEX_REMOTE: &str = "/data/local/tmp/dd_icons.dex";
const ZIP_REMOTE: &str = "/data/local/tmp/dd_icons.zip";
const CACHE_VERSION: i64 = 1;
const BATCH: usize = 40;

fn safe_serial(serial: &str) -> String {
    let s = crate::tools::safe_name(serial);
    if s.is_empty() {
        "device".into()
    } else {
        s
    }
}

pub fn cache_dir(serial: &str) -> std::path::PathBuf {
    settings::icon_cache_dir().join(safe_serial(serial))
}

fn is_png(b: &[u8]) -> bool {
    b.len() >= 8 && b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4e && b[3] == 0x47
}

fn is_pkg_name(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.')
}

fn b64_encode(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    let mut i = 0;
    while i + 3 <= data.len() {
        let n = ((data[i] as u32) << 16) | ((data[i + 1] as u32) << 8) | data[i + 2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(T[(n >> 6) as usize & 63] as char);
        out.push(T[n as usize & 63] as char);
        i += 3;
    }
    let rem = data.len() - i;
    if rem == 1 {
        let n = (data[i] as u32) << 16;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((data[i] as u32) << 16) | ((data[i + 1] as u32) << 8);
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(T[(n >> 6) as usize & 63] as char);
        out.push('=');
    }
    out
}

/* ============================================================ 缓存 ============================================================ */

#[derive(Clone, Serialize, Deserialize)]
struct CacheEntry {
    #[serde(default)]
    vc: String,
    #[serde(default)]
    file: String,
    #[serde(default)]
    label: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct CacheMeta {
    version: i64,
    entries: HashMap<String, CacheEntry>,
}

fn meta_file(dir: &std::path::Path) -> std::path::PathBuf {
    dir.join("icons.json")
}

fn read_cache(dir: &std::path::Path) -> Option<CacheMeta> {
    let s = std::fs::read_to_string(meta_file(dir)).ok()?;
    let obj: CacheMeta = serde_json::from_str(&s).ok()?;
    if obj.version != CACHE_VERSION {
        return None;
    }
    Some(obj)
}

fn icon_valid(dir: &std::path::Path, e: Option<&CacheEntry>) -> bool {
    let e = match e {
        Some(e) => e,
        None => return false,
    };
    if e.file.is_empty() {
        return true; // 已知无图标，但名称有效
    }
    if !e
        .file
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "_.@-".contains(c))
    {
        return false;
    }
    let p = dir.join(&e.file);
    match std::fs::metadata(&p) {
        Ok(m) if m.is_file() && m.len() >= 64 => {}
        _ => return false,
    }
    match std::fs::File::open(&p) {
        Ok(mut f) => {
            let mut head = [0u8; 8];
            use std::io::Read as _;
            f.read_exact(&mut head).is_ok() && is_png(&head)
        }
        Err(_) => false,
    }
}

fn vc_matches(cached: &str, live: &str) -> bool {
    if live.is_empty() {
        return true;
    }
    if cached.is_empty() || cached == "0" {
        return true;
    }
    cached == live
}

fn cache_valid_for(dir: &std::path::Path, cache: Option<&CacheMeta>, apps: &[(String, String)]) -> bool {
    let cache = match cache {
        Some(c) => c,
        None => return false,
    };
    for (pkg, vc) in apps {
        match cache.entries.get(pkg) {
            Some(e) => {
                if !vc_matches(&e.vc, vc) || !icon_valid(dir, Some(e)) {
                    return false;
                }
            }
            None => return false,
        }
    }
    true
}

/* ============================================================ zip 解析（中央目录 + inflateRaw） ============================================================ */

fn rd16(b: &[u8], i: usize) -> u16 {
    u16::from_le_bytes([b[i], b[i + 1]])
}
fn rd32(b: &[u8], i: usize) -> u32 {
    u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]])
}

fn read_zip(buf: &[u8]) -> Result<HashMap<String, Vec<u8>>, String> {
    let mut out: HashMap<String, Vec<u8>> = HashMap::new();
    if buf.len() < 22 {
        return Err("zip 损坏：找不到 EOCD".into());
    }
    let min_eocd = buf.len().saturating_sub(22 + 0xffff);
    let mut eocd: Option<usize> = None;
    let mut i = buf.len() - 22;
    loop {
        if rd32(buf, i) == 0x06054b50 {
            eocd = Some(i);
            break;
        }
        if i == min_eocd {
            break;
        }
        i -= 1;
    }
    let eocd = eocd.ok_or("zip 损坏：找不到 EOCD")?;
    let count = rd16(buf, eocd + 10) as usize;
    let mut p = rd32(buf, eocd + 16) as usize;
    for _ in 0..count {
        if p + 46 > buf.len() || rd32(buf, p) != 0x02014b50 {
            return Err("zip 损坏：中央目录异常".into());
        }
        let method = rd16(buf, p + 10);
        let comp_size = rd32(buf, p + 20) as usize;
        let name_len = rd16(buf, p + 28) as usize;
        let extra_len = rd16(buf, p + 30) as usize;
        let comment_len = rd16(buf, p + 32) as usize;
        let local_off = rd32(buf, p + 42) as usize;
        let name = String::from_utf8_lossy(&buf[p + 46..p + 46 + name_len]).to_string();
        p += 46 + name_len + extra_len + comment_len;
        if local_off + 30 > buf.len() || rd32(buf, local_off) != 0x04034b50 {
            return Err("zip 损坏：本地文件头异常".into());
        }
        let l_name_len = rd16(buf, local_off + 26) as usize;
        let l_extra_len = rd16(buf, local_off + 28) as usize;
        let data_off = local_off + 30 + l_name_len + l_extra_len;
        if data_off + comp_size > buf.len() {
            return Err("zip 损坏：数据越界".into());
        }
        let comp = &buf[data_off..data_off + comp_size];
        let data = if method == 0 {
            comp.to_vec()
        } else if method == 8 {
            let mut d = flate2::read::DeflateDecoder::new(comp);
            let mut v = Vec::new();
            d.read_to_end(&mut v).map_err(|e| format!("解压失败: {e}"))?;
            v
        } else {
            return Err(format!("zip 不支持的压缩方式：{method}"));
        };
        out.insert(name, data);
    }
    Ok(out)
}

/// index.tsv：每行 `包名\t应用名\tversionCode`
fn parse_index(text: &str) -> HashMap<String, (String, String)> {
    let mut m = HashMap::new();
    for line in text.lines() {
        if line.is_empty() {
            continue;
        }
        let p: Vec<&str> = line.split('\t').collect();
        let pkg = p.first().copied().unwrap_or("");
        if pkg.is_empty() || !is_pkg_name(pkg) {
            continue;
        }
        let label = p.get(1).map(|s| s.trim().to_string()).unwrap_or_default();
        let vc = p.get(2).map(|s| s.trim().to_string()).unwrap_or_default();
        m.insert(pkg.to_string(), (label, vc));
    }
    m
}

/* ============================================================ 设备侧：推 dex → 运行 → 拉 zip → 写缓存 ============================================================ */

async fn ensure_dex(serial: &str) -> Result<(), String> {
    let local = dd_icons_dex_file();
    if !local.exists() {
        return Err(format!("缺少 {}", local.display()));
    }
    let args = vec![
        "-s".to_string(),
        serial.to_string(),
        "push".to_string(),
        local.to_string_lossy().to_string(),
        DEX_REMOTE.to_string(),
    ];
    let r = adb_raw(&args, 30000).await?;
    if r.code != 0 {
        let msg = if !r.err().trim().is_empty() { r.err() } else { r.out() };
        return Err(format!("push dex 失败：{}", msg.trim().chars().take(160).collect::<String>()));
    }
    Ok(())
}

async fn extract_from_device(serial: &str) -> Result<HashMap<String, Vec<u8>>, String> {
    ensure_dex(serial).await?;
    let t0 = std::time::Instant::now();
    let cmd = format!(
        "CLASSPATH={DEX_REMOTE} app_process /system/bin com.devicedesk.iconhelper.IconHelper {ZIP_REMOTE} {ICON_SIZE}"
    );
    let out = adb_shell(serial, &cmd, 90000).await?;
    if !out.contains("icons_ok=") {
        let flat: String = out.split_whitespace().collect::<Vec<_>>().join(" ");
        return Err(format!("dex 执行失败：{}", flat.chars().take(200).collect::<String>()));
    }
    eprintln!("[appicons] {serial}: dex 输出完成，用时 {}ms", t0.elapsed().as_millis());
    let dir = cache_dir(serial);
    let _ = std::fs::create_dir_all(&dir);
    let zip_local = dir.join("_icons.zip");
    let _ = std::fs::remove_file(&zip_local);
    let args = vec![
        "-s".to_string(),
        serial.to_string(),
        "pull".to_string(),
        ZIP_REMOTE.to_string(),
        zip_local.to_string_lossy().to_string(),
    ];
    let pulled = adb_raw(&args, 60000).await?;
    let res = if pulled.code != 0 || !zip_local.exists() {
        Err(format!(
            "pull zip 失败：{}",
            if !pulled.err().trim().is_empty() { pulled.err() } else { pulled.out() }.trim().chars().take(160).collect::<String>()
        ))
    } else {
        match std::fs::read(&zip_local) {
            Ok(buf) => read_zip(&buf),
            Err(e) => Err(format!("读取 zip 失败: {e}")),
        }
    };
    let _ = std::fs::remove_file(&zip_local);
    res
}

async fn rebuild_cache(serial: &str) -> Result<CacheMeta, String> {
    let dir = cache_dir(serial);
    let entries = extract_from_device(serial).await?;
    let index_text = match entries.get("index.tsv") {
        Some(b) => String::from_utf8_lossy(b).to_string(),
        None => return Err("zip 缺少 index.tsv".into()),
    };
    let index = parse_index(&index_text);
    if index.is_empty() {
        return Err("index.tsv 为空或格式异常".into());
    }
    let _ = std::fs::create_dir_all(&dir);
    let mut meta = CacheMeta { version: CACHE_VERSION, entries: HashMap::new() };
    for (pkg, (label, vc)) in &index {
        meta.entries.insert(pkg.clone(), CacheEntry { vc: vc.clone(), file: String::new(), label: label.clone() });
    }
    let mut ok = 0;
    for (name, data) in &entries {
        if !name.ends_with(".png") {
            continue;
        }
        let pkg = &name[..name.len() - 4];
        if !is_pkg_name(pkg) || !is_png(data) {
            continue;
        }
        let file = format!("{pkg}.png");
        std::fs::write(dir.join(&file), data).map_err(|e| format!("写图标失败: {e}"))?;
        let e = meta.entries.get(pkg).cloned().unwrap_or(CacheEntry { vc: String::new(), file: String::new(), label: String::new() });
        meta.entries.insert(pkg.to_string(), CacheEntry { vc: e.vc, label: e.label, file });
        ok += 1;
    }
    if ok == 0 {
        return Err("zip 里没有可用 PNG".into());
    }
    // 清掉不再属于当前缓存的文件
    let mut keep: std::collections::HashSet<String> = meta.entries.values().map(|e| e.file.clone()).filter(|f| !f.is_empty()).collect();
    keep.insert("icons.json".into());
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for ent in rd.flatten() {
            let n = ent.file_name().to_string_lossy().to_string();
            if !keep.contains(&n) {
                let _ = std::fs::remove_file(ent.path());
            }
        }
    }
    let tmp = dir.join("icons.json.tmp");
    std::fs::write(&tmp, serde_json::to_string(&meta).unwrap_or_default()).map_err(|e| format!("写缓存失败: {e}"))?;
    let _ = std::fs::rename(&tmp, meta_file(&dir));
    eprintln!("[appicons] {serial}: 缓存重建完成，{ok} 个图标 / {} 个包", index.len());
    Ok(meta)
}

/* ============================================================ 对外服务 ============================================================ */

#[derive(Default)]
struct JobState {
    busy: bool,
    next: Option<Vec<(String, String)>>,
}

#[derive(Clone, Default)]
pub struct AppIconService {
    states: Arc<Mutex<HashMap<String, JobState>>>,
}

impl AppIconService {
    pub fn new() -> Self {
        Self::default()
    }

    /// 异步补发某台设备的应用名 + 图标（按批 emit apps:meta）。不抛错、不阻塞调用方。
    pub fn request(self: &Arc<Self>, app: AppHandle, serial: String, apps: Vec<(String, String)>) {
        {
            let mut st = self.states.lock().unwrap();
            let entry = st.entry(serial.clone()).or_default();
            if entry.busy {
                entry.next = Some(apps);
                return;
            }
            entry.busy = true;
        }
        let me = self.clone();
        tokio::spawn(async move { me.run_loop(app, serial, apps).await });
    }

    async fn run_loop(self: Arc<Self>, app: AppHandle, serial: String, first: Vec<(String, String)>) {
        let mut job = Some(first);
        while let Some(apps) = job {
            if let Err(e) = serve(&app, &serial, &apps).await {
                eprintln!("[appicons] {serial}: 跳过图标/应用名（{e}）");
            }
            job = {
                let mut st = self.states.lock().unwrap();
                st.get_mut(&serial).and_then(|s| s.next.take())
            };
        }
        let mut st = self.states.lock().unwrap();
        if let Some(s) = st.get_mut(&serial) {
            s.busy = false;
        }
    }
}

fn emit_meta(app: &AppHandle, serial: &str, apps: Vec<Value>) {
    let _ = app.emit("apps:meta", json!({ "serial": serial, "apps": apps }));
}

async fn serve(app: &AppHandle, serial: &str, apps: &[(String, String)]) -> Result<(), String> {
    let t0 = std::time::Instant::now();
    let dir = cache_dir(serial);
    let mut cache = read_cache(&dir);
    let mut rebuilt = false;
    if !cache_valid_for(&dir, cache.as_ref(), apps) {
        rebuilt = true;
        eprintln!("[appicons] {serial}: 缓存未命中/已过期，重新生成（{} 个应用）", apps.len());
        cache = Some(rebuild_cache(serial).await?);
    }
    let cache = match cache {
        Some(c) => c,
        None => return Ok(()),
    };
    let mut sent = 0;
    let mut batch: Vec<Value> = Vec::new();
    for (pkg, _vc) in apps {
        let e = match cache.entries.get(pkg) {
            Some(e) => e,
            None => continue,
        };
        let mut item = json!({ "pkg": pkg });
        let mut has = false;
        if !e.label.is_empty() && &e.label != pkg {
            item["label"] = json!(e.label);
            has = true;
        }
        if !e.file.is_empty() {
            if let Ok(buf) = std::fs::read(dir.join(&e.file)) {
                if is_png(&buf) {
                    item["icon"] = json!(format!("data:image/png;base64,{}", b64_encode(&buf)));
                    has = true;
                }
            }
        }
        if !has {
            continue;
        }
        batch.push(item);
        sent += 1;
        if batch.len() >= BATCH {
            emit_meta(app, serial, std::mem::take(&mut batch));
        }
    }
    if !batch.is_empty() {
        emit_meta(app, serial, batch);
    }
    eprintln!(
        "[appicons] {serial}: {}，补发 {sent}/{} 项，用时 {}ms",
        if rebuilt { "已重建" } else { "命中缓存" },
        apps.len(),
        t0.elapsed().as_millis()
    );
    Ok(())
}