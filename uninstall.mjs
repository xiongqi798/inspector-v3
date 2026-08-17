#!/usr/bin/env node
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const supportDir = join(homedir(), "Library", "Application Support", "InspectorV3");
const metadataPath = join(supportDir, "install.json");
const launchAgentPath = join(homedir(), "Library", "LaunchAgents", "com.inspectorv3.companion.plist");
const label = "com.inspectorv3.companion";

async function main() {
  if (process.platform !== "darwin") {
    console.error("监察官V3版卸载器目前只支持 macOS。");
    process.exit(1);
  }
  let mode = "unknown";
  try {
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    mode = String(metadata.mode || "unknown");
  } catch {}

  if (mode === "standalone-companion") {
    const domain = `gui/${process.getuid()}`;
    spawnSync("/bin/launchctl", ["bootout", domain, launchAgentPath], { stdio: "ignore" });
    await rm(launchAgentPath, { force: true });
  }

  await rm(supportDir, { recursive: true, force: true });
  spawnSync("/usr/bin/open", ["-a", "Google Chrome", "chrome://extensions/"], { stdio: "ignore" });
  console.log("\n监察官V3版本机文件已卸载。\n");
  console.log("请在 Chrome 扩展页移除“监察官V3版”。");
  if (mode === "existing-bridge") console.log("安装时复用的 DevSpace Bridge 未被停止或删除。");
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
