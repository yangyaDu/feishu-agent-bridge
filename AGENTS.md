# Repository Guidelines for Agents

## 1. 优先查手册，不要扫代码
- 当用户询问 **支持哪些命令、快捷词、聊天模式（私聊/群聊）、模型切换、环境变量或流式权限说明** 时，**直接读取 `docs/BRIDGE_GUIDE.md`** 回答，不要去遍历 `src/` 源码。
- 当排查 **飞书未回复、报错、卡片降级、附件失败或某条消息状态** 时，按 `.agents/skills/bridge-log-inspect/SKILL.md` 执行确定性排查脚本（`inspect.ts`），不要手工拼接 `grep` / `sqlite3` 命令。
- 当用户询问 **当前 Git 分支、工作区修改、近期提交记录** 等确定性状态时，直接运行只读 `git` 命令（`git status -sb`、`git diff --stat`、`git log --oneline -n 10`）作答，不靠猜测。

## 2. 文档与代码同步要求
- 若在 `src/router/commands.ts`、`src/router/index.ts` 或 `src/router/formatters.ts` 中新增/修改了飞书斜杠指令、快捷词或聊天模式规则，**必须同步更新 `docs/BRIDGE_GUIDE.md`**，并在 `test/bridge.test.ts` 中保持指令覆盖一致。

## 3. 工程质量与校验
- 代码风格与静态检查由 Biome + TypeScript 管理；完成代码改动后，需确认通过：
  - `bun test`
  - `bun run typecheck`
  - `bun run lint`
