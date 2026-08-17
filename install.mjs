#!/usr/bin/env node
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)));
const supportDir = join(homedir(), "Library", "Application Support", "InspectorV3");
const runtimeDir = join(supportDir, "runtime");
const extensionDir = join(supportDir, "extension");
const stateDir = join(supportDir, "state");
const logsDir = join(supportDir, "logs");
const metadataPath = join(supportDir, "install.json");
const launchAgentsDir = join(homedir(), "Library", "LaunchAgents");
const launchAgentPath = join(launchAgentsDir, "com.inspectorv3.companion.plist");
const label = "com.inspectorv3.companion";
const candidatePorts = [18767, 18768];

function fail(message) {
  console.error(`\n安装失败：${message}\n`);
  process.exit(1);
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.status !== 0) fail(`${command} ${args.join(" ")} 执行失败。`);
}

function nodeVersionOk() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 19);
}

async function fetchJson(url, timeoutMs = 900) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { cache: "no-store", signal: controller.signal });
    const body = await response.json().catch(() => undefined);
    return { response, body };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

async function compatibleInspectorPort(port) {
  const result = await fetchJson(`http://127.0.0.1:${port}/inspector-v3/status`);
  return Boolean(result?.response.ok && result.body?.ok === true && result.body?.inspectorV3);
}

function portOccupied(port) {
  return new Promise((resolveOccupied) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (value) => {
      socket.destroy();
      resolveOccupied(value);
    };
    socket.setTimeout(500);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

function xml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function plist(nodePath, port) {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key><string>${label}</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>${xml(nodePath)}</string>\n    <string>${xml(join(runtimeDir, "inspector-v3-companion.js"))}</string>\n  </array>\n  <key>WorkingDirectory</key><string>${xml(runtimeDir)}</string>\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>INSPECTOR_V3_HOST</key><string>127.0.0.1</string>\n    <key>INSPECTOR_V3_PORT</key><string>${port}</string>\n    <key>INSPECTOR_V3_STATE_DIR</key><string>${xml(stateDir)}</string>\n  </dict>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>ThrottleInterval</key><integer>10</integer>\n  <key>StandardOutPath</key><string>${xml(join(logsDir, "companion.out.log"))}</string>\n  <key>StandardErrorPath</key><string>${xml(join(logsDir, "companion.err.log"))}</string>\n</dict>\n</plist>\n`;
}

async function copyPayload() {
  await mkdir(supportDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(logsDir, { recursive: true });
  await rm(runtimeDir, { recursive: true, force: true });
  await rm(extensionDir, { recursive: true, force: true });
  await cp(join(root, "runtime"), runtimeDir, { recursive: true });
  await cp(join(root, "extension"), extensionDir, { recursive: true });
  await cp(join(root, "package.json"), join(supportDir, "package.json"));
}

function openChromeExtensions() {
  spawnSync("/usr/bin/open", ["-a", "Google Chrome", "chrome://extensions/"], { stdio: "ignore" });
  spawnSync("/usr/bin/pbcopy", [], { input: extensionDir, encoding: "utf8" });
}

async function waitForCompanion(port) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await compatibleInspectorPort(port)) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  }
  return false;
}

async function main() {
  if (process.platform !== "darwin") fail("监察官V3版目前只支持 macOS + Google Chrome。");
  if (!nodeVersionOk()) fail(`需要 Node.js >=22.19 <27；当前是 ${process.versions.node}。`);
  await readFile(join(root, "runtime", "inspector-v3-companion.js"), "utf8").catch(() => fail("发行包不完整：缺少 runtime。"));
  await copyPayload();

  let existingPort;
  for (const port of candidatePorts) {
    if (await compatibleInspectorPort(port)) {
      existingPort = port;
      break;
    }
  }

  if (existingPort) {
    await writeFile(metadataPath, JSON.stringify({ version: 3, mode: "existing-bridge", port: existingPort, extensionDir, installedAt: new Date().toISOString() }, null, 2) + "\n", "utf8");
    console.log(`检测到兼容本机 Bridge（127.0.0.1:${existingPort}），直接复用。`);
  } else {
    let port;
    for (const candidate of candidatePorts) {
      if (!(await portOccupied(candidate))) {
        port = candidate;
        break;
      }
    }
    if (!port) fail("18767 和 18768 都被其他程序占用，无法安全安装 Companion。");

    await mkdir(launchAgentsDir, { recursive: true });
    await writeFile(launchAgentPath, plist(process.execPath, port), "utf8");
    const domain = `gui/${process.getuid()}`;
    spawnSync("/bin/launchctl", ["bootout", domain, launchAgentPath], { stdio: "ignore" });
    run("/bin/launchctl", ["bootstrap", domain, launchAgentPath]);
    run("/bin/launchctl", ["kickstart", "-k", `${domain}/${label}`]);
    if (!(await waitForCompanion(port))) fail(`Companion 健康检查未通过，请查看 ${join(logsDir, "companion.err.log")}`);
    await writeFile(metadataPath, JSON.stringify({ version: 3, mode: "standalone-companion", port, extensionDir, runtimeDir, launchAgentPath, installedAt: new Date().toISOString() }, null, 2) + "\n", "utf8");
    console.log(`Companion 已启动：127.0.0.1:${port}`);
  }

  openChromeExtensions();
  console.log("\n本机安装完成。Chrome 最后一步：\n");
  console.log("1. 打开开发者模式");
  console.log("2. 点击“加载已解压的扩展程序”");
  console.log(`3. 选择：${extensionDir}`);
  console.log("\n扩展目录已复制到剪贴板。加载后刷新 ChatGPT 页面即可使用。\n");
}

void main().catch((error) => fail(error instanceof Error ? error.stack ?? error.message : String(error)));
