# iconhelper — 用 app_process + 小 dex 批量取应用名称与图标（可行性验证 spike）

结论：**可行**。在 Redmi 24117RK2CC（Android 15 / SDK 35，HyperOS 2.0.215.0.VOKCNXM，非 root，shell uid 2000，SELinux Enforcing）上，
一次运行即可拿到全部已安装应用的 label + 96px 图标 PNG，成功率 100%，进程内耗时约 3–6 s，zip 约 3.1 MB。

本目录只是验证产物，**没有改动 DeviceDesk 主程序**（未接入、未打包）。

## 文件

| 文件 | 说明 |
| --- | --- |
| `IconHelper.java` | 最终可工作源码（`com.devicedesk.iconhelper.IconHelper`） |
| `build.ps1` | 编译脚本：javac → d8（JDK 21 + Android SDK build-tools 34.0.0） |
| `classes.dex` | 预编译好的 dex（6832 B，min-api 26），可直接推到设备用 |
| `preview.png` | 80 个应用图标的预览拼图（棋盘底示意透明区域，红框为 96×96 边界） |
| `zoom_edges.png` | 6 个自适应图标 3× 最近邻放大（深色底），用于确认圆角/白边/裁切 |
| `samples/` | 12 个导出样例图标（PNG）+ 对应 `index.tsv` 行 |

## 原理

`pm.getApplicationIcon()` / `getApplicationLabel()` 需要一个可用的 `Context`。在 `app_process` 启动的普通 Java 进程里没有现成
Application，所以用反射走系统进程自己用的那条路：

```
Looper.prepareMainLooper()                 // 关键，见下
→ ActivityThread.systemMain()              // 构造 ActivityThread（含 H handler / ResourcesManager 等）
→ ActivityThread.getSystemContext()        // 得到 ContextImpl（包管理器为 ApplicationPackageManager）
→ pm.getInstalledApplications(0) → label + getApplicationIcon()
```

## "Killed"（exit 137）的根因

不是 SELinux 拦截，也不是 dex 加载或 app_process 参数问题（`CLASSPATH=...dex app_process /system/bin <类>` 与 scrcpy 风格的
`app_process / <类>` 都测过，dex 能正常加载、`main` 也被调用了）。真正的过程是：

1. `ActivityThread.systemMain()` 构造 `ActivityThread` 时会 `new H()`（Handler），要求当前线程已经 `Looper.prepare()`；
2. `app_process` 入口 `RuntimeInit.main` 所在的主线程没有 prepare Looper → 抛
   `RuntimeException: Can't create handler inside thread Thread[main,5,main] that has not called Looper.prepare()`；
3. `RuntimeInit` 的 `KillApplicationHandler` 在打印堆栈前的 `ensureLogging` 里又踩了
   `ActivityThreadDebugImpl.hasVisibleActivities()` 的 NPE（`ActivityThread.mActivities` 为 null）；
4. 于是 Java 异常堆栈没打出来、进程退出，shell 侧只看到 `Killed` / `$?=137`。

logcat 里唯一能看到的线索是 `AndroidRuntime: FATAL EXCEPTION ... Caused by: RuntimeException: Can't create handler ...`（需在运行前 `logcat -c` 后立刻 `logcat -d` 才能抓到）。

修复：`getContext()` 开头加

```java
if (Looper.getMainLooper() == null) Looper.prepareMainLooper();
```

加这一行后同一套 `systemMain()` 方案直接跑通，无需回退到 AppGlobals / ContextImpl 反射 / IPackageManager+AssetManager 等备选方案。

## 编译（Windows，PowerShell）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File E:\0Projects\web_projects\device-desk\tools\iconhelper\build.ps1
```

等价手工命令（`$sdk` 默认取 `$env:LOCALAPPDATA\Android\Sdk`）：

```powershell
javac -source 8 -target 8 -Xlint:-options -bootclasspath "$sdk\platforms\android-34\android.jar" -d classes IconHelper.java
& "$sdk\build-tools\34.0.0\d8.bat" --lib "$sdk\platforms\android-34\android.jar" --min-api 26 --output dex classes\com\devicedesk\iconhelper\IconHelper.class
```

## 使用（adb）

```powershell
$adb = 'E:\0Projects\web_projects\device-desk\resources\adb.exe'
$s = 'adb-9c8b2b81-LC5V1y._adb-tls-connect._tcp'   # 以 adb devices 最新序列为准

