# 本机运行与迁移

项目根目录包含完整源码，默认不依赖项目外的服务或插件副本。运行要求 Node 22+、Chrome 120+。扩展直接加载 extension/，无需构建。新环境需在允许安装依赖后从根 lockfile 执行 npm ci；复制源码不等于已配置好浏览器登录状态。

## 常用命令

在项目根目录运行：

| 命令 | 用途 |
|---|---|
| `npm start` | 前台独立运行共享服务，默认 127.0.0.1:8765 |
| `npm run cli -- status` | 检查服务、扩展协议、连接和占用 |
| `npm run check` | 所有源码语法检查、工具注册与目录完整性检查 |
| `npm test` | 隔离端口运行行为与 MCP 集成测试，不操作用户页面 |
| `npm run test:native-browser` | 用已安装的 Chromium、临时配置和随机端口验证权限、观测、输入、截图、文件、任务交接及原生弹窗。测试页和下载均为本机夹具，临时目录在退出时清理 |
| `npm run test:native-browser -- --live-release` | 在同类隔离配置中增加真实 MCP 全工具、四分钟保持与五分钟空闲释放和本机模拟搜索验收 |
| `npm run test:live-browser` | 发布前显式验收现有 Chrome/MCP：仅新建本地测试页，检查工具注册、原有工作流、真实弹窗、四分钟保持与五分钟空闲释放和固定公开搜索；截图/报告写入忽略的 .verify/ |
| `npm run icons` | 用内置编码器生成 extension/icons 下的三个 PNG |

MCP 宿主直接执行 `node <项目绝对路径>/examples/mcp-server.mjs`。不要通过 npm 向 stdio 注入命令日志。长期共享时可独立启动 bridge；若由某个适配器自启，该适配器退出可能停止其子服务。

真实发布验收需先重载正确路径的扩展并手动启用原生观测，确保没有其他受控浏览器任务。`test:live-browser` 实际等待 300 秒，不加速时钟，不会自动开启观测或接受权限请求；只关闭自己创建的标签页，不停止共享服务。公开搜索仅发送固定测试词，不发送业务内容。失败时不要推送，检查 .verify/live-release-result.json；外网搜索不可用也会导致该完整验收失败。

## 配置

| 配置项 | 默认与用途 |
|---|---|
| DSH_BROWSER_BRIDGE_DIR / DSH bridgeDir | 留空：使用同项目 bridge/；仅在显式外接核心时覆盖 |
| DSH_BRIDGE_URL | HTTP 地址；通常 http://127.0.0.1:8765 |
| DSH_BRIDGE_PORT | 独立服务监听端口，默认 8765；自启根据 URL 同步端口 |
| DSH_BRIDGE_AUTOSTART | 适配器默认 true；独立管理服务时可设 false |
| `DSH_BRIDGE_PROFILE` / DSH `profile` | 默认 `all` 35 项，可选 `core` 27 项或 `terminal` 10 项。切换时重连适配器 |
| `DSH_BRIDGE_FULL_STATUS` | 默认正常状态显示摘要。设为 `1` 保留原完整格式，单次可显式传 `full` 覆盖。见[精简输出指南](token-usage.md) |
| DSH_BRIDGE_TOKEN | 可选认证令牌；客户端、服务和扩展需一致，不能写入仓库 |
| DSH_AGENT_ID | 仅单任务专用进程可设置；多任务共享 MCP 应逐调用提供 agentId |
| DSH_BRIDGE_ARTIFACT_DIR | DSH/CLI 截图目录，默认系统临时目录下 dsh-browser-bridge |

### 高级配置

| 环境变量 | 默认与用途 |
|---|---|
| DSH_BRIDGE_WAIT | bridge 等待扩展连接的毫秒数，默认 12000；仍受请求 deadline 约束 |
| DSH_BRIDGE_TIMEOUT | bridge 等待扩展命令结果的毫秒数，默认 30000；wait 有额外响应余量，仍受请求 deadline 约束 |
| DSH_AGENT_NAME | 未逐调用指定 agentName 时的任务显示名称；只影响提示，不是身份凭据 |

