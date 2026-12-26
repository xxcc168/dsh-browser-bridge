# 2.3.0 精简输出指南

日常使用保持默认配置即可，35 个工具全部可用。默认变化集中在工具说明和三个状态工具。网页读取、元素提取、批量动作和终端返回值保持原来的默认格式。协议仍为 3，浏览器权限和审批流程不变。

## 旧脚本怎么升级

| 场景 | 做法 |
|---|---|
| 依赖旧状态字段，暂不改解析器 | 在启动适配器的环境中设 `DSH_BRIDGE_FULL_STATUS=1`，重连该适配器 |
| 只想排查一次 | 调用状态工具时传 `full: true`，CLI 用 `--full` |
| 已设全局完整模式，只想精简一次 | 传 `full: false`，CLI 用 `--brief`。异常仍返回完整信息 |
| 经常在表格中提取一批相似元素 | 对 `browser_extract` 或 `browser_batch` 传顶层 `compact: true` |
| 反复查看同一区域，正文完整且很少变化 | 对 `browser_read` 首次传 `delta: true`，以后传上次的 `cursor` |
| 只查一个字段或正文很长 | 先用唯一 `selector` 缩小范围。截断时按 `nextOffset` 续读 |

三个状态工具的摘要规则如下。

- `browser_status` 仅在连接可用、协议与窗口控制正常且三端版本一致时精简。查看 `negotiatedCapabilities`、`versionsMatch`、`taskWindowAvailable`、`heartbeatAgeMs`、`pending`、`queuedWrites`、`controlledTabs` 和 `controlPolicy`。原始能力列表、扩展详细信息、实例 ID、绝对心跳时间和预期版本可通过完整模式取得。
- `browser_session_status` 与 `browser_ensure_session` 仅对已核实的活动控制做摘要。保留任务归属、站点模式与授权范围、读写判断、`sessionId`、`tabGeneration`、剩余租约、弹窗及恢复建议。省去重复的代次、实例 ID、`capabilityScope` 和调试连接代次。非活动、未核实、版本不匹配或页面阻塞时保留完整信息。
- `site.allow` 表示用户选过的权限，`site.available` 才表示本次可用的项目。已选但不可用的项目在 `site.unavailable` 中按名称列出原因。完整模式沿用 `site.features`。权限未开、占用冲突和用户已停止时，精简选项均不会扩大可用范围。实际操作仍会复核。

摘要和完整回执可能出现在同一工作流里。若必须统一读取旧字段，请固定完整模式。直接 HTTP 调用和 `BridgeClient.run().data` 保留原数据。`browser_session`、`browser_request_status` 和 `browser_terminal` 不应用这三个状态工具的摘要规则。

## 表格按需还原

`browser_extract` 的 `compact: true` 或 CLI `extract <id> <selector> --compact` 会尝试将 `items` 转成 `table`。`common` 存各行相同的字段，`columns` 决定 `rows` 的列顺序，`null` 只表示该行缺少这个字段。行序、空字符串、`false`、`0` 和 `textTruncated` 均保留。若行数不足、存在真实空值或嵌套字段、转换后无长度优势，就沿用 `items`。

```js
// 单次提取直接传入回执。批次仅对成功且未省略的 extract 步骤传入 step.result。
function itemsOf(result) {
  if (!result.table) return result.items
  const {common, columns, rows} = result.table
  return rows.map(row => ({
    ...common,
    ...Object.fromEntries(columns.map((key, i) => [key, row[i]]).filter(([, v]) => v !== null))
  }))
}
```

按 `returnedCount`、`truncated` 和 `nextOffset` 判断是否要续读。批次在顶层开启 `compact`，CLI 用 `batch <id> <JSON> --compact`。原输出预算仍先生效，`omitted` 不会重新获取。写动作回执、失败信息、请求号与重试规则保持不变。

## 正文增量

首次调用 `browser_read` 时传 `delta: true`。将第一行解析为 JSON，其余字符是正文。按第一个换行符切分，保留正文开头和末尾的空白。下次向同一任务、同一目标传 `cursor`，无需再传 `delta`。不要把正文游标交给终端或事件工具。

```js
// text 是 MCP 返回的原始文本块。空正文时也按同样格式读取。
function parseRead(text) {
  const at = text.indexOf("\n")
  if (at < 0) throw new Error("缺少正文分隔符")
  return {meta: JSON.parse(text.slice(0, at)), body: text.slice(at + 1)}
}
```

| `change` | 调用方处理 |
|---|---|
| `snapshot` | 保存首次完整正文和游标 |
| `unchanged` | 沿用已有正文，本次只有元数据和换行 |
| `appended` | 将新增内容原样追加，更新游标 |
| `replaced` | 以本次正文整体替换，更新游标。正文修改、缩短或目标变化均可能触发 |
| `partial` | 当前片段照常返回，`cursor: null`。若有 `nextOffset` 则续读，不把片段当成完整基线 |

