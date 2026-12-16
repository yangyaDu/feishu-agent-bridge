import type { AgentRegistry } from '../agent/registry'
import type { AppConfig } from '../config'
import type { FeishuAttachment, FeishuBridgeClient, IncomingFeishuMessage } from '../feishu/client'
import type { CardFinishStatus, StreamingCardSession } from '../feishu/streaming-card'
import type { SessionStore } from '../session/store'
import { logger } from '../utils/logger'
import { handleRouterCommand } from './commands'
import { buildSessionKey } from './formatters'
import { runCompactTask, runPromptTask } from './runner'

export { buildSessionKey }

export type BridgeFeishuAdapter = {
  replyText(messageId: string, text: string): Promise<void>
  downloadAttachment?(
    messageId: string,
    attachment: FeishuAttachment,
    targetDir: string
  ): Promise<string>
  getMessageSummary?(messageId: string): Promise<string | null>
  createStreamingCard(options: {
    chatId: string
    replyToMessageId?: string
    title: string
    traceId?: string
  }): {
    start: StreamingCardSession['start']
    update: StreamingCardSession['update']
    finish: (finalText: string, footerNote?: string, status?: CardFinishStatus) => Promise<void>
  }
}

export type DebounceOptions = {
  text?: number
  attachment?: number
  maxWait?: number
}

export type MessageRouterDeps = {
  config: AppConfig
  store: SessionStore
  registry: AgentRegistry
  feishu: BridgeFeishuAdapter | FeishuBridgeClient
  debounceMs?: DebounceOptions
}

type QueuedTaskItem = {
  kind: 'prompt' | 'compact'
  msg: IncomingFeishuMessage
  mergedCount: number
  task: (item: QueuedTaskItem) => Promise<void>
  controller: AbortController
  state: 'queued' | 'running'
  cancelled: boolean
}

type DebounceBucket = {
  msg: IncomingFeishuMessage
  firstAt: number
  mergedCount: number
  timer: ReturnType<typeof setTimeout>
}

export type RouterContext = {
  config: AppConfig
  store: SessionStore
  registry: AgentRegistry
  feishu: BridgeFeishuAdapter
  isSessionRunning: (sessionKey: string) => boolean
  getQueuedCount: (sessionKey: string) => number
  cancelSession: (
    sessionKey: string,
    chatId: string,
    chatType: string
  ) => { stoppedRunning: number; droppedQueued: number }
  enqueueCompact: (sessionKey: string, msg: IncomingFeishuMessage) => void
}

const SHORTCUT_COMMAND_MAP: Record<string, string> = {
  停止: '/stop',
  停: '/stop',
  停下: '/stop',
  取消: '/stop',
  算了: '/stop',
  别答了: '/stop',
  stop: '/stop',
  cancel: '/stop',
  状态: '/status',
  status: '/status',
  帮助: '/help',
  help: '/help',
  命令: '/help',
  指令: '/help',
  改动: '/diff',
  diff: '/diff',
  项目: '/projects',
  新会话: '/new',
}

function matchShortcutCommand(text: string): string | null {
  return SHORTCUT_COMMAND_MAP[text.trim().toLowerCase()] ?? null
}

function tagAttachmentsSource(msg: IncomingFeishuMessage): FeishuAttachment[] | undefined {
  if (!msg.attachments?.length) return undefined
  return msg.attachments.map((att) => ({
    ...att,
    sourceMessageId: att.sourceMessageId ?? msg.messageId,
  }))
}

function mergeIncomingMessages(
  base: IncomingFeishuMessage,
  incoming: IncomingFeishuMessage
): IncomingFeishuMessage {
  const mergedText = [base.text.trim(), incoming.text.trim()].filter(Boolean).join('\n')
  const mergedAttachments = [
    ...(tagAttachmentsSource(base) ?? []),
    ...(tagAttachmentsSource(incoming) ?? []),
  ]
  return {
    ...incoming,
    parentId: incoming.parentId ?? base.parentId,
    text: mergedText,
    attachments: mergedAttachments.length > 0 ? mergedAttachments : undefined,
  }
}