bridge 的时间配置需使用正整数毫秒，修改后重启服务；不要为了等待未知写结果而无限延长超时。动作期限、wait 和控制保持的区别见 [协议说明](bridge-api.md#不同时间限制)。原生浏览器验收还支持仅用于测试的 DSH_BROWSER_BINARY，指定已安装 Chromium 的可执行文件；不会下载浏览器。

端口或令牌改变时同步扩展弹窗配置。只监听本机，不开放公网。

## 更新和路径迁移

1. 等待 pending、queuedWrites、controlledTabs 为 0，再重启已确认属于本项目的服务。
2. 项目路径改变后，更新宿主 MCP args。默认自动查找项目内 bridge，无需额外核心路径配置。
3. Chrome 打开 chrome://extensions：移除旧路径的 DSH Browser Bridge，再“加载已解压的扩展程序”选择新项目的 extension/。同端口仅保留一个扩展实例。
4. 重连宿主 MCP（DSH 必要时重启 host），再执行 status。bridge.protocolVersion 和 extension.protocolVersion 都应为 3，connected 应为 true。
5. 需要浏览器操作回归时，仅使用 http://127.0.0.1:8765/test 测试页，按 docs/bridge-api.md 验收。

移动源码后，尚未重载的旧扩展 worker 可能暂时继续保持连接；connected=true 不能证明 Chrome 已加载新路径。

### 运行版本核验与控制保持

包、锁文件、工具 manifest、Chrome manifest 的源码版本统一为 2.3.0。任务空闲时重启 bridge、重载扩展，并重连所用宿主的 MCP/DSH 适配器。`browser_status` 应显示三端 2.3.0、`versionsMatch=true` 和 `taskWindowAvailable=true`。只修改磁盘或只重启一端不会完成升级。

网页终端还要核对工具列表包含 `browser_terminal`，并在 `negotiatedCapabilities` 中检查 `terminal-v1`、`frame-input-v1`、`terminal-read-v1`、`terminal-input-v1`、`terminal-prefill-v1`、`terminal-vision-v1`、`terminal-quick-v1` 和 `terminal-screen-guard-v1`。使用默认组或终端组，检查 `browser_terminal.operation` 包含 `prefill`，输入参数包含 `waitForApprovalMs`。旧会话可能缓存旧列表，缺少字段时重连对应的适配器。重连期间不得补发执行状态不明的输入。见[授权与恢复](terminal.md)。

controlPolicy 集中定义 leaseMs=300000、idleMs=300000、renewIntervalMs=20000。延长保持不会把每次工具请求改成五分钟，也不允许续租无限延长空闲占用或移交未结束的脚本。

### Codex 宿主示例

在 Codex「设置 → MCP 服务器」重启唯一的 dsh_browser_bridge，或由用户在完成任务后重启 Codex。其他 MCP 宿主使用各自的进程重启方式；DSH 见 [DSH 接入](dsh-plugin.md)。

若出现 dsh_browser_bridge (Codex) 重复入口，先核对两条 args 是否都指向本项目，备份配置后仅保留直接 Node 的 dsh_browser_bridge。不要保存旧设置页面里的重复配置，也不要清理其他项目或其他 MCP 配置。

### 原生弹窗启用与权限故障

若点击启用出现 `Only permissions specified in the manifest may be requested`，先检查是否仍运行旧扩展清单或代码。当前版本在清单中声明 debugger 必需权限，只在标准下载记录功能上使用可选权限。历史原因见 [CHANGELOG](../CHANGELOG.md#原生弹窗开发修订)。

在 `chrome://extensions/` 对路径为本仓库 `extension/` 的 DSH Browser Bridge 点击“重新加载”，由用户检查并确认 Chrome 如有出现的权限提示，确认扩展版本为当前 2.3.0，再打开弹出页点击“启用原生弹窗识别”。默认开关仍为关闭。若运行清单或权限未更新，弹出页会禁用启用按钮并提示重新加载。

`npm run test:native-browser` 使用不改写权限的原始 manifest，先通过真实 popup 点击验证启用，再验证页面控制条的真实鼠标/键盘折叠、仅圆点和展开按钮的折叠态、拖动阈值、展开后停止/允许、续租保留、窄窗口及长任务名边界，并验证原生空白 alert、confirm、prompt、beforeunload 与停止控制，避免测试临时添加 debugger 掩盖生产授权错误。隔离运行的控制条截图保存在本次临时目录，退出时清理。截图和调试输入仅针对隔离浏览器的本地测试页。

版本沿革见 [CHANGELOG](../CHANGELOG.md)。日期命名的实施与验收记录保留历史验证边界，不代替上述当前运维步骤。

## 故障定位

- 无法连接：先检查 Node、已有依赖与端口占用。不要因认证失败或端口已有其他服务而反复拉起进程。
- connected=false：确认扩展已启用，弹窗中的服务地址/令牌一致；不要加载两个相同桥接扩展。
- TAB_OCCUPIED：另一个任务占用页面。完成后主动 release，或等待租约/空闲回收；用户可通过页面提示或扩展弹窗停止控制。
- CONTROL_STOPPED：用户终止了旧任务，agent 不应自动换身份抢回。用户可在扩展弹窗点击“允许旧任务”恢复资格。
- stopping：有尚未结束的脚本，系统等待结束或确认 document 替换后才交接。停止不会撤销已经发生的业务副作用。
- 磁盘升级但行为未变化：检查服务进程和 MCP 是否已重启、Chrome 是否已重新加载正确目录。

仓库忽略依赖、产物、环境文件和本机 npm 配置，保留扩展 PNG 图标。Git 初始化不会产生提交；提交和推送须由用户明确授权。

## 2.0 增强能力的启停与回退

先检查 `browser_status` 的实际三端版本、协议 3、首窗和协商能力，再核对站点规则。用户按[增强指南](enhanced.md)逐项授权。先在本机测试页确认操作，业务站点按独立许可使用。可仅关闭单项，清空所有勾选后保留原有操作，敏感站点单独设为只读或拒绝。

升级前保存未知请求号与页面证据，停止监控并复核文件和指针，恢复临时视口后交还页面。先关闭有问题的增强能力。如需回退，保留本地未提交工作，恢复一套经确认的同版本服务、扩展和适配器，在任务空闲时分别重启或重载。重新检查实时版本和连接代次。旧版不识别新版站点规则，不能依赖旧版维持只读约束。

[Chrome 存储文档](https://developer.chrome.com/docs/extensions/reference/api/storage)说明，重新加载扩展会清空会话存储。先处理未完成的请求再重载。若发现调试提示已取消，先检查是否仍有开发者工具或另一任务占用。仅用户可从扩展弹窗恢复。状态与断线核对步骤见[增强指南](enhanced.md#断线后怎样恢复)。

复核可选下载权限时，可在 PowerShell 中为隔离测试临时设置 `DSH_TEST_DOWNLOAD_RECORDS=1`。该选项只修改临时副本的清单，不能替代用户对标准权限弹窗的选择。测试后移除本次设置的环境变量。日常运行和默认验收都应保持可选权限。
