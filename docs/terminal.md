# 网页终端操作指南

适用版本为 2.1.0，协议 3。`browser_terminal` 可识别 JumpServer 的 Luna 页面、同源 KoKo 子页面和常见 xterm 结构。操作前先确认只有一个获授权的测试会话。运维操作可能立即影响远端。遇到密码、验证码、广播、多会话或目标不清，请停止并交给操作者。

## 第一次使用

1. 在任务空闲时[重载扩展并更新服务与适配器](runbook.md)。`browser_status` 应报告三端 2.1.0，工具列表应有 35 项。
2. 由操作者自行登录，打开已授权的终端并确认资产、账号和当前工作窗口。不要向工具传递连接链接、令牌、口令或登录参数。
3. 根据 `browser_tabs` 找到标签号。使用同一任务身份调用 `inspect`。结构检查无需授予回显权限，结果包含文档标识、候选数量、画布层数、文本行能力和焦点状态。`contentRead=false`。已识别的 JumpServer 连接地址在标签、框架和会话摘要中省略查询参数及原始标题。
4. 核对 `terminals` 只有一个候选，`ambiguous=false`。使用顶层 `documentId` 和候选的 `frameId`、`documentId` 调用 `bind`。保留返回的 `bindingId`。绑定后用 `status` 检查焦点、遮挡、批准状态和送达编号。
5. 在扩展弹窗的「站点权限与调试连接」选择对应标签和权限。建议按本次控制授权。修改权限后重新检查和绑定，旧批准不能沿用。仅检查结构时在此之前即可释放会话。

| 需要做的事 | 应开启的站点能力 | 额外条件 |
|---|---|---|
| `inspect`、`bind`、`status` | 基础读取 | 站点未被拒绝，绑定需目标标签处于活动状态 |
| `read` | `terminalRead` | 允许只读模式，仅返回可见文本行 |
| `vision` | `terminalRead`、`terminalVision`、`capture` | 允许只读模式，限定可见终端画布 |
| `prepare`、`send` | `terminalRead`、`terminalInput` | 常规模式，每次按意图确认，实际发送时终端需聚焦 |
| `file` | 上述两项及 `files` | 在扩展弹窗内选文件并确认 |
| 发起下载 | 上述读写两项及 `downloads` | 唯一可见的同源下载链接，单独批准 |
| `download` 查询或停止观测 | `downloads` | 有效绑定和本次 `downloadId`。返回路径还需要可选浏览器权限 |

工具协商标记分别为 `terminal-v1`、`terminal-read-v1`、`terminal-input-v1` 和 `terminal-vision-v1`，另复用 `files-v1`、`downloads-v1`、`capture-v1`。能力标记表示三端支持。站点授权和单次批准分别核验。

## 最小请求

MCP 与 DSH 的公开工具名为 `browser_terminal`。CLI 可使用 `node examples/cli.mjs call terminal --file 请求.json`，或 `node examples/cli.mjs call terminal '<JSON>'`。当宿主未提供身份时，使用固定且独立的 `agentId`。HTTP 入口为 `POST /api/tabs/:id/terminal`，身份和期限见[协议说明](bridge-api.md)。

以下示例只演示本地仿真页，标签号和各项标识均为占位值。先检查结构。

```json
{"agentId":"local-demo","tabId":101,"operation":"inspect"}
```

按上一步的实际返回绑定。`topDocumentId` 取自外层，另外两项取自同一候选。

```json
{"agentId":"local-demo","tabId":101,"operation":"bind","topDocumentId":"TOP","frameId":3,"documentId":"CHILD"}
```

之后每次携带同一个 `tabId`、任务身份和 `bindingId`，每步使用独立的请求号。以下 JSON 行分别表示独立请求。等待用户操作时释放调用队列，不要循环申请。

```jsonl
{"agentId":"local-demo","tabId":101,"bindingId":"B","operation":"status"}
{"agentId":"local-demo","tabId":101,"bindingId":"B","operation":"read","maxText":2048}
{"agentId":"local-demo","tabId":101,"bindingId":"B","operation":"read","cursor":"LAST","expect":"本地样本"}
{"agentId":"local-demo","tabId":101,"bindingId":"B","operation":"vision","region":{"x":4,"y":4,"width":480,"height":90}}
```

