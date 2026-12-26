// 用 NSIS 编译「带本机缓存」的便携版启动器：
// 首次运行用内置的 7za 多线程解压程序包到 %LOCALAPPDATA%\DeviceDesk\portable\<版本>（几秒），显示「正在初始化」窗口；
// 之后运行检测到缓存直接启动，不再重复解压。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const version = pkg.version;

const sourceDir = path.join(root, "release", "win-unpacked");
if (!fs.existsSync(path.join(sourceDir, "DeviceDesk.exe"))) {
  console.error(`[pack-portable] 未找到 ${sourceDir}\\DeviceDesk.exe，请先运行 npm run pack:dir`);
  process.exit(1);
}

const cacheRoot = path.join(process.env.LOCALAPPDATA || os.homedir(), "electron-builder", "Cache");
function findMakensis() {
  const out = [];
  try {
    for (const name of fs.readdirSync(cacheRoot)) {
      if (!name.startsWith("nsis-")) continue;
      const base = path.join(cacheRoot, name);
      for (const inner of fs.readdirSync(base)) {
        const exe = path.join(base, inner, "Bin", "makensis.exe");
        if (fs.existsSync(exe)) out.push(exe);
        const exe2 = path.join(base, inner, "makensis.exe");
        if (fs.existsSync(exe2)) out.push(exe2);
      }
    }
  } catch {}
  return out;
}

/** 找 7za.exe：优先 node_modules/7zip-bin，其次 electron-builder 缓存里的 7zip@* */
function find7za() {
  const candidates = [];
  const nm = path.join(root, "node_modules", "7zip-bin");
  if (fs.existsSync(nm)) {
    const walk = (dir, depth) => {
      if (depth > 4) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p, depth + 1);
        else if (ent.name.toLowerCase() === "7za.exe") candidates.push(p);
      }
    };
    walk(nm, 0);
  }
  try {
    for (const name of fs.readdirSync(cacheRoot)) {
      if (!name.startsWith("7zip")) continue;
      const base = path.join(cacheRoot, name);
      for (const inner of fs.readdirSync(base)) {
        for (const rel of [["bin", "7za.exe"], ["7za.exe"]]) {
          const exe = path.join(base, inner, ...rel);
          if (fs.existsSync(exe)) candidates.push(exe);
        }
      }
    }
  } catch {}
  // 优先带 win/x64 路径的
  candidates.sort((a, b) => Number(/x64/i.test(b)) - Number(/x64/i.test(a)));
  return candidates[0];
}

const makensis = findMakensis()[0];
if (!makensis) {
  console.error(`[pack-portable] 找不到 makensis.exe（已检查 ${cacheRoot}）`);
  process.exit(1);
}
const seven = find7za();
if (!seven) {
  console.error("[pack-portable] 找不到 7za.exe（已检查 node_modules/7zip-bin 与 electron-builder 缓存）");
  process.exit(1);
}

// 1) 用 7za 打成 lzma2 程序包（多线程解压，比 NSIS 自带 lzma 快很多）
const payload = path.join(root, "build", "payload.7z");
if (fs.existsSync(payload)) fs.rmSync(payload);
console.log(`[pack-portable] 7za: ${seven}`);
console.log(`[pack-portable] 打包程序文件到 ${payload} …`);
const tPack = Date.now();
execFileSync(seven, ["a", "-t7z", "-mx=5", "-mmt=on", "-bso0", "-bsp0", payload, path.join(sourceDir, "*")], {
  cwd: root,
  stdio: "inherit",
});
console.log(
  `[pack-portable] 程序包完成：${(fs.statSync(payload).size / 1048576).toFixed(1)} MB，用时 ${((Date.now() - tPack) / 1000).toFixed(0)}s`,
);

// 2) 编译 NSIS 启动器（payload 原样存入，不再二次压缩）
const outFile = path.join(root, "release", `DeviceDesk-${version}-portable.exe`);
const iconFile = path.join(root, "resources", "icon.ico");
const script = path.join(root, "build", "portable.nsi");

console.log(`[pack-portable] makensis: ${makensis}`);
console.log(`[pack-portable] version=${version} out=${outFile}`);
const started = Date.now();
execFileSync(
  makensis,
  [
    "/INPUTCHARSET", "UTF8",
    `/DAPP_VERSION=${version}`,
    `/DSOURCE_DIR=${sourceDir}`,
    `/DOUT_FILE=${outFile}`,
    `/DICON_FILE=${iconFile}`,
    `/DPAYLOAD_FILE=${payload}`,
    `/DSEVENZA_EXE=${seven}`,
    script,
  ],
  { cwd: root, stdio: "inherit" },
);
const mb = (fs.statSync(outFile).size / 1048576).toFixed(1);
console.log(`[pack-portable] 完成：${outFile}（${mb} MB，用时 ${((Date.now() - started) / 1000).toFixed(0)}s）`);