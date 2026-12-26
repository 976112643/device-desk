// 设备投屏助手 · Tauri 版 0.2.0（与 Electron 版 1.3.2 功能对齐）
// 窗口：主窗口（设备列表 + 标签页）/ 独立投屏窗口 / 8 个工具窗口；IPC 走通用 `ipc` 命令（通道名同 Electron 版）
mod adb;
mod appicons;
mod devices;
mod ipc;
mod mirror;
mod settings;
mod tools;
mod ws;

use devices::DeviceInfo;
use mirror::MirrorManager;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tokio::sync::Mutex;

pub struct AppState {
    pub manager: Arc<MirrorManager>,
    pub ws_port: u16,
    pub devices: Mutex<Vec<DeviceInfo>>,
    pub refresh_lock: Mutex<()>,
    pub logcat: tools::LogcatManager,
    pub icons: Arc<appicons::AppIconService>,
    pub always_on_top: std::sync::Mutex<HashMap<String, bool>>,
}

/// 刷新设备列表并广播 devices:changed
pub async fn refresh_and_broadcast(app: &tauri::AppHandle) -> Vec<DeviceInfo> {
    let state = app.state::<AppState>();
    let _g = state.refresh_lock.lock().await;
    let prev = state.devices.lock().await.clone();
    match devices::refresh_all(&prev).await {
        Ok(list) => {
            *state.devices.lock().await = list.clone();
            let _ = app.emit("devices:changed", &list);
            list
        }
        Err(_) => Vec::new(),
    }
}

/// 每 2 秒轮询一次在线设备集合，有变化就全量刷新并广播（对齐 Electron 的 pollChanged）
async fn poll_loop(app: tauri::AppHandle) {
    let mut last: Vec<String> = Vec::new();
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        let mut serials = devices::list_online_serials().await.unwrap_or_default();
        serials.sort();
        if serials != last {
            last = serials.clone();
            refresh_and_broadcast(&app).await;
        }
    }
}

pub fn run() {
    // 先绑定本地 WebSocket 端口（127.0.0.1 随机端口），再交给 tokio
    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind local ws port");
    let ws_port = std_listener.local_addr().expect("ws addr").port();
    let _ = std_listener.set_nonblocking(true);
    let listener =
        tauri::async_runtime::block_on(async { tokio::net::TcpListener::from_std(std_listener) })
            .expect("tokio listener");
    let manager = Arc::new(MirrorManager::new(ws_port));

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .manage(AppState {
            manager: manager.clone(),
            ws_port,
            devices: Mutex::new(Vec::new()),
            refresh_lock: Mutex::new(()),
            logcat: tools::LogcatManager::new(),
            icons: Arc::new(appicons::AppIconService::new()),
            always_on_top: std::sync::Mutex::new(HashMap::new()),
        })
        .invoke_handler(tauri::generate_handler![ipc::ipc])
        .setup(move |app| {
            let mgr = app.state::<AppState>().manager.clone();
            // 本地 WebSocket 服务（视频/事件）
            tauri::async_runtime::spawn(ws::accept_loop(listener, mgr.clone()));
            // 提前把内嵌的 adb / scrcpy-server / dd_icons.dex 释放到本地目录
            let _ = adb::runtime_dir();
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                refresh_and_broadcast(&handle).await;
                poll_loop(handle).await;
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let label = window.label().to_string();
                let app = window.app_handle().clone();
                ipc::on_window_destroyed(&app, &label);
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::ExitRequested { .. } = event {
                if let Some(state) = app_handle.try_state::<AppState>() {
                    state.logcat.stop_all();
                    let mgr = state.manager.clone();
                    tauri::async_runtime::block_on(async move {
                        let _ =
                            tokio::time::timeout(std::time::Duration::from_secs(4), mgr.stop_all())
                                .await;
                    });
                }
            }
        });
}