// 验证脚本：Tango ADB + scrcpy-server 4.1 真实链路
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { AdbServerClient } from "@yume-chan/adb";
import { AdbServerNodeJsTcpConnector } from "@yume-chan/adb-server-node-tcp";
import { AdbScrcpyClient, AdbScrcpyOptions4_1 } from "@yume-chan/adb-scrcpy";
import { ReadableStream } from "@yume-chan/stream-extra";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const adbExe = path.join(root, "resources", "adb.exe");
const serverFile = path.join(root, "resources", "scrcpy-server-v4.1");
const serial = process.argv[2] || "8480a989";

console.log("[1] start adb server:", adbExe);
console.log(execFileSync(adbExe, ["start-server"], { encoding: "utf8" }).trim() || "(ok)");

const client = new AdbServerClient(
  new AdbServerNodeJsTcpConnector({ host: "127.0.0.1", port: 5037 }),
);
console.log("[2] version:", await client.getVersion());
const devices = await client.getDevices();
console.log("[3] devices:", devices.map((d) => `${d.serial}(${d.state})`).join(", "));

const adb = await client.createAdb({ serial });
console.log("[4] created Adb for", serial);

const buf = readFileSync(serverFile);
const fileStream = new ReadableStream({
  start(controller) {
    controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    controller.close();
  },
});
const t0 = Date.now();
await AdbScrcpyClient.pushServer(adb, fileStream, "/data/local/tmp/scrcpy-server.jar");
console.log("[5] pushed scrcpy-server 4.1 in", Date.now() - t0, "ms");

const options = new AdbScrcpyOptions4_1({
  video: true,
  audio: false,
  control: true,
  maxSize: 1024,
  maxFps: 60,
  videoBitRate: 8_000_000,
});
console.log("[6] options:", options.serialize().join(" "));
const t1 = Date.now();
const scrcpy = await AdbScrcpyClient.start(adb, "/data/local/tmp/scrcpy-server.jar", options);
console.log("[7] scrcpy started in", Date.now() - t1, "ms");

const vs = await scrcpy.videoStream;
console.log("[8] video metadata:", JSON.stringify(vs.metadata));
const reader = vs.stream.getReader();
let packets = 0;
let bytes = 0;
let configs = 0;
let keys = 0;
let deltas = 0;
let sessions = 0;
let firstData = null;
const deadline = Date.now() + 4000;
while (Date.now() < deadline) {
  const { done, value } = await reader.read();
  if (done) {
    console.log("[9] stream done");
    break;
  }
  packets++;
  if (value.type === "configuration") { configs++; bytes += value.data.length; }
  else if (value.type === "session") { sessions++; console.log("   session packet:", JSON.stringify(value)); }
  else {
    bytes += value.data.length;
    if (value.keyframe) keys++; else deltas++;
    if (!firstData) {
      firstData = value.data.slice(0, 16);
      console.log("   first data packet len=", value.data.length, "keyframe=", value.keyframe, "head=", Buffer.from(firstData).toString("hex"));
    }
  }
  if (packets === 1) console.log("   first packet type:", value.type, "len:", value.data?.length);
}
console.log("[9] packets:", packets, "bytes:", bytes, "configs:", configs, "keys:", keys, "deltas:", deltas, "sessions:", sessions);
console.log("[10] size:", vs.width, "x", vs.height);

// 发送一个无害控制消息（KEYCODE_WAKEUP=224）验证控制通道
try {
  await scrcpy.controller.injectKeyPress({ keyCode: 224, repeat: 0, metaState: 0 }, 50);
  console.log("[11] control injectKeyPress(KEYCODE_WAKEUP) sent OK");
} catch (e) {
  console.log("[11] control error:", e);
}

await reader.cancel().catch(() => {});
await scrcpy.close().catch(() => {});
console.log("[12] closed");
process.exit(0);
