// 通用 IPC 分发：把 Electron 版 preload 的 api.invoke(channel, ...args) 映射到这里的 match，
// 通道名、参数、返回值形状与 Electron 版 main/index.ts 一一对应。
use crate::mirror::{label_to_serial, mirror_label, ControlMsg};
use crate::settings;
use crate::{appicons, devices, refresh_and_broadcast, tools, AppState};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

fn arg<'a>(args: &'a [Value], i: usize) -> &'a Value {
    args.get(i).unwrap_or(&Value::Null)
}
fn sv(v: &Value) -> String {
    v.as_str().unwrap_or("").to_string()
}
fn bv(v: &Value) -> bool {
    v.as_bool().unwrap_or(false)
}
fn fv(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}

#[tauri::command]
pub async fn ipc(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    channel: String,
    args: Vec<Value>,
) -> Result<Value, String> {
    dispatch(app, window, &state, &channel, &args).await
}

pub async fn dispatch(
    app: AppHandle,
    window: WebviewWindow,
    st: &AppState,
    channel: &str,
    args: &[Value],
) -> Result<Value, String> {
    let label = window.label().to_string();
    match channel {
        /* ---------------- 窗口控制 ---------------- */
        "win:minimize" => {
            let _ = window.minimize();
            Ok(Value::Null)
        }
        "win:toggleMaximize" => {
            if window.is_maximized().unwrap_or(false) {
                let _ = window.unmaximize();
            } else {
                let _ = window.maximize();
            }
            Ok(json!(window.is_maximized().unwrap_or(false)))
        }
        "win:close" => {
            let _ = window.close();
            Ok(Value::Null)
        }
        "win:toggleFullscreen" => {
            let next = !window.is_fullscreen().unwrap_or(false);
            let _ = window.set_fullscreen(next);
            Ok(json!(next))
        }
        "win:isFullscreen" => Ok(json!(window.is_fullscreen().unwrap_or(false))),
        "win:setAlwaysOnTop" => {
            let flag = bv(arg(args, 0));
            let _ = window.set_always_on_top(flag);
            st.always_on_top.lock().unwrap().insert(label, flag);
            Ok(json!(flag))
        }
        "win:isAlwaysOnTop" => Ok(json!(*st
            .always_on_top
            .lock()
            .unwrap()
            .get(&label)
            .unwrap_or(&false))),
        "win:openMirror" => {
            let serial = sv(arg(args, 0));
            open_mirror_window(&app, st, &window, &serial, args.get(1))?;
            Ok(json!({"ok": true}))
        }
        "win:setTitle" => {
            let _ = window.set_title(&sv(arg(args, 0)));
            Ok(json!(true))
        }
        "win:getSize" => {
            let sf = window.scale_factor().unwrap_or(1.0);
            match window.outer_size() {
                Ok(sz) => Ok(json!([(sz.width as f64 / sf).round(), (sz.height as f64 / sf).round()])),
                Err(_) => Ok(json!([0, 0])),
            }
        }
        "win:setSize" => {
            let w = fv(arg(args, 0)).max(100.0).round();
            let h = fv(arg(args, 1)).max(100.0).round();
            let _ = window.set_size(tauri::LogicalSize::new(w, h));
            Ok(json!(true))
        }
        "win:fitAspect" => {
            let w = fv(arg(args, 0));
            let h = fv(arg(args, 1));
            Ok(json!(fit_aspect(&window, w, h)))
        }
        "win:reattachMirror" => {
            let serial = sv(arg(args, 0));
            // 先把主窗口唤起并让它打开该设备标签，再关闭自己
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.unminimize();
                let _ = main.show();
                let _ = main.set_focus();
            }
            refresh_and_broadcast(&app).await;
            let _ = app.emit("ui:openTab", json!(serial));
            let me = window.clone();
            if label == mirror_label(&serial) {
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                    let _ = me.close();
                });
            }
            Ok(json!({"ok": true}))
        }
        "win:openTool" => {
            let serial = sv(arg(args, 0));
            let tool = sv(arg(args, 1));
            let ok = open_tool_window(&app, st, &serial, &tool).is_ok();
            Ok(json!({"ok": ok}))
        }
        "win:startDrag" => {
            let _ = window.start_dragging();
            Ok(Value::Null)
        }

        /* ---------------- 设备 ---------------- */
        "devices:list" => {
            let cached = st.devices.lock().await.clone();
            if cached.is_empty() {
                return Ok(json!(refresh_and_broadcast(&app).await));
            }
            let online: Vec<_> = cached.into_iter().filter(|d| d.online).collect();
            Ok(json!(online))
        }
        "devices:refresh" => Ok(json!(refresh_and_broadcast(&app).await)),
        "devices:info" => {
            let serial = sv(arg(args, 0));
            match devices::fetch_device_info(&serial).await {
                Ok(d) => Ok(json!(d)),
                Err(_) => {
                    let cached = st.devices.lock().await.clone();
                    let hit = cached.into_iter().find(|d| d.serial == serial);
                    Ok(match hit {
                        Some(d) => json!(d),
                        None => Value::Null,
                    })
                }
            }
        }

        /* ---------------- 投屏 ---------------- */
        "mirror:attach" => {
            let serial = sv(arg(args, 0));
            let session = st.manager.get_or_start(&serial).await;
            let status = session.status().await;
            Ok(json!({"ok": true, "status": status, "port": st.ws_port}))
        }
        "mirror:detach" => Ok(json!({"ok": true})),
        "mirror:stop" => {
            let serial = sv(arg(args, 0));
            if let Some(sess) = st.manager.get(&serial).await {
                sess.stop().await;
                st.manager.remove_if_same(&serial, &sess).await;
            }
            Ok(json!({"ok": true}))
        }
        "mirror:control" => {
            let serial = sv(arg(args, 0));
            let msg = arg(args, 1);
            let sess = match st.manager.get(&serial).await {
                Some(s) => s,
                None => return Ok(json!({"ok": false, "error": "投屏会话尚未启动"})),
            };
            let cm: ControlMsg = match serde_json::from_value(msg.clone()) {
                Ok(m) => m,
                Err(e) => return Ok(json!({"ok": false, "error": format!("未知控制消息: {e}")})),
            };
            match sess.control(cm).await {
                Ok(_) => Ok(json!({"ok": true})),
                Err(e) => Ok(json!({"ok": false, "error": e})),
            }
        }
        "mirror:fps" => {
            let serial = sv(arg(args, 0));
            let fps = match st.manager.get(&serial).await {
                Some(s) => s.fps().await,
                None => 0,
            };
            Ok(json!(fps))
        }

        /* ---------------- 工具：logcat ---------------- */
        "logcat:attach" => {
            let serial = sv(arg(args, 0));
            st.logcat.attach(&app, &serial, &label);
            Ok(json!({"ok": true}))
        }
        "logcat:detach" => {
            let serial = sv(arg(args, 0));
            st.logcat.detach(&serial, &label);
            Ok(json!({"ok": true}))
        }

        /* ---------------- 工具：安装 APK ---------------- */
        "install:run" => {
            let serial = sv(arg(args, 0));
            let apk = sv(arg(args, 1));
            let opts = arg(args, 2);
            let r = bv(opts.get("r").unwrap_or(&Value::Null));
            let d = bv(opts.get("d").unwrap_or(&Value::Null));
            let g = bv(opts.get("g").unwrap_or(&Value::Null));
            let app2 = app.clone();
            tauri::async_runtime::spawn(async move {
                tools::install_apk(app2, serial, apk, r, d, g).await;
            });
            Ok(json!({"started": true}))
        }

        /* ---------------- 工具：上传文件 ---------------- */
        "push:run" => {
            let serial = sv(arg(args, 0));
            let files: Vec<String> = args
                .get(1)
                .and_then(|v| v.as_array())
                .map(|a| a.iter().map(|x| sv(x)).collect())
                .unwrap_or_default();
            let target_dir = sv(arg(args, 2));
            let id = sv(arg(args, 3));
            let app2 = app.clone();
            tauri::async_runtime::spawn(async move {
                tools::push_files(app2, serial, files, target_dir, id).await;
            });
            Ok(json!({"started": true}))
        }

        /* ---------------- 工具：文件浏览 ---------------- */
        "fs:list" => {
            let serial = sv(arg(args, 0));
            let p = sv(arg(args, 1));
            tools::fs_list(&serial, &p).await
        }
        "fs:mkdir" => {
            let serial = sv(arg(args, 0));
            let p = sv(arg(args, 1));
            Ok(tools::fs_mkdir(&serial, &p).await)
        }
        "fs:delete" => {
            let serial = sv(arg(args, 0));
            let paths: Vec<String> = args
                .get(1)
                .and_then(|v| v.as_array())
                .map(|a| a.iter().map(|x| sv(x)).collect())
                .unwrap_or_default();
            Ok(tools::fs_delete(&serial, paths).await)
        }
        "fs:pull" => {
            let serial = sv(arg(args, 0));
            let paths: Vec<String> = args
                .get(1)
                .and_then(|v| v.as_array())
                .map(|a| a.iter().map(|x| sv(x)).collect())
                .unwrap_or_default();
            let local_dir = sv(arg(args, 2));
            let id = sv(arg(args, 3));
            let app2 = app.clone();
            let emit = Arc::new(move |ev: Value| {
                let _ = app2.emit("pull:event", ev);
            });
            Ok(tools::fs_pull(serial, paths, local_dir, id, emit).await)
        }

        /* ---------------- 工具：应用管理 ---------------- */
        "apps:list" => {
            let serial = sv(arg(args, 0));
            let list = tools::list_apps(&serial).await?;
            let pairs: Vec<(String, String)> = list
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|x| {
                            (
                                sv(x.get("pkg").unwrap_or(&Value::Null)),
                                sv(x.get("versionCode").unwrap_or(&Value::Null)),
                            )
                        })
                        .collect()
                })
                .unwrap_or_default();
            st.icons.request(app.clone(), serial, pairs);
            Ok(list)
        }
        "apps:action" => {
            let serial = sv(arg(args, 0));
            let action = sv(arg(args, 1));
            let pkg = sv(arg(args, 2));
            Ok(tools::app_action(&serial, &action, &pkg).await)
        }

        /* ---------------- 工具：性能监控 ---------------- */
        "perf:sample" => {
            let serial = sv(arg(args, 0));
            let fps = match st.manager.get(&serial).await {
                Some(s) => s.fps().await,
                None => 0,
            };
            Ok(tools::perf_sample(&serial, fps).await)
        }

        /* ---------------- 工具：ADB 终端 ---------------- */
        "shell:run" => {
            let serial = sv(arg(args, 0));
            let cmd = sv(arg(args, 1));
            let started = Instant::now();
            let a = vec!["-s".to_string(), serial, "shell".to_string(), cmd];
            match crate::adb::adb_text(&a, 60000).await {
                Ok((code, o, e)) => Ok(json!({
                    "ok": code == 0,
                    "code": code,
                    "output": format!("{o}{e}"),
                    "elapsed": started.elapsed().as_millis() as u64,
                })),
                Err(e) => Ok(json!({"ok": false, "code": -1, "output": e, "elapsed": started.elapsed().as_millis() as u64})),
            }
        }

        /* ---------------- 截屏 / 录屏 / 目录 ---------------- */
        "shot:take" => {
            let serial = sv(arg(args, 0));
            match tools::take_screenshot(&serial).await {
                Ok(r) => {
                    let path = sv(r.get("path").unwrap_or(&Value::Null));
                    let copied = tools::copy_png_to_clipboard(path.clone()).await;
                    let mut v = r;
                    v["ok"] = json!(true);
                    v["copied"] = json!(copied);
                    Ok(v)
                }
                Err(e) => Ok(json!({"ok": false, "error": e})),
            }
        }
        "shot:openDir" => match settings::ensure_screenshot_dir() {
            Ok(dir) => {
                let _ = std::process::Command::new("explorer.exe").arg(&dir).spawn();
                Ok(json!({"ok": true, "dir": dir}))
            }
            Err(e) => Ok(json!({"ok": false, "error": e})),
        },
        "record:save" => {
            let serial = sv(arg(args, 0));
            let ext = sv(arg(args, 1));
            let data: Vec<u8> = match args.get(2) {
                Some(Value::Array(a)) => a.iter().map(|x| x.as_u64().unwrap_or(0) as u8).collect(),
                Some(Value::Object(o)) => {
                    // 前端把 Uint8Array 转成 { __b64: "..." } 传过来（见 src/api.ts normalizeArg）
                    if let Some(Value::String(s)) = o.get("__b64") {
                        use base64::Engine as _;
                        base64::engine::general_purpose::STANDARD
                            .decode(s.as_bytes())
                            .unwrap_or_default()
                    } else {
                        let mut v: Vec<(usize, u8)> = o
                            .iter()
                            .filter_map(|(k, val)| k.parse::<usize>().ok().map(|i| (i, val.as_u64().unwrap_or(0) as u8)))
                            .collect();
                        v.sort_by_key(|(i, _)| *i);
                        v.into_iter().map(|(_, b)| b).collect()
                    }
                }
                _ => Vec::new(),
            };
            eprintln!("[record:save] nargs={} shape={}", args.len(), match args.get(2) {
                Some(Value::Array(a)) => format!("array({})", a.len()),
                Some(Value::Object(o)) => format!("object(keys={:?} b64_len={:?})", o.keys().take(4).collect::<Vec<_>>(), matches!(o.get("__b64"), Some(Value::String(s)) if { let _ = s; true })),
                Some(Value::String(s)) => format!("string({})", s.len()),
                Some(other) => format!("other({other})"),
                None => "none".into(),
            });
            eprintln!("[record:save] bytes={}", data.len());
            Ok(tools::save_recording(&serial, &ext, data))
        }
        "clipboard:readText" => {
            let t = tokio::task::spawn_blocking(|| match arboard::Clipboard::new() {
                Ok(mut c) => c.get_text().unwrap_or_default(),
                Err(_) => String::new(),
            })
            .await
            .unwrap_or_default();
            Ok(json!(t))
        }
        "clipboard:writeText" => {
            let text = sv(arg(args, 0));
            let ok = tokio::task::spawn_blocking(move || match arboard::Clipboard::new() {
                Ok(mut c) => c.set_text(text).is_ok(),
                Err(_) => false,
            })
            .await
            .unwrap_or(false);
            Ok(json!(ok))
        }

        /* ---------------- adb 网络连接 ---------------- */
        "adb:connect" => Ok(tools::adb_connect(&sv(arg(args, 0))).await),
        "adb:pair" => Ok(tools::adb_pair(&sv(arg(args, 0)), &sv(arg(args, 1))).await),
        "adb:mdns" => Ok(tools::adb_mdns_services().await),

        /* ---------------- 对话框 / 文件 ---------------- */
        "dialog:pickFiles" => {
            let opts = arg(args, 0).clone();
            let multi = bv(opts.get("multi").unwrap_or(&Value::Null));
            let filters: Vec<(String, Vec<String>)> = opts
                .get("filters")
                .and_then(|f| f.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|f| {
                            (
                                sv(f.get("name").unwrap_or(&Value::Null)),
                                f.get("extensions")
                                    .and_then(|e| e.as_array())
                                    .map(|a| a.iter().map(|x| sv(x)).collect())
                                    .unwrap_or_default(),
                            )
                        })
                        .collect()
                })
                .unwrap_or_default();
            let files = tokio::task::spawn_blocking(move || {
                let mut d = rfd::FileDialog::new();
                for (name, exts) in &filters {
                    let ex: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
                    d = d.add_filter(name, &ex);
                }
                let r = if multi { d.pick_files() } else { d.pick_file().map(|p| vec![p]) };
                r.unwrap_or_default()
                    .into_iter()
                    .map(|p| p.to_string_lossy().to_string())
                    .collect::<Vec<_>>()
            })
            .await
            .unwrap_or_default();
            Ok(json!(files))
        }
        "dialog:pickDirectory" => {
            let dir = tokio::task::spawn_blocking(move || {
                rfd::FileDialog::new().pick_folder().map(|p| p.to_string_lossy().to_string())
            })
            .await
            .unwrap_or(None);
            Ok(match dir {
                Some(d) => json!(d),
                None => Value::Null,
            })
        }
        "dialog:saveText" => {
            let default_name = sv(arg(args, 0));
            let content = sv(arg(args, 1));
            let picked = tokio::task::spawn_blocking(move || {
                let docs = std::env::var_os("USERPROFILE")
                    .map(std::path::PathBuf::from)
                    .unwrap_or_default()
                    .join("Documents");
                rfd::FileDialog::new()
                    .set_directory(docs)
                    .set_file_name(&default_name)
                    .add_filter("文本文件", &["txt", "log"])
                    .add_filter("所有文件", &["*"])
                    .save_file()
                    .map(|p| p.to_string_lossy().to_string())
            })
            .await
            .unwrap_or(None);
            match picked {
                Some(path) => Ok(tools::save_text_file(&path, &content)),
                None => Ok(Value::Null),
            }
        }
        "app:showInFolder" => {
            let p = sv(arg(args, 0));
            let _ = std::process::Command::new("explorer.exe")
                .arg(format!("/select,{p}"))
                .spawn();
            Ok(json!(true))
        }

        /* ---------------- 设置 ---------------- */
        "settings:get" => Ok(settings::settings_view()),
        "settings:set" => {
            let v = settings::update_settings(arg(args, 0));
            let _ = app.emit("settings:changed", &v);
            Ok(v)
        }

        /* ---------------- 环境信息 ---------------- */
        "app:info" => {
            let adb_ver = crate::adb::adb_text(&["version".to_string()], 8000)
                .await
                .ok()
                .map(|x| {
                    let s = format!("{}{}", x.1, x.2);
                    s.split("Version").nth(1).map(|r| {
                        r.trim()
                            .chars()
                            .take_while(|c| c.is_ascii_digit() || *c == '.')
                            .collect::<String>()
                    })
                    .unwrap_or_default()
                })
                .unwrap_or_default();
            Ok(json!({
                "appVersion": env!("CARGO_PKG_VERSION"),
                "electron": "Tauri 2",
                "chrome": "",
                "node": "",
                "adbVersion": adb_ver,
                "scrcpyServer": "4.1",
                "maxSize": "0",
            }))
        }

        other => Err(format!("未知通道: {other}")),
    }
}

