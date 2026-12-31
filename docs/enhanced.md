# 增强能力与授权

## A　控制和站点权限（1.8.0）

在浏览器扩展弹窗展开「站点权限与调试连接」，核对标签编号和来源后设置。HTTP 与 HTTPS、不同端口和子域名分别授权。默认「常规操作」延续旧工具，增强能力默认关闭。「只读」限制脚本、按键、文件、导航和改变焦点的截图等操作。「拒绝」会停止该站点的控制，列表隐藏站点信息。仅本次控制的权限绑定标签及本次租约，在导航、停止、断线或交还时失效。持续规则保存在扩展本地，可改回常规并清空勾选。

点击「增强权限」旁的「一键全选」可勾选当前模式下所有可选项。只读模式仅勾选读取类权限，拒绝模式下按钮禁用。全选不会改变生效范围，点击「保存站点权限」后才生效。文件确认、终端操作审批和浏览器的可选下载记录权限仍需单独处理。

页面控制条只可停止，恢复必须通过扩展弹窗。浏览器取消调试后，续租不会再次附加。关闭占用的开发者工具后，可以在扩展弹窗明确选择「恢复本页调试」。弹窗识别仍由全局手动开关独立启用。调试连接按标签复用，Chrome 可能在同一配置的多个窗口显示调试提示。

- `browser_status` 的 `negotiatedCapabilities` 是适配器、桥接与已连接扩展的共同能力。协议仍为 3。缺少增强能力时，对应调用返回 `UPGRADE_REQUIRED`。
- `browser_session_status` 查询不占用页面。`site` 返回模式、授权范围、各组支持/许可/可用性、调试状态及代次。只读租约有 `canRead=true` 与 `canWrite=false`。状态查询不代表后续调用一定成功，扩展在执行时复核。
- 站点授权不等于网络隔离。常规操作仍能运行网页脚本，页面可能自行跳转、加载资源、产生服务器请求。只读站点请明确选择只读。已发送动作的结果不明时，先查原请求和页面，不自动重放。

### 隔离复核

运行 `npm run check` 和 `npm test`。`node scripts/native-dialog-smoke.mjs "<本机浏览器可执行文件>"` 使用临时配置、回环端口、独立服务和仓库扩展副本，覆盖浏览器窗口、控制条、扩展弹窗授权与原生弹窗。不会重载日常环境。

## B　按动作核验查询（1.9.0）

1. 在弹窗勾选「网络和日志」。调用 `browser_observe`，传入 `operation=start`、准确的 `path` 与 `method`，设置 `resultSelector`、`versionAttribute`、`successSelector`、`emptySelector` 和 `errorSelector`。结果版本和业务编号只读 `data-*` 属性，后者用 `queryIdAttribute` 与 `expectedQueryId` 配对。无明确成功判据时不报业务成功。
2. 只触发一次 `browser_click` 或 `browser_key`，带上返回的 `observationId`。批次也可给单个步骤带此标识。保留返回的 `requestId` 和 `observation`。每次新标记会替代前一个标记。`browser_wait` 可带观测标识做单次核验，长时间等待请放在批次之外。
3. 将 `observation` 内的 `observationId`、`actionId`、`cursor` 传给 `browser_events`，可指定 `timeout` 为 0～20000 毫秒。`requestId` 是桥接请求，`networkId` 是 Chromium 请求。按 `action`、`association`、`network`、`business`、`display` 分别判读。`unique_in_window` 仅表示时间窗内有一个候选，业务编号新匹配时才标为 `query_id`。同路径多请求、事件缺口、仅有旧表、无成功提示时不能据此认定成功。即便状态码为 200，也需成功或空集证据和结果更新。「成功」限定为调用方指定的页面判据成立。
4. `timedOut` 时可重读事件，不能自动重放写入。`browser_request_status` 可核对排队与执行耗时，事件正文不重复缓存。用 `browser_observe` 的 `operation=stop` 和原标识结束，导航、控制撤销、调试中断及断线也会使游标失效。

