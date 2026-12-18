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
    B <-->|"会话状态 / 事件去重"| D[("SQLite (bun:sqlite)")]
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

# 或使用 Docker Compose 一键检查并启动
./scripts/deploy.sh
```

> **使用手册**：支持的聊天模式、飞书斜杠指令、免斜杠快捷词及排障方式，请查阅 [docs/BRIDGE_GUIDE.md](docs/BRIDGE_GUIDE.md)。

---

## 运维与调试

- **日志追踪**：默认同时输出到控制台和 `./data/logs/bridge-YYYY-MM-DD.log`（JSON Lines 格式，单文件超 10MB 自动分片轮转，默认保留 14 天）。每条消息会自动分配 `traceId`，排查卡顿或报错时可运行 `bun run .agents/skills/bridge-log-inspect/scripts/inspect.ts --trace <traceId>`，或设置 `LOG_LEVEL=debug` 开启详细日志。
- **防多开保护**：启动时会在 `./data/bridge.lock` 写入 PID 锁文件，防止同一台机器误开多个实例导致飞书长连接消息分流。
- **数据库**：会话、项目上下文快照与事件去重记录存储在 `./data/bridge.sqlite`（基于 `bun:sqlite` WAL 模式，启动时自动建表与迁移）。

---

## 开发命令

| 命令                        | 说明                                  |
| --------------------------- | ------------------------------------- |
| `bun run dev`               | 开发模式启动（监听变更自动重启）      |
| `bun run start`             | 生产模式启动                          |
| `bun run typecheck`         | TypeScript 类型检查（`tsc --noEmit`） |
| `bun run lint` / `lint:fix` | Biome 代码规范与格式化检查 / 自动修复 |
| `bun test`                  | 运行测试                              |

<details>
<summary>完整环境变量说明</summary>

| 变量名             | 说明                                               | 默认值 |
| ------------------ | -------------------------------------------------- | ------ |
| `FEISHU_APP_ID`    | 飞书应用 App ID（必填）                            | -      |
| `FEISHU_APP_SECRET`| 飞书应用 App Secret（必填）                        | -      |
| `ALLOWED_OPEN_IDS` | 允许触发的用户 `open_id`，逗号分隔（必填，空则拒绝）| `""`   |
| `LOG_LEVEL`        | 日志级别（`debug` \| `info` \| `warn` \| `error`） | `info` |

> 其余默认运行参数（如默认引擎 `agy`、默认模式 `plan`、超时 `600000ms`、数据库与锁文件路径等）当前集中定义在 `src/config.ts` 中，仓库白名单通过 `projects.json` 管理。

</details>
