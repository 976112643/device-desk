// 设备发现与信息采集：adb devices -l 枚举 + adb shell 采集属性（逻辑与 Electron 版 main/devices.ts 对齐）
use crate::adb::{adb_shell, adb_text};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub serial: String,
    pub model: String,
    pub brand: String,
    pub android: String,
    pub api: String,
    pub conn: String,
    pub resolution: String,
    pub density: String,
    pub battery: i32,
    pub temp: String,
    pub ip: String,
    pub abi: String,
    pub storage: String,
    pub ram: String,
    pub kernel: String,
    pub patch: String,
    pub uptime: String,
    pub wakefulness: String,
    pub online: bool,
    #[serde(default)]
    pub hwid: Option<String>,
}

const INFO_CMD: &str = "echo @@model; getprop ro.product.model; echo @@hwid; getprop ro.serialno; echo @@brand; getprop ro.product.brand; echo @@android; getprop ro.build.version.release; echo @@api; getprop ro.build.version.sdk; echo @@abi; getprop ro.product.cpu.abi; echo @@kernel; uname -r; echo @@patch; getprop ro.build.version.security_patch; echo @@res; wm size; echo @@den; wm density; echo @@batt; dumpsys battery | grep -E 'level|temperature'; echo @@mem; head -3 /proc/meminfo; echo @@storage; df -h /data | tail -1; echo @@ip; ip -4 addr show wlan0 2>/dev/null | grep inet; echo @@wake; dumpsys power | grep -E 'mWakefulness='; echo @@uptime; cat /proc/uptime; echo @@end";

fn is_wifi(serial: &str) -> bool {
    serial.contains(':') || serial.contains("_adb-tls-connect") || serial.contains("_adb-tls-pairing")
}

pub fn minimal_info(serial: &str) -> DeviceInfo {
    DeviceInfo {
        serial: serial.to_string(),
        model: serial.to_string(),
        brand: String::new(),
        android: "—".into(),
        api: "—".into(),
        conn: if is_wifi(serial) { "wifi".into() } else { "usb".into() },
        resolution: "—".into(),
        density: "—".into(),
        battery: 0,
        temp: "—".into(),
        ip: if serial.contains(':') {
            serial.split(':').next().unwrap_or("—").to_string()
        } else {
            "—".into()
        },
        abi: "—".into(),
        storage: "—".into(),
        ram: "—".into(),
        kernel: "—".into(),
        patch: "—".into(),
        uptime: "—".into(),
        wakefulness: "—".into(),
        online: true,
        hwid: None,
    }
}

fn parse_sections(out: &str) -> HashMap<String, String> {
    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    let mut cur = String::new();
    for raw in out.lines() {
        let line = raw.trim();
        if let Some(rest) = line.strip_prefix("@@") {
            if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                cur = rest.to_string();
                map.entry(cur.clone()).or_default();
                continue;
            }
        }
        if !cur.is_empty() {
            map.entry(cur.clone()).or_default().push(raw.to_string());
        }
    }
    map.into_iter()
        .map(|(k, v)| (k, v.join("\n").trim().to_string()))
        .collect()
}

fn field(s: &HashMap<String, String>, k: &str) -> String {
    s.get(k)
        .map(|v| v.lines().next().unwrap_or("").trim().to_string())
        .unwrap_or_default()
}

fn find_after<'a>(hay: &'a str, needle: &str) -> Option<&'a str> {
    hay.find(needle).map(|i| &hay[i + needle.len()..])
}

fn take_digits(s: &str) -> String {
    s.trim_start().chars().take_while(|c| c.is_ascii_digit()).collect()
}

fn parse_dim(s: &str) -> Option<(u32, u32)> {
    let t = s.trim_start();
    let w: String = t.chars().take_while(|c| c.is_ascii_digit()).collect();
    if w.is_empty() {
        return None;
    }
    let after = &t[w.len()..];
    let after = after.strip_prefix('x').or_else(|| after.strip_prefix('×'))?;
    let h: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
    if h.is_empty() {
        return None;
    }
    Some((w.parse().ok()?, h.parse().ok()?))
}

