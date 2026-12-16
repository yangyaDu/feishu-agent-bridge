# Feishu Agent Bridge 使用与指令权威手册

> 本文档为 `feishu-agent-bridge` 的单一权威参考手册，涵盖**支持的聊天模式、飞书指令、免斜杠快捷词、本地开发命令与排障入口**。新增或调整指令时必须同步更新本文件。

---

## 1. 支持的聊天模式

当前已支持 **私聊（`p2p`）** 与 **群聊（`group` / 话题模式）**：

| 模式 | `chatType` | 会话隔离键（`sessionKey`） | 行为说明 |
| --- | --- | --- | --- |
| **私聊** | `p2p` | `p2p:<chatId>` | 整个私聊窗口共享同一个 Agent 上下文，连续对话自动续接。 |
| **群聊（话题）** | `group` 等非 `p2p` | `thread:<chatId>:<rootId \|\| messageId>` | **按话题串隔离上下文**：在群里发一条新消息开启新话题；在消息内“回复”追问则续接同一话题上下文。自动剥离 `@机器人` 占位符。 |

> **群聊使用注意**：
> - 权限白名单按发送者的 `ALLOWED_OPEN_IDS` 校验。
> - 若在群聊中直接发送 `/stop`（未点击“回复”原消息），桥接层会兜底匹配该群当前正在运行或排队中的任务并中止。

---

## 2. 飞书机器人对话指令

### 2.1 会话与任务控制

| 指令 | 免 `/` 快捷词 | 说明 |
| --- | --- | --- |
| `/help` | `帮助`、`help`、`命令`、`指令` | 查看可用指令列表 |
| `/status` | `状态`、`status` | 查看当前会话状态（是否执行中、排队数、引擎、项目、模式、模型、推理强度、轮次） |
| `/stop` | `停止`、`停`、`停下`、`取消`、`算了`、`别答了`、`stop`、`cancel` | 立即中止当前正在执行的任务并清空后续排队任务（支持启动窗口期中止与群聊直接触发） |
| `/new` | `新会话` | 清空当前上下文并开启新会话（需空闲时执行） |
| `/compact` | - | 用低推理强度压缩当前上下文摘要并开启新会话（需空闲且已有底层会话时执行） |

### 2.2 项目与工作区管理

| 指令 | 免 `/` 快捷词 | 说明 |
| --- | --- | --- |
| `/projects` | `项目` | 重载并列出 `projects.json` 中允许操作的本地项目 |
| `/reload` | - | 手动重新加载 `projects.json` 配置 |
| `/use <项目别名>` | - | 切换当前工作项目，并恢复该项目对应的历史上下文（需空闲时执行） |
| `/diff` | `改动`、`diff` | 查看当前工作项目的 Git 分支与未提交修改摘要 |

### 2.3 模型、推理强度与运行模式

| 指令 | 说明 |
| --- | --- |
| `/mode <plan\|execute>` | 切换只读规划（`plan`）或执行（`execute`）模式 |
| `/model` 或 `/models` | 查看当前模型并列出底层支持的可用模型列表 |
| `/model <序号\|关键字\|ID>` | 按编号、名称关键字或完整 ID 切换模型（如 `/model gemini-4-hydrogen`）；`/model default` 或 `/model reset` 恢复默认 |
| `/effort [low\|medium\|high\|xhigh\|max\|default]` | 查看或切换推理强度；`default` 或 `reset` 恢复默认 |
| `/provider <名称>` | 切换底层 Agent 引擎（当前默认已注册 `agy`，需空闲时执行） |

---

## 3. 消息输入与多模态支持

- **支持的飞书消息类型**：`text`（文本）、`post`（富文本）、`image`（图片）、`file`（文件）。
- **防抖合并**：连续发送的图片/文字在空闲窗口内（默认文本 1.5s、附件 2.5s，最大等待 5s）会自动合并为单次任务，避免重复调用。
- **引用回复**：飞书内“回复”某条历史消息时，会自动拉取原消息内容作为上下文补充。
- **附件保留**：下载到本地 `attachments/YYYY-MM-DD/<traceId>/`，自动保留最近 7 天并清理过期目录。

---

## 4. 流式卡片与权限说明

- 优先使用 **飞书 CardKit 2.0**（`streaming_mode: true` + 高速 `streaming_config`：`print_frequency_ms=30`、`print_step=4`、`print_strategy="fast"`）实现流畅打字机输出。
- **关键权限**：需在飞书开放平台开通 `cardkit:card:write` 并发布应用版本；若未开通或遇到权限错误（`99991672`），系统会自动降级为普通卡片 `im.message.patch`（刷新间隔较慢），若再失败则降级为纯文本兜底。

---

## 5. 本地开发与运维命令

在仓库根目录执行：

| 命令 | 说明 |
| --- | --- |
| `bun run dev` | 开发模式启动桥接服务（监听源码变更自动重启） |
| `bun run start` | 生产模式启动桥接服务 |
| `bun test` | 运行单测与集成测试 |
| `bun run typecheck` | TypeScript 类型检查（`tsc --noEmit`） |
| `bun run lint` | Biome 格式与代码规范检查 |
| `bun run lint:fix` | Biome 自动修复格式与 Lint 问题 |

### 日志与数据库排查（确定性脚本）

排查「飞书未回复 / 报错 / 卡片降级 / traceId 追踪」时，直接运行：

```bash
bun run .agents/skills/bridge-log-inspect/scripts/inspect.ts --health
bun run .agents/skills/bridge-log-inspect/scripts/inspect.ts --recent 10
bun run .agents/skills/bridge-log-inspect/scripts/inspect.ts --errors 15
bun run .agents/skills/bridge-log-inspect/scripts/inspect.ts --trace <traceId>
```
