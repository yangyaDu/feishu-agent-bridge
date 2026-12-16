# 省 Token 与用户体验优化 Plan

- 状态：Done
- 负责人：dion
- 日期：2026-12-17

## 1. 背景与目标（Goal）

在不破坏当前项目轻量架构（零多余依赖、仅 3 个必填环境变量）的前提下，系统性修复目前在**Token 浪费**、**排队/中止交互**、**卡片展示**与**边界健壮性**上的缺陷，实现：

1. **省 Token**：减少无效/重复的 `agy` 调用，支持按任务调节模型与推理强度，避免上下文无节制膨胀或切项目丢失。
2. **提升体验**：真正做到“事事有即时反馈”，消除排队黑洞、`git diff` 刷屏、长思考焦虑与重复试错延迟。
3. **分步可验证**：拆分为 7 个相互独立的 Step，每完成一个 Step 立即补齐单元测试并跑通 `lint` / `typecheck` / `bun test`，逐项确认后再进下一步。

## 2. 明确不做（Non-Goals）

- **不改为常驻 `agy` 进程池**（`--input-format stream-json`）：进程保活、内存泄漏与状态恢复复杂度过高，本轮保持 `-p` 单次子进程模型。
- **不新增 `.env` 环境变量**：维持当前 3 个必填项（`FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`ALLOWED_OPEN_IDS`）的极简约定，阈值与默认参数均用代码内合理常量。
- **不接入飞书卡片按钮回调**：需要额外配置开放平台回调订阅，本轮保持斜杠指令 + 快捷词交互。
- **不做模糊/AI 意图分类**：不做可能误杀正常对话的拦截（例如不拦截“好的”“继续”，因为用户在 `plan` 模式下常用来确认执行方案），只做确定性的精确控制词匹配。

## 3. 现状分析（Current State）

| 痛点 | 当前位置 | 具体问题 |
| --- | --- | --- |
| 排队零反馈 & `/stop` 不清队列 | `src/router/index.ts`, `src/router/commands.ts` | 有任务运行时新消息静默挂入 Promise 链，无任何回执；`/stop` 仅中止当前 `AbortController`，排队任务仍会依次执行；`/use`/`/new`/`/provider`/`/compact` 未拦截排队中状态。 |
| 中文控制词进 `agy` | `src/router/index.ts` | 非 `/` 消息一律拉起 `agy`；发「停止」「取消」「stop」不仅无法中止，还会排队白烧一轮上下文。 |
| 连续消息未合并 | `src/router/index.ts` | 「先发图再打字」或等待期间连发多条补充，会触发多次 `agy` 调用，重复消费整份 `inputTokens`。 |
| 缺少模型/推理强度控制 | `src/agent/providers/agy.ts`, `src/router/runner.ts` | 未透传 `--model` / `--effort`；`/compact` 也用默认重模型且 `COMPACT_PROMPT` 无字数上限。 |
| Token 不透明 & 无膨胀提醒 | `src/router/formatters.ts`, `src/router/runner.ts` | 底部只显示 `totalTokens`，无 `in/out/think` 明细；高轮次/高输入 Token/长时间空闲均无提醒。 |
| 切项目丢失上下文 | `src/session/store.ts` | `setProject` 直接清空 `external_session_id`，多项目来回切换需重新读仓烧 Token。 |
| `projects.json` 需重启 | `src/config.ts`, `src/router/commands.ts` | 仅启动时加载一次，新增项目后必须重启服务。 |
| 卡片噪声与体验细节 | `src/router/runner.ts`, `src/feishu/streaming-card.ts` | `plan` 模式也每次刷屏贴 `git diff`；长思考无耗时心跳；结束态卡片无红绿橙着色；项目路径在标题/正文/页脚三处重复；`CardKit` 无权限时每轮重复试错；`truncateByBytes` 可能劈断代码块或 emoji 代理对。 |
| 附件目录混放 & 部分失败吞错 | `src/router/runner.ts` | 整个 `data/attachments` 目录被 `--add-dir` 且永不清理；多附件中部分下载失败时 `failed` 列表未提示用户。 |
| 缺少引用回复 & 忽略事件绕过鉴权 | `src/feishu/client.ts` | 未读取 `parent_id` 拉取被引用消息；`handleIgnoredEvent` 未经过 `MessageRouter` 白名单与 `eventId` 去重。 |

## 4. 方案设计（Proposed Design）

### Step 1：排队即时反馈 + `/stop` 清空队列 + 快捷控制词
- 在 `MessageRouter` 中将单纯的 `Promise` 链 + `queuedTasksCount` 升级为显式的每会话待执行数组 `pendingQueue: Map<string, QueuedItem[]>`（含 `msg`、`task`、`cancelled`），使队列长度可精确查询、可一键清空。
- 入队时若当前已有任务在运行，立即回复：`⏳ 已收到，前面还有 N 条任务（当前执行中），已加入排队；发送「停止」或 /stop 可中止并清空队列。`
- 新增精确快捷词映射（仅当 `attachments` 为空且 `text` 严格匹配时生效）：
  - `停止` / `停` / `停下` / `取消` / `stop` → `/stop`
  - `状态` / `status` → `/status`
  - `帮助` / `help` → `/help`
  - `新会话` → `/new`
- `/stop` 同时中止 `activeControllers` 并清空 `pendingQueue`，回复中写明是否中止了运行中任务及清空了几条排队消息。
- `/use`、`/new`、`/provider`、`/compact` 均改为检查 `isRunning || queued > 0`。
- `/mode` 在 `isRunning` 时允许切换，并在回复中注明「将在下一轮任务生效」。

### Step 2：连续消息防抖合并 + 排队消息合并
- **防抖合并窗口**：空闲状态下收到普通消息（非 `/`、非快捷词）时启动短定时器：
  - 纯文本：等待 `1500ms`；
  - 含附件且无文字（如纯截图）：等待 `2500ms`（给用户留出紧接着打字说明的时间）。
  - 窗口内同一会话再来普通消息时，合并 `text`（换行拼接）与 `attachments`，重置计时（最长等待上限 `5000ms` 防饿死），以最新 `msg` 作为回复锚点并保留合并条数。
  - 若窗口内用户发来控制指令（如 `/stop`），立刻取消/冲刷防抖窗口。
- **排队消息合并**：当 `agy` 正在跑任务，用户期间连发了多条**普通 prompt 消息**，它们共享同一个队列槽位（追加 `text` 与 `attachments`），而不是分多次启动 `agy`（`/compact` 等特殊任务不参与合并）。
- 构造函数允许注入 `debounceMs`（单测可设为 `0` 或极小值，不拖慢 `bun test`）。

### Step 3：`/model` & `/effort` 控制 + `/compact` 降本 + Token 透明度
- `SessionRecord` / `sessions` 表新增可空列 `model TEXT`、`effort TEXT`（启动时检查 `PRAGMA table_info(sessions)`，缺失则 `ALTER TABLE sessions ADD COLUMN`，100% 兼容现有 `data/bridge.sqlite`）。
- `AgentRunOptions` 与 `buildAgyArgs` 增加 `model?: string` 与 `effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max'`，非空时透传 `--model` / `--effort`。
- 新增 `/model [名称|default]` 与 `/effort [low|medium|high|xhigh|max|default]` 指令（`default` 恢复 CLI 默认）。
- `runCompactTask` 固定传 `effort: 'low'`，并在 `COMPACT_PROMPT` 中约束摘要控制在 500 字以内；顺手确认是否需要兼容 `agy conversations compact`（优先保留 `--effort low` + `COMPACT_PROMPT`，因为能直接拿到摘要文本展示给用户并兼容未来其他 Provider）。
- `formatUsageFooter` 展示明细（如 `Tokens: 12.4k (in 10.1k / out 0.5k / think 1.8k)`）。
- 膨胀与空闲提醒：
  - 单轮 `inputTokens >= 80_000` 或 `turnCount >= 15` 时，在完成卡片末尾附一行轻量提示：`💡 当前上下文较长，如切换话题建议发 /new 或 /compact 节省 Token。`
  - 收到新消息时若 `externalSessionId` 存在且距 `updatedAt` 超过 `6 小时`，不静默清空（避免隔夜追问失忆），仅在启动卡片上附一行提示：`💡 距上次对话已超过 X 小时，如开始新话题可先发 /new。`