fn fmt_uptime(raw: &str) -> String {
    let first = raw.split_whitespace().next().unwrap_or("0");
    let sec: f64 = first.parse().unwrap_or(0.0);
    if !sec.is_finite() || sec <= 0.0 {
        return "—".into();
    }
    let sec = sec as i64;
    let d = sec / 86400;
    let h = (sec % 86400) / 3600;
    let m = (sec % 3600) / 60;
    if d > 0 {
        format!("{d} 天 {h} 小时")
    } else if h > 0 {
        format!("{h} 小时 {m} 分")
    } else {
        format!("{m} 分钟")
    }
}

pub async fn fetch_device_info(serial: &str) -> Result<DeviceInfo, String> {
    let out = adb_shell(serial, INFO_CMD, 12000).await?;
    let s = parse_sections(&out);
    let model = field(&s, "model");
    let mut info = minimal_info(serial);
    if model.is_empty() {
        return Err("adb 获取设备信息失败".into());
    }
    info.model = model;
    let hwid = field(&s, "hwid");
    if !hwid.is_empty() && !hwid.contains(char::is_whitespace) {
        info.hwid = Some(hwid);
    }
    let brand = field(&s, "brand");
    if !brand.is_empty() {
        info.brand = brand;
    }
    let android = field(&s, "android");
    if !android.is_empty() {
        info.android = android;
    }
    let api = field(&s, "api");
    if !api.is_empty() {
        info.api = api;
    }
    let abi = field(&s, "abi");
    if !abi.is_empty() {
        info.abi = abi;
    }
    let kernel = field(&s, "kernel");
    if !kernel.is_empty() {
        info.kernel = kernel;
    }
    let patch = field(&s, "patch");
    if !patch.is_empty() {
        info.patch = patch;
    }
    if let Some(w) = find_after(&s.get("wake").cloned().unwrap_or_default(), "mWakefulness=") {
        let name: String = w.chars().take_while(|c| c.is_ascii_alphanumeric()).collect();
        if !name.is_empty() {
            info.wakefulness = name;
        }
    }
    if let Some(up) = s.get("uptime") {
        info.uptime = fmt_uptime(up);
    }
    if let Some(res) = s.get("res") {
        let cand = find_after(res, "Override size:")
            .and_then(parse_dim)
            .or_else(|| find_after(res, "Physical size:").and_then(parse_dim));
        if let Some((w, h)) = cand {
            info.resolution = format!("{w} × {h}");
        }
    }
    if let Some(den) = s.get("den") {
        let cand = find_after(den, "Override density:")
            .map(take_digits)
            .filter(|v| !v.is_empty())
            .or_else(|| find_after(den, "Physical density:").map(take_digits).filter(|v| !v.is_empty()));
        if let Some(d) = cand {
            info.density = format!("{d} dpi");
        }
    }
    if let Some(batt) = s.get("batt") {
        if let Some(lv) = find_after(batt, "level:").map(take_digits) {
            if !lv.is_empty() {
                info.battery = lv.parse().unwrap_or(0);
            }
        }
        if let Some(tp) = find_after(batt, "temperature:") {
            let t = tp.trim_start();
            let neg = t.starts_with('-');
            let num: String = t.trim_start_matches('-').chars().take_while(|c| c.is_ascii_digit()).collect();
            if !num.is_empty() {
                let v: f64 = num.parse().unwrap_or(0.0) * if neg { -1.0 } else { 1.0 };
                info.temp = format!("{:.1}℃", v / 10.0);
            }
        }
    }
    if let Some(mem) = s.get("mem") {
        let total = find_after(mem, "MemTotal:").map(take_digits).and_then(|v| v.parse::<f64>().ok());
        let avail = find_after(mem, "MemAvailable:")
            .map(take_digits)
            .and_then(|v| v.parse::<f64>().ok())
            .or_else(|| find_after(mem, "MemFree:").map(take_digits).and_then(|v| v.parse::<f64>().ok()))
            .unwrap_or(0.0);
        if let Some(tot) = total {
            let total_gb = tot / 1048576.0;
            let used_gb = total_gb - avail / 1048576.0;
            info.ram = format!("{:.1} GB / {:.1} GB", used_gb, total_gb);
        }
    }
    if let Some(st) = s.get("storage") {
        if let Some(line) = st.lines().find(|l| !l.trim().is_empty()) {
            let t: Vec<&str> = line.split_whitespace().collect();
            if t.len() >= 5 {
                info.storage = format!("已用 {} / 共 {}", t[2], t[1]);
            }
        }
    }
    if let Some(ipraw) = s.get("ip") {
        if let Some(rest) = find_after(ipraw, "inet ") {
            let ip: String = rest.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
            if ip.split('.').count() == 4 {
                info.ip = ip;
            }
        }
    }
    Ok(info)
}

