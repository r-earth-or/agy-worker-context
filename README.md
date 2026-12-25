# Antigravity CLI (agy) Worker 上下文插件

> 本仓库是 [cross-device-superagent](https://github.com/r-earth-or/cross-device-superagent) 的官方 Worker 插件，用于接入本机 Antigravity CLI（`agy`）。

这个仓库维护 Worker 与本机 Antigravity CLI（`agy`）的接入，以及可注入执行会话的[上下文回报提示](prompts/worker-context.md)。中心持有任务，Worker 负责连接，Antigravity CLI 的执行 agent 处理实际工作。

## 接入范围

- 通过 `agy acp --stdio`（Agent Client Protocol JSON-RPC 2.0）接入已授权工作区中的原生会话，返回可核对的会话引用。向中心声明这份配置实际能新开、读取、续接或执行哪些操作。
- 在创建、续接、分叉或用户显式 `attach` 时加载模板，并由 Worker 提供实际报告脚本和绑定。
- 当用户直接在原生会话补充要求，执行 agent 调用本地脚本，把与任务有关的变化交回中心。目录里的其他聊天只按需要和权限浏览。

## 派工与续接

`createAgyPlugin()` 返回 `id: "agy"` 的插件，接口与 Claude Code / Codex 插件对齐（`start`、`resume`、`attach`、`sessions`），另有 `fork`。Worker 通过本包的 `createWorkerPlugin`（`src/worker-plugin.ts`）接入它，`SUPERAGENT_PLUGIN_AGY_BIN`、`SUPERAGENT_PLUGIN_AGY_MODEL`、`SUPERAGENT_AGY_PERMISSION_MODE`、`SUPERAGENT_AGY_SANDBOX` 控制调用。中心目前还没有 `fork` 的协议，Worker 暂不声明该能力。

- **通过 `agy acp --stdio` 执行回合**：每次运行启动受 Worker 生命周期管理的隔离 `agy acp --stdio` 进程，依次执行 `initialize`、`session/new`（或 `session/resume` / `session/fork`）、模型与模式设置及 `session/prompt`。结束时发送 `session/close` 并关闭进程。
- **会话 ID 由 `agy` 分配**：`start` 不接受 `sessionId`，从 `session/new` 响应取得会话 UUID 后经 `onNativeStarted(sessionId)` 交给 Worker；`resume` 要求返回与请求一致的 ID，`fork` 要求返回新的 ID。
- **权限模式与工具门禁**：受委派回合默认 `auto`（可经 `SUPERAGENT_AGY_PERMISSION_MODE` 设为 `auto` / `accept-edits` / `default` / `bypass`）。启动时根据 ACP 返回的 `availableModes` 优先设置原生 `auto` 模式（不支持时回退 `accept-edits`），由 `agy` 自身负责自动审批；插件不再手写本地放行规则或危险命令黑名单。除 `plan_first` 未批准前硬门禁和精确匹配的 `reportCommand` 外，凡 `agy` 仍上抛的 `session/request_permission` 一律转交 `askCenter` 审批（无人可答时拒绝）。
- **运行中提问与计划审批**：`ask_question` 工具进入 `pending` 状态且回合结束时，将问题与选项转交 `askCenter`，收到答复后在同一活会话上继续 `session/prompt`；无法作答时以 `question` 报告返回。brief 带 `planFirst: true` 时以 `plan` 模式启动，在批准前硬性门禁只放行只读工具和计划 artifact 写入；计划正文经 `plan_approval` 提交，退回时携带反馈重出计划，批准后切换到执行模式继续。
- **实时进展、纠偏与中止**：`agent_message_chunk`、`agent_thought_chunk`（仅在工具调用前作为进度摘要上报，不污染最终回复）、`tool_call`、`tool_call_update` 实时转为 `onProgress` / `onActiveTool` / `onActivity`。Watcher 纠偏通过 `session/cancel` 中断当前回合后在同一会话上追加新的 `session/prompt`。`signal` / `detachSignal` 中止时发送 `session/cancel`（3 秒宽限后强制关闭）。
- **主动能力与元信息上报**：插件向 Worker 主动声明 `label: "Antigravity CLI"`、`quota` 能力、`sourceFormat`（`agy-jsonl` / `agy-acp-items`）与 `offsetUnit`（`bytes` / `items`），不再依赖中心或前端硬编码插件名或格式枚举。
- **环境隔离与简报**：子进程环境会移除所有 `SUPERAGENT_*` 凭据变量。开启 `sessionBriefs` 后，`afterwards` 字段与任务提示会携带后续直接对话时的简报约定。

`attach` 通过 `agy --conversation <sessionId> --settings <inlineJson> -i <prompt>` 交互接回原会话，仅以会话级非持久化 `--settings` 预先放行精确匹配的报告脚本，并注入上下文回报提示。

## 会话上下文

| 方法 | 来源 | 说明 |
| --- | --- | --- |
| `list(workspace)` | ACP `session/list` | 列出工作区下顶层会话（ID、更新时间、字节大小、标题、`resumable`）。 |
| `read(workspace, id, {offsetBytes, limitBytes, tail})` | `transcript_full.jsonl` / `transcript.jsonl`，缺失时回退 ACP `session/load` | 优先按字节偏移分页读取本地 JSONL 日志（解包 `<USER_REQUEST>`，主动声明 `sourceFormat: "agy-jsonl"`、`offsetUnit: "bytes"`）；无日志文件时通过 ACP `session/load` 回放并按条目分页（`sourceFormat: "agy-acp-items"`、`offsetUnit: "items"`）。 |
| `outline(workspace, id, {onAnswer?})` | 本地日志或 ACP `session/load` | 提取标题、首条/最近 5 条用户提示、压缩摘要（`CHECKPOINT`）与 `fromCenter`，并支持为本地关键词检索流式输出最终回复。 |
| `discoverWorkspaces()` | ACP `session/list` | 按最近使用列出仍存在的非临时工作区。0.1.1 起自动发现跳过 `Documents/Codex` 及其子目录，避免将 Codex 非项目会话目录单独列为项目。 |
| `projectDocs(workspace)` | 文件系统 | README、`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、依赖清单与 `.claude`/`.agents` 下的说明文件。 |
| `quota()` | `agy usage --json` | 主动上报 Gemini 与 Claude/GPT 分组的 5 小时（`primary`）与周（`secondary`）已用/剩余百分比、重置时间（`resetsAt`）及可用状态。 |

每次读取和大纲查询都会先校验会话归属授权工作区；所有输出在计入字节上限前统一脱敏。

## 本地开发与验证

本包（`@cross-device-superagent/agy-worker-context`）在 Worker 的官方白名单里，发布必须在 GitHub Actions 中通过 `npm publish --provenance` 完成（`publishConfig.provenance` 已开启），没有运行时依赖（`dependencies` 为空），`prompts/` 随包发布。本地开发时，将 Worker 的 `SUPERAGENT_PLUGIN_PATHS` 指向本仓库目录即可直接加载：

```sh
cd agy-worker-context
npm ci
npm test
```

测试使用 `test/fake-agy.mjs` 模拟 `agy acp --stdio` 与交互 `attach`，覆盖启动/续接/分叉、模型与推理等级设置、流式进度、纠偏、中止、`ask_question`、`plan_first` 硬门禁与退回重出、权限策略、环境变量脱敏、会话分页/回退/归属校验，以及通过 `superagent-core` 插件加载器与 Schema 的端到端契约检查。与中心、Worker 的联调方法见 [cross-device-superagent](https://github.com/r-earth-or/cross-device-superagent) 的 README。

## 许可证

[Apache-2.0](LICENSE)，版权所有 © 2026 r-earth-or。

Antigravity 是 Google 的商标。本项目是独立的开源项目，与 Google 没有关联。
