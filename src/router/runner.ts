import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { AgentEvent, AgentUsage } from '../agent/types'
import type { ProjectEntry } from '../config'
import type { IncomingFeishuMessage } from '../feishu/client'
import { formatGitChangeBlock, getGitBranch, getGitWorkspaceSummary } from '../utils/git'
import { logger } from '../utils/logger'
import {
  COMPACT_PROMPT,
  formatEventTimeline,
  formatUsageFooter,
  type ToolTimelineItem,
} from './formatters'
import type { RouterContext } from './index'

async function resolveProject(
  ctx: RouterContext,
  projectKey: string,
  messageId: string
): Promise<ProjectEntry | null> {
  const project = ctx.config.projectsConfig.projects.get(projectKey)
  if (!project) {
    await ctx.feishu.replyText(messageId, `项目 "${projectKey}" 不在白名单中，请使用 /use 切换。`)
    return null
  }
  if (!existsSync(project.path)) {
    await ctx.feishu.replyText(
      messageId,
      `项目目录不存在：${project.path}，请检查 projects.json 配置。`
    )
    return null
  }
  return project
}

function recordToolEvent(
  timeline: ToolTimelineItem[],
  ev: Extract<AgentEvent, { type: 'tool' }>
): void {
  if (ev.status === 'running') {
    timeline.push({
      name: ev.name,
      detail: ev.detail,
      status: 'running',
      startedAt: Date.now(),
    })
    return
  }

  const runningItem = [...timeline]
    .reverse()
    .find((item) => item.name === ev.name && item.status === 'running')
  if (runningItem) {
    runningItem.status = 'done'
    runningItem.durationMs = Date.now() - runningItem.startedAt
    if (ev.detail && !runningItem.detail) {
      runningItem.detail = ev.detail
    }
    return
  }

  timeline.push({
    name: ev.name,
    detail: ev.detail,
    status: 'done',
    startedAt: Date.now(),
  })
}

export async function runPromptTask(
  ctx: RouterContext,
  sessionKey: string,
  msg: IncomingFeishuMessage
): Promise<void> {
  const session = ctx.store.getSession(sessionKey)
  if (!session) return

  const project = await resolveProject(ctx, session.projectKey, msg.messageId)
  if (!project) return

  const log = logger.child({
    traceId: msg.traceId,
    sessionKey,
    projectKey: project.key,
    provider: session.provider,
  })

  const branch = await getGitBranch(project.path)
  const branchLabel = branch ? ` · 分支 \`${branch}\`` : ''
  const headerLine = `📁 **工作目录**：\`${project.path}\`${branchLabel}`

  const provider = ctx.registry.get(session.provider)
  const card = ctx.feishu.createStreamingCard({
    chatId: msg.chatId,
    replyToMessageId: msg.messageId,
    title: `${session.provider} · ${session.projectKey} (${session.mode})`,
    traceId: msg.traceId,
  })

  await card.start(
    `${headerLine}\n\n⏳ 已收到指令，正在调度 \`${session.provider}\` 处理（模式：\`${session.mode}\`）…`
  )
  log.info('[Router] 开始执行 Agent 任务', { cwd: project.path, mode: session.mode })

  const controller = new AbortController()
  ctx.activeControllers.set(sessionKey, controller)

  let accumulated = ''
  let latestSessionId = session.externalSessionId
  const timeline: ToolTimelineItem[] = []
  let finalText = ''
  let finalDuration: number | undefined
  let finalUsage: AgentUsage | undefined
  let errorMessage = ''

  const renderStreamingBody = (): string => {
    const sections: string[] = [headerLine, accumulated.trim() || '💭 正在思考与分析中…']
    const timelineBlock = formatEventTimeline(timeline, 8)
    if (timelineBlock) {
      sections.push(timelineBlock)
    }
    return sections.join('\n\n---\n')
  }

  try {
    let userPrompt = msg.text.trim()
    let addDirs: string[] | undefined

    if (msg.attachments?.length && ctx.feishu.downloadAttachment) {
      const attachmentsDir =
        ctx.config.dbPath === ':memory:'
          ? resolve(process.cwd(), 'data/attachments')
          : resolve(dirname(ctx.config.dbPath), 'attachments')

      const downloaded: string[] = []
      const failed: string[] = []

      for (const att of msg.attachments) {
        try {
          const savedPath = await ctx.feishu.downloadAttachment(msg.messageId, att, attachmentsDir)
          const label = att.type === 'image' ? '图片' : '文件'
          downloaded.push(`- ${label}${att.fileName ? ` (${att.fileName})` : ''}: ${savedPath}`)
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err)
          log.warn('[Router] 下载飞书附件失败', {
            fileKey: att.fileKey,
            type: att.type,
            err,
          })
          failed.push(`${att.fileName || att.fileKey}: ${reason}`)
        }
      }

      if (downloaded.length === 0 && !userPrompt) {
        await card.finish(
          `❌ **附件下载失败**（请检查飞书应用是否开通「获取消息中的资源文件」权限）：\n${failed.join('\n')}`
        )
        return
      }

      if (downloaded.length > 0) {
        addDirs = [attachmentsDir]
        const attachmentBlock = `【用户附带的本地文件（请使用 read_file 工具查看）】\n${downloaded.join('\n')}`
        const baseText =
          userPrompt || '请查看我发送的图片/文件，并结合当前项目说明主要内容或下一步建议。'
        userPrompt = `${baseText}\n\n${attachmentBlock}`
      }
    }

    const promptToSend = session.pendingSummary
      ? `【前序会话压缩摘要】\n${session.pendingSummary}\n\n---\n【用户新指令】\n${userPrompt}`
      : userPrompt

    for await (const ev of provider.run({
      prompt: promptToSend,
      cwd: project.path,
      addDirs,
      sessionId: session.externalSessionId ?? undefined,
      mode: session.mode,
      timeoutMs: ctx.config.agentTimeoutMs,
      signal: controller.signal,
    })) {
      if (ev.type === 'session') {
        if (ev.sessionId !== latestSessionId) {
          latestSessionId = ev.sessionId
          ctx.store.updateExternalSessionId(sessionKey, ev.sessionId)
          log.info('[Router] 绑定底层会话 ID', { externalSessionId: ev.sessionId })
        }
      } else if (ev.type === 'tool') {
        log.debug('[Router] Agent 工具事件', {
          tool: ev.name,
          status: ev.status,
          detail: ev.detail,
        })
        recordToolEvent(timeline, ev)
        card.update(renderStreamingBody())
      } else if (ev.type === 'delta') {
        accumulated += ev.text
        card.update(renderStreamingBody())
      } else if (ev.type === 'done') {
        finalText = ev.finalText || accumulated.trim() || '（执行完成，无文本输出）'
        finalDuration = ev.durationSeconds
        finalUsage = ev.usage
      } else if (ev.type === 'error') {
        errorMessage = ev.message
      }
    }

    const gitAfter = await getGitWorkspaceSummary(project.path)
    const changeSummary = formatGitChangeBlock(gitAfter)

    if (errorMessage) {
      log.warn('[Router] Agent 执行中断或失败', { errorMessage, steps: timeline.length })
      const partial = accumulated.trim()
      const statusLine = partial
        ? `${partial}\n\n❌ **执行中断**：${errorMessage}`
        : `❌ **执行失败**：${errorMessage}`
      const timelineSummary = formatEventTimeline(timeline, 12)
      const sections = [headerLine, statusLine, timelineSummary, changeSummary].filter(Boolean)
      await card.finish(
        sections.join('\n\n---\n'),
        formatUsageFooter({
          provider: session.provider,
          projectKey: session.projectKey,
          projectPath: project.path,
          mode: session.mode,
          sessionId: latestSessionId,
          stepCount: timeline.length,
          traceId: msg.traceId,
        })
      )
      return
    }

    if (session.pendingSummary) {
      ctx.store.clearPendingSummary(sessionKey)
    }
    ctx.store.incrementTurn(sessionKey)

    const output = finalText || accumulated.trim() || '（执行完成，无文本输出）'
    const sections = [headerLine, output, changeSummary].filter(Boolean)
    log.info('[Router] Agent 任务执行完成', {
      durationSeconds: finalDuration,
      steps: timeline.length,
      changedFiles: gitAfter?.statusLines.length ?? 0,
    })

    await card.finish(
      sections.join('\n\n---\n'),
      formatUsageFooter({
        provider: session.provider,
        projectKey: session.projectKey,
        projectPath: project.path,
        mode: session.mode,
        sessionId: latestSessionId,
        stepCount: timeline.length,
        durationSeconds: finalDuration,
        usage: finalUsage,
        traceId: msg.traceId,
      })
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.error('[Router] Agent 任务执行异常', { err })
    await card.finish(`❌ **内部异常**：${message}`)
  } finally {
    if (ctx.activeControllers.get(sessionKey) === controller) {
      ctx.activeControllers.delete(sessionKey)
    }
  }
}

