# dsh-browser-bridge 2.3.0

统一维护 Chrome 扩展、本机 HTTP/WebSocket 服务和 MCP、DSH、CLI 入口。三个入口共用 lib/runtime.js，默认从 tools.manifest.json 注册全部 35 个工具。

**2.3.0 升级提示**　连接正常、控制有效时，三个状态工具默认返回摘要。依赖 `site.features` 或原始能力清单的脚本请传 `full: true`，或为适配器设置 `DSH_BRIDGE_FULL_STATUS=1`。表格精简、正文增量和工具分组均需显式开启。用法、兼容范围和测量结果见[精简输出指南](docs/token-usage.md)。

**JumpServer 与网页终端** 请先读[终端操作指南](docs/terminal.md)。先识别和绑定目标，再按站点授权。`prefill` 会立即输入一行。快捷模式传入 `waitForApprovalMs` 后，操作者核对目标和整行，点一次批准，原请求复核后发送回车。可选的 Canvas 画面比对只在浏览器内运行。原有分步确认仍可用。

**升级后先看[增强能力与授权](docs/enhanced.md)**。原有 DOM 操作默认可用。站点权限、可选下载记录和原生弹窗识别分别设置。增强模式失败时不会自动切换输入方式或激活后台标签。

## 阅读顺序

- 首次使用：按本文启动服务、加载扩展，再运行下面的端到端示例。
- 理解控制流与安全边界：[架构说明](docs/architecture.md)。
- 配置、升级或排查连接：[运维说明](docs/runbook.md)；DSH 宿主另见 [DSH 接入](docs/dsh-plugin.md)。
- 编排请求或维护适配器：[协议说明](docs/bridge-api.md)、[适配器维护](docs/adapters.md)，参数以 tools.manifest.json 为准。
- 查询版本变化：[CHANGELOG](CHANGELOG.md)。历史实施与验收记录从其中链接进入，不作为当前操作步骤。

单行预填、回执异常和画面比对见 [2.2.1 专项验收](docs/2026-12-26-terminal-stability.md)。早期覆盖范围见 [2.1.0 终端验收](docs/2026-12-26-terminal-validation.md)和 [2.0.0 通用验收](docs/2026-12-26-release-validation.md)。

## 目录与启动

```text
dsh-browser-bridge/
  bridge/                 本地服务和独占控制管理（CommonJS）
  extension/              Chrome 加载的扩展目录
  lib/                    共享客户端与 DSH 原生入口（ESM）
  examples/               MCP、CLI 入口和 MCP 配置示例
  scripts/                语法检查、图标生成
  tests/                  行为、控制权、扩展和传输测试
  docs/                   接入、协议和运维说明
  tools.manifest.json     工具单一事实源
  package.json            全项目依赖与命令入口
```

以克隆目录为项目根目录。在 Chrome 的 `chrome://extensions` 启用开发者模式，选择“加载已解压的扩展程序”，加载项目的 `extension` 子目录。迁移路径时先移除旧扩展，避免两个扩展交替连接同一服务。

在项目根目录执行 `npm start` 可独立运行共享服务；MCP 默认也能按需自启。`npm run cli -- status` 查看状态，`npm run check` 和 `npm test` 执行检查。环境与故障处理见 [运维说明](docs/runbook.md)。

已有依赖可直接复用，不必重复安装。新的 Git 克隆不包含 node_modules；新机器需准备 Node 22+，并在允许安装依赖后执行 `npm ci`。扩展不需要构建；Git 克隆后可直接加载 extension。

## 第一个端到端调用

先在项目根目录的一个终端运行 `npm start`，并加载扩展；在另一个 PowerShell 终端执行 `node examples/cli.mjs status`，确认 `connected=true`、`versionsMatch=true`。CLI 不会自动启动服务。

以下示例只创建和操作本地 `/test` 页，不读取或修改业务页面。每次运行生成独立任务身份，同一轮的所有命令复用它：