export class MessageRouter {
  private readonly ctx: RouterContext
  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly pendingQueues = new Map<string, QueuedTaskItem[]>()
  private readonly sessionTasks = new Map<string, Set<QueuedTaskItem>>()
  private readonly debounceBuckets = new Map<string, DebounceBucket>()
  private readonly debounce: { text: number; attachment: number; maxWait: number }

  constructor(deps: MessageRouterDeps) {
    this.debounce = {
      text: deps.debounceMs?.text ?? 1_500,
      attachment: deps.debounceMs?.attachment ?? 2_500,
      maxWait: deps.debounceMs?.maxWait ?? 5_000,
    }

    this.ctx = {
      config: deps.config,
      store: deps.store,
      registry: deps.registry,
      feishu: deps.feishu,
      isSessionRunning: (sessionKey) => {
        const tasks = this.sessionTasks.get(sessionKey)
        if (!tasks) return false
        for (const t of tasks) {
          if (t.state === 'running' && !t.cancelled) return true
        }
        return false
      },
      getQueuedCount: (sessionKey) =>
        (this.pendingQueues.get(sessionKey)?.filter((t) => !t.cancelled).length ?? 0) +
        (this.debounceBuckets.has(sessionKey) ? 1 : 0),
      cancelSession: (sessionKey, chatId, chatType) =>
        this.cancelMatchingSessions(sessionKey, chatId, chatType),
      enqueueCompact: (key, message) =>
        this.enqueueTask(key, 'compact', message, (item) =>
          runCompactTask(this.ctx, key, message, item.controller.signal)
        ),
    }
  }

  private clearDebounce(sessionKey: string): number {
    const bucket = this.debounceBuckets.get(sessionKey)
    if (!bucket) return 0
    clearTimeout(bucket.timer)
    this.debounceBuckets.delete(sessionKey)
    return 1
  }

  private flushDebounce(sessionKey: string): void {
    const bucket = this.debounceBuckets.get(sessionKey)
    if (!bucket) return
    clearTimeout(bucket.timer)
    this.debounceBuckets.delete(sessionKey)
    this.enqueueTask(sessionKey, 'prompt', bucket.msg, (item) =>
      runPromptTask(this.ctx, sessionKey, item.msg, item.controller.signal)
    )
  }

  private cancelSessionKey(sessionKey: string): { stoppedRunning: number; droppedQueued: number } {
    let stoppedRunning = 0
    let droppedQueued = this.clearDebounce(sessionKey)

    const queue = this.pendingQueues.get(sessionKey)
    if (queue && queue.length > 0) {
      for (const item of queue) {
        if (!item.cancelled) {
          item.cancelled = true
          item.controller.abort()
          droppedQueued += 1
        }
      }
      this.pendingQueues.delete(sessionKey)
    }

    const tasks = this.sessionTasks.get(sessionKey)
    if (tasks) {
      for (const task of tasks) {
        if (task.cancelled) continue
        task.cancelled = true
        task.controller.abort()
        if (task.state === 'running') {
          stoppedRunning += 1
        } else {
          droppedQueued += 1
        }
      }
    }

    return { stoppedRunning, droppedQueued }
  }

  private cancelMatchingSessions(
    sessionKey: string,
    chatId: string,
    chatType: string
  ): { stoppedRunning: number; droppedQueued: number } {
    const direct = this.cancelSessionKey(sessionKey)
    if (direct.stoppedRunning > 0 || direct.droppedQueued > 0 || chatType === 'p2p') {
      return direct
    }

    // 群聊直接发 /stop（未回复原话题）时，兜底中止同群所有活跃/排队话题
    const prefix = `thread:${chatId}:`
    const targetKeys = new Set<string>()
    for (const key of this.sessionTasks.keys()) {
      if (key.startsWith(prefix)) targetKeys.add(key)
    }
    for (const key of this.pendingQueues.keys()) {
      if (key.startsWith(prefix)) targetKeys.add(key)
    }
    for (const key of this.debounceBuckets.keys()) {
      if (key.startsWith(prefix)) targetKeys.add(key)
    }

    let stoppedRunning = 0
    let droppedQueued = 0
    for (const key of targetKeys) {
      const res = this.cancelSessionKey(key)
      stoppedRunning += res.stoppedRunning
      droppedQueued += res.droppedQueued
    }
    return { stoppedRunning, droppedQueued }
  }

