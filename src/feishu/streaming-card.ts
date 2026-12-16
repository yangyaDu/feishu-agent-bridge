import type * as lark from '@larksuiteoapi/node-sdk'
import { type Logger, logger } from '../utils/logger'

const CONTENT_ELEMENT_ID = 'content_md'
const MAX_CARD_TEXT_BYTES = 22_000
const STREAM_THROTTLE_MS = 100
const PATCH_THROTTLE_MS = 700
const MIN_TIMER_DELAY_MS = 20

export type CardFinishStatus = 'success' | 'error' | 'aborted'

const STATUS_TEMPLATE_MAP: Record<CardFinishStatus, string> = {
  success: 'green',
  error: 'red',
  aborted: 'orange',
}

// 仅记住明确的无权限错误，避免每次对话都重复发起注定失败的 cardkit.card.create 请求
const cardkitDisabledClients = new WeakSet<object>()

function isCardkitPermissionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('99991672') || msg.toLowerCase().includes('permission')
}

function balanceCodeFence(head: string, overflow: string): { head: string; overflow: string } {
  if (!overflow) return { head, overflow }
  const fenceMatches = Array.from(head.matchAll(/^```([^\n`]*)/gm))
  if (fenceMatches.length % 2 === 1) {
    const lastFence = fenceMatches[fenceMatches.length - 1]
    const lang = lastFence?.[1]?.trim() ?? ''
    const reopen = lang ? `\`\`\`${lang}\n` : '```\n'
    return {
      head: `${head.trimEnd()}\n\`\`\``,
      overflow: `${reopen}${overflow.replace(/^\n+/, '')}`,
    }
  }
  return { head, overflow }
}

/**
 * 按 UTF-8 字节上限安全截断文本：
 * - 避免劈断 UTF-16 代理对（emoji）；
 * - 优先在换行边界断行；
 * - 若截断点位于 Markdown 代码块内部，自动闭合并在续发段重新打开围栏。
 */
export function truncateByBytes(
  text: string,
  maxBytes: number
): { head: string; overflow: string } {
  // 任意 UTF-16 字符转为 UTF-8 最多占用 3 字节/code unit（代理对 2 个 unit 最多 4 字节），可安全跳过全文测长
  if (text.length * 3 <= maxBytes || Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { head: text, overflow: '' }
  }

  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }

  // 避免将 UTF-16 高代理项（emoji 前半段）单独留在末尾
  if (low > 0 && low < text.length) {
    const code = text.charCodeAt(low - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      low -= 1
    }
  }

  // 尽量退到最近的换行符，避免把单行代码或句子从中间劈开
  if (low > 0 && low < text.length) {
    const minSearchIdx = Math.floor(low * 0.6)
    const lastNewline = text.lastIndexOf('\n', low - 1)
    if (lastNewline >= minSearchIdx) {
      low = lastNewline + 1
    }
  }

  return balanceCodeFence(text.slice(0, low), text.slice(low))
}

function assertLarkOk(resp: { code?: number; msg?: string } | undefined, action: string): void {
  if (resp && typeof resp.code === 'number' && resp.code !== 0) {
    throw new Error(`${action} 返回错误 (code=${resp.code}, msg=${resp.msg ?? ''})`)
  }
}