每次仍会核验权限和控制权，再实际读页。适配器只用当前文本计算摘要，无需为增量保存旧正文。游标绑定任务、控制会话、标签及代次、框架、文档、网址、标题、选择器与字符预算。仅在完整旧正文仍是新正文的精确前缀时返回新增部分。非零起点、截断、缺少文档标识或长度不一致时均不能建立基线。格式错误的游标会在申请控制前被拒绝。丢失基线时省略游标并重新传 `delta: true`。

CLI 简写为 `read <id> --delta` 和 `read <id> --cursor=<游标>`，不与 `--html` 混用。需要指定选择器或预算时，使用 `call browser_read --file args.json`。保持同一任务的 `agentId`。

## 可选工具组

MCP、CLI 设置 `DSH_BRIDGE_PROFILE`，原生 DSH 的非空 `profile` 优先。切换后重新连接对应适配器。未识别的名称会报 `INVALID_PROFILE`。工具组选择只减少注册清单，HTTP、CLI `raw`、原有参数和站点授权仍各自按原规则工作。

| 组 | 工具数 | 用途 |
|---|---:|---|
| `all` | 35 | 默认，包含全部增强、文件与终端工具 |
| `core` | 27 | 常规网页操作，保留批量、会话和弹窗。省去独立的观测、事件、快照、拖动、视口、文件、下载和终端工具 |
| `terminal` | 10 | 在已打开的终端工作。保留连接状态、标签列表、激活、请求查询、租约管理、会话状态、确认控制、弹窗查询与处理、终端 |

## 2026-12-26 实测

在同一台机器、同一 Chrome 159.0.8154.113 下，采用 2.2.1 的四轮基线和 2.3.0 的四轮新测。页面为本机合成的 200 行 × 8 列表格和表单。用本地 `o200k_base` 分词，注册清单按实际序列化结果计算。调用按工具名、参数及返回文本块合计，取中位数。两类成本分开统计，未包含图片、宿主提示词、缓存或隐藏协议开销。数值不能直接换算成整场会话账单。

| 场景 | 2.2.1 | 2.3.0 | 节省 |
|---|---:|---:|---:|
| MCP 全部 35 项注册 | 14,407 | 11,840 | 17.8% |
| DSH 全部 35 项注册 | 10,886 | 8,360 | 23.2% |
| 查连接和活动会话 | 1,348 | 687.5 | 49.0% |
| 提取 20 行，显式开启 `compact` | 1,677 | 1,192 | 28.9% |
| 查连接、查会话、表单批次、提取 20 行，保持默认 | 3,453.5 | 2,790 | 19.2% |
| 同一组操作，最后一次提取开启 `compact` | 3,453.5 | 2,305 | 33.3% |

工作流按每轮 10 组样本组合，表单批次依次输入、点击、等待和提取。工具清单是否每轮进入上下文取决于宿主。只用 `core` 时 MCP / DSH 清单分别为 8,069 / 5,633 token，`terminal` 为 2,607 / 1,804。默认普通提取约 1,675 token，默认读取前 8,000 字符约 5,395 token，和原来基本相同。

同版对照将 `maxText` 调至 30,000 以容纳完整表格。首次增量读取的中位数为 10,152 token，比普通读取多 45。页面不变时再次读取消耗约 188 token。连续读取十次相同内容，普通模式为 101,070，增量模式为 11,839.5，约省 88.3%。若仍用 8,000 字符预算而导致截断，增量模式多花约 12 token。频繁整页变化或只读一次时可直接用普通模式。

## 验收范围

- `npm run check` 校验 72 个 JavaScript 文件和三入口清单。`npm test` 共通过 187 项，覆盖原请求号切换表格格式只派发一次、事件和终端游标原样转交。测试进程隔离日常环境变量，另以专门用例验证环境变量和调用参数的优先级。
- 通过 DSH 注册、MCP stdio 和独立 CLI 进程向随机端口的桥接服务验证可逆表格、游标复用、完整回执和权限检查。旧版工具名、字段类型、必填项、取值约束和调度保持一致。
- 隔离 Chrome、Edge 各通过 51 组通用测试，包含真实弹窗、跨窗口限制、四分钟保持、五分钟空闲释放和故障恢复。各通过 41 组本机终端专项，并在独立的临时下载授权配置下复跑。额外的无人批准超时用例均未派发回车。
- 日常环境用新启动的 2.3.0 MCP、2.3.0 服务和扩展在本机 `/test` 验证状态两种格式、四行表格还原、正文增量、输入、点击、等待和提取。测试页已关闭，待处理、排队写入和受控标签均为零。未连接真实业务终端。
- 常驻宿主可能继续使用旧模块。若 `adapterVersion` 仍旧，请重连对应 MCP 或 DSH 适配器，再查 `browser_status` 和注册工具参数。
