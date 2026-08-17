# 监察官V3版

一个附着到当前 ChatGPT 施工 Chat 的低干扰监管插件。正常工作时保持安静；只有明显停滞、网页中断、跑偏、真实权限/业务 blocker 或完成待验收时，才唤醒后台监管审阅 Chat。

## 安装

适用：macOS + Google Chrome + ChatGPT 网页版。

1. GitHub 页面点 **Code → Download ZIP**，解压。
2. 电脑需要 Node.js `>=22.19 <27`。
3. 双击 `INSTALL_INSPECTOR_V3.command`。
4. 安装器会：
   - 自动检测是否已有兼容 DevSpace Bridge；有则直接复用；
   - 没有则安装只监听 `127.0.0.1` 的轻量 Companion，并注册 macOS LaunchAgent；
   - 把 Chrome 扩展复制到固定目录；
   - 打开 `chrome://extensions/` 并把扩展目录复制到剪贴板。
5. Chrome 打开“开发者模式” → “加载已解压的扩展程序” → 选择安装器提示的 `InspectorV3/extension` 文件夹。
6. 刷新 ChatGPT，底部看到 `监察官V3版｜OFF` 即安装完成。

如果 macOS 阻止双击脚本，可右键该 `.command` 文件 → **打开**。

## 使用

1. 打开真正要工作的普通 Chat。
2. 点 `监察官V3版｜OFF`，变绿即 ON。
3. 直接像平时一样描述需求，不需要说工具名或监管机制。
4. 正常施工只做本机静默巡检；同一个问题最多提醒一次。
5. 显示“需要你处理”时回当前施工 Chat 授权/决定；显示“待你验收”时由你本人验收。
6. 验收完成后点 OFF。OFF 不删除你的施工 Chat 或真实成果。

## 通知

如果电脑已有兼容 Bark 脚本，Companion 会使用它；否则自动使用 macOS 系统通知中心。任何同一事件都只尝试提醒一次，不做循环补发。

## 隐私与网络

- 独立 Companion 只绑定 `127.0.0.1:18767` 或 `127.0.0.1:18768`。
- 监察官监管 API 不需要公网 tunnel、OAuth 或第三方服务器。
- 插件只访问 ChatGPT 页面和本机 loopback Companion。
- 如另外安装完整 DevSpace，可继续获得本机文件、命令和 Codex 能力；监察官会自动复用兼容 Bridge。

## 卸载

双击 `UNINSTALL_INSPECTOR_V3.command`。如果安装时复用了已有 DevSpace Bridge，卸载器不会停止或删除该 Bridge。最后在 Chrome 扩展页移除“监察官V3版”。

## 版本

当前公开发行版：`1.0.0`。
