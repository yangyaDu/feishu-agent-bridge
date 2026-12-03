import type * as lark from '@larksuiteoapi/node-sdk'
import { logger, type Logger } from '../utils/logger'

const CONTENT_ELEMENT_ID = 'content_md'
const MAX_CARD_TEXT_BYTES = 22_000
const STREAM_THROTTLE_MS = 300
const PATCH_THROTTLE_MS = 1_100

/**
 * 按 UTF-8 字节上限安全截断文本，避免触发飞书卡片 30KB 体积上限。
 */
export function truncateByBytes(
  text: string,
  maxBytes: number
): { head: string; overflow: string } {
  const encoder = new TextEncoder()
  if (encoder.encode(text).length <= maxBytes) {
    return { head: text, overflow: '' }
  }

  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (encoder.encode(text.slice(0, mid)).length <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }

  return {
    head: text.slice(0, low),
    overflow: text.slice(low),
  }
}

function buildCardJson(
  title: string,
  content: string,
  streaming: boolean
): Record<string, unknown> {
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      streaming_mode: streaming,
      summary: {
        content: title,
      },
    },
    header: {
      title: {
        tag: 'plain_text',
        content: title,
      },
      template: streaming ? 'blue' : 'wathet',
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          element_id: CONTENT_ELEMENT_ID,
          content,
        },
      ],
    },
  }
}

export interface StreamingCardOptions {
  client: lark.Client
  chatId: string
  replyToMessageId?: string
  title: string
  traceId?: string
}

/**
 * 飞书流式卡片会话：
 * - 优先使用 CardKit JSON 2.0 streaming_mode 实现原生打字机效果；
 * - 若未开通 cardkit:card:write 权限，自动降级为普通卡片 PATCH 更新。
 */
export class StreamingCardSession {
  private readonly client: lark.Client
  private readonly chatId: string
  private readonly replyToMessageId?: string
  private readonly title: string
  private readonly log: Logger

  private cardId: string | null = null
  private messageId: string | null = null
  private mode: 'cardkit' | 'patch' = 'cardkit'
  private sequence = 0
  private pendingText: string | null = null
  private lastFlushedText = ''
  private lastFlushAt = 0
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private flushChain: Promise<void> = Promise.resolve()
  private closed = false

  constructor(options: StreamingCardOptions) {
    this.client = options.client
    this.chatId = options.chatId
    this.replyToMessageId = options.replyToMessageId
    this.title = options.title
    this.log = logger.child({ traceId: options.traceId, chatId: options.chatId })
  }

  async start(initialContent: string): Promise<void> {
    this.lastFlushedText = initialContent
    try {
      const cardData = buildCardJson(this.title, initialContent, true)
      const created = await this.client.cardkit.v1.card.create({
        data: {
          type: 'card_json',
          data: JSON.stringify(cardData),
        },
      })

      const cardId = created.data?.card_id
      if (!cardId) {
        throw new Error(
          `cardkit.card.create 未返回 card_id (code=${created.code}, msg=${created.msg})`
        )
      }

      this.cardId = cardId
      this.mode = 'cardkit'
      await this.sendCardReference(cardId)
      this.log.debug('[Feishu] CardKit 流式卡片已创建', { cardId })
    } catch (err) {
      this.log.warn(
        '[Feishu] CardKit 流式卡片创建失败，将自动降级为普通卡片 PATCH（请检查是否开通 cardkit:card:write 权限）',
        { err }
      )
      this.mode = 'patch'
      await this.sendLegacyCard(initialContent)
    }
  }

  private async sendCardReference(cardId: string): Promise<void> {
    await this.sendInteractiveCard(JSON.stringify({ type: 'card', data: { card_id: cardId } }))
  }

  private async sendLegacyCard(initialContent: string): Promise<void> {
    await this.sendInteractiveCard(JSON.stringify(buildCardJson(this.title, initialContent, false)))
  }

