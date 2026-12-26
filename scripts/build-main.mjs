// 用 esbuild 打包主进程与 preload（CJS），把 @yume-chan/* 等 ESM 依赖内联进单文件
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";

// 应用信息 dex 的唯一来源是 tools/iconhelper/classes.dex；构建时同步到 resources/，
// 由 electron-builder 的 extraResources（resources/**/*）带进安装包，运行时用 resourcesDir()/dd_icons.dex 读取
const dexSrc = "tools/iconhelper/classes.dex";
const dexDst = "resources/dd_icons.dex";
if (fs.existsSync(dexSrc)) {
  fs.mkdirSync(path.dirname(dexDst), { recursive: true });
  fs.copyFileSync(dexSrc, dexDst);
  console.log(`[build-main] synced ${dexSrc} -> ${dexDst}`);
} else {
  console.warn(`[build-main] WARN: ${dexSrc} not found, keep existing ${dexDst}`);
}

const common = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
  sourcemap: false,
  logLevel: "info",
};

await build({
  ...common,
  entryPoints: ["src/main/index.ts"],
  outfile: "dist/main/index.cjs",
});

await build({
  ...common,
  entryPoints: ["src/preload/index.ts"],
  outfile: "dist/preload/index.cjs",
});

console.log("[build-main] done");