绑定固定任务、租约、站点、标签代次、顶层及子文档、资产与账号、可见会话和具体组件。默认最长 300 秒，不能靠心跳延长。通过界面标记或启动参数识别资产和账号，无法证明远程主机的实际身份。没有一致身份时只做结构检查。发现广播直接停止。`broadcast=unconfirmed` 表示界面没有提供明确的关闭信号，操作者还需在弹窗确认广播已关闭。

## 文字、回显和回车

单次输入最多 512 个 UTF-16 代码单元，仅允许一行可打印文字。换行、制表符、控制字符、行尾空白和识别出的凭据内容会被拒绝。即使没有回车，部分程序也会立即响应文字。

| 顺序 | 工具或人工动作 | 操作结果 |
|---|---|---|
| 1 | `operation=prepare`、`intent=text`、`text=DSH-CANVAS` | 得到本次 `approvalId`，页面尚未收到文字 |
| 2 | 操作者在扩展弹窗核对资产与账号提示、完整文字、单会话、广播及敏感提示，决定批准或拒绝 | 仅批准本次文字，关闭弹窗并保持原终端聚焦 |
| 3 | `operation=send` 和前一步的 `approvalId` | 最多发送一次。保存返回的 `deliveryId`，此时 `submitted=false` |
| 4 | 检查 `echo`。DOM 或辅助文本须精确追加并得到 `matched`。纯 Canvas 返回 `manual_required` | 重新打开弹窗，按屏幕逐字录入本次可见回显。禁止粘贴和拖放。只在完整一致时确认，得到 `operator_confirmed` |
| 5 | 只有用户要求提交，且已核对整个输入行，才可 `prepare`、`intent=enter`、`deliveryId` | 产生新的 `approvalId`。操作者还须单独批准回车 |
| 6 | `send` 和新的 `approvalId` | `submitted=true` 表示浏览器已派发回车。远端结果仍为 `execution=unknown`，需按授权另行核验 |

申请和回显各自最长 60 秒，批准后发送窗口最多 30 秒，均受原绑定和回显的剩余期限限制。人工核对后若只需保留文字，到第 4 步停止。审批期间额外按键、输入、粘贴、指针或滚轮可能使先前批准失效。监听只作失效标记，不记录键值。纯画布上的远端刷新无法用这项检查排除，批准前务必再看当前完整输入行。如有疑问应拒绝并由操作者接手。

## 回显与画面