export function buildCardJson(
  title: string,
  content: string,
  streaming: boolean,
  template?: string
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    update_multi: true,
    streaming_mode: streaming,
    summary: {
      content: title,
    },
  }
  if (streaming) {
    config.streaming_config = {
      print_frequency_ms: { default: 30, android: 30, ios: 30, pc: 30 },
      print_step: { default: 4, android: 4, ios: 4, pc: 4 },
      print_strategy: 'fast',
    }
  }
  return {
    schema: '2.0',
    config,
    header: {
      title: {
        tag: 'plain_text',
        content: title,
      },
      template: template ?? (streaming ? 'blue' : 'wathet'),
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

export type StreamingCardOptions = {
  client: lark.Client
  chatId: string
  replyToMessageId?: string
  title: string
  traceId?: string
}

/**
 * 飞书流式卡片会话：
 * - 优先使用 CardKit JSON 2.0 streaming_mode 实现原生打字机效果；
 * - 若未开通 cardkit:card:write 权限，自动降级并记忆为普通卡片 PATCH 更新；
 * - 若普通卡片发送或更新也失败，自动降级为纯文本消息兜底，保证事事有回应。
 */
export class StreamingCardSession {
  private readonly client: lark.Client
  private readonly chatId: string
  private readonly replyToMessageId?: string
  private readonly title: string
  private readonly traceId?: string
  private readonly log: Logger

  private cardId: string | null = null
  private messageId: string | null = null
  private mode: 'cardkit' | 'patch' | 'text' = 'cardkit'
  private sequence = 0
  private pendingText: string | null = null
  private lastFlushedText = ''
  private lastFlushAt = 0
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private activeFlushPromise: Promise<void> | null = null
  private flushing = false
  private closed = false

  constructor(options: StreamingCardOptions) {
    this.client = options.client
    this.chatId = options.chatId
    this.replyToMessageId = options.replyToMessageId
    this.title = options.title
    this.traceId = options.traceId
    this.log = logger.child({ traceId: options.traceId, chatId: options.chatId })
  }

  async start(initialContent: string): Promise<void> {
    this.lastFlushedText = initialContent

    if (!cardkitDisabledClients.has(this.client)) {
      try {
        const cardData = buildCardJson(this.title, initialContent, true)
        const created = await this.client.cardkit.v1.card.create({
          data: {
            type: 'card_json',
            data: JSON.stringify(cardData),
          },
        })
        assertLarkOk(created, 'cardkit.card.create')

        const cardId = created.data?.card_id
        if (!cardId) {
          throw new Error(
            `cardkit.card.create 未返回 card_id (code=${created.code}, msg=${created.msg})`
          )
        }

        this.cardId = cardId
        this.mode = 'cardkit'
        await this.sendInteractiveCard(JSON.stringify({ type: 'card', data: { card_id: cardId } }))
        this.log.info('[Feishu] 流式卡片已启动', { mode: this.mode, cardId })
        return
      } catch (err) {
        if (isCardkitPermissionError(err)) {
          cardkitDisabledClients.add(this.client)
        }
        this.log.warn(
          '[Feishu] CardKit 流式卡片创建失败，将自动降级为普通卡片 PATCH（请检查是否开通 cardkit:card:write 权限）',
          { err }
        )
        this.cardId = null
        this.mode = 'patch'
      }
    } else {
      this.mode = 'patch'
    }

    try {
      await this.sendInteractiveCard(
        JSON.stringify(buildCardJson(this.title, initialContent, false))
      )
      this.log.info('[Feishu] 普通卡片已启动（降级 PATCH 模式）', {
        mode: this.mode,
        messageId: this.messageId ?? undefined,
      })
    } catch (err) {
      this.log.error('[Feishu] 普通卡片发送也失败，降级为纯文本回复兜底', { err })
      this.messageId = null
      this.mode = 'text'
      await this.sendTextChunks(`【${this.title}】\n${initialContent}`)
    }
  }

  private async sendInteractiveCard(content: string): Promise<void> {
    const resp = this.replyToMessageId
      ? await this.client.im.v1.message.reply({
          path: { message_id: this.replyToMessageId },
          data: { msg_type: 'interactive', content },
        })
      : await this.client.im.v1.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { receive_id: this.chatId, msg_type: 'interactive', content },
        })

    assertLarkOk(resp, 'im.message.interactive')
    const messageId = resp.data?.message_id
    if (!messageId) {
      throw new Error(`发送互动卡片未返回 message_id (code=${resp.code}, msg=${resp.msg ?? ''})`)
    }
    this.messageId = messageId
  }

  /**
   * 提交最新的完整文本，内部按节流间隔合并刷新。
   */
  update(fullText: string): void {
    if (this.closed || this.mode === 'text') return
    const { head, overflow } = truncateByBytes(fullText, MAX_CARD_TEXT_BYTES)
    const displayText = overflow
      ? `${head}\n\n---\n*（输出较长，完整内容将在结束后分段补发…）*`
      : head

    if (displayText === this.lastFlushedText && this.pendingText === null) return
    this.pendingText = displayText

    const throttleMs = this.mode === 'cardkit' ? STREAM_THROTTLE_MS : PATCH_THROTTLE_MS
    const elapsed = Date.now() - this.lastFlushAt

    if (elapsed >= throttleMs && !this.flushTimer && !this.flushing) {
      this.enqueueFlush()
    } else if (!this.flushTimer) {
      this.scheduleFlush(Math.max(MIN_TIMER_DELAY_MS, throttleMs - elapsed))
    }
  }

  private scheduleFlush(delayMs: number): void {
    if (this.flushTimer || this.closed) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.enqueueFlush()
    }, delayMs)
  }

  private enqueueFlush(): void {
    if (this.flushing || this.closed) return
    const text = this.pendingText
    if (text === null || text === this.lastFlushedText) {
      this.pendingText = null
      return
    }
    this.pendingText = null
    this.lastFlushedText = text
    this.lastFlushAt = Date.now()
    this.flushing = true

    const throttleMs = this.mode === 'cardkit' ? STREAM_THROTTLE_MS : PATCH_THROTTLE_MS
    const run = (async () => {
      let nextText: string | null = text
      while (nextText !== null && !this.closed) {
        try {
          await this.pushContent(nextText)
        } catch (err) {
          this.log.warn('[Feishu] 流式刷新卡片失败', { err, mode: this.mode, cardId: this.cardId })
        }
        if (this.closed) break
        const pending = this.pendingText
        if (pending === null || pending === this.lastFlushedText) {
          this.pendingText = null
          nextText = null
          break
        }
        const remaining = throttleMs - (Date.now() - this.lastFlushAt)
        if (remaining > MIN_TIMER_DELAY_MS) {
          this.scheduleFlush(remaining)
          nextText = null
          break
        }
        this.pendingText = null
        this.lastFlushedText = pending
        this.lastFlushAt = Date.now()
        nextText = pending
      }
    })().finally(() => {
      this.flushing = false
      if (this.activeFlushPromise === run) {
        this.activeFlushPromise = null
      }
    })

    this.activeFlushPromise = run
  }

  private async pushContent(content: string, template?: string): Promise<void> {
    if (this.mode === 'cardkit' && this.cardId) {
      this.sequence += 1
      const resp = await this.client.cardkit.v1.cardElement.content({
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
      assertLarkOk(resp, 'cardkit.cardElement.content')
      return
    }

    if (this.mode === 'patch' && this.messageId) {
      const resp = await this.client.im.v1.message.patch({
        path: { message_id: this.messageId },
        data: {
          content: JSON.stringify(buildCardJson(this.title, content, false, template)),
        },
      })
      assertLarkOk(resp, 'im.message.patch')
      return
    }

    throw new Error(`卡片会话未处于可更新状态 (mode=${this.mode})`)
  }

  /**
   * 结束流式输出：刷新最终文本、更新状态色并关闭 streaming_mode，把超长部分分段补发。
   * 若卡片更新失败或处于纯文本兜底模式，直接以文本消息送达最终内容。
   */
  async finish(
    finalText: string,
    footerNote?: string,
    status: CardFinishStatus = 'success'
  ): Promise<void> {
    if (this.closed) return
    this.closed = true

    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.pendingText = null

    const traceSuffix =
      this.traceId && !footerNote?.includes(this.traceId) ? `\n[Trace: ${this.traceId}]` : ''
    const body = footerNote ? `${finalText}\n\n---\n${footerNote}` : finalText

    if (this.mode === 'text') {
      await this.sendTextChunks(`【${this.title}】\n${body}${traceSuffix}`)
      return
    }

    const template = STATUS_TEMPLATE_MAP[status]
    const { head, overflow } = truncateByBytes(body, MAX_CARD_TEXT_BYTES)
    const primaryContent = overflow ? `${head}\n\n---\n*（剩余内容已续发在下方消息中）*` : head

    let deliveredViaCard = false
    try {
      await this.activeFlushPromise
      await this.pushContent(primaryContent, template)
      deliveredViaCard = true
    } catch (err) {
      this.log.warn('[Feishu] 写入最终卡片内容失败，将降级为纯文本消息补发', {
        err,
        mode: this.mode,
        cardId: this.cardId,
      })
    } finally {
      if (this.mode === 'cardkit' && this.cardId) {
        try {
          this.sequence += 1
          const resp = await this.client.cardkit.v1.card.settings({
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
          assertLarkOk(resp, 'cardkit.card.settings')
        } catch (err) {
          this.log.warn('[Feishu] 关闭流式模式失败', { err, cardId: this.cardId })
        }

        if (deliveredViaCard && this.client.cardkit.v1.card.update) {
          try {
            this.sequence += 1
            const updateResp = await this.client.cardkit.v1.card.update({
              path: { card_id: this.cardId },
              data: {
                card: {
                  type: 'card_json',
                  data: JSON.stringify(buildCardJson(this.title, primaryContent, false, template)),
                },
                sequence: this.sequence,
                uuid: crypto.randomUUID(),
              },
            })
            assertLarkOk(updateResp, 'cardkit.card.update')
          } catch (err) {
            this.log.warn('[Feishu] 更新卡片结束态颜色失败', { err, cardId: this.cardId })
          }
        }
      }
    }

    if (!deliveredViaCard) {
      await this.sendTextChunks(`【${this.title}】\n${body}${traceSuffix}`)
      return
    }

    if (overflow) {
      await this.sendTextChunks(overflow)
    }
  }

  private async sendTextChunks(text: string): Promise<void> {
    let remaining = text.trim()
    while (remaining.length > 0) {
      const { head, overflow: next } = truncateByBytes(remaining, MAX_CARD_TEXT_BYTES)
      const resp = await this.client.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: this.chatId,
          msg_type: 'text',
          content: JSON.stringify({ text: head }),
        },
      })
      assertLarkOk(resp, 'im.message.create(text)')
      remaining = next.trim()
    }
  }
}