/* ============================================================ 窗口创建 ============================================================ */

fn device_model(st: &AppState, serial: &str) -> String {
    // 同步读取缓存（try_lock 避免阻塞）
    if let Ok(guard) = st.devices.try_lock() {
        if let Some(d) = guard.iter().find(|d| d.serial == serial) {
            return d.model.clone();
        }
    }
    serial.to_string()
}

fn monitor_rect(window: &WebviewWindow) -> (f64, f64, f64, f64, f64) {
    // 返回 (wa_x, wa_y, wa_w, wa_h, scale)：逻辑坐标
    match window.current_monitor() {
        Ok(Some(m)) => {
            let sf = m.scale_factor();
            let pos = m.position();
            let size = m.size();
            (
                pos.x as f64 / sf,
                pos.y as f64 / sf,
                size.width as f64 / sf,
                size.height as f64 / sf,
                sf,
            )
        }
        _ => (0.0, 0.0, 1920.0, 1080.0, 1.0),
    }
}

fn open_mirror_window(
    app: &AppHandle,
    st: &AppState,
    caller: &WebviewWindow,
    serial: &str,
    pos: Option<&Value>,
) -> Result<(), String> {
    let label = mirror_label(serial);
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let model = device_model(st, serial);
    // 锚点：拖出标签时的鼠标位置（相对调用窗口），否则用调用窗口中心
    let mut anchor: Option<(f64, f64)> = None;
    if let Some(p) = pos {
        let px = p.get("x").and_then(|v| v.as_f64());
        let py = p.get("y").and_then(|v| v.as_f64());
        if let (Some(x), Some(y)) = (px, py) {
            if let Ok(op) = caller.outer_position() {
                let sf = caller.scale_factor().unwrap_or(1.0);
                anchor = Some((op.x as f64 / sf + x, op.y as f64 / sf + y));
            }
        }
    }
    let (wa_x, wa_y, wa_w, wa_h, _sf) = monitor_rect(caller);
    let (ax, ay) = anchor.unwrap_or_else(|| {
        let op = caller.outer_position().ok();
        let osz = caller.outer_size().ok();
        let sf = caller.scale_factor().unwrap_or(1.0);
        match (op, osz) {
            (Some(p), Some(s)) => (
                p.x as f64 / sf + s.width as f64 / sf / 2.0,
                p.y as f64 / sf + 40.0,
            ),
            _ => (wa_x + wa_w / 2.0, wa_y + 120.0),
        }
    });
    let x = ax.min(wa_x + wa_w - 460.0).max(wa_x).max(ax - 72.0);
    let y = ay.min(wa_y + wa_h - 480.0).max(wa_y).max(ay - 16.0);
    let xx = x.round();
    let yy = y.round();
    let init_h = (wa_y + wa_h - yy).clamp(480.0, 860.0);

    let url = WebviewUrl::App(
        format!("index.html?win=mirror&serial={}", urlencoding::encode(serial)).into(),
    );
    let win = WebviewWindowBuilder::new(app, &label, url)
        .title(format!("{model} · 投屏"))
        .inner_size(460.0, init_h)
        .min_inner_size(320.0, 460.0)
        .decorations(false)
        .build()
        .map_err(|e| format!("打开投屏窗口失败: {e}"))?;
    let _ = win.set_position(tauri::LogicalPosition::new(xx, yy));
    let _ = win.set_focus();
    Ok(())
}