事件仅覆盖已授权主文档的同来源网络和主执行环境的控制台级别、异常。未指定精确路径时路径统一隐藏。正文、Header、查询串、完整日志及日志参数不采集，重定向保留同站阶段。默认最长 300 秒，最多 256 条、128 KiB 估算字节和 128 个在途请求。`gap` 表示丢失，`truncated` 表示本次输出可续读。跨域 iframe、其他目标及未开始观测时的事件不在覆盖范围内。

### 示例　避免把旧表格当成本次结果

以下使用[隔离查询页](../scripts/enhanced-scenarios.mjs)中的控件和结果判据。示例标签号为 12，实际使用应取当前任务打开或确认的标签。MCP 与 CLI 保持同一个 `agentId`。真实业务站点需重新确认接口路径、可见的成功标志和结果版本。

**开始观测**　用户为当前站点开启网络和日志后，调用 `browser_observe`。

```json
{"agentId":"example-query","tabId":12,"operation":"start","method":"POST","path":"/api/query","resultSelector":"#data","versionAttribute":"data-version","errorSelector":"#error","successSelector":"#success","emptySelector":"#empty"}
```

**触发一次查询**　用上一步返回的标识替换 `OBS_ID`，调用 `browser_click`。每次新的业务动作分配新的请求号。同一次动作超时或断线，保留原号查证。

```json
{"agentId":"example-query","tabId":12,"selector":"#run","requestId":"example-query-once","observationId":"OBS_ID"}
```

**核验本次结果**　将点击回执的 `observation.actionId` 和 `observation.cursor` 传给 `browser_events`。这里用 `ACTION_ID` 和 `0` 示例。

```json
{"agentId":"example-query","tabId":12,"observationId":"OBS_ID","actionId":"ACTION_ID","cursor":0,"timeout":2000}
```

只有 `verdict.verified=true` 才能依据所设判据采用本次展示的结果。若是 `http_error`、`rejected`、`ambiguous`、`unknown` 或出现缺口，保留原请求号并核对页面。只有超时时可以继续等同一动作的证据，不要再点击。结束后调用 `browser_observe`，使用 `operation=stop` 和原观测标识。

## C　控件、输入和拖动（1.10.0）

在站点权限里勾选所需能力。快照和严格等待使用「可访问性快照」。增强输入、编辑器和拖动需要「浏览器输入与拖动」，引用和角色定位同时需要快照授权。

- `browser_snapshot` 遍历顶层文档的语义候选，先按 `root`、`depth` 和可见性缩小范围，再对单页候选读取 Chrome 的角色和可访问名称。默认 48 个候选，最多 96 个。`offset` 按候选计，不按匹配数计。`truncated` 时用 `nextOffset` 或缩小范围。忽略密码控件、控制条、iframe 和封闭组件，不返回控件值。引用与坐标基准最长 60 秒，在新快照、换页、停止、换任务或调试中断后重新获取。
- `browser_click`、`browser_hover`、`browser_type` 和 `browser_key` 可选 `mode=trusted`。优先使用唯一 CSS、`ref`，或 `root` 下的 `role` 与 `name`。选择一种定位方式，视需要传 `documentId` 和 `expectedUrl`。滚动后重测并检查遮挡、禁用、焦点和控制条。快照坐标用 `basisId` 和视口 CSS 像素 `x/y`，滚动或缩放后须刷新。`browser_wait` 用 `strict=true` 检查唯一、可见、启用且位置稳定的 CSS 目标，不滚动。同源子页支持 CSS 定位的可信点击、悬停、输入和按键，需提供 `frameId` 及对应的 `documentId`。快照、引用和拖动仍限顶层。JumpServer 的输入和读屏使用[终端专用流程](terminal.md)。不提供任意调试指令或系统级快捷键。
- 普通输入验证最终值。`browser_type` 指定 `editor=ace`、`monaco` 或 `auto` 和唯一编辑器根节点时直接调用页面已有模型 API 替换全文，回读同一模型后给出 `verification=editor_model`。缺少接口、多个实例、只读或回读不符会停止。旧式隐藏缓冲区只给 `verified=false`。仓库测试使用本地接口夹具，真实编辑器的版本、撤销栈、业务回调仍需专项验收。
- `browser_drag` 提供起点和 `dx/dy`、`toSelector` 或基准内的 `toX/toY`。移动按最多 24 步发送，真实浏览器可能合并移动事件。可用 `verifySelector`、`verifyAttribute` 和 `expectedValue` 校验终点。没有终点判据时不报已验证。中断后只尝试释放，释放不明需人工检查，不能自动重拖。