export async function runCompactTask(
  ctx: RouterContext,
  sessionKey: string,
  msg: IncomingFeishuMessage
): Promise<void> {
  const session = ctx.store.getSession(sessionKey)
  if (!session || !session.externalSessionId) return

  const project = await resolveProject(ctx, session.projectKey, msg.messageId)
  if (!project) return

  const provider = ctx.registry.get(session.provider)
  const card = ctx.feishu.createStreamingCard({
    chatId: msg.chatId,
    replyToMessageId: msg.messageId,
    title: `${session.provider} · 压缩上下文`,
    traceId: msg.traceId,
  })
  await card.start('🗜️ 正在生成当前会话的压缩摘要…')

  const controller = new AbortController()
  ctx.activeControllers.set(sessionKey, controller)

  let accumulated = ''
  let finalSummary = ''
  let errorMessage = ''

  try {
    for await (const ev of provider.run({
      prompt: COMPACT_PROMPT,
      cwd: project.path,
      sessionId: session.externalSessionId,
      mode: 'plan',
      timeoutMs: ctx.config.agentTimeoutMs,
      signal: controller.signal,
    })) {
      if (ev.type === 'delta') {
        accumulated += ev.text
        card.update(accumulated)
      } else if (ev.type === 'done') {
        finalSummary = ev.finalText || accumulated.trim()
      } else if (ev.type === 'error') {
        errorMessage = ev.message
      }
    }

    if (errorMessage || !finalSummary) {
      await card.finish(`❌ 压缩摘要生成失败：${errorMessage || '模型未返回摘要内容'}`)
      return
    }

    ctx.store.resetSession(sessionKey, finalSummary)
    await card.finish(
      `✅ **已完成上下文压缩，并重置为新会话**（下一条消息将自动携带以下摘要）：\n\n${finalSummary}`,
      `引擎: ${session.provider} | 项目: ${session.projectKey} | 新会话待命`
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await card.finish(`❌ 压缩过程中发生异常：${message}`)
  } finally {
    if (ctx.activeControllers.get(sessionKey) === controller) {
      ctx.activeControllers.delete(sessionKey)
    }
  }
}
