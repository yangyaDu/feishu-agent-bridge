import { existsSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { AgentEvent, AgentUsage } from '../agent/types'
import type { ProjectEntry } from '../config'
import type { IncomingFeishuMessage } from '../feishu/client'
import { formatGitChangeBlock, getGitBranch, getGitWorkspaceSummary } from '../utils/git'
import { formatLocalDateKey, logger } from '../utils/logger'
import {
  COMPACT_PROMPT,
  formatEventTimeline,
  formatUsageFooter,
  type ToolTimelineItem,
} from './formatters'
import type { RouterContext } from './index'

const IDLE_WARNING_MS = 6 * 60 * 60 * 1000
const BLOAT_INPUT_TOKENS_THRESHOLD = 80_000
const BLOAT_TURN_THRESHOLD = 15
const HEARTBEAT_INTERVAL_MS = 5_000
const ATTACHMENT_RETENTION_DAYS = 7
const DATE_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const lastPrunedAttachmentsByRoot = new Map<string, string>()

function pruneExpiredAttachments(rootDir: string, now: Date = new Date()): void {
  const todayKey = formatLocalDateKey(now)
  if (lastPrunedAttachmentsByRoot.get(rootDir) === todayKey) return
  lastPrunedAttachmentsByRoot.set(rootDir, todayKey)

  if (!existsSync(rootDir)) return
  const cutoff = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - ATTACHMENT_RETENTION_DAYS
  )
  const cutoffKey = formatLocalDateKey(cutoff)

  try {
    for (const name of readdirSync(rootDir)) {
      if (!DATE_DIR_PATTERN.test(name)) continue
      if (name < cutoffKey) {
        rmSync(join(rootDir, name), { recursive: true, force: true })
      }
    }
  } catch {
    // 清理过期附件失败不影响主流程
  }
}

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
  msg: IncomingFeishuMessage,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return
  const session = ctx.store.getSession(sessionKey)
  if (!session) return

  const project = await resolveProject(ctx, session.projectKey, msg.messageId)
  if (!project || signal.aborted) return

  const log = logger.child({
    traceId: msg.traceId,
    sessionKey,
    projectKey: project.key,
    provider: session.provider,
  })

  const branch = await getGitBranch(project.path)
  if (signal.aborted) return
  const branchLabel = branch ? ` · 分支 \`${branch}\`` : ''
  const headerLine = `📂 **${project.key}**${branchLabel}`
  const gitBeforeSignature =
    session.mode === 'execute'
      ? ((await getGitWorkspaceSummary(project.path))?.statusLines.join('\n') ?? '')
      : ''
  if (signal.aborted) return

  const provider = ctx.registry.get(session.provider)
  const card = ctx.feishu.createStreamingCard({
    chatId: msg.chatId,
    replyToMessageId: msg.messageId,
    title: `${session.provider} · ${session.projectKey} (${session.mode})`,
    traceId: msg.traceId,
  })

  const idleHours =
    session.externalSessionId && Date.now() - session.updatedAt > IDLE_WARNING_MS
      ? Math.floor((Date.now() - session.updatedAt) / (60 * 60 * 1000))
      : 0
  const idleHint =
    idleHours > 0 ? `\n\n💡 *距上次对话已超过 ${idleHours} 小时，如开始新话题可先发 /new。*` : ''

  await card.start(
    `${headerLine}\n\n⏳ 已收到指令，正在调度 \`${session.provider}\` 处理（模式：\`${session.mode}\`，发送「停」或 /stop 可随时中止）…${idleHint}`
  )
  log.info('[Router] 开始执行 Agent 任务', { cwd: project.path, mode: session.mode })

  const startedAt = Date.now()
  let lastActivityAt = startedAt
  let accumulated = ''
  let latestSessionId = session.externalSessionId
  const timeline: ToolTimelineItem[] = []
  let finalText = ''
  let finalDuration: number | undefined
  let finalUsage: AgentUsage | undefined
  let errorMessage = ''
  let abortedReason = ''

  const renderStreamingBody = (thinkingElapsedSec?: number): string => {
    const waitingText =
      typeof thinkingElapsedSec === 'number' && thinkingElapsedSec > 0
        ? `💭 正在思考与分析中…（已耗时 ${thinkingElapsedSec}s）`
        : '💭 正在思考与分析中…'
    const sections: string[] = [headerLine, accumulated.trim() || waitingText]
    const timelineBlock = formatEventTimeline(timeline, 8)
    if (timelineBlock) {
      sections.push(timelineBlock)
    }
    return sections.join('\n\n---\n')
  }

  const heartbeatTimer = setInterval(() => {
    if (!accumulated.trim() && Date.now() - lastActivityAt >= HEARTBEAT_INTERVAL_MS) {
      const elapsedSec = Math.floor((Date.now() - startedAt) / 1000)
      card.update(renderStreamingBody(elapsedSec))
    }
  }, HEARTBEAT_INTERVAL_MS)
  heartbeatTimer.unref?.()

  let partialAttachmentNotice = ''

  try {
    if (signal.aborted) {
      await card.finish(`${headerLine}\n\n⏹ **任务已中止**`, undefined, 'aborted')
      return
    }

    let userPrompt = msg.text.trim()
    let addDirs: string[] | undefined

    if (msg.attachments?.length && ctx.feishu.downloadAttachment) {
      const attachmentsRoot =
        ctx.config.dbPath === ':memory:'
          ? resolve(process.cwd(), 'data/attachments')
          : resolve(dirname(ctx.config.dbPath), 'attachments')
      pruneExpiredAttachments(attachmentsRoot)

      const attachmentsDir = resolve(attachmentsRoot, formatLocalDateKey(), msg.traceId)
      const downloaded: string[] = []
      const failed: string[] = []

      for (const att of msg.attachments) {
        if (signal.aborted) {
          await card.finish(`${headerLine}\n\n⏹ **任务已中止**`, undefined, 'aborted')
          return
        }
        try {
          const savedPath = await ctx.feishu.downloadAttachment(
            att.sourceMessageId ?? msg.messageId,
            att,
            attachmentsDir
          )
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
          `❌ **附件下载失败**（请检查飞书应用是否开通「获取消息中的资源文件」权限）：\n${failed.join('\n')}`,
          undefined,
          'error'
        )
        return
      }

      if (failed.length > 0) {
        partialAttachmentNotice = `⚠️ **部分附件下载失败**：\n${failed.map((f) => `- ${f}`).join('\n')}`
      }

      const promptParts: string[] = []
      promptParts.push(
        userPrompt || '请查看我发送的图片/文件，并结合当前项目说明主要内容或下一步建议。'
      )
      if (downloaded.length > 0) {
        addDirs = [attachmentsDir]
        promptParts.push(
          `【用户附带的本地文件（请使用 read_file 工具查看）】\n${downloaded.join('\n')}`
        )
      }
      if (partialAttachmentNotice) {
        promptParts.push(`【提示：以下附件未能下载成功】\n${failed.join('\n')}`)
      }
      userPrompt = promptParts.join('\n\n')
    }

    if (signal.aborted) {
      await card.finish(`${headerLine}\n\n⏹ **任务已中止**`, undefined, 'aborted')
      return
    }

    if (msg.parentId && ctx.feishu.getMessageSummary) {
      const parentSummary = await ctx.feishu.getMessageSummary(msg.parentId)
      if (parentSummary) {
        userPrompt = `【引用的历史消息】\n${parentSummary}\n\n---\n【当前指令】\n${userPrompt}`
      }
      if (signal.aborted) {
        await card.finish(`${headerLine}\n\n⏹ **任务已中止**`, undefined, 'aborted')
        return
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
      model: session.model ?? undefined,
      timeoutMs: ctx.config.agentTimeoutMs,
      signal,
    })) {
      if (signal.aborted) {
        abortedReason = abortedReason || '任务已被主动中止（/stop）。'
        break
      }
      if (ev.type === 'session') {
        if (ev.sessionId !== latestSessionId) {
          latestSessionId = ev.sessionId
          ctx.store.updateExternalSessionId(sessionKey, ev.sessionId)
          log.info('[Router] 绑定底层会话 ID', { externalSessionId: ev.sessionId })
        }
      } else if (ev.type === 'tool') {
        lastActivityAt = Date.now()
        log.debug('[Router] Agent 工具事件', {
          tool: ev.name,
          status: ev.status,
          detail: ev.detail,
        })
        recordToolEvent(timeline, ev)
        card.update(renderStreamingBody())
      } else if (ev.type === 'delta') {
        lastActivityAt = Date.now()
        accumulated += ev.text
        card.update(renderStreamingBody())
      } else if (ev.type === 'done') {
        finalText = ev.finalText || accumulated.trim() || '（执行完成，无文本输出）'
        finalDuration = ev.durationSeconds
        finalUsage = ev.usage
      } else if (ev.type === 'aborted') {
        abortedReason = ev.reason || '任务已被主动中止（/stop）。'
        break
      } else if (ev.type === 'error') {
        errorMessage = ev.message
      }
    }

    if (!abortedReason && signal.aborted) {
      abortedReason = '任务已被主动中止（/stop）。'
    }

    const gitAfter = session.mode === 'execute' ? await getGitWorkspaceSummary(project.path) : null
    const gitAfterSignature = gitAfter?.statusLines.join('\n') ?? ''
    const changeSummary =
      session.mode === 'execute' && gitAfter && gitAfterSignature !== gitBeforeSignature
        ? formatGitChangeBlock(gitAfter)
        : ''

    if (abortedReason) {
      log.info('[Router] Agent 任务已被主动中止', { steps: timeline.length })
      const partial = accumulated.trim()
      const statusLine = partial ? `${partial}\n\n⏹ **任务已中止**` : '⏹ **任务已中止**'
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
        }),
        'aborted'
      )
      return
    }

    if (errorMessage) {
      log.warn('[Router] Agent 执行中断或失败', { errorMessage, steps: timeline.length })
      const partial = accumulated.trim()
      const statusLine = partial
        ? `${partial}\n\n❌ **执行中断**：${errorMessage}`
        : `❌ **执行失败**：${errorMessage}`
      const timelineSummary = formatEventTimeline(timeline, 12)
      const sections = [headerLine, statusLine, timelineSummary, changeSummary].filter(Boolean)
      const finishStatus = errorMessage.includes('/stop') ? 'aborted' : 'error'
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
        }),
        finishStatus
      )
      return
    }

    if (session.pendingSummary) {
      ctx.store.clearPendingSummary(sessionKey)
    }
    ctx.store.incrementTurn(sessionKey)

    const output = finalText || accumulated.trim() || '（执行完成，无文本输出）'
    const isBloated =
      (finalUsage?.inputTokens ?? 0) >= BLOAT_INPUT_TOKENS_THRESHOLD ||
      session.turnCount + 1 >= BLOAT_TURN_THRESHOLD
    const bloatHint = isBloated
      ? '💡 *当前上下文较长，如切换话题建议发 /new 或 /compact 节省 Token。*'
      : ''
    const sections = [headerLine, output, partialAttachmentNotice, changeSummary, bloatHint].filter(
      Boolean
    )
    const turnDurationSeconds = (Date.now() - startedAt) / 1000
    log.info('[Router] Agent 任务执行完成', {
      durationSeconds: Number(turnDurationSeconds.toFixed(2)),
      cliDurationSeconds: finalDuration,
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
        durationSeconds: turnDurationSeconds,
        usage: finalUsage,
        traceId: msg.traceId,
      })
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.error('[Router] Agent 任务执行异常', { err })
    await card.finish(`❌ **内部异常**：${message}`, undefined, 'error')
  } finally {
    clearInterval(heartbeatTimer)
  }
}