```powershell
& {
    $agentId = [guid]::NewGuid().ToString()

    # 所有步骤复用同一身份；失败立即停止，不自动重放写操作。
    function Invoke-BridgeExample {
        param([string[]] $CliArguments)
        $output = & node examples/cli.mjs @CliArguments "--agentId=$agentId"
        if ($LASTEXITCODE -ne 0) { throw '调用失败：请检查错误和 requestId，停止后续步骤。' }
        ($output -join "`n") | ConvertFrom-Json
    }

    $tab = Invoke-BridgeExample -CliArguments @('open', 'http://127.0.0.1:8765/test')
    Invoke-BridgeExample -CliArguments @('wait', [string]$tab.id, '#box', '10000') | Out-Null
    Invoke-BridgeExample -CliArguments @('type', [string]$tab.id, '#box', 'hello bridge') | Out-Null
    Invoke-BridgeExample -CliArguments @('click', [string]$tab.id, '#btn') | Out-Null
    $result = Invoke-BridgeExample -CliArguments @('extract', [string]$tab.id, '#result')
    if ($result.items[0].text -ne 'clicked: hello bridge') { throw '测试页结果不符合预期，请保留页面核验。' }
    $result.items[0].text

    # 验证通过后，只关闭本轮创建的测试页；失败时保留现场。
    Invoke-BridgeExample -CliArguments @('close', [string]$tab.id) | Out-Null
}
```

预期输出 `clicked: hello bridge`。失败时不要重跑整段；若写请求为 `unknown`，先按原 `requestId` 查询结果并核验页面，见 [协议说明](docs/bridge-api.md#请求与错误)。

## 当前版本与升级

- 版本 2.3.0，协议 3。运行 `browser_status` 核对三端 `versionsMatch=true`、`taskWindowAvailable=true`。磁盘版本不代表运行版本。
- 需要 Node 22+、Chrome 120+；继续使用现有依赖，不需要新增软件包。
- 当前默认读取预算、后台打开与定位要求见“工具”和“输出和恢复”；版本变化见 [CHANGELOG](CHANGELOG.md)。
- 修改磁盘源码不等于运行进程已升级。重启 bridge、重载扩展并重连 MCP 客户端；DSH 接入方式见 [DSH 接入](docs/dsh-plugin.md)。
- 混用没有 `task-window-v1` 的老版本时，可查服务状态，但不能列举、申请或操作页面。

**窗口绑定**：同一任务第一次成功控制哪个标签，就固定在哪个窗口。先列出标签不会绑定；CLI 首次开页可显式传 `--windowId=N`。若你在另一窗口浏览，任务的开页、搜索和列表仍在原窗口；传错窗口会被拒绝。释放或关闭单个标签不解除绑定；绑定窗口关闭后须停下确认，不自动转移或创建窗口。默认截图和显式激活会把目标窗口带到前台。选择后台模式可保持原窗口焦点。不要更换任务身份来绕开绑定。

## MCP 配置

保留已有服务配置；将示例中的 `C:/path/to/dsh-browser-bridge` 替换为实际项目绝对路径。若宿主的 PATH 中没有 Node，将 command 改为 node.exe 的实际绝对路径：

```toml
[mcp_servers.dsh_browser_bridge]
command = 'node'
args = ["C:/path/to/dsh-browser-bridge/examples/mcp-server.mjs"]
startup_timeout_sec = 15.0