- `read` 优先取可见 DOM 行，随后尝试可见辅助文本，最多 120 行、每行 1024 个字符。`maxText` 默认为 4096，范围 256～8192。`cursor` 只关联最近一次返回。`snapshot` 表示首次读取，`unchanged` 表示未变，`appended` 表示存在严格追加，`replaced` 表示窗口变化或前次截断后重新读取。仅在完整、未脱敏的新增段中检查 `expect`。
- `sensitive` 表示发现敏感提示，`unavailable` 表示没有可读行。纯 Canvas 没有 DOM 回显。发现凭据赋值等常见模式会隐藏整行。模式匹配可能漏掉敏感数据，请最小化范围。
- `vision` 的 `region` 是相对可见终端屏幕左上角的 CSS 像素。省略时尝试完整终端区域。区域须完全落在可见屏幕内，最大 1920 × 1080，另限 320 万物理像素和 5 MiB。裁剪前后及识别后复核坐标、文档、绑定和授权。遮挡检测使用采样点，不能证明每个像素没有被覆盖。
- 默认尝试 [Windows 本机 OCR](https://learn.microsoft.com/en-us/uwp/api/windows.media.ocr.ocrengine?view=winrt-26100)。图像通过本地管道传给仓库内的 PowerShell 脚本，脚本不上传图片，也不安装语言包。系统或语言环境不支持时返回 `unavailable`。`recognize=false` 可跳过识别。`changed` 只比较同一区域，首次为 `null`。光标变化也可能改变结果。`confidence=unknown`，OCR 和画面变化均不能用于批准回车或证明执行完成。
- 默认不返回图片。`includeImage=true` 明确请求裁剪图，MCP 以原生图片返回，DSH 和 CLI 写入本机图片文件。识别出敏感内容时抑制图片。关闭识别会失去 OCR 的敏感内容检查。授权前务必确认画面可分享。

## 按键、滚轮和文件

- 按键和滚轮都走 `prepare`、弹窗确认、`send`。`intent=key` 接受 `Ctrl+C`、`Ctrl+ArrowLeft`、`Ctrl+ArrowRight`、方向键、`PageUp`、`PageDown`、`Backspace`、`Delete`、`Home`、`End`、`Tab` 和 `Escape`。终端有文本选择时拒绝中断键。回车只接受独立流程。`intent=wheel` 的 `dy` 为非零整数，绝对值最多 1200，正数向下。
- `operation=file` 通过 `phase=request` 申请，可指定 `expectedNames`。在弹窗选择文件并确认，使用相同 `fileId` 查询 `status` 或执行一次 `apply`。可 `cancel` 未使用的请求或 `clear` 本次放置的文件。仅支持绑定子文档或顶层终端中的唯一普通文件控件，最多 4 个文件、合计 8 MiB，授权最多 120 秒。禁止任意路径、目录及代理提供文件字节。页面可能在控件变化时自动上传。`selected=true` 仅说明控件收到文件，`uploaded` 和 `remote` 仍为 `unknown`，清空控件无法撤销远端操作。
- 下载须存在唯一可见的同源 `a[download]`。`prepare` 使用 `intent=download`，批准后 `send` 只点击一次。以 `operation=download`、`phase=status` 和 `downloadId` 核验，`phase=stop` 结束观测。默认仅报告页面信号。用户主动启用可选 `downloads` 权限，且唯一匹配到已完成的浏览器记录，才返回完整落盘路径。路径可能包含用户名。
- 不接管远程桌面、系统文件窗口、SFTP 通道或任意终端协议。页面没有符合要求的控件时停止。

## 普通同源子页

普通页面可通过 `browser_frames` 取得 `frameId` 和 `documentId`，获 `input` 授权后为 `browser_type`、`browser_key`、`browser_hover` 或 `browser_click` 传 `mode=trusted` 与唯一 CSS 选择器。三端须有 `frame-input-v1`。不支持跨源、过期文档、变形或被遮挡的目标，也不把顶层快照引用、坐标、编辑器或拖动扩展到子页。

已识别的终端及 JumpServer 连接路由拒绝通用输入、脚本、文件、正文读取、网络观测和截图等动作。`browser_frames` 和有限的结构等待仍可使用。不要用普通表单动作替代终端授权。

## 失败后处理

| 返回码或状态 | 处置 |
|---|---|
| `SITE_READ_ONLY`、`SITE_PERMISSION_REQUIRED`、`SITE_DENIED` | 检查用户决定，拒绝后停止 |
| `TERMINAL_AMBIGUOUS`、`TERMINAL_BROADCAST`、`TERMINAL_TARGET_CHANGED`、`STALE_DOCUMENT` | 停止。由操作者恢复单一目标，重新检查、绑定并核对 |
| `TERMINAL_ECHO_MISMATCH`、`TERMINAL_ECHO_REQUIRED` | 回车未获批准。检查可见回显，不能确认时拒绝 |
| `TERMINAL_INPUT_CHANGED`、`TERMINAL_OUTPUT_CHANGED`、`TERMINAL_APPROVAL_EXPIRED` | 不使用旧批准，检查当前行及目标，不自动重新申请 |
| `TERMINAL_DELIVERY_UNKNOWN`、`state=unknown`、中途断线 | 查询原 `browser_request_status`，让操作者在原终端核验，禁止补发文字和回车 |
| `TERMINAL_BINDING_EXPIRED` | 授权、租约、文档或扩展可能已变化，核验此前动作后从结构检查重新开始 |

终端结果不进入可重复读取的请求缓存。判断失败不能依赖再次发送。任务结束使用 `browser_session` 的 `release` 或 `finish`，保留用户原有页面。紧急时使用页面控制条或扩展弹窗的「停止控制」。