  private async sendInteractiveCard(content: string): Promise<void> {
    if (this.replyToMessageId) {
      const resp = await this.client.im.v1.message.reply({
        path: { message_id: this.replyToMessageId },
        data: { msg_type: 'interactive', content },
      })
      this.messageId = resp.data?.message_id ?? null
      return
    }

    const resp = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: this.chatId, msg_type: 'interactive', content },
    })
    this.messageId = resp.data?.message_id ?? null
  }

  /**
   * 提交最新的完整文本，内部按节流间隔合并刷新。
   */
  update(fullText: string): void {
    if (this.closed) return
    const { head, overflow } = truncateByBytes(fullText, MAX_CARD_TEXT_BYTES)
    const displayText = overflow
      ? `${head}\n\n---\n*（输出较长，完整内容将在结束后分段补发…）*`
      : head

    if (displayText === this.lastFlushedText && this.pendingText === null) return
    this.pendingText = displayText

    const throttleMs = this.mode === 'cardkit' ? STREAM_THROTTLE_MS : PATCH_THROTTLE_MS
    const elapsed = Date.now() - this.lastFlushAt

    if (elapsed >= throttleMs && !this.flushTimer) {
      this.enqueueFlush()
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(
        () => {
          this.flushTimer = null
          this.enqueueFlush()
        },
        Math.max(50, throttleMs - elapsed)
      )
    }
  }

  private enqueueFlush(): void {
    const text = this.pendingText
    if (text === null || text === this.lastFlushedText) return
    this.pendingText = null
    this.lastFlushedText = text
    this.lastFlushAt = Date.now()

    this.flushChain = this.flushChain
      .then(() => this.pushContent(text))
      .catch((err) => {
        this.log.warn('[Feishu] 流式刷新卡片失败', { err, mode: this.mode, cardId: this.cardId })
      })
  }

  private async pushContent(content: string): Promise<void> {
    if (this.mode === 'cardkit' && this.cardId) {
      this.sequence += 1
      await this.client.cardkit.v1.cardElement.content({
        path: {
          card_id: this.cardId,
          element_id: CONTENT_ELEMENT_ID,
        },
        data: {
          content,
          sequence: this.sequence,
          uuid: crypto.randomUUID(),
        },
      })
      return
    }

    if (this.messageId) {
      await this.client.im.v1.message.patch({
        path: { message_id: this.messageId },
        data: {
          content: JSON.stringify(buildCardJson(this.title, content, false)),
        },
      })
    }
  }

  /**
   * 结束流式输出：刷新最终文本、关闭 streaming_mode，并把超出 30KB 预算的剩余内容分段补发。
   */
  async finish(finalText: string, footerNote?: string): Promise<void> {
    if (this.closed) return
    this.closed = true

    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.pendingText = null

    const body = footerNote ? `${finalText}\n\n---\n${footerNote}` : finalText
    const { head, overflow } = truncateByBytes(body, MAX_CARD_TEXT_BYTES)
    const primaryContent = overflow ? `${head}\n\n---\n*（剩余内容已续发在下方消息中）*` : head

    try {
      await this.flushChain
      await this.pushContent(primaryContent)
    } catch (err) {
      this.log.warn('[Feishu] 写入最终卡片内容失败', { err, mode: this.mode, cardId: this.cardId })
    } finally {
      if (this.mode === 'cardkit' && this.cardId) {
        try {
          this.sequence += 1
          await this.client.cardkit.v1.card.settings({
            path: { card_id: this.cardId },
            data: {
              settings: JSON.stringify({
                config: {
                  streaming_mode: false,
                },
              }),
              sequence: this.sequence,
              uuid: crypto.randomUUID(),
            },
          })
        } catch (err) {
          this.log.warn('[Feishu] 关闭流式模式失败', { err, cardId: this.cardId })
        }
      }
    }

    if (overflow) {
      await this.sendOverflowChunks(overflow)
    }
  }

  private async sendOverflowChunks(overflow: string): Promise<void> {
    let remaining = overflow.trim()
    while (remaining.length > 0) {
      const { head, overflow: next } = truncateByBytes(remaining, MAX_CARD_TEXT_BYTES)
      await this.client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: this.chatId,
          msg_type: 'text',
          content: JSON.stringify({ text: head }),
        },
      })
      remaining = next.trim()
    }
  }
}