fn open_tool_window(app: &AppHandle, st: &AppState, serial: &str, tool: &str) -> Result<(), String> {
    const TOOLS: [(&str, &str, f64, f64); 8] = [
        ("logcat", "实时日志 (logcat)", 800.0, 470.0),
        ("devinfo", "设备信息", 480.0, 560.0),
        ("install", "安装应用", 540.0, 420.0),
        ("push", "上传文件", 540.0, 440.0),
        ("files", "设备文件浏览", 690.0, 490.0),
        ("apps", "应用管理", 590.0, 460.0),
        ("shell", "ADB 终端", 600.0, 400.0),
        ("perf", "性能监控", 540.0, 450.0),
    ];
    let def = TOOLS.iter().find(|t| t.0 == tool);
    let (_, title, w, h) = match def {
        Some(d) => *d,
        None => return Err("未知工具".into()),
    };
    let label = format!("tool-{}-{}", tool, hex_of(serial));
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(());
    }
    let model = device_model(st, serial);
    let url = WebviewUrl::App(
        format!(
            "index.html?win=tool&serial={}&tool={}",
            urlencoding::encode(serial),
            urlencoding::encode(tool)
        )
        .into(),
    );
    let win = WebviewWindowBuilder::new(app, &label, url)
        .title(format!("{title} · {model}"))
        .inner_size(w, h + 38.0)
        .min_inner_size(380.0, 280.0)
        .decorations(false)
        .build()
        .map_err(|e| format!("打开工具窗口失败: {e}"))?;
    let _ = win.set_focus();
    Ok(())
}