## D　截图与视口（1.11.0）

- 默认 `browser_screenshot` 仍使用前台可见区。显式 `mode=background`、`full`、`clip` 要求「后台与整页截图」授权，失败不激活标签。裁剪传页面 CSS 像素 `x/y/width/height`。整页过大时用 `tileHeight` 和 `offset` 逐段抓取，按 `nextOffset` 续读。多段对应不同时间点，需核对固定元素、懒加载和动态内容。跨域嵌入内容若出现在截图内也会成为图片像素。
- 默认上限 1200 万像素，可调至 1600 万。每次 PNG 最多 12 MiB。后台合成使用临时最小帧保持渲染，完成、超时、停止后取消，不记录帧流。单图按 512 KiB 的 Base64 字符串分块传输，逐条验请求、套接字、租约、标签、传输编号、顺序、大小和最终 SHA-256。HTTP/WS 原有 4 MiB WebSocket 单消息上限保持不变。请求回查只保留元数据。
- MCP 交付图片块，DSH 和 CLI 保存本地 PNG。增强截图在画面基准稳定时额外返回 `basis`。固定区域未改变但页面整体尺寸变化时，`contentSizeChanged=true` 且 `basis=null`，先重新截图再按坐标操作。按图中像素定位时传 `basisId=basis.id` 和图内坐标，插件换算滚动量及图像比例。目标须位于当前视口内，页面变化后重新获取。
- 如果站点列表中存在拒绝规则，前台和后台截图都在截图前、发送前复核嵌入页面。发现已拒绝的来源或无法完整核对框架时，整张图都不交付。此检查依赖浏览器可以识别的文档，无法隔离一个网站自行绘制、复制或代理的其他站点内容。
- 勾选「临时视口」后，`browser_viewport` 支持 `measure`、`set` 和 `reset`。例如设置 `width=390`、`height=844`、`dpr=2`。不模拟触控、移动设备或传感器。覆盖保留至显式恢复、任务释放、导航或异常清理。多次调整保留最初实测值。允许截图时，必要时用一次非聚焦截图促使后台重绘并丢弃像素。恢复无法证实时，`site.viewport.recoveryRequired` 为真，暂停坐标操作。先恢复调试，再执行 `reset` 并核对 `verified`。操作系统最小化、多屏和实际桌面遮挡效果需要对应环境另验。

## E　文件与下载（1.12.0）

### 文件选入

1. 在扩展弹窗给目标来源授权「选择文件」。调用 `browser_file` 的 `request`，指定唯一的 `input[type=file]` 控件 CSS，可传 `expectedNames` 核对文件名称与顺序。仅支持顶层文档的普通文件控件，不支持目录、跨站表单目标或任意路径。可用隐藏的标准输入控件，自定义原生选择窗口另行人工处理。
2. 打开扩展弹窗，核对来源、标签、任务、控件、文件名，再选文件并勾选确认。每次最多 4 个、合计 8 MiB，待用字节总额 16 MiB，最长 120 秒。文件内容仅从用户弹窗到扩展、再到授权控件，不通过桥接、日志或持久存储。支持取消。网页脚本可能在文件选入时立即发起外部传输。
3. 用返回的 `fileId` 查询 `status`，经确认后 `apply` 只可执行一次。`cancel` 取消未选入请求，`clear` 仅清空仍属于本次选择的文件并回读。任务停止、页面变化或断线都会销毁待用授权。已经选入的文件不会因任务结束自动撤销。控件清空不代表网站已撤销排队或上传。`uploaded`、`business` 没有回执时均为 `unknown`。

