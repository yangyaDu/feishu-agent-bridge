---
name: bridge-log-inspect
description: >-
  Deterministic log, SQLite state, and process health inspection for feishu-agent-bridge.
  Use whenever troubleshooting why the Feishu bot did not reply, returned an error,
  failed to parse/download attachments, or when investigating a specific traceId / eventId / messageId.
---

# Feishu Agent Bridge 日志与 Trace 排查指南

排查 `feishu-agent-bridge` 的线上/本地运行问题时，**不要手工拼接 `grep`、`cat`、`sqlite3` 或 `ps` 命令**。先运行本 Skill 自带的确定性脚本一次性拉齐上下文，再专注于根据输出分析根因。

## 1. 确定性查询命令

脚本位置：`.agents/skills/bridge-log-inspect/scripts/inspect.ts`（零外部依赖，直接用 `bun` 执行）。

| 场景                                                         | 执行命令                                                                    |
| :----------------------------------------------------------- | :-------------------------------------------------------------------------- |
| **用户提供了 `traceId` / `eventId` / `messageId`**（最优先） | `bun run .agents/skills/bridge-log-inspect/scripts/inspect.ts --trace <id>` |
| **用户说“刚发的消息没回复/报错”，但没给 `traceId`**          | `bun run .agents/skills/bridge-log-inspect/scripts/inspect.ts --recent 10`  |
| **直接查看最近的告警与报错**                                 | `bun run .agents/skills/bridge-log-inspect/scripts/inspect.ts --errors 15`  |
| **确认服务是否存活、最近事件到达时间、当前活跃会话**         | `bun run .agents/skills/bridge-log-inspect/scripts/inspect.ts --health`     |

> 需要机器可读输出时追加 `--json`；若日志/数据库不在默认 `data/` 目录，可追加 `--log <path>`、`--db <path>`、`--lock <path>`。

## 2. 推荐排查流程

1. **有 `traceId` 直接查**：运行 `--trace <id>`，一次性获得：
   - 进程存活与日志最后更新时间；
   - 该请求在 `data/bridge.log`（含 `.1` 轮转文件）中的完整时间线与错误堆栈；
   - SQLite `processed_events` 是否记录了该事件；
   - SQLite `sessions` 中对应会话的项目、模式、底层 `externalSessionId` 与轮次。
2. **没 `traceId` 先定位再下钻**：先运行 `--health` 和 `--recent 10`（或 `--errors 15`），锁定目标 `traceId` 后再跑 `--trace <id>`。
3. **对照确定性输出做根因判断**：
   - **`processAlive=false`**：服务进程已退出，需重启 `bun start` 或容器。
   - **日志和 `processed_events` 均无记录**：消息未到达 `MessageRouter`，重点排查飞书 WebSocket 断连、消息类型解析被拦截（检查 `--errors` 中是否有 `[Feishu] 收到暂不支持或无法解析内容的消息事件`）、或存在多实例抢连接。
   - **日志有 `[Feishu] 收到消息事件` 但无 `[Router] 开始执行`**：检查是否触发白名单拒绝、消息过期、重复事件去重、或命中了斜杠指令。
   - **日志出现 `CardKit` / `im.message` 报错**：检查飞书应用权限（`cardkit:card:write`、`im:message`）及是否已自动降级为纯文本送达。
   - **日志出现 `下载飞书附件失败`**：检查飞书应用是否开通「获取消息中的资源文件」权限。
   - **日志出现 `Agent 执行中断或失败`**：直接根据时间线里的 `errorMessage` 和 `agy` stderr 定位底层 CLI 问题。

## 3. 输出要求

向用户汇报时，请直接给出：

1. **命中证据**：`traceId`、事件到达时间、关键日志节点与报错原文；
2. **明确根因**：卡在哪个环节（接入层 / 路由层 / 发卡层 / 底层 `agy`）；
3. **下一步动作**：配置调整、权限开通或具体代码修复点。
