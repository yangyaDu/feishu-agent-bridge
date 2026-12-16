import type { AgentRegistry } from '../agent/registry'
import type { AppConfig } from '../config'
import type { FeishuAttachment, FeishuBridgeClient, IncomingFeishuMessage } from '../feishu/client'
import type { StreamingCardSession } from '../feishu/streaming-card'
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
  createStreamingCard(options: {
    chatId: string
    replyToMessageId?: string
    title: string
    traceId?: string
  }): Pick<StreamingCardSession, 'start' | 'update' | 'finish'>
}

export type MessageRouterDeps = {
  config: AppConfig
  store: SessionStore
  registry: AgentRegistry
  feishu: BridgeFeishuAdapter | FeishuBridgeClient
}

export type RouterContext = {
  config: AppConfig
  store: SessionStore
  registry: AgentRegistry
  feishu: BridgeFeishuAdapter
  activeControllers: Map<string, AbortController>
  queuedTasksCount: Map<string, number>
  enqueueCompact: (sessionKey: string, msg: IncomingFeishuMessage) => void
}

export class MessageRouter {
  private readonly ctx: RouterContext
  private readonly sessionQueues = new Map<string, Promise<void>>()

  constructor(deps: MessageRouterDeps) {
    this.ctx = {
      config: deps.config,
      store: deps.store,
      registry: deps.registry,
      feishu: deps.feishu,
      activeControllers: new Map(),
      queuedTasksCount: new Map(),
      enqueueCompact: (key, message) =>
        this.enqueueTask(key, message, () => runCompactTask(this.ctx, key, message)),
    }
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

    const sessionKey = buildSessionKey(msg)
    const session = this.ctx.store.getOrCreateSession(sessionKey, {
      provider: this.ctx.config.defaultProvider,
      projectKey: this.ctx.config.projectsConfig.defaultProjectKey,
      mode: this.ctx.config.defaultMode,
    })

    const text = msg.text.trim()
    if (!text && !msg.attachments?.length) return

    if (text.startsWith('/')) {
      await handleRouterCommand(this.ctx, msg, session, text)
      return
    }

    this.enqueueTask(sessionKey, msg, () => runPromptTask(this.ctx, sessionKey, msg))
  }

  private enqueueTask(
    sessionKey: string,
    msg: IncomingFeishuMessage,
    task: () => Promise<void>
  ): void {
    const prev = this.sessionQueues.get(sessionKey) ?? Promise.resolve()
    this.ctx.queuedTasksCount.set(sessionKey, (this.ctx.queuedTasksCount.get(sessionKey) ?? 0) + 1)

    const next = prev
      .catch(() => {})
      .then(async () => {
        const remaining = (this.ctx.queuedTasksCount.get(sessionKey) ?? 1) - 1
        if (remaining <= 0) {
          this.ctx.queuedTasksCount.delete(sessionKey)
        } else {
          this.ctx.queuedTasksCount.set(sessionKey, remaining)
        }
        try {
          await task()
        } catch (err) {
          const errText = err instanceof Error ? err.message : String(err)
          logger.error('[Router] 队列任务发生未捕获异常', {
            traceId: msg.traceId,
            sessionKey,
            messageId: msg.messageId,
            err,
          })
          await this.ctx.feishu
            .replyText(msg.messageId, `❌ 处理消息时发生异常：${errText}\n[Trace: ${msg.traceId}]`)
            .catch((replyErr) => {
              logger.error('[Router] 异常兜底回复失败', {
                traceId: msg.traceId,
                messageId: msg.messageId,
                err: replyErr,
              })
            })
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
    for (const controller of this.ctx.activeControllers.values()) {
      controller.abort()
    }
    this.ctx.activeControllers.clear()
  }
}