[mcp_servers.dsh_browser_bridge.env]
DSH_BRIDGE_AUTOSTART = "true"
```

默认自动使用同项目内的 bridge，无需配置 DSH_BROWSER_BRIDGE_DIR；该变量仅用于显式覆盖服务目录。JSON 配置见 [examples/mcp.json](examples/mcp.json)，复制其中服务项并调整绝对路径，保留宿主其他配置。MCP 宿主应直接执行 node + examples/mcp-server.mjs，避免 npm 的日志混入 stdio 协议。

DSH_BRIDGE_URL 支持自定义本机端口；自启会使用此 URL 的端口。DSH_BRIDGE_TOKEN 同时用于健康检查和动作请求。401 或非桥接服务不会触发重复启动。客户端只管理自己启动的 bridge 进程，外部服务生命周期不受影响。

## 工具

| 工具 | 作用 | 调度 |
|---|---|---|
| `browser_status` | 查看服务、扩展和心跳状态 | 读取 |
| `browser_tabs` | 按任务列出标签和窗口号；绑定后只列该窗口 | 读取 |
| `browser_open` | 在任务窗口后台打开；首次可指定窗口 | 串行写操作 |
| `browser_navigate` | 请求页面跳转；用 wait 确认就绪 | 串行写操作 |
| `browser_activate` | 激活标签页并聚焦窗口 | 串行写操作 |
| `browser_close` | 关闭指定标签页 | 串行写操作 |
| `browser_read` | 读取正文；默认 8000 字符，支持续读 | 读取 |
| `browser_extract` | 提取元素状态与定位信息；总预算和分页 | 读取 |
| `browser_click` | 单次点击；默认要求唯一可见匹配 | 串行写操作 |
| `browser_type` | 填写输入框；返回验证结果而不回显全文 | 串行写操作 |
| `browser_key` | 合成按键事件；不保证浏览器默认快捷键 | 串行写操作 |
| `browser_wait` | 等待元素状态；超时是错误，不滚动页面 | 读取 |
| `browser_eval` | 执行页面 JS 表达式（等待 Promise）；受 CSP 限制，按写操作串行 | 串行写操作 |
| `browser_screenshot` | 默认激活标签，也可显式选择后台、整页和区域模式 | 串行写操作 |
| `browser_search` | 浏览器搜索。需要人工验证时保留原页，支持按原关键词和 `resumeTabId` 续读 | 串行写操作 |
| `browser_scroll` | 滚动页面或指定容器 | 串行写操作 |
| `browser_check` | 幂等设置复选框或单选框状态 | 串行写操作 |
| `browser_select` | 精确选择原生下拉选项 | 串行写操作 |
| `browser_hover` | 向元素发送合成悬停事件 | 串行写操作 |
| `browser_frames` | 列出可注入 frame 与 documentId | 读取 |
| `browser_batch` | 连续执行最多 20 步；失败即停止并返回已完成步骤 | 串行写操作 |
| `browser_request_status` | 查询命令状态与结果；不重放请求 | 读取 |
| `browser_session` | 获取、续期、释放、标记交付或结束任务 | 串行写操作 |
| `browser_session_status` | 原子查看连接、版本、标签页 generation、所有者、租约和读写能力 | 读取 |
| `browser_ensure_session` | 经扩展确认后续租或重新获取当前任务的标签页控制 | 串行写操作 |
| `browser_dialog` | 读取原生弹窗状态，包括空正文；不注入页面、不自动关闭 | 读取 |
| `browser_handle_dialog` | 按最新 dialogId 显式确认/取消；不能绕过占用或用户停止 | 有占用与 ID 校验的窄恢复通道 |
| `browser_observe` | 受限网络与日志观测的开始、停止 | 串行写操作 |
| `browser_events` | 按游标读取事件，核验查询归属和刷新 | 读取 |
| `browser_snapshot` | 局部可访问性快照和临时控件引用 | 读取 |
| `browser_drag` | 分步拖动及可选终点验证 | 串行写操作 |
| `browser_viewport` | 测量、临时设置和恢复尺寸 | 串行写操作 |
| `browser_file` | 用户选定文件、一次性授权和清空回读 | 状态读取，其余串行 |
| `browser_download` | 观测当前动作的下载，可选标准记录验证 | 状态读取，其余串行 |
| `browser_terminal` | 终端识别、绑定、回显、单行预填和确认回车、文件及局部画面 | 按请求串行 |

## 原生空白弹窗

扩展清单声明 `debugger` 必需权限，由用户在 Chrome 加载/重新加载扩展时检查并确认权限变更；原生弹窗识别不申请可选权限。只有用户在扩展弹窗开启标准下载记录时才申请 `downloads`。

权限获准后，在扩展弹出页点击“启用原生弹窗识别”。功能仍默认关闭，权限获准或重载本身不会自动启用；仅观测当前受控页面，Chrome 可能显示正在调试的提示条，不会自动确认 alert/confirm/prompt/beforeunload。若当前运行清单未更新或权限未获准，按钮禁用并提示重新加载，不再重复发起无效申请。

启用后，`browser_dialog` 和 `browser_session_status` 返回 `dialog.known / blocked / active`；空正文仍是实际弹窗，`active.blank=true`。已观测的弹窗会使 DOM 读取返回 `NATIVE_DIALOG_OPEN`，避免把旧结果误当新操作成功。处理弹窗需最新 `dialogId` 和明确的 `accept`，prompt 可传 `promptText`；关闭弹窗不代表原查询成功，不能重放 unknown 请求。

观测前已打开的弹窗没有可靠的打开事件补发保证。短时只读脚本探测未响应时只标记 `known=false / blocked=true`，返回 `PAGE_SCRIPT_BLOCKED`，提示用户人工核验，不伪造弹窗类型或空白正文。用户停止后，agent 不能调用恢复工具；用户可在浏览器原生弹窗或扩展弹出页手动处理。仍须等待实际旧脚本结束才能移交控制。

当前启用与故障处置见 [运维说明](docs/runbook.md#原生弹窗启用与权限故障)，历史修订和验证记录见 [CHANGELOG](CHANGELOG.md)。

## 输出和恢复

- `browser_status`、`browser_session_status` 和 `browser_ensure_session` 可用 `full: true` 查看完整回执。摘要中按 `negotiatedCapabilities` 和 `site.available` 判断当前可用项。遇到占用、用户停止、版本不匹配或页面阻塞时，保留完整诊断。
- `browser_extract` 和 `browser_batch` 可传顶层 `compact: true`。成功提取的数据可能以 `table` 或原来的 `items` 返回。`browser_read` 可传 `delta: true` 获取游标，下一次传 `cursor` 比较正文。详见[还原和续读示例](docs/token-usage.md)。

遇到 `SEARCH_VERIFICATION_REQUIRED` 时让用户在 `details.tabId` 对应的原页自行处理。完成后由同一任务再次调用 `browser_search`，保留原 `engine` 和 `query`，把该标签号作为 `resumeTabId` 传入。续读只读取当前结果，保留页面。控制已失效时先查看 `browser_session_status`。具体错误和版本要求见[搜索与续读](docs/bridge-api.md#搜索与续读)。

前台截图会等待页面转为可见。收到 `CAPTURE_UNAVAILABLE` 时先检查窗口状态，已获站点授权时也可明确选择 `mode=background`。工具不会自行切换截图方式。可信输入只在首次派发前等待浏览器提示条引起的视口高度变化，目标被替换或移动时仍需重新定位。

- 正文默认 8000 字符，不默认传输 HTML；offset/nextOffset 支持续读。
- extract 的 max 为字段序列化总预算，默认 8000；默认最多 20 项，返回 totalCount、returnedCount、truncated、nextOffset。单项 textTruncated 可改用 browser_read 的精确 selector/offset 续读。
- MCP 截图返回原生 image 内容块；DSH/CLI 将截图保存为 PNG 并返回路径，不输出 Base64 文本。DSH_BRIDGE_ARTIFACT_DIR 可设置目录，默认系统临时目录下的 dsh-browser-bridge。
- type 返回状态与字符数，不回显长文本。命令成功只说明该动作的验证范围，不等于后端业务已完成；使用 wait/read 验证页面后置条件。
- batch 最多 20 步，在 bridge 写队列中连续执行，失败停止，无业务回滚。默认输出预算 16000 字符，过量步骤结果标记 omitted。
- 页面首次使用自动申请独占控制；适配器按任务身份缓存 session，绝不按共享进程或 tabId 继承其他任务的占用。
- requestId 用于查询/去重；unknown 不能自动重放。记录保留约 5 分钟、最多 1000 项，服务重启清空；查不到记录不代表未执行。
- `browser_session_status` 是返回时的已确认快照，`canWrite=true` 只表示该时刻控制权有效；实际动作仍会在队列和扩展派发前再次确认。`browser_ensure_session` 只恢复租约，不抢占其他任务、不绕过用户停止，也不重放 unknown 动作。
- 默认开页使用 `active=false`。默认截图和激活会影响焦点。悬停、按键默认合成，增强输入需显式指定 `mode=trusted` 或使用临时引用。
- frameId/documentId、CSS 的 >>> open-shadow 穿透、text=/label=/placeholder=/role= 可用于明确定位。增强操作默认针对顶层文档，同源子页的可信输入和终端另有[定位与授权要求](docs/terminal.md)。封闭组件内部、通用 CDP 接口和任意系统对话框不在范围内。

## 验证

```powershell
npm run check
npm test
npm run test:native-browser
npm run test:live-browser
npm run cli -- status
npm run cli -- tabs
```

普通测试启动随机本机端口的隔离 bridge 和模拟扩展，不修改用户标签页。native-browser 使用已安装 Chromium、原始 manifest 和隔离配置；live-browser 是显式发布验收，需没有其他受控任务并已手动启用原生观测。后者仅新建本地 /test 标签页和固定公开搜索，实际等待五分钟，结束关闭自身页面，报告与截图写入忽略的 .verify/。详见 docs/runbook.md 与 docs/bridge-api.md。

## 独占控制与手动终止

页面默认在右上角显示“任务名 正在控制此页面”，附“停止控制”按钮；扩展图标徽标和弹窗也展示状态。拖动任务名区域可以移动控制条；点击任务名或“收起/展开”可以切换折叠。折叠后仅显示状态圆点和“展开”按钮，仍可拖动圆点移动；展开后显示任务名和停止按钮，也可通过扩展弹窗停止控制。任务名/圆点区域获得键盘焦点后，Enter/空格切换折叠，方向键移动（Shift 加速）。窗口缩小、展开或任务名变长时，控制条会调整到可见区域。

位置和折叠状态在当前页面 document 内保留，续租或停止/重新允许不会重置；刷新/跳转后恢复默认位置和展开状态。无法注入的保护页面使用扩展弹窗作为操作入口。控制提示使用 closed shadow，不进入正文/元素读取结果。

同一标签页只允许一个任务；其他任务立即收到 TAB_OCCUPIED，既不排队也不自动接管。status/tabs 可查看占用情况；read/extract/wait/frames 与写操作一样要求任务归属。服务端和扩展端都检查控制会话。

- 租约与空闲保持时间均为 5 分钟，常驻适配器每 20 秒续租；无执行中命令且 300 秒无页面活动后回收。策略集中在 tools.manifest.json.controlPolicy；单纯心跳或续租不延长空闲保持上限。
- agent 崩溃或 CLI 进程退出后，没有续租则约 5 分钟回收；未结束的旧脚本仍等待扩展确认结束，不能因到期交给其他任务。CLI 连续命令通过相同任务标识恢复同一归属。

- 写队列最多 100 项，未执行的取消项可即时移除。续租在共享 runtime 内单轮不重叠，跨任务最多 4 组并发，避免积压连接请求。页面提示条每个 document 只保留一个未完成注入和最新状态，避免重复注入，也不阻塞控制确认。控制流见 [架构说明](docs/architecture.md)。
- “停止控制”先在扩展本地撤销，再通知 bridge 取消未执行命令；离线也记录停止状态。旧任务不能自动重新占用，用户只可在扩展弹窗点击“允许旧任务”恢复其申请资格。
- 已注入且未结束的脚本保留“停止中”，直至结束或确认旧 document 已被刷新替换；无法确认时不自动交给其他任务。停止不回滚已发生的点击、提交或网络副作用。
- 停止状态在 Chrome storage.session 中保存，跨扩展 worker 重启恢复。浏览器整体退出不会保留控制会话。

## 调用者身份

DSH 原生入口采用宿主 exec.agent 对象区分任务。MCP 使用宿主元数据 dsh/agentId；宿主未提供时，调用参数必须含稳定且唯一的 agentId（建议任务 UUID），可附 agentName。也可用环境变量 DSH_AGENT_ID，但只能用于确实由单一任务专用的 MCP 进程。不要把不同任务配置为同一个 id。

同一任务的每次调用保持相同 agentId，例如：{"tabId":123,"selector":"#query","agentId":"task-unique-uuid","agentName":"报表核验"}。

适配器生成归属凭据；进程级命名空间防止两个 MCP 进程的同名任务被合并。MCP 进程重启后身份凭据重建，旧占用通过 TTL/用户停止回收。CLI 多次启动需设置同一个 DSH_AGENT_ID 或传 --agentId；多个 CLI 任务必须使用不同 id。

这些机制用于合作式 agent 的冲突隔离，不是针对恶意本机进程的身份认证。直接 HTTP 调用也必须携带 X-DSH-Owner；重放旧 sessionId 不能绕过其他 owner。
