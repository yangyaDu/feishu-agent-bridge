import type { AgentRegistry } from '../agent/registry'
import type { AppConfig } from '../config'
import type { FeishuBridgeClient, IncomingFeishuMessage } from '../feishu/client'
import type { StreamingCardSession } from '../feishu/streaming-card'
import type { SessionStore } from '../session/store'
import { handleRouterCommand } from './commands'
import { buildSessionKey } from './formatters'
import { runCompactTask, runPromptTask } from './runner'

export { buildSessionKey }

export interface BridgeFeishuAdapter {
  replyText(messageId: string, text: string): Promise<void>
  createStreamingCard(options: {
    chatId: string
    replyToMessageId?: string
    title: string
    traceId?: string
  }): Pick<StreamingCardSession, 'start' | 'update' | 'finish'>
}

export interface MessageRouterDeps {
  config: AppConfig
  store: SessionStore
  registry: AgentRegistry
  feishu: BridgeFeishuAdapter | FeishuBridgeClient
}

export class MessageRouter {
  private readonly config: AppConfig
  private readonly store: SessionStore
  private readonly registry: AgentRegistry
  private readonly feishu: BridgeFeishuAdapter

  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly activeControllers = new Map<string, AbortController>()
  private readonly queuedTasksCount = new Map<string, number>()

  constructor(deps: MessageRouterDeps) {
    this.config = deps.config
    this.store = deps.store
    this.registry = deps.registry
    this.feishu = deps.feishu
  }

  async handleMessage(msg: IncomingFeishuMessage): Promise<void> {
    if (!this.store.markEventProcessed(msg.eventId)) {
      return
    }

    if (
      this.config.allowedOpenIds.size === 0 ||
      !this.config.allowedOpenIds.has(msg.senderOpenId)
    ) {
      const openIdHint = msg.senderOpenId || '（未获取到 open_id）'
      await this.feishu.replyText(
        msg.messageId,
        `无权操作本地 Agent。\n你的 open_id 为：${openIdHint}\n请将该 open_id 填入桥接服务 .env 的 ALLOWED_OPEN_IDS 后重启服务。`
      )
      return
    }

    if (Date.now() - msg.createTimeMs > this.config.messageMaxAgeMs) {
      await this.feishu.replyText(msg.messageId, '指令已过期，未执行。')
      return
    }

    const sessionKey = buildSessionKey(msg)
    const session = this.store.getOrCreateSession(sessionKey, {
      provider: this.config.defaultProvider,
      projectKey: this.config.projectsConfig.defaultProjectKey,
      mode: this.config.defaultMode,
    })

    const text = msg.text.trim()
    if (!text) return

    if (text.startsWith('/')) {
      const handled = await handleRouterCommand(
        {
          config: this.config,
          store: this.store,
          registry: this.registry,
          feishu: this.feishu,
          activeControllers: this.activeControllers,
          queuedTasksCount: this.queuedTasksCount,
          enqueueCompact: (key, message) =>
            this.enqueueTask(key, () => this.runCompact(key, message)),
        },
        msg,
        session,
        text
      )
      if (handled) return
    }

    this.enqueueTask(sessionKey, () => this.runPrompt(sessionKey, msg))
  }

  private enqueueTask(sessionKey: string, task: () => Promise<void>): void {
    const prev = this.sessionQueues.get(sessionKey) ?? Promise.resolve()
    this.queuedTasksCount.set(sessionKey, (this.queuedTasksCount.get(sessionKey) ?? 0) + 1)

    const next = prev
      .catch(() => {})
      .then(async () => {
        const remaining = (this.queuedTasksCount.get(sessionKey) ?? 1) - 1
        if (remaining <= 0) {
          this.queuedTasksCount.delete(sessionKey)
        } else {
          this.queuedTasksCount.set(sessionKey, remaining)
        }
        await task()
      })

    this.sessionQueues.set(sessionKey, next)
    void next.finally(() => {
      if (this.sessionQueues.get(sessionKey) === next) {
        this.sessionQueues.delete(sessionKey)
      }
    })
  }

  private runPrompt(sessionKey: string, msg: IncomingFeishuMessage): Promise<void> {
    return runPromptTask(
      {
        config: this.config,
        store: this.store,
        registry: this.registry,
        feishu: this.feishu,
        activeControllers: this.activeControllers,
      },
      sessionKey,
      msg
    )
  }

  private runCompact(sessionKey: string, msg: IncomingFeishuMessage): Promise<void> {
    return runCompactTask(
      {
        config: this.config,
        store: this.store,
        registry: this.registry,
        feishu: this.feishu,
        activeControllers: this.activeControllers,
      },
      sessionKey,
      msg
    )
  }

  abortAll(): void {
    for (const controller of this.activeControllers.values()) {
      controller.abort()
    }
    this.activeControllers.clear()
  }
}