fn hex_of(s: &str) -> String {
    s.bytes().map(|b| format!("{b:02x}")).collect()
}

/// 按画面宽高比调整窗口尺寸（对齐 Electron 的 win:fitAspect）
fn fit_aspect(window: &WebviewWindow, w: f64, h: f64) -> bool {
    if !(w > 0.0 && h > 0.0) {
        return false;
    }
    let sf = window.scale_factor().unwrap_or(1.0);
    let (bwx, bwy) = match window.outer_position() {
        Ok(p) => (p.x as f64 / sf, p.y as f64 / sf),
        Err(_) => return false,
    };
    let (ow, oh) = match window.outer_size() {
        Ok(s) => (s.width as f64 / sf, s.height as f64 / sf),
        Err(_) => return false,
    };
    let (iw, ih) = match window.inner_size() {
        Ok(s) => (s.width as f64 / sf, s.height as f64 / sf),
        Err(_) => return false,
    };
    let _ = ow;
    let (wa_x, wa_y, wa_w, wa_h, _) = monitor_rect(window);
    let aspect = w / h;
    let title_h = (oh - ih).max(0.0);
    let max_w = (wa_w * 0.6).min(wa_x + wa_w - bwx).max(200.0).round();
    let max_h = (wa_h * 0.88).min(wa_y + wa_h - bwy).max(260.0).round();
    let mut content_h = ((max_h * 0.94).round() - title_h).max(200.0);
    let mut content_w = (content_h * aspect).round();
    if content_w > max_w {
        content_w = max_w;
        content_h = (content_w / aspect).round();
    }
    let min_w = 280.0;
    let min_h = 300.0;
    if content_w < min_w {
        content_w = min_w;
        content_h = (content_w / aspect).round();
    }
    if content_h < min_h {
        content_h = min_h;
        content_w = (content_h * aspect).round();
    }
    if content_w > max_w {
        content_w = max_w;
        content_h = (content_w / aspect).round();
    }
    let _ = window.set_size(tauri::LogicalSize::new(content_w.max(200.0), content_h.max(200.0)));
    true
}

/// 给 lib.rs 的 on_window_event 用：清理已销毁窗口的查看者
pub fn on_window_destroyed(app: &AppHandle, label: &str) {
    if let Some(st) = app.try_state::<AppState>() {
        st.logcat.drop_viewer(label);
        st.always_on_top.lock().unwrap().remove(label);
        if let Some(serial) = label_to_serial(label) {
            let mgr = st.manager.clone();
            tauri::async_runtime::spawn(async move {
                mgr.maybe_stop(&serial, 2000).await;
            });
        }
    }
}

pub type Icons = appicons::AppIconService;