  async handleMessage(msg: IncomingFeishuMessage): Promise<void> {
    if (!this.ctx.store.markEventProcessed(msg.eventId)) {
      return
    }

    if (
      this.ctx.config.allowedOpenIds.size === 0 ||
      !this.ctx.config.allowedOpenIds.has(msg.senderOpenId)
    ) {
      const openIdHint = msg.senderOpenId || '（未获取到 open_id）'
      await this.ctx.feishu.replyText(
        msg.messageId,
        `无权操作本地 Agent。\n你的 open_id 为：${openIdHint}\n请将该 open_id 填入桥接服务 .env 的 ALLOWED_OPEN_IDS 后重启服务。\n[Trace: ${msg.traceId}]`
      )
      return
    }

    if (Date.now() - msg.createTimeMs > this.ctx.config.messageMaxAgeMs) {
      await this.ctx.feishu.replyText(
        msg.messageId,
        `指令已过期，未执行。\n[Trace: ${msg.traceId}]`
      )
      return
    }

    if (msg.unsupportedType) {
      const supported = ['text', 'post', 'image', 'file'].includes(msg.unsupportedType)
      const hint = supported
        ? `收到消息但未能解析出有效文本或附件（消息类型：${msg.unsupportedType}），请改用普通文本重试。\n[Trace: ${msg.traceId}]`
        : `暂仅支持文本、富文本、图片或文件消息（当前收到类型：${msg.unsupportedType}）。\n[Trace: ${msg.traceId}]`
      await this.ctx.feishu.replyText(msg.messageId, hint)
      return
    }

    const sessionKey = buildSessionKey(msg)
    const session = this.ctx.store.getOrCreateSession(sessionKey, {
      provider: this.ctx.config.defaultProvider,
      projectKey: this.ctx.config.projectsConfig.defaultProjectKey,
      mode: this.ctx.config.defaultMode,
    })

    const text = msg.text.trim()
    if (!text && !msg.attachments?.length) return

    const commandText = text.startsWith('/')
      ? text
      : !msg.attachments?.length
        ? matchShortcutCommand(text)
        : null

    if (commandText) {
      await handleRouterCommand(this.ctx, msg, session, commandText)
      return
    }

    const isSessionActive =
      (this.sessionTasks.get(sessionKey)?.size ?? 0) > 0 ||
      this.sessionQueues.has(sessionKey) ||
      (this.pendingQueues.get(sessionKey)?.length ?? 0) > 0

    // 会话忙碌中，直接进入排队或合并进队尾，不走空闲防抖
    if (isSessionActive) {
      this.enqueueTask(sessionKey, 'prompt', msg, (item) =>
        runPromptTask(this.ctx, sessionKey, item.msg, item.controller.signal)
      )
      return
    }

    const waitMs = !text && msg.attachments?.length ? this.debounce.attachment : this.debounce.text
    const existingBucket = this.debounceBuckets.get(sessionKey)

    if (waitMs <= 0 && !existingBucket) {
      this.enqueueTask(sessionKey, 'prompt', msg, (item) =>
        runPromptTask(this.ctx, sessionKey, item.msg, item.controller.signal)
      )
      return
    }

    const now = Date.now()
    if (existingBucket) {
      clearTimeout(existingBucket.timer)
      const mergedMsg = mergeIncomingMessages(existingBucket.msg, msg)
      const mergedCount = existingBucket.mergedCount + 1
      const remainingMax = Math.max(0, this.debounce.maxWait - (now - existingBucket.firstAt))
      const delay = Math.min(waitMs, remainingMax)
      const timer = setTimeout(() => this.flushDebounce(sessionKey), delay)
      this.debounceBuckets.set(sessionKey, {
        msg: mergedMsg,
        firstAt: existingBucket.firstAt,
        mergedCount,
        timer,
      })
      return
    }

    const timer = setTimeout(() => this.flushDebounce(sessionKey), waitMs)
    this.debounceBuckets.set(sessionKey, {
      msg,
      firstAt: now,
      mergedCount: 1,
      timer,
    })
  }

