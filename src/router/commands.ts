import { existsSync } from 'node:fs'
import type { AgentEffort } from '../agent/types'
import { reloadProjectsConfig } from '../config'
import type { IncomingFeishuMessage } from '../feishu/client'
import type { SessionRecord } from '../session/store'
import { formatGitChangeBlock, getGitWorkspaceSummary } from '../utils/git'
import { logger } from '../utils/logger'
import type { RouterContext } from './index'

const VALID_EFFORTS = new Set<AgentEffort>(['low', 'medium', 'high', 'xhigh', 'max'])

export async function handleRouterCommand(
  ctx: RouterContext,
  msg: IncomingFeishuMessage,
  session: SessionRecord,
  rawText: string
): Promise<void> {
  const [cmdRaw, ...rest] = rawText.split(/\s+/)
  const cmd = (cmdRaw ?? '').toLowerCase()
  const arg = rest.join(' ').trim()
  const isRunning = ctx.isSessionRunning(session.sessionKey)
  const queued = ctx.getQueuedCount(session.sessionKey)
  const isBusy = isRunning || queued > 0

  logger.info('[Router] 执行控制指令', {
    traceId: msg.traceId,
    sessionKey: session.sessionKey,
    cmd,
    arg: arg || undefined,
  })

  switch (cmd) {
    case '/help': {
      await ctx.feishu.replyText(
        msg.messageId,
        [
          '可用指令（完整说明见 docs/BRIDGE_GUIDE.md）：',
          '/help - 查看帮助（快捷词：帮助 / 命令 / 指令）',
          '/status - 查看当前会话与工作区状态（快捷词：状态）',
          '/diff - 查看当前项目的 Git 修改情况（快捷词：改动）',
          '/projects - 列出允许操作的本地项目（快捷词：项目）',
          '/reload - 重新加载 projects.json 项目配置',
          '/use <项目别名> - 切换工作项目（按项目保留历史上下文）',
          '/mode <plan|execute> - 切换只读规划 / 执行模式',
          '/model [序号|名称|default] - 列出可用模型或切换模型（也支持 /models）',
          '/effort [low|medium|high|xhigh|max|default] - 查看或切换推理强度',
          `/provider <名称> - 切换底层 Agent（当前可用：${ctx.registry.listNames().join(', ')}）`,
          '/new - 清空当前上下文并开启新会话（快捷词：新会话）',
          '/compact - 压缩当前上下文摘要并开启新会话',
          '/stop - 中止当前与排队任务（快捷词：停止 / 停 / 取消 / 算了）',
        ].join('\n')
      )
      return
    }

    case '/status': {
      const project = ctx.config.projectsConfig.projects.get(session.projectKey)
      await ctx.feishu.replyText(
        msg.messageId,
        [
          `状态：${isRunning ? '执行中' : '空闲'}${queued > 0 ? `（排队 ${queued} 条）` : ''}`,
          `引擎：${session.provider}`,
          `项目：${session.projectKey} (${project?.path ?? '未知路径'})`,
          `模式：${session.mode}`,
          `模型：${session.model ?? '默认'} | 推理强度：${session.effort ?? '默认'}`,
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
      reloadProjectsConfig(ctx.config)
      const lines = Array.from(ctx.config.projectsConfig.projects.values()).map((proj) => {
        const mark = proj.key === session.projectKey ? '（当前）' : ''
        const desc = proj.description ? ` - ${proj.description}` : ''
        return `• ${proj.key}${mark}: ${proj.path}${desc}`
      })
      await ctx.feishu.replyText(msg.messageId, `可选项目列表：\n${lines.join('\n')}`)
      return
    }

    case '/reload': {
      const ok = reloadProjectsConfig(ctx.config)
      if (!ok) {
        await ctx.feishu.replyText(
          msg.messageId,
          '重载 projects.json 失败，已保留原配置（请检查 JSON 格式）。'
        )
        return
      }
      const keys = Array.from(ctx.config.projectsConfig.projects.keys()).join(', ')
      await ctx.feishu.replyText(msg.messageId, `已重新加载 projects.json，当前可用项目：${keys}`)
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
      let target = ctx.config.projectsConfig.projects.get(arg)
      if (!target) {
        reloadProjectsConfig(ctx.config)
        target = ctx.config.projectsConfig.projects.get(arg)
      }
      if (!target) {
        await ctx.feishu.replyText(
          msg.messageId,
          `未找到项目 "${arg}"，请发送 /projects 查看可用项目。`
        )
        return
      }
      if (isBusy) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行或排队中，请先发送 /stop（或「停止」）中止后再切换项目。'
        )
        return
      }
      const { hasSession, restoredTurns } = ctx.store.setProject(session.sessionKey, target.key)
      const hint = hasSession
        ? `已恢复该项目历史会话（累计 ${restoredTurns} 轮）。`
        : '已开启新会话。'
      await ctx.feishu.replyText(
        msg.messageId,
        `已切换项目为 ${target.key}（${target.path}），${hint}`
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
      const suffix = isRunning ? '（将在下一轮任务生效）' : ''
      await ctx.feishu.replyText(msg.messageId, `已将当前会话模式切换为：${normalized}${suffix}`)
      return
    }

    case '/models':
    case '/model': {
      const provider = ctx.registry.get(session.provider)
      const models = provider.listModels ? await provider.listModels() : []

      if (!arg) {
        const header = `当前模型：${session.model ?? '默认（跟随 agy）'}`
        if (models.length === 0) {
          await ctx.feishu.replyText(
            msg.messageId,
            `${header}\n用法：/model <模型名> 或 /model default`
          )
          return
        }
        const listLines = models.map((m, idx) => {
          const mark = session.model === m.id || session.model === m.label ? '（当前）' : ''
          return `${idx + 1}. ${m.id} — ${m.label}${mark}`
        })
        await ctx.feishu.replyText(
          msg.messageId,
          `${header}\n可用模型（发送 /model <序号|关键字> 切换，/model default 恢复默认）：\n${listLines.join('\n')}`
        )
        return
      }

      const normalized = arg.toLowerCase()
      if (normalized === 'default' || normalized === 'reset') {
        ctx.store.setModel(session.sessionKey, null)
        const suffix = isRunning ? '（将在下一轮任务生效）' : ''
        await ctx.feishu.replyText(msg.messageId, `已恢复默认模型（跟随 agy）${suffix}`)
        return
      }

      if (arg.startsWith('/')) {
        await ctx.feishu.replyText(
          msg.messageId,
          `无效的模型名称 "${arg}"，请发送 /model 查看可用模型编号或 ID。`
        )
        return
      }

      let resolvedId = arg
      let resolvedLabel = arg

      if (models.length > 0) {
        const indexNum = /^\d+$/.test(arg) ? Number.parseInt(arg, 10) : Number.NaN
        if (Number.isInteger(indexNum) && indexNum >= 1 && indexNum <= models.length) {
          const picked = models[indexNum - 1]!
          resolvedId = picked.id
          resolvedLabel = `${picked.id} (${picked.label})`
        } else {
          const exact = models.find(
            (m) => m.id.toLowerCase() === normalized || m.label.toLowerCase() === normalized
          )
          if (exact) {
            resolvedId = exact.id
            resolvedLabel = `${exact.id} (${exact.label})`
          } else {
            const fuzzy = models
              .map((m, idx) => ({ m, idx: idx + 1 }))
              .filter(
                ({ m }) =>
                  m.id.toLowerCase().includes(normalized) ||
                  m.label.toLowerCase().includes(normalized)
              )
            if (fuzzy.length === 1) {
              const picked = fuzzy[0]!.m
              resolvedId = picked.id
              resolvedLabel = `${picked.id} (${picked.label})`
            } else if (fuzzy.length > 1) {
              const candidates = fuzzy
                .map(({ m, idx }) => `${idx}. ${m.id} — ${m.label}`)
                .join('\n')
              await ctx.feishu.replyText(
                msg.messageId,
                `匹配到多个模型，请用编号精确切换（如 /model ${fuzzy[0]!.idx}）：\n${candidates}`
              )
              return
            } else {
              await ctx.feishu.replyText(
                msg.messageId,
                `未找到模型 "${arg}"，请先发送 /model 查看可用模型列表。`
              )
              return
            }
          }
        }
      }

      ctx.store.setModel(session.sessionKey, resolvedId)
      const suffix = isRunning ? '（将在下一轮任务生效）' : ''
      await ctx.feishu.replyText(msg.messageId, `已将当前会话模型切换为：${resolvedLabel}${suffix}`)
      return
    }

    case '/effort': {
      if (!arg) {
        await ctx.feishu.replyText(
          msg.messageId,
          `当前推理强度：${session.effort ?? '默认'}\n用法：/effort <low|medium|high|xhigh|max|default>`
        )
        return
      }
      const normalized = arg.toLowerCase()
      if (normalized === 'default' || normalized === 'reset') {
        ctx.store.setEffort(session.sessionKey, null)
        const suffix = isRunning ? '（将在下一轮任务生效）' : ''
        await ctx.feishu.replyText(msg.messageId, `已恢复默认推理强度${suffix}`)
        return
      }
      if (!VALID_EFFORTS.has(normalized as AgentEffort)) {
        await ctx.feishu.replyText(
          msg.messageId,
          '用法：/effort <low|medium|high|xhigh|max|default>'
        )
        return
      }
      ctx.store.setEffort(session.sessionKey, normalized as AgentEffort)
      const suffix = isRunning ? '（将在下一轮任务生效）' : ''
      await ctx.feishu.replyText(msg.messageId, `已将推理强度切换为：${normalized}${suffix}`)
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
      if (isBusy) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行或排队中，请先发送 /stop（或「停止」）中止后再切换引擎。'
        )
        return
      }
      const { hasSession, restoredTurns } = ctx.store.setProvider(session.sessionKey, arg)
      const hint = hasSession
        ? `（已恢复该引擎历史会话，累计 ${restoredTurns} 轮）`
        : '（已开启新会话）'
      await ctx.feishu.replyText(msg.messageId, `已切换底层引擎为：${arg}${hint}。`)
      return
    }

    case '/new': {
      if (isBusy) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行或排队中，请先发送 /stop（或「停止」）中止后再重置会话。'
        )
        return
      }
      ctx.store.resetSession(session.sessionKey)
      await ctx.feishu.replyText(msg.messageId, '已清空上下文，下一条消息将开启全新会话。')
      return
    }

    case '/stop': {
      const { stoppedRunning, droppedQueued } = ctx.cancelSession(
        session.sessionKey,
        msg.chatId,
        msg.chatType
      )
      if (stoppedRunning === 0 && droppedQueued === 0) {
        await ctx.feishu.replyText(msg.messageId, '当前没有正在运行或排队的任务。')
        return
      }
      const msgText =
        stoppedRunning > 0 && droppedQueued > 0
          ? `⏹ 已发送中止信号正在停止当前任务，并已清空 ${droppedQueued} 条排队消息。`
          : stoppedRunning > 0
            ? '⏹ 已发送中止信号，正在停止当前任务…'
            : `⏹ 已清空 ${droppedQueued} 条排队消息。`
      await ctx.feishu.replyText(msg.messageId, msgText)
      return
    }

    case '/compact': {
      if (isBusy) {
        await ctx.feishu.replyText(
          msg.messageId,
          '当前会话有任务正在执行或排队中，请先等待完成或发送 /stop（或「停止」）。'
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
