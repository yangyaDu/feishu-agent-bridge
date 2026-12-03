import { existsSync } from 'node:fs'
import type { IncomingFeishuMessage } from '../feishu/client'
import type { SessionRecord } from '../session/store'
import { formatGitChangeBlock, getGitWorkspaceSummary } from '../utils/git'
import type { RouterContext } from './index'

export async function handleRouterCommand(
  ctx: RouterContext,
  msg: IncomingFeishuMessage,
  session: SessionRecord,
  rawText: string
): Promise<void> {
  const [cmdRaw, ...rest] = rawText.split(/\s+/)
  const cmd = (cmdRaw ?? '').toLowerCase()
  const arg = rest.join(' ').trim()
  const isRunning = ctx.activeControllers.has(session.sessionKey)

  switch (cmd) {
    case '/help': {
      await ctx.feishu.replyText(
        msg.messageId,
        [
          '可用指令：',
          '/help - 查看帮助',
          '/status - 查看当前会话与工作区状态',
          '/diff - 查看当前项目的 Git 修改情况',
          '/projects - 列出允许操作的本地项目',
          '/use <项目别名> - 切换工作项目（自动开启新会话）',
          '/mode <plan|execute> - 切换只读规划 / 执行模式',
          `/provider <名称> - 切换底层 Agent（当前可用：${ctx.registry.listNames().join(', ')}）`,
          '/new - 清空当前上下文并开启新会话',
          '/compact - 压缩当前上下文摘要并开启新会话',
          '/stop - 中止当前正在执行的任务',
        ].join('\n')
      )
      return
    }

    case '/status': {
      const project = ctx.config.projectsConfig.projects.get(session.projectKey)
      const queued = ctx.queuedTasksCount.get(session.sessionKey) ?? 0
      await ctx.feishu.replyText(
        msg.messageId,
        [
          `状态：${isRunning ? '执行中' : '空闲'}${queued > 0 ? `（排队 ${queued} 条）` : ''}`,
          `引擎：${session.provider}`,
          `项目：${session.projectKey} (${project?.path ?? '未知路径'})`,
          `模式：${session.mode}`,
          `底层会话：${session.externalSessionId ?? '未建立'}`,
          `累计轮次：${session.turnCount}`,
          `待注入压缩摘要：${session.pendingSummary ? '有' : '无'}`,
        ].join('\n')
      )
      return
    }

    case '/diff': {
      const project = ctx.config.projectsConfig.projects.get(session.projectKey)
      if (!project || !existsSync(project.path)) {
        await ctx.feishu.replyText(
          msg.messageId,
          `项目目录不可用：${project?.path ?? session.projectKey}`
        )
        return
      }
      const gitSummary = await getGitWorkspaceSummary(project.path)
      const changeText = gitSummary
        ? formatGitChangeBlock(gitSummary).replace(/\*\*/g, '')
        : '当前项目目录不是 Git 仓库，无法查看变更。'
      await ctx.feishu.replyText(
        msg.messageId,
        `项目：${session.projectKey} (${project.path})\n${changeText}`
      )
      return
    }

    case '/projects': {
      const lines = Array.from(ctx.config.projectsConfig.projects.values()).map((proj) => {
        const mark = proj.key === session.projectKey ? '（当前）' : ''
        const desc = proj.description ? ` - ${proj.description}` : ''
        return `• ${proj.key}${mark}: ${proj.path}${desc}`
      })
      await ctx.feishu.replyText(msg.messageId, `可选项目列表：\n${lines.join('\n')}`)
      return
    }

    case '/use': {
      if (!arg) {
        await ctx.feishu.replyText(
          msg.messageId,
          '用法：/use <项目别名>，可先发送 /projects 查看列表。'
        )
        return
      }
      const target = ctx.config.projectsConfig.projects.get(arg)
      if (!target) {
        await ctx.feishu.replyText(
          msg.messageId,
          `未找到项目 "${arg}"，请发送 /projects 查看可用项目。`
        )
        return
      }
      if (isRunning) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行，请先发送 /stop 中止后再切换项目。'
        )
        return
      }
      ctx.store.setProject(session.sessionKey, target.key)
      await ctx.feishu.replyText(
        msg.messageId,
        `已切换项目为 ${target.key}（${target.path}），并开启新会话。`
      )
      return
    }

    case '/mode': {
      const normalized = arg.toLowerCase()
      if (normalized !== 'plan' && normalized !== 'execute') {
        await ctx.feishu.replyText(msg.messageId, '用法：/mode plan 或 /mode execute')
        return
      }
      ctx.store.setMode(session.sessionKey, normalized)
      await ctx.feishu.replyText(msg.messageId, `已将当前会话模式切换为：${normalized}`)
      return
    }

    case '/provider': {
      if (!arg) {
        await ctx.feishu.replyText(
          msg.messageId,
          `用法：/provider <名称>\n当前可用：${ctx.registry.listNames().join(', ')}`
        )
        return
      }
      if (!ctx.registry.has(arg)) {
        await ctx.feishu.replyText(
          msg.messageId,
          `未注册 Provider "${arg}"，当前可用：${ctx.registry.listNames().join(', ')}`
        )
        return
      }
      if (isRunning) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行，请先发送 /stop 中止后再切换引擎。'
        )
        return
      }
      ctx.store.setProvider(session.sessionKey, arg)
      await ctx.feishu.replyText(msg.messageId, `已切换底层引擎为：${arg}（已重置底层会话）。`)
      return
    }

    case '/new': {
      if (isRunning) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行，请先发送 /stop 中止后再重置会话。'
        )
        return
      }
      ctx.store.resetSession(session.sessionKey)
      await ctx.feishu.replyText(msg.messageId, '已清空上下文，下一条消息将开启全新会话。')
      return
    }

    case '/stop': {
      const controller = ctx.activeControllers.get(session.sessionKey)
      if (!controller) {
        await ctx.feishu.replyText(msg.messageId, '当前没有正在运行的任务。')
        return
      }
      controller.abort()
      await ctx.feishu.replyText(msg.messageId, '已发送中止信号，正在停止当前任务…')
      return
    }

    case '/compact': {
      if (isRunning) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行，请先等待完成或发送 /stop。'
        )
        return
      }
      if (!session.externalSessionId) {
        await ctx.feishu.replyText(msg.messageId, '当前还没有已建立的底层会话，无需压缩。')
        return
      }
      ctx.enqueueCompact(session.sessionKey, msg)
      return
    }

    default:
      await ctx.feishu.replyText(msg.messageId, `未知指令 "${cmd}"，请发送 /help 查看支持的指令。`)
  }
}
