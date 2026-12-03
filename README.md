# Feishu Agent Bridge

把你电脑上的 CLI 编程 Agent（如 `agy`）接入飞书。出门在外时，直接在手机飞书上发消息，就能远程让本机 Agent 读代码、改 Bug、跑测试，并把执行过程实时流式输出到飞书卡片里。

---

## 为什么做这个？

平时用本地 AI 编程工具只能在电脑前盯着终端；而直接用云端 Bot 又碰不到你本地的代码仓库、环境和私有配置。

`feishu-agent-bridge` 充当中间的轻量桥接层：

- **不用搭服务器、不用内网穿透**：通过飞书 WebSocket 长连接主动收消息，本地跑一个 Bun 进程就能工作。
- **实时看到 Agent 在干嘛**：消息以飞书流式卡片返回，边生成边刷新（类似终端打字机），工具调用状态也会同步显示。
- **隔离与可控**：支持操作者 `open_id` 白名单、本地项目目录白名单，以及 `plan`（先规划）/ `execute`（直接改代码）模式。
- **多轮对话不断片**：每个飞书会话会自动绑定底层 Agent 的会话 ID，支持持续追问、切换仓库目录或重置上下文。

---

## 工作原理

```mermaid
flowchart LR
    U["飞书（私聊 / 群聊 @机器人）"] <-->|"WebSocket 长连接 & 流式卡片"| B["feishu-agent-bridge<br/>(本地 Bun 进程)"]
    B <-->|"子进程 stream-json"| A["本地 CLI Agent (agy)"]
    A <-->|"读写 & 执行命令"| R["本地白名单代码仓库"]
    B <-->|"会话状态 / 事件去重"| D[("SQLite (Drizzle)")]
```

1. 你在飞书发送消息，桥接层通过飞书长连接收到事件，校验 `open_id` 白名单并做消息去重。
2. 根据当前会话绑定的项目目录和执行模式，拉起本地 `agy` 进程并传入历史会话 ID。
3. 桥接层实时解析 Agent 输出，节流刷新飞书流式卡片；任务结束后保存最新会话状态并写入追踪日志。

---

## 快速开始

### 第一步：准备飞书应用

1. 前往 [飞书开放平台](https://open.feishu.cn/app) 创建一个**企业自建应用**，开启**机器人**能力。
2. 记录应用的 `App ID` 和 `App Secret`。
3. 开通所需权限（至少包含消息收发权限；如需原生打字机流式卡片，建议同时开通 `cardkit:card:write`，未开通时会自动降级为普通卡片更新）。
4. 在「事件与回调」中，将事件接收方式选择为 **使用长连接接收事件**，并订阅 `im.message.receive_v1`（接收消息）事件，然后发布应用版本。

### 第二步：本地安装与配置

```bash
# 1. 安装依赖（需先安装 Bun）
bun install

# 2. 复制配置文件
cp .env.example .env
cp projects.example.json projects.json
```

编辑 `.env`，填入飞书凭证与安全白名单：

```env
FEISHU_APP_ID=cli_xxxxxxxxxxxxxxxx
FEISHU_APP_SECRET=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

# 强烈建议配置：只允许指定的飞书用户触发本机 Agent（逗号分隔）
ALLOWED_OPEN_IDS=ou_xxxxxxxxxxxxxxxx
```

编辑 `projects.json`，配置允许远程操作的本地仓库白名单：

```json
{
  "default": "my-app",
  "projects": {
    "my-app": {
      "path": "/path/to/your/project",
      "description": "主业务仓库"
    }
  }
}
```

### 第三步：启动

```bash
# 开发模式（自动监听文件变更）
bun run dev

# 生产模式启动
bun run start

# 多环境切换（使用 dotenvx 加载指定环境文件，如 .env.prod）
bun run start:prod
```

> **提示**：当前仓库已完成核心模块（飞书客户端、流式卡片、Agent 适配器、会话存储、配置与日志），主入口 `src/index.ts` 尚待接入编排。

---

## 运维与调试

- **日志追踪**：默认同时输出到控制台和 `./data/bridge.log`（JSON Lines 格式，单文件超 10MB 自动轮转）。每条消息会自动分配 `traceId`，排查卡顿或报错时直接按 `traceId` 检索即可。可通过 `LOG_LEVEL=debug` 开启详细日志，或 `LOG_FILE=none` 关闭落盘。
- **防多开保护**：启动时会在 `./data/bridge.lock` 写入 PID 锁文件，防止同一台机器误开多个实例导致飞书长连接消息分流。
- **数据库**：会话与去重记录存储在 `./data/bridge.sqlite`（由 Drizzle ORM 管理，启动时自动应用 `drizzle/` 迁移）。

---

## 开发命令

| 命令                              | 说明                                  |
| --------------------------------- | ------------------------------------- |
| `bun run dev`                     | 开发模式启动                          |
| `bun run typecheck`               | TypeScript 类型检查                   |
| `bun run lint` / `lint:fix`       | ESLint 检查与自动修复                 |
| `bun run format` / `format:check` | Prettier 格式化与校验                 |
| `bun run db:generate`             | 根据 `src/db/schema.ts` 生成 SQL 迁移 |
| `bun run db:push`                 | 推送 Schema 到本地 SQLite             |
| `bun test`                        | 运行测试                              |

<details>
<summary>完整环境变量说明</summary>

| 变量名                 | 说明                                               | 默认值                 |
| ---------------------- | -------------------------------------------------- | ---------------------- |
| `FEISHU_APP_ID`        | 飞书应用 App ID（必填）                            | -                      |
| `FEISHU_APP_SECRET`    | 飞书应用 App Secret（必填）                        | -                      |
| `ALLOWED_OPEN_IDS`     | 允许触发的用户 `open_id`，逗号分隔                 | `""`                   |
| `DEFAULT_PROVIDER`     | 默认 Agent 引擎                                    | `agy`                  |
| `DEFAULT_MODE`         | 默认执行模式（`plan` \| `execute`）                | `plan`                 |
| `AGY_SANDBOX`          | 是否默认启用 `agy` 沙箱                            | `true`                 |
| `AGY_BIN`              | `agy` 可执行文件路径                               | `agy`                  |
| `AGENT_TIMEOUT_MS`     | 单次任务超时时间（毫秒）                           | `600000`               |
| `MESSAGE_MAX_AGE_MS`   | 历史消息过期丢弃阈值（毫秒）                       | `300000`               |
| `DB_PATH`              | SQLite 数据库路径                                  | `./data/bridge.sqlite` |
| `PROJECTS_CONFIG_PATH` | 项目白名单配置路径                                 | `./projects.json`      |
| `LOCK_FILE_PATH`       | 单实例锁文件路径                                   | `./data/bridge.lock`   |
| `LOG_LEVEL`            | 日志级别（`debug` \| `info` \| `warn` \| `error`） | `info`                 |
| `LOG_FILE`             | 日志文件路径（`none` 关闭）                        | `./data/bridge.log`    |

</details>
