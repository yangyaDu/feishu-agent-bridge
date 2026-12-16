# 日志与 Trace 确定性排查 Skill Plan

- 状态：Done
- 负责人：dion
- 日期：2026-12-16

## 1. 背景与目标（Goal）

解决 `feishu-agent-bridge` 在控制台肉眼排查报错过于繁琐的问题：

- 将「按 `traceId` 检索日志、核对 SQLite 去重/会话状态、检查进程存活」封装为**确定性脚本**与项目级 Skill；
- 大模型排障时不再手工拼 `grep` / `sqlite3` / `ps`，只读取脚本输出的确定性报告并聚焦根因分析。

## 2. 明确不做（Non-Goals）

- 不引入 ELK、Loki、Pino、Winston 等重型日志依赖或外部采集服务；
- 不新增独立 Web 日志面板或额外的日志数据库表；
- 不改动现有飞书消息主流程与 `agy` 执行语义。

## 3. 现状分析（Current State）

- `src/feishu/client.ts` 已为每条消息生成 8 位 `traceId`，`src/router/runner.ts` 卡片底部已输出 `Trace: <traceId>`；
- 但存在 3 个排障断层：
  1. `src/utils/logger.ts` 仅输出控制台拼接文本，未落盘结构化 JSONL，脚本无法回溯历史请求；
  2. `client.ts` / `router/index.ts` / `streaming-card.ts` 的异常与兜底回复未回显 `traceId`，用户从飞书侧拿不到追踪 ID；
  3. 排查时每次都要人肉或让模型临时拼多条命令（查日志、查 SQLite、查锁文件）。

## 4. 方案设计（Proposed Design）

### 4.1 职责分工

- **运行时底座**：控制台保持可读格式，同时以单行 JSONL 追加写入 `data/bridge.log`（超过 10MB 轮转 `.1`）；所有报错与兜底回复统一附带 `[Trace: <traceId>]`。
- **确定性脚本**（`.agents/skills/bridge-log-inspect/scripts/inspect.ts`）：零外部依赖，直接 `bun run` 执行，提供 4 个入口：
  - `--trace <id>`：按 `traceId` / `eventId` / `messageId` 精确聚合日志时间线（含 `.1` 轮转文件）、错误堆栈、SQLite `processed_events` 与 `sessions` 状态及进程健康度；
  - `--recent [N]`：按 `traceId` 汇总最近 N 次请求的状态与末条摘要；
  - `--errors [N]`：列出最近 N 条 `WARN` / `ERROR` 记录；
  - `--health`：快速检查 `bridge.lock` 进程存活、日志更新时间、最近事件与活跃会话；
  - 附加参数：`--json`、`--log`、`--db`、`--lock`。
- **项目级 Skill**（`.agents/skills/bridge-log-inspect/SKILL.md`）：规定 Agent 排障必须先跑脚本再对照故障决策树下结论。

> 方案取舍：不选「纯 Shell + `jq` + `sqlite3` 拼装」，因为依赖宿主机安装 `jq`/`sqlite3` 且转义脆弱；用 `bun` + 内置 `bun:sqlite` 零依赖、跨环境行为完全确定。

## 5. 文件改动清单（File Changes）

- 新增：`.agents/skills/bridge-log-inspect/scripts/inspect.ts`（确定性日志、SQLite、进程状态查询脚本）
- 新增：`.agents/skills/bridge-log-inspect/SKILL.md`（项目级排障 Skill 规范与故障决策树）
- 修改：`src/utils/logger.ts`（恢复轻量 JSONL 落盘与 10MB 轮转，模块级缓存目录，测试环境默认跳过）
- 修改：`src/feishu/client.ts`（`handleIgnoredEvent` 生成 `traceId` 并在兜底回复附带 `[Trace: ...]`）
- 修改：`src/router/index.ts`（白名单拒绝、过期拦截、队列未捕获异常兜底回复附带 `[Trace: ...]`）
- 修改：`src/feishu/streaming-card.ts`（纯文本降级兜底发送最终内容时补齐 `[Trace: ...]`）
- 删除：无

## 6. 边界情况与风险（Edge Cases & Risks）

- **单元测试污染生产日志**：`logger.ts` 在 `NODE_ENV === 'test'` 或命令行含 `.test.` 时默认关闭落盘（除非显式设置 `LOG_FILE`）。
- **日志轮转跨文件**：`inspect.ts` 同时读取 `bridge.log.1` 和 `bridge.log`，避免刚轮转完查不到最近 trace。
- **SQLite 并发锁冲突**：脚本以 `{ readonly: true }` 只读方式打开 `data/bridge.sqlite`，不阻塞正在运行的服务写入。
- **单行损坏或非 JSON 行**：脚本逐行 `try/catch` 跳过损坏行，不因历史脏数据中断查询。

## 7. 实施步骤（Tasks）

- [x] Step 1: 补齐 `logger.ts` 的轻量 JSONL 落盘与 `client.ts` / `router/index.ts` / `streaming-card.ts` 的 Trace 回显
- [x] Step 2: 编写确定性排障脚本 `.agents/skills/bridge-log-inspect/scripts/inspect.ts`
- [x] Step 3: 编写项目级 `.agents/skills/bridge-log-inspect/SKILL.md`
- [x] Step 4: 实测脚本各命令模式并跑通全量代码检查

## 8. 验收标准（Verification）

- [x] `bun run .agents/skills/bridge-log-inspect/scripts/inspect.ts --health` 正常输出进程、日志、SQLite 最近事件与会话
- [x] `bun run .agents/skills/bridge-log-inspect/scripts/inspect.ts --trace 583e8c0c` 精确还原该次请求完整时间线
- [x] `bun run format && bun run typecheck && bun run lint && bun test` 全量通过（11/11 pass）
