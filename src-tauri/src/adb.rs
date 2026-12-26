// 内置 adb.exe / scrcpy-server / dd_icons.dex 资源：编译时内嵌进 exe，运行时释放到用户目录，保证单 exe 可独立运行
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::process::Command;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const ADB_BYTES: &[u8] = include_bytes!("../resources/adb.exe");
const ADBWINAPI_BYTES: &[u8] = include_bytes!("../resources/AdbWinApi.dll");
const ADBWINUSB_BYTES: &[u8] = include_bytes!("../resources/AdbWinUsbApi.dll");
const SCRCPY_SERVER_BYTES: &[u8] = include_bytes!("../resources/scrcpy-server-v4.1");
const DD_ICONS_BYTES: &[u8] = include_bytes!("../resources/dd_icons.dex");

static RUNTIME_DIR: OnceLock<PathBuf> = OnceLock::new();

fn extract(dir: &std::path::Path, name: &str, bytes: &[u8]) -> PathBuf {
    let p = dir.join(name);
    let need = match std::fs::metadata(&p) {
        Ok(m) => m.len() != bytes.len() as u64,
        Err(_) => true,
    };
    if need {
        let _ = std::fs::write(&p, bytes);
    }
    p
}

pub fn runtime_dir() -> &'static PathBuf {
    RUNTIME_DIR.get_or_init(|| {
        let base = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = base.join("DeviceDeskTauri").join("runtime-0.2.0");
        let _ = std::fs::create_dir_all(&dir);
        extract(&dir, "adb.exe", ADB_BYTES);
        extract(&dir, "AdbWinApi.dll", ADBWINAPI_BYTES);
        extract(&dir, "AdbWinUsbApi.dll", ADBWINUSB_BYTES);
        extract(&dir, "scrcpy-server-v4.1", SCRCPY_SERVER_BYTES);
        extract(&dir, "dd_icons.dex", DD_ICONS_BYTES);
        dir
    })
}

pub fn adb_exe() -> PathBuf {
    runtime_dir().join("adb.exe")
}

pub fn scrcpy_server_file() -> PathBuf {
    runtime_dir().join("scrcpy-server-v4.1")
}

pub fn dd_icons_dex_file() -> PathBuf {
    runtime_dir().join("dd_icons.dex")
}

/// 构造一个不弹黑窗的 adb 命令
pub fn adb_command(args: &[String]) -> Command {
    let mut c = Command::new(adb_exe());
    c.args(args);
    c.stdin(Stdio::null());
    c.kill_on_drop(true);
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

pub struct ExecResult {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl ExecResult {
    pub fn out(&self) -> String {
        String::from_utf8_lossy(&self.stdout).to_string()
    }
    pub fn err(&self) -> String {
        String::from_utf8_lossy(&self.stderr).to_string()
    }
}

/// 执行 adb 命令，返回原始字节（供 screencap / exec-out 等二进制场景使用）
pub async fn adb_raw(args: &[String], timeout_ms: u64) -> Result<ExecResult, String> {
    let fut = adb_command(args).output();
    match tokio::time::timeout(Duration::from_millis(timeout_ms), fut).await {
        Ok(Ok(o)) => Ok(ExecResult {
            code: o.status.code().unwrap_or(-1),
            stdout: o.stdout,
            stderr: o.stderr,
        }),
        Ok(Err(e)) => Err(format!("执行 adb 失败: {e}")),
        Err(_) => Err("adb 命令超时".to_string()),
    }
}

/// 执行 adb 命令，返回 (code, stdout, stderr)
pub async fn adb_text(args: &[String], timeout_ms: u64) -> Result<(i32, String, String), String> {
    let r = adb_raw(args, timeout_ms).await?;
    Ok((r.code, r.out(), r.err()))
}

pub async fn adb_shell(serial: &str, cmd: &str, timeout_ms: u64) -> Result<String, String> {
    let args = vec![
        "-s".to_string(),
        serial.to_string(),
        "shell".to_string(),
        cmd.to_string(),
    ];
    let (code, out, err) = adb_text(&args, timeout_ms).await?;
    if code != 0 && out.trim().is_empty() {
        return Err(err.trim().to_string());
    }
    Ok(format!("{out}{err}"))
}

/// POSIX shell 单引号转义
pub fn shq(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}