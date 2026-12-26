# 增强能力与授权

## A　控制和站点权限（1.8.0）

在浏览器扩展弹窗展开「站点权限与调试连接」，核对标签编号和来源后设置。HTTP 与 HTTPS、不同端口和子域名分别授权。默认「常规操作」延续旧工具，增强能力默认关闭。「只读」限制脚本、按键、文件、导航和改变焦点的截图等操作。「拒绝」会停止该站点的控制，列表隐藏站点信息。仅本次控制的权限绑定标签及本次租约，在导航、停止、断线或交还时失效。持续规则保存在扩展本地，可改回常规并清空勾选。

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