### Step 4：按项目保留独立上下文 + `projects.json` 自动重载
- 新增表 `project_sessions (session_key TEXT NOT NULL, project_key TEXT NOT NULL, provider TEXT NOT NULL, external_session_id TEXT, turn_count INTEGER NOT NULL DEFAULT 0, pending_summary TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (session_key, project_key, provider))`。
- 切换项目 `setProject` 或切换引擎 `setProvider` 时：先把当前 `sessions` 行中的 `external_session_id` / `turn_count` / `pending_summary` 归档进 `project_sessions`，再尝试恢复目标 `(session_key, project_key, provider)` 的历史上下文（无记录则开新会话），并同步更新 `sessions` 当前状态。
- `/new` 与 `/compact` 仅重置当前项目的会话记录（同时清除对应 `project_sessions` 条目）。
- 新增 `reloadProjectsConfig`：在 `/projects` 列表展示前及 `/use` 未命中别名时自动重新读取 `projects.json`（文件损坏时保留旧配置并打 warn 日志），并新增 `/reload` 显式指令。

### Step 5：卡片体验与噪声清理
- **按需展示 `git diff`**：`plan` 模式下结束时跳过 `getGitWorkspaceSummary`；`execute` 模式下在任务开始前采集轻量指纹（`git status --short` 文本），结束时仅当**本次任务实际改变了工作区状态**时才追加变更块（需要随时看仍可用 `/diff`）。
- **长思考心跳**：在 `runner.ts` 中启动 `12s` 定时刷新，当超过 12 秒无新 `delta` 且无新 `tool` 变更时，将占位文案更新为 `💭 正在思考中…（已耗时 Xs）`；任务结束或异常时 `clearInterval`。
- **卡片状态色与排版去重**：`StreamingCardSession.finish` 支持可选 `status?: 'success' | 'error' | 'aborted'`（映射 header template：`green` / `red` / `orange`）；去掉 `runner.ts` 正文顶部重复的 `📁 工作目录` 行（保留标题 `provider · project (mode)` 与精简分支标签，完整路径留在页脚）。
- **`CardKit` 权限错误记忆降级**：在模块级（按 `client` 实例 `WeakMap`）记录 `cardkitUnavailable`，当 `cardkit.card.create` 返回明确权限错误码（如 `99991672`）时直接跳过后续试错走 `patch`。
- **安全截断**：优化 `truncateByBytes`，在 UTF-16 代理对中间自动回退 1 位避免 emoji 乱码；优先在换行符处断行；若 `head` 内出现奇数个 ```` ``` ````，在 `head` 末尾补齐 ```` \n``` ````，并在 `overflow` 开头补回对应代码块起始围栏（如 ```` ```ts\n ````）。

### Step 6：附件生命周期与部分失败提示
- 附件下载目录改为 `data/attachments/<YYYY-MM-DD>/<traceId>/`，每次只将该单次消息目录传入 `addDirs`，避免 Agent 看到无关历史附件。
- 下载时按天触发一次过期清理（类似 `logger.ts` 的 `lastPrunedDate`），自动删除超过 **7 天**的日期子目录。
- 当 `failed.length > 0` 但仍有成功附件或文字时，在卡片正文与 `promptToSend` 中显式附带未下载成功的附件提示，不再静默吞掉。

### Step 7：引用回复（`parent_id`）上下文 + `handleIgnoredEvent` 安全闭环
- `RawMessageBody` 与 `IncomingFeishuMessage` 增加 `parentId?: string`。
- `FeishuBridgeClient` 新增可选 `getMessageSummary(messageId: string): Promise<string | null>`（调用 `im.v1.message.get`，复用 `extractFeishuPayload` / 卡片文本提取并截断到 800 字；调用失败或无权限时仅打 debug 日志返回 `null`）。
- 在 `runner.ts` 中若存在 `msg.parentId`，将 `【引用消息】\n...` 拼在 `userPrompt` 前面。
- 安全闭环：`FeishuBridgeClient.start` 不再绕过 `MessageRouter` 直接在 `handleIgnoredEvent` 里回复，改为通过统一的 `onIgnored` 回调（或携带 `unsupportedType` / `parseFailed` 的事件）进入 `MessageRouter`，先执行 `markEventProcessed` 去重和 `allowedOpenIds` 白名单校验，再决定是否回复提示。

## 5. 文件改动清单（File Changes）

- 新增：`doc/token-and-ux-optimization-plan.md`（本计划文档）
- 修改：`src/router/index.ts`（显式队列、排队回执、防抖合并、排队合并、快捷词、忽略事件鉴权去重）
- 修改：`src/router/commands.ts`（`/stop` 清队列、`/model`、`/effort`、`/reload`、排队态校验、`/mode` 提示）
- 修改：`src/router/runner.ts`（`model`/`effort`、`/compact` 降本、膨胀/空闲提醒、`git diff` 去噪、思考心跳、附件隔离清理与部分失败提示、引用消息拼接）
- 修改：`src/router/formatters.ts`（`COMPACT_PROMPT` 限字数、`in/out/think` Token 明细、精简页脚）
- 修改：`src/session/store.ts`（向后兼容新增 `model`/`effort` 列、新增 `project_sessions` 表支持切项目保留上下文）
- 修改：`src/agent/types.ts`、`src/agent/providers/agy.ts`（`AgentRunOptions` 与 `buildAgyArgs` 透传 `model`/`effort`）
- 修改：`src/feishu/streaming-card.ts`（状态着色、`CardKit` 无权限记忆降级、安全截断保护代码块与 emoji）
- 修改：`src/feishu/client.ts`（解析 `parent_id`、`getMessageSummary`、`handleIgnoredEvent` 回调交给 Router 鉴权去重）
- 修改：`test/bridge.test.ts`（逐 Step 补充对应单元测试）
- 删除：无

## 6. 边界情况与风险（Edge Cases & Risks）

- **SQLite 兼容现有数据**：`data/bridge.sqlite` 已有线上会话，新增列必须用 `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` 增量兼容，不重建表、不丢数据。
- **防抖合并与指令顺序**：若用户发了图片后 1 秒内紧接着发 `/stop` 或 `/use`，必须先取消未触发的防抖定时器，避免图片在切项目后才被送进新项目。
- **合并消息后的回复锚点**：合并多条消息时以最新一条 `messageId` 回复卡片，并在日志中记录合并的所有 `traceId` / `messageId`，避免排查断链。
- **`im.v1.message.get` 权限缺失**：拉取引用消息属于增强能力，如果飞书应用未开通对应读取权限，必须静默降级（仅打 debug/warn 日志），绝不阻塞正常对话。
- **`CardKit` 记忆降级误判**：只对明确的权限不足错误码（如 `99991672`）做进程内记忆降级；普通网络超时/5xx 不记忆，避免偶发抖动导致永久失去流式能力。
- **并发 `bun test` 耗时**：防抖定时器与心跳间隔均通过可配置参数/短默认值在单测中注入，确保整个测试套件仍保持在秒级以内。

## 7. 实施步骤（Tasks）

- [x] **Step 1**：排队即时反馈 + `/stop` 清空队列 + 快捷控制词（`停止`/`状态`/`帮助`/`新会话`）+ 指令排队态拦截
- [x] **Step 2**：连续消息防抖合并（纯文本 1.5s / 纯附件 2.5s）+ 排队期间普通消息合并
- [x] **Step 3**：`/model` & `/effort` 控制 + `/compact` 强制 `--effort low` 限字数 + Token 明细与膨胀/空闲提醒
- [x] **Step 4**：按 `(session_key, project_key, provider)` 保留独立上下文 + `projects.json` 自动重载与 `/reload`
- [x] **Step 5**：卡片体验与噪声清理（`plan` 跳过/按变更展示 `git diff`、思考心跳、状态色、排版去重、`CardKit` 权限降级记忆、安全截断）
- [x] **Step 6**：附件按日期/`traceId` 目录隔离 + 7 天自动清理 + 部分附件下载失败显式提示
- [x] **Step 7**：引用回复（`parent_id`）上下文拼接 + `handleIgnoredEvent` 接入白名单与去重闭环

## 8. 验收标准（Verification）

每个 Step 完成后均需执行并通过：

```bash
bun run lint
bun run typecheck
bun test
```

全部 7 个 Step 完成后，在飞书客户端重启 `bun start` 进行端到端核验：
1. 任务执行中连发 2 条消息，能立刻收到排队提示；发「停止」可同时中止当前任务并清空队列。
2. 先发一张截图、2 秒内补发文字，合并为 1 次 `agy` 调用。
3. 卡片底部显示 `in/out/think` 明细；`/effort low` 与 `/model` 生效；`/compact` 产出精炼摘要。
4. 在两个项目间来回 `/use` 切换，各自上下文与轮次保持独立不丢失。
5. `plan` 模式下问答末尾不再刷屏贴 `git diff`；完成/失败/中止卡片颜色区分清晰。
6. 引用历史消息追问时，`agy` 能看到被引用的原消息内容。