  private enqueueTask(
    sessionKey: string,
    kind: 'prompt' | 'compact',
    msg: IncomingFeishuMessage,
    task: (item: QueuedTaskItem) => Promise<void>
  ): void {
    const queue = this.pendingQueues.get(sessionKey) ?? []

    // 排队期间多条普通消息自动合并进队尾，避免重复拉起 agy 烧 Token
    if (kind === 'prompt' && queue.length > 0) {
      const tail = queue[queue.length - 1]!
      if (tail.kind === 'prompt' && !tail.cancelled) {
        tail.msg = mergeIncomingMessages(tail.msg, msg)
        tail.mergedCount += 1
        this.ctx.feishu
          .replyText(
            msg.messageId,
            `⏳ 已合并到当前排队任务（共 ${tail.mergedCount} 条合并待执行）；发送「停止」或 /stop 可中止并清空队列。`
          )
          .catch((err) => {
            logger.warn('[Router] 发送排队合并提示失败', {
              traceId: msg.traceId,
              sessionKey,
              messageId: msg.messageId,
              err,
            })
          })
        return
      }
    }

    const activeTasks = this.sessionTasks.get(sessionKey)
    let aheadCount = 0
    if (activeTasks) {
      for (const t of activeTasks) {
        if (!t.cancelled) aheadCount += 1
      }
    } else if (this.sessionQueues.has(sessionKey)) {
      aheadCount = queue.length + 1
    }

    const item: QueuedTaskItem = {
      kind,
      msg,
      mergedCount: 1,
      task,
      controller: new AbortController(),
      state: 'queued',
      cancelled: false,
    }
    queue.push(item)
    this.pendingQueues.set(sessionKey, queue)
    let taskSet = this.sessionTasks.get(sessionKey)
    if (!taskSet) {
      taskSet = new Set()
      this.sessionTasks.set(sessionKey, taskSet)
    }
    taskSet.add(item)

    if (aheadCount > 0) {
      this.ctx.feishu
        .replyText(
          msg.messageId,
          `⏳ 已收到，前面还有 ${aheadCount} 条任务，已加入排队；发送「停止」或 /stop 可中止并清空队列。`
        )
        .catch((err) => {
          logger.warn('[Router] 发送排队提示失败', {
            traceId: msg.traceId,
            sessionKey,
            messageId: msg.messageId,
            err,
          })
        })
    }

    const prev = this.sessionQueues.get(sessionKey) ?? Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(async () => {
        const currentQueue = this.pendingQueues.get(sessionKey)
        if (currentQueue) {
          const idx = currentQueue.indexOf(item)
          if (idx !== -1) {
            currentQueue.splice(idx, 1)
          }
          if (currentQueue.length === 0) {
            this.pendingQueues.delete(sessionKey)
          }
        }

        if (item.cancelled || item.controller.signal.aborted) return
        item.state = 'running'

        try {
          await item.task(item)
        } catch (err) {
          const errText = err instanceof Error ? err.message : String(err)
          logger.error('[Router] 队列任务发生未捕获异常', {
            traceId: item.msg.traceId,
            sessionKey,
            messageId: item.msg.messageId,
            err,
          })
          await this.ctx.feishu
            .replyText(
              item.msg.messageId,
              `❌ 处理消息时发生异常：${errText}\n[Trace: ${item.msg.traceId}]`
            )
            .catch((replyErr) => {
              logger.error('[Router] 异常兜底回复失败', {
                traceId: item.msg.traceId,
                messageId: item.msg.messageId,
                err: replyErr,
              })
            })
        } finally {
          const set = this.sessionTasks.get(sessionKey)
          if (set) {
            set.delete(item)
            if (set.size === 0) {
              this.sessionTasks.delete(sessionKey)
            }
          }
        }
      })

    this.sessionQueues.set(sessionKey, next)
    void next.finally(() => {
      if (this.sessionQueues.get(sessionKey) === next) {
        this.sessionQueues.delete(sessionKey)
      }
    })
  }

  abortAll(): void {
    const keys = new Set<string>([
      ...this.debounceBuckets.keys(),
      ...this.pendingQueues.keys(),
      ...this.sessionTasks.keys(),
    ])
    for (const sessionKey of keys) {
      this.cancelSessionKey(sessionKey)
    }
  }
}