### 下载归属

1. 勾选「下载观测」，使用 `browser_download` 的 `start`，给出同来源的 `path`（不含查询串）。将 `downloadId` 传给一次 `browser_click`。开始信号需在操作后 30 秒内出现。观测最长 180 秒。用 `status` 查询、`stop` 结束。默认只返回页面信号。
2. 需要标准记录时，用户先在扩展弹窗手动开启可选 `downloads` 权限。关联限定在本任务、本页、点击之后、相同地址、起始时间以及文件名和字节证据。仅在唯一记录完成、文件仍存在且检查通过时给 `diskVerified=true` 和**完整落盘路径**，其中可能包含用户名。不打开文件，不扫描下载历史。多个候选、跨站跳转、未获权限或证据不足时不返回路径。记录状态来自浏览器，不保证后续未被外部进程改动。
3. 隔离验收默认使用原始清单、临时目录和本地生成的测试文件。单独的 `DSH_TEST_DOWNLOAD_RECORDS=1` 用例仅在临时配置的扩展副本中预授下载记录权限，用于确认完成路径及同名并发。真实系统授权对话框不在此自动化用例范围内。

## F　交付和显式结束（2.0.0）

`browser_open` 可选 `temporary=true`。它只标记本次任务创建的后台页，不承诺一定会关闭。创建之后不能把用户原有页改成临时页。在目标站点勾选「回收临时页」才允许回收。`browser_session_status.page` 可查看来源、临时标记、文档确认情况和保护原因。

| 目的 | `browser_session` 参数 |
|---|---|
| 只释放一个租约 | `action=release` 和 `sessionId` |
| 将当前标签标记为交付页 | `action=keep`、`tabId` 和当前 `sessionId` |
| 交还本任务所有页面，默认保留 | `action=finish` 和稳定的任务身份 |
| 同时尝试回收合格的临时页 | `action=finish`、`closeTemporary=true`，可加 `keepTabIds`、`requestId` |

任务结束按 owner 处理，不传单页凭据。服务列出本任务当前租约，扩展再核对创建来源、文档、首窗、站点授权、用户操作和清理状态。出现激活、移窗、换页、固定、分组、用户输入、草稿、模态阻塞或归属存疑时保留页面。带子文档、可编辑区域、自定义组件或超过 5,000 个元素的页面也保留。受信任的自动输入也可能触发保护。服务等待先前发出的控制申请和交付标记完成后才确定交接范围。对每页返回该次 `sessionId`、`disposition` 与 `reason`，查看 `released` 判断交接是否结束。遇到 `unknown` 先检查原请求和浏览器。没有可靠的宿主结束信号时，用显式结束操作。空闲到期或适配器退出只释放控制，绝不自动关页。

断线会清除一次性授权、观测和控件引用，临时页进入保护状态。重新连接后先查询会话，新身份不能沿用旧任务的节点或回收权限。原生弹窗和未结束脚本仍要求人工确认或实际结束。没有跨宿主的自动结束钩子。

### 断线后怎样恢复

1. 先查 `browser_request_status` 和 `browser_session_status`。切勿用再次执行写入来确认第一次是否生效。重查同一 `finish` 请求号仅返回缓存期限内的原回执，不影响后来新取得的租约。
2. 同一个运行中的服务仍记得任务原先的窗口限制。重载扩展后，即使已交还最后一页，也不能切换到其他窗口。服务和扩展同时重启时先人工核对窗口和标签。没有跨进程的持久任务日志。
3. 工作线程重新启动时，仅清理能由扩展自身确认的旧调试连接。用户停止、用户取消调试或无法确认归属时，需要在弹窗检查并恢复。重新获取授权、快照和观测，不沿用旧引用。
4. 临时视口意外中断时先执行 `browser_viewport` 的 `measure`。若仍显示 `recoveryRequired=true`，在授权恢复后执行 `reset` 并确认 `verified=true`。后台页有时要等到渲染后才能核实尺寸。