& $adb -s $s push E:\0Projects\web_projects\device-desk\tools\iconhelper\classes.dex /data/local/tmp/dd_icons.dex
& $adb -s $s shell "rm -f /data/local/tmp/dd_icons.zip"
& $adb -s $s shell "CLASSPATH=/data/local/tmp/dd_icons.dex app_process /system/bin com.devicedesk.iconhelper.IconHelper /data/local/tmp/dd_icons.zip 96"
& $adb -s $s pull /data/local/tmp/dd_icons.zip dd_icons.zip
```

参数：`<输出 zip 路径> <图标边长 px>`（默认 `/data/local/tmp/dd_icons.zip`、`96`）。`app_process` 第二参数用 `/system/bin` 或 `/` 均可。
stdout 会打印一行统计：`apps=… icons_ok=… icons_fail=… png_bytes=… zip_bytes=… ctx_ms=… list_ms=… icon_ms=… total_ms=… drawable_kinds=…`。

## 输出 zip 格式

- `index.tsv`：每行 `包名 \t 应用名 \t versionCode`（UTF-8，无表头；name 里的制表符/换行已替换为空格）
- `<包名>.png`：96×96 RGBA PNG（尺寸由第二个参数决定）

## 实测数据（红米 24117RK2CC，2026-12-26）

| 项 | 值 |
| --- | --- |
| 应用数 | 455（与设备 `pm list packages` 455 一致；其中 `-3` 104、`-s` 351） |
| 图标成功 / 失败 | 455 / 0 |
| Drawable 类型 | AdaptiveIconDrawable 303，BitmapDrawable 152 |
| PNG 规格 | 全部 96×96 RGBA，无全透明空图 |
| png 原始字节 / zip 体积 | 3,089,226 B / 3,168,733 B（96px）；128px 时 4,815,800 B / 4,894,307 B |
| 进程内耗时（多次） | ctx 39–186 ms，list 7–17 ms，icon 3021–6065 ms，total 3067–6266 ms（96px，冷/热差异明显） |
| adb 端到端墙钟 | 4.4–7.7 s（96px，含 adb shell 往返）；128px 一次 6.3 s |
| 版本号 | 454/455 非 0；`com.android.intentresolver` 为 0 |

### 图标渲染质量

- 本机上 `pm.getApplicationIcon()` 返回的是 MIUI 主题化后的圆角方（squircle）图标：四角像素 alpha=0，整图透明像素占比
  4.2%–4.4%（455 个全部一致），即所有图标共用同一圆角；圆角外的透明区干净，放大 3× 看**无白边、无白色描边、无内容裁切**。
- 自适应图标（303 个）直接 `Drawable.setBounds(0,0,size,size); draw(canvas)` 即得到已套用圆角的成品，不需要自己再画 mask；
  若不想保留透明圆角（如需要方形铺满），要另行处理（本次未做，因为方形带透明角在深/浅底上都正常）。
- 有大量系统组件显示默认的 MIUI 机器人图标（蓝色网格底），这是系统本身没有为其配置独立图标时的正常回退，不是抓取失败。

## 已知提示 / 注意

- 运行前建议 `rm -f` 旧的输出 zip，避免误读上一次结果。
- push 后 dex 权限默认 `0664 shell shell`，直接可读，不需要 `chmod +x`。
- logcat 会有几条无害告警：`app_process: unable to execute idmap2: Permission denied`（shell 域无 `idmap_exec` 执行权限，资源加载自动回退）、
  `MiuiStubRegistry` 堆栈告警、若干 `avc: denied` 读 qemu 属性/MiGT 设备节点；都不影响结果，退出码为 0。
- 进程内没有调用 `Looper.loop()`，main 结束即退出；如以后要复用为常驻服务再考虑 Looper 循环。
- `ApplicationInfo.versionCode / getLongVersionCode` 不在公开 android.jar API 里，源码用反射 + 字段兜底（`getLongVersionCode` → `longVersionCode` → `versionCode`）。