export async function runCompactTask(
  ctx: RouterContext,
  sessionKey: string,
  msg: IncomingFeishuMessage,
  signal: AbortSignal
): Promise<void> {
  if (signal.aborted) return
  const session = ctx.store.getSession(sessionKey)
  if (!session?.externalSessionId) return

  const project = await resolveProject(ctx, session.projectKey, msg.messageId)
  if (!project || signal.aborted) return

  const log = logger.child({
    traceId: msg.traceId,
    sessionKey,
    projectKey: project.key,
    provider: session.provider,
  })

  const provider = ctx.registry.get(session.provider)
  const card = ctx.feishu.createStreamingCard({
    chatId: msg.chatId,
    replyToMessageId: msg.messageId,
    title: `${session.provider} · 压缩上下文`,
    traceId: msg.traceId,
  })
  await card.start('🗜️ 正在生成当前会话的压缩摘要…')
  log.info('[Router] 开始压缩会话上下文', { externalSessionId: session.externalSessionId })

  let accumulated = ''
  let finalSummary = ''
  let errorMessage = ''
  let abortedReason = ''

  try {
    if (signal.aborted) {
      log.info('[Router] 压缩上下文在启动前已中止')
      await card.finish('⏹ **压缩已中止**', undefined, 'aborted')
      return
    }
    for await (const ev of provider.run({
      prompt: COMPACT_PROMPT,
      cwd: project.path,
      sessionId: session.externalSessionId,
      mode: 'plan',
      effort: 'low',
      timeoutMs: ctx.config.agentTimeoutMs,
      signal,
    })) {
      if (signal.aborted) {
        abortedReason = abortedReason || '任务已被主动中止（/stop）。'
        break
      }
      if (ev.type === 'delta') {
        accumulated += ev.text
        card.update(accumulated)
      } else if (ev.type === 'done') {
        finalSummary = ev.finalText || accumulated.trim()
      } else if (ev.type === 'aborted') {
        abortedReason = ev.reason || '任务已被主动中止（/stop）。'
        break
      } else if (ev.type === 'error') {
        errorMessage = ev.message
      }
    }

    if (abortedReason || signal.aborted) {
      log.info('[Router] 压缩上下文已被主动中止')
      await card.finish('⏹ **压缩已中止**', undefined, 'aborted')
      return
    }

    if (errorMessage || !finalSummary) {
      log.warn('[Router] 压缩上下文失败', { errorMessage: errorMessage || '模型未返回摘要内容' })
      await card.finish(
        `❌ 压缩摘要生成失败：${errorMessage || '模型未返回摘要内容'}`,
        undefined,
        errorMessage.includes('/stop') ? 'aborted' : 'error'
      )
      return
    }

    ctx.store.resetSession(sessionKey, finalSummary)
    log.info('[Router] 压缩上下文完成', { summaryLength: finalSummary.length })
    await card.finish(
      `✅ **已完成上下文压缩，并重置为新会话**（下一条消息将自动携带以下摘要）：\n\n${finalSummary}`,
      `引擎: ${session.provider} | 项目: ${session.projectKey} | 新会话待命`,
      'success'
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.error('[Router] 压缩上下文发生异常', { err })
    await card.finish(`❌ 压缩过程中发生异常：${message}`, undefined, 'error')
  }
}
