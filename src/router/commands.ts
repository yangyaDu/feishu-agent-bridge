import { existsSync } from 'node:fs'
import type { AgentRegistry } from '../agent/registry'
import type { AppConfig } from '../config'
import type { IncomingFeishuMessage } from '../feishu/client'
import type { SessionRecord, SessionStore } from '../session/store'
import { formatGitChangeBlock, getGitWorkspaceSummary } from '../utils/git'
import type { BridgeFeishuAdapter } from './index'

export interface CommandHandlerContext {
  config: AppConfig
  store: SessionStore
  registry: AgentRegistry
  feishu: BridgeFeishuAdapter
  activeControllers: Map<string, AbortController>
  queuedTasksCount: Map<string, number>
  enqueueCompact: (sessionKey: string, msg: IncomingFeishuMessage) => void
}

export async function handleRouterCommand(
  ctx: CommandHandlerContext,
  msg: IncomingFeishuMessage,
  session: SessionRecord,
  rawText: string
): Promise<boolean> {
  const [cmdRaw, ...rest] = rawText.split(/\s+/)
  const cmd = (cmdRaw ?? '').toLowerCase()
  const arg = rest.join(' ').trim()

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
      return true
    }

    case '/status': {
      const latest = ctx.store.getSession(session.sessionKey) ?? session
      const project = ctx.config.projectsConfig.projects.get(latest.projectKey)
      const isRunning = ctx.activeControllers.has(latest.sessionKey)
      const queued = ctx.queuedTasksCount.get(latest.sessionKey) ?? 0
      await ctx.feishu.replyText(
        msg.messageId,
        [
          `状态：${isRunning ? '执行中' : '空闲'}${queued > 0 ? `（排队 ${queued} 条）` : ''}`,
          `引擎：${latest.provider}`,
          `项目：${latest.projectKey} (${project?.path ?? '未知路径'})`,
          `模式：${latest.mode}`,
          `底层会话：${latest.externalSessionId ?? '未建立'}`,
          `累计轮次：${latest.turnCount}`,
          `待注入压缩摘要：${latest.pendingSummary ? '有' : '无'}`,
        ].join('\n')
      )
      return true
    }

    case '/diff': {
      const latest = ctx.store.getSession(session.sessionKey) ?? session
      const project = ctx.config.projectsConfig.projects.get(latest.projectKey)
      if (!project || !existsSync(project.path)) {
        await ctx.feishu.replyText(
          msg.messageId,
          `项目目录不可用：${project?.path ?? latest.projectKey}`
        )
        return true
      }
      const gitSummary = await getGitWorkspaceSummary(project.path)
      const changeText = gitSummary
        ? formatGitChangeBlock(gitSummary).replace(/\*\*/g, '')
        : '当前项目目录不是 Git 仓库，无法查看变更。'
      await ctx.feishu.replyText(
        msg.messageId,
        `项目：${latest.projectKey} (${project.path})\n${changeText}`
      )
      return true
    }

    case '/projects': {
      const lines = Array.from(ctx.config.projectsConfig.projects.values()).map((proj) => {
        const mark = proj.key === session.projectKey ? '（当前）' : ''
        const desc = proj.description ? ` - ${proj.description}` : ''
        return `• ${proj.key}${mark}: ${proj.path}${desc}`
      })
      await ctx.feishu.replyText(msg.messageId, `可选项目列表：\n${lines.join('\n')}`)
      return true
    }

    case '/use': {
      if (!arg) {
        await ctx.feishu.replyText(
          msg.messageId,
          '用法：/use <项目别名>，可先发送 /projects 查看列表。'
        )
        return true
      }
      const target = ctx.config.projectsConfig.projects.get(arg)
      if (!target) {
        await ctx.feishu.replyText(
          msg.messageId,
          `未找到项目 "${arg}"，请发送 /projects 查看可用项目。`
        )
        return true
      }
      if (ctx.activeControllers.has(session.sessionKey)) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行，请先发送 /stop 中止后再切换项目。'
        )
        return true
      }
      ctx.store.setProject(session.sessionKey, target.key)
      await ctx.feishu.replyText(
        msg.messageId,
        `已切换项目为 ${target.key}（${target.path}），并开启新会话。`
      )
      return true
    }

    case '/mode': {
      const normalized = arg.toLowerCase()
      if (normalized !== 'plan' && normalized !== 'execute') {
        await ctx.feishu.replyText(msg.messageId, '用法：/mode plan 或 /mode execute')
        return true
      }
      ctx.store.setMode(session.sessionKey, normalized)
      await ctx.feishu.replyText(msg.messageId, `已将当前会话模式切换为：${normalized}`)
      return true
    }

    case '/provider': {
      if (!arg) {
        await ctx.feishu.replyText(
          msg.messageId,
          `用法：/provider <名称>\n当前可用：${ctx.registry.listNames().join(', ')}`
        )
        return true
      }
      if (!ctx.registry.has(arg)) {
        await ctx.feishu.replyText(
          msg.messageId,
          `未注册 Provider "${arg}"，当前可用：${ctx.registry.listNames().join(', ')}`
        )
        return true
      }
      if (ctx.activeControllers.has(session.sessionKey)) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行，请先发送 /stop 中止后再切换引擎。'
        )
        return true
      }
      ctx.store.setProvider(session.sessionKey, arg)
      await ctx.feishu.replyText(msg.messageId, `已切换底层引擎为：${arg}（已重置底层会话）。`)
      return true
    }

    case '/new': {
      if (ctx.activeControllers.has(session.sessionKey)) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行，请先发送 /stop 中止后再重置会话。'
        )
        return true
      }
      ctx.store.resetSession(session.sessionKey)
      await ctx.feishu.replyText(msg.messageId, '已清空上下文，下一条消息将开启全新会话。')
      return true
    }

    case '/stop': {
      const controller = ctx.activeControllers.get(session.sessionKey)
      if (!controller) {
        await ctx.feishu.replyText(msg.messageId, '当前没有正在运行的任务。')
        return true
      }
      controller.abort()
      await ctx.feishu.replyText(msg.messageId, '已发送中止信号，正在停止当前任务…')
      return true
    }

    case '/compact': {
      if (ctx.activeControllers.has(session.sessionKey)) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行，请先等待完成或发送 /stop。'
        )
        return true
      }
      const latest = ctx.store.getSession(session.sessionKey) ?? session
      if (!latest.externalSessionId) {
        await ctx.feishu.replyText(msg.messageId, '当前还没有已建立的底层会话，无需压缩。')
        return true
      }
      ctx.enqueueCompact(session.sessionKey, msg)
      return true
    }

    default:
      await ctx.feishu.replyText(msg.messageId, `未知指令 "${cmd}"，请发送 /help 查看支持的指令。`)
      return true
  }
}
