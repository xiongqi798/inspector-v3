# 监察官V3版

监察官V3版是一个轻量 Chrome MV3 插件，直接附着到你正在使用的 ChatGPT 施工 Chat。它不会创建施工 Chat，也不会把项目规划搬到另一个监管窗口。

## 日常使用

1. 打开或新建你真正要工作的普通 Chat。
2. 点击底部 `监察官V3版｜OFF`，按钮变成绿色即表示监管已开启。
3. 直接正常描述需求。你不需要提 DevSpace、Codex、Project1、工具名、实现步骤或监管内部机制。
4. 当前 Chat 始终负责需求理解、规划、架构、工具选择、普通排错、实现、测试和是否需要 Codex。
5. 监察官V3版平时只做本机静默巡检。只有明显跑偏、持续停滞、真实权限/业务 blocker、低频语义抽查或待验收时，后台监管审阅 Chat 才会被唤醒一次。
6. 如果显示 `需要你处理`，按通知直接回当前施工 Chat 授权或做决定。
7. 如果显示 `待你验收`，由你本人核验；满意后点击 OFF。

## OFF 总闸

OFF 会停止监察官V3版巡检、停止本监管任务可验证归属的 Codex worker，并清理内部监管审阅 Chat和运行状态。OFF 不删除、不归档你的施工 Chat，也不删除真实项目成果。

## 长上下文换代

现有 handoff 机制仍独立负责施工 Chat 上下文切换。施工 Chat A 被确认换代为 B 后，同一个监察官V3版任务只把绑定迁到 B，不创建新项目、不重新规划、不重新授权。

## 安装

推荐直接使用仓库根目录的 `INSTALL_INSPECTOR_V3.command`：它会把扩展复制到固定位置，并自动检测/安装本机 Companion。

1. GitHub → Code → Download ZIP，解压。
2. 双击 `INSTALL_INSPECTOR_V3.command`。
3. Chrome → 扩展程序 → 开发者模式 → 加载已解压的扩展程序。
4. 选择安装器提示的 `~/Library/Application Support/InspectorV3/extension`。

插件本身不需要 build；安装器负责 Companion 的依赖与 build。

## 本机依赖

监管 HTTP 只访问本机 loopback：优先 `127.0.0.1:18767`，备用 `127.0.0.1:18768`。如果已有兼容 DevSpace Bridge 就直接复用；否则安装器会部署独立的监察官V3版 Companion，因此单独使用监管功能不需要公网 tunnel 或 OAuth。

## 边界

- 同一时间只允许一个监察官V3版监管任务处于 ON。
- 正常 60 秒巡检必须是本机静默检查，不应每轮制造 Chat 上下文。
- 后台监管审阅 Chat只看压缩证据，不重新规划项目。
- 状态读取是纯读取，不能修改巡检时钟。
- 插件的监管 HTTP 流量只走本机 loopback Bridge。
