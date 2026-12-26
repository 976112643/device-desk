// 设置持久化（%APPDATA%\DeviceDeskTauri\settings.json）与默认目录
use serde_json::{json, Value};
use std::path::PathBuf;

pub fn user_data_dir() -> PathBuf {
    let base = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("DeviceDeskTauri");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn icon_cache_dir() -> PathBuf {
    let dir = user_data_dir().join("icon-cache");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn home() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}

pub fn default_screenshot_dir() -> String {
    home().join("Pictures").join("DeviceDesk").to_string_lossy().to_string()
}

pub fn videos_dir() -> PathBuf {
    let d = home().join("Videos").join("DeviceDesk");
    let _ = std::fs::create_dir_all(&d);
    d
}

fn settings_file() -> PathBuf {
    user_data_dir().join("settings.json")
}

pub fn get_settings() -> Value {
    match std::fs::read_to_string(settings_file()) {
        Ok(s) => serde_json::from_str::<Value>(&s).unwrap_or_else(|_| json!({})),
        Err(_) => json!({}),
    }
}

fn write_settings(v: &Value) {
    let _ = std::fs::write(settings_file(), serde_json::to_string_pretty(v).unwrap_or_default());
}

pub fn refresh_sec() -> u64 {
    get_settings()
        .get("refreshSec")
        .and_then(|v| v.as_u64())
        .filter(|n| (3..=3600).contains(n))
        .unwrap_or(15)
}

/// 自定义截屏目录（空 = 用默认目录）
pub fn custom_screenshot_dir() -> String {
    get_settings()
        .get("screenshotDir")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string()
}

pub fn effective_screenshot_dir() -> String {
    let c = custom_screenshot_dir();
    if c.is_empty() {
        default_screenshot_dir()
    } else {
        c
    }
}

/// 确保截屏/录屏目录存在，返回该目录
pub fn ensure_screenshot_dir() -> Result<String, String> {
    let dir = effective_screenshot_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败: {e}"))?;
    Ok(dir)
}

pub fn nav_collapsed() -> bool {
    get_settings().get("navCollapsed").and_then(|v| v.as_bool()).unwrap_or(false)
}

/// 给渲染层的设置视图（与 Electron 版 settingsView 同形）
pub fn settings_view() -> Value {
    let s = get_settings();
    json!({
        "refreshSec": refresh_sec(),
        "screenshotDir": s.get("screenshotDir").and_then(|v| v.as_str()).unwrap_or(""),
        "effectiveScreenshotDir": effective_screenshot_dir(),
        "defaultScreenshotDir": default_screenshot_dir(),
        "navCollapsed": s.get("navCollapsed").and_then(|v| v.as_bool()).unwrap_or(false),
    })
}

/// 更新设置（只接受白名单字段），返回新的 settingsView
pub fn update_settings(patch: &Value) -> Value {
    let mut s = get_settings();
    if !s.is_object() {
        s = json!({});
    }
    let obj = s.as_object_mut().unwrap();
    if let Some(v) = patch.get("screenshotDir").and_then(|v| v.as_str()) {
        let t = v.trim();
        if t.is_empty() {
            obj.remove("screenshotDir");
        } else {
            obj.insert("screenshotDir".into(), json!(t));
        }
    }
    if let Some(v) = patch.get("refreshSec").and_then(|v| v.as_u64()) {
        let n = v.clamp(3, 3600);
        obj.insert("refreshSec".into(), json!(n));
    }
    if let Some(v) = patch.get("navCollapsed").and_then(|v| v.as_bool()) {
        obj.insert("navCollapsed".into(), json!(v));
    }
    write_settings(&s);
    settings_view()
}