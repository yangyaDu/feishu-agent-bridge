import * as lark from '@larksuiteoapi/node-sdk'
import { createTraceId, logger } from '../utils/logger'
import { StreamingCardSession } from './streaming-card'

export interface IncomingFeishuMessage {
  traceId: string
  eventId: string
  messageId: string
  chatId: string
  chatType: 'p2p' | 'group' | string
  rootId?: string
  senderOpenId: string
  text: string
  createTimeMs: number
}

export interface FeishuBridgeClientOptions {
  appId: string
  appSecret: string
  onMessage: (message: IncomingFeishuMessage) => void | Promise<void>
}

interface RawMessageEvent {
  event_id?: string
  header?: {
    event_id?: string
  }
  sender?: {
    sender_type?: string
    sender_id?: {
      open_id?: string
    }
  }
  message?: {
    message_id?: string
    root_id?: string
    chat_id?: string
    chat_type?: string
    message_type?: string
    content?: string
    create_time?: string
  }
}

/**
 * 提取飞书文本消息正文，并清理群聊 @机器人 占位符（如 @_user_1）。
 */
export function extractFeishuText(
  messageType: string | undefined,
  rawContent: string | undefined
): string | null {
  if (messageType !== 'text' || !rawContent) return null
  try {
    const parsed = JSON.parse(rawContent) as { text?: string }
    if (typeof parsed.text !== 'string') return null
    return parsed.text.replace(/@_user_\d+/g, '').trim()
  } catch {
    return null
  }
}

export class FeishuBridgeClient {
  readonly api: lark.Client
  private readonly wsClient: lark.WSClient
  private readonly onMessage: (message: IncomingFeishuMessage) => void | Promise<void>

  constructor(options: FeishuBridgeClientOptions) {
    this.api = new lark.Client({
      appId: options.appId,
      appSecret: options.appSecret,
      loggerLevel: lark.LoggerLevel.warn,
    })

    this.wsClient = new lark.WSClient({
      appId: options.appId,
      appSecret: options.appSecret,
      loggerLevel: lark.LoggerLevel.info,
    })

    this.onMessage = options.onMessage
  }

  start(): void {
    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': (raw: unknown) => {
        // 严格保证回调立刻返回（远小于飞书 3 秒超时限制），重逻辑异步派发
        const parsed = this.parseEvent(raw as RawMessageEvent)
        if (!parsed) return

        logger.info('[Feishu] 收到消息事件', {
          traceId: parsed.traceId,
          eventId: parsed.eventId,
          messageId: parsed.messageId,
          chatId: parsed.chatId,
          chatType: parsed.chatType,
          senderOpenId: parsed.senderOpenId,
        })

        queueMicrotask(() => {
          Promise.resolve(this.onMessage(parsed)).catch((err) => {
            logger.error('[Feishu] 处理消息事件时发生未捕获异常', {
              traceId: parsed.traceId,
              eventId: parsed.eventId,
              messageId: parsed.messageId,
              err,
            })
          })
        })
      },
    })

    this.wsClient.start({ eventDispatcher: dispatcher })
    logger.info('[Feishu] WebSocket 长连接已启动，等待接收消息...')
  }

  private parseEvent(raw: RawMessageEvent): IncomingFeishuMessage | null {
    const msg = raw?.message
    if (!msg?.message_id || !msg?.chat_id) return null

    // 忽略机器人自身或其他应用发出的消息，防止死循环
    if (raw.sender?.sender_type && raw.sender.sender_type !== 'user') return null

    const text = extractFeishuText(msg.message_type, msg.content)
    if (!text) return null

    const eventId = raw.event_id || raw.header?.event_id || msg.message_id
    const traceId = createTraceId(eventId)
    const senderOpenId = raw.sender?.sender_id?.open_id || ''
    const createTimeMs = Number.parseInt(msg.create_time ?? '0', 10) || Date.now()

    return {
      traceId,
      eventId,
      messageId: msg.message_id,
      chatId: msg.chat_id,
      chatType: msg.chat_type || 'p2p',
      rootId: msg.root_id || undefined,
      senderOpenId,
      text,
      createTimeMs,
    }
  }

  async replyText(messageId: string, text: string): Promise<void> {
    await this.api.im.v1.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    })
  }

  createStreamingCard(options: {
    chatId: string
    replyToMessageId?: string
    title: string
    traceId?: string
  }): StreamingCardSession {
    return new StreamingCardSession({
      client: this.api,
      chatId: options.chatId,
      replyToMessageId: options.replyToMessageId,
      title: options.title,
      traceId: options.traceId,
    })
  }
}