/// 向 adb server 查询当前在线设备序列号（state == device）
pub async fn list_online_serials() -> Result<Vec<String>, String> {
    let args = vec!["devices".to_string(), "-l".to_string()];
    let (code, out, err) = adb_text(&args, 8000).await?;
    if code != 0 {
        return Err(format!("adb devices 失败: {}", err.trim()));
    }
    let states = [
        "device",
        "offline",
        "unauthorized",
        "recovery",
        "sideload",
        "bootloader",
        "host",
        "authorizing",
        "connecting",
        "no",
    ];
    let mut list = Vec::new();
    for line in out.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("List of devices") || line.starts_with('*') {
            continue;
        }
        let toks: Vec<&str> = line.split_whitespace().collect();
        if let Some(i) = toks.iter().position(|t| states.contains(t)) {
            // 序列号里可能带空格（例如 mDNS 重复连接的 "xxx (2)._adb-tls-connect._tcp"），所以状态词之前整体作为序列号
            if toks[i] == "device" && i > 0 {
                list.push(toks[..i].join(" "));
            }
        }
    }
    Ok(list)
}

/// 同一台设备多条传输时的代表优先级：USB(0) → ip:port(1) → mDNS 自动连接(2)
fn transport_rank(serial: &str) -> i32 {
    if serial.contains("_adb-tls-connect") || serial.contains(' ') {
        2
    } else if serial.contains(':') {
        1
    } else {
        0
    }
}

pub async fn refresh_all(prev: &[DeviceInfo]) -> Result<Vec<DeviceInfo>, String> {
    let serials = list_online_serials().await?;
    let futs = serials.iter().map(|s| {
        let serial = s.clone();
        async move {
            match fetch_device_info(&serial).await {
                Ok(info) => info,
                Err(_) => prev
                    .iter()
                    .find(|d| d.serial == serial)
                    .cloned()
                    .unwrap_or_else(|| minimal_info(&serial)),
            }
        }
    });
    let results = futures_util::future::join_all(futs).await;

    // 同一台手机可能同时有 USB / ip:port / mDNS 等多条传输：按硬件序列号合并成一张卡片
    let mut by_device: Vec<DeviceInfo> = Vec::new();
    for info in results {
        if !info.online {
            continue;
        }
        let key = info
            .hwid
            .clone()
            .map(|h| format!("hw:{h}"))
            .unwrap_or_else(|| format!("serial:{}", info.serial));
        match by_device.iter_mut().find(|d| {
            let k = d
                .hwid
                .clone()
                .map(|h| format!("hw:{h}"))
                .unwrap_or_else(|| format!("serial:{}", d.serial));
            k == key
        }) {
            Some(cur) => {
                if transport_rank(&info.serial) < transport_rank(&cur.serial) {
                    *cur = info;
                }
            }
            None => by_device.push(info),
        }
    }
    by_device.sort_by(|a, b| a.serial.cmp(&b.serial));
    Ok(by_device)
}