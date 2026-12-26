# 适配器维护

工具单一事实源为 tools.manifest.json。lib/runtime.js 只使用 Node 内置 API，提供 BridgeClient、参数验证、输出投影、搜索和图片文件落地；不依赖 DSH 宿主。

MCP 使用 SDK + zod 从 manifest 生成 schema；DSH 使用已安装的 dsh-tools/schemastery 编译 schema；CLI 的 call 命令接受同样的 JSON。DSH 原生 schema 不支持的数字/数组边界由共用 validate 在执行前校验。

添加工具时同时更新 manifest、bridge 路由及扩展动作，并加入语义测试。适配器无需重复手写工具注册。

MCP 仅为 browser_status、browser_tabs、browser_request_status、browser_session_status 声明 readOnlyHint。普通页面读取也会建立控制会话，因此不声明这一提示。

manifest.concurrencySafe 表示读操作可以重叠，不表示没有会话副作用。真正的写串行保障位于 bridge；eval 永远按写操作处理。队列与租约的关系见 [架构说明](architecture.md)。

BridgeClient 自启采用 single-flight；认证或服务身份失败不会误判成端口空闲；子进程退出指数退避，每 5 秒检查服务。三份适配器使用相同令牌、deadline、取消、只读重试策略。DSH/CLI 截图落地文件，MCP 返回图片内容块。

可直接执行的端到端示例见 [README](../README.md#第一个端到端调用)。需要传复杂 JSON 时，在项目根目录准备符合 tools.manifest.json 的 args.json 或 workflow.json，再调用：
```powershell
node examples/cli.mjs call browser_extract --file args.json
node examples/cli.mjs call browser_batch --file workflow.json
```
脚本编排时按 JSON 解析结果，不使用文本“已成功”推断状态。用户输入可通过 --file 传入，避免 shell 引号问题。

验证：
```powershell
npm run check
npm test
```

测试覆盖实际 MCP 握手、DSH 注册、共享传输与模拟 WebSocket。真实浏览器操作、长时睡眠恢复需要另做验收，不能用单纯语法检查替代。

服务默认从仓库 bridge/ 解析，DSH bridgeDir 或 DSH_BROWSER_BRIDGE_DIR 可显式覆盖。测试和扩展源码均保存在同一项目，根 package.json/package-lock.json 是唯一依赖入口；bridge/package.json 仅隔离 CommonJS 模块格式。重定位项目后只需调整宿主 MCP 入口路径与 Chrome 加载目录。

协议 3：DSH 传递宿主 exec.agent 的映射身份。MCP 不把连接 id/requestId 当任务 id，优先使用宿主 dsh/agentId 元数据，否则要求显式 agentId。CLI 使用相同任务 UUID 跨进程保持身份。BridgeClient 自动 claim/renew，缓存键为 owner+tabId；不能跨 owner 复用 session。普通读取也会建立页面占用，concurrencySafe 仅表示读操作可重叠，不代表没有控制会话副作用。

## 兼容性

`lib/runtime.js` 在构造客户端时读取 `tools.manifest.json` 的 `profiles`。DSH 与 MCP 按 `client.tools` 注册，CLI 常规命令执行前也核对这份清单。工具组只影响发现与调用入口，不代替服务端权限。

`lib/output.js` 在完成实际调用后生成返回文本。`full`、`compact`、正文的 `delta` 和 `cursor` 均由适配器处理，不能写入 HTTP 动作签名。事件、语义快照与终端使用各自的游标，按原协议传输。`BridgeClient.run` 的 `data` 仍保留原始结果。新增投影的约定见[精简输出指南](token-usage.md)。

三入口使用 `negotiatedCapabilities` 确认实时能力，不能仅以磁盘版本推断。增强工具调用和批次内标记都需协商成功。CLI 可用 `call browser_<工具> <JSON>` 访问全部新参数。MCP 返回截图图片块和必要的坐标信息，CLI 与 DSH 返回本地文件路径及元数据。`browser_session` 的 `finish` 是明确的任务结束信号，适配器退出不会主动关页。
