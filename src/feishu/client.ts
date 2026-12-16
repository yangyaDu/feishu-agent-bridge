import { mkdirSync } from 'node:fs'
import { basename, extname, resolve } from 'node:path'
import * as lark from '@larksuiteoapi/node-sdk'
import { createTraceId, logger } from '../utils/logger'
import { StreamingCardSession } from './streaming-card'

export type FeishuAttachment = {
  type: 'image' | 'file'
  fileKey: string
  fileName?: string
  sourceMessageId?: string
}

export type IncomingFeishuMessage = {
  traceId: string
  eventId: string
  messageId: string
  chatId: string
  chatType: 'p2p' | 'group' | string
  rootId?: string
  parentId?: string
  senderOpenId: string
  text: string
  attachments?: FeishuAttachment[]
  unsupportedType?: string
  createTimeMs: number
}

export type FeishuBridgeClientOptions = {
  appId: string
  appSecret: string
}

type RawEventHeader = {
  event_id?: string
}

type RawMessageSender = {
  sender_type?: string
  sender_id?: {
    open_id?: string
  }
}

type RawMessageBody = {
  message_id?: string
  root_id?: string
  parent_id?: string
  chat_id?: string
  chat_type?: string
  message_type?: string
  content?: string
  create_time?: string
}

type RawMessageEvent = {
  event_id?: string
  header?: RawEventHeader
  sender?: RawMessageSender
  message?: RawMessageBody
}

type PostElement = {
  tag?: string
  text?: string
  href?: string
  image_key?: string
  content?: unknown
  children?: unknown
}

type PostBody = {
  title?: string
  content?: unknown[]
}

const SUPPORTED_MESSAGE_TYPES = new Set(['text', 'post', 'image', 'file'])

function stripMentions(text: string): string {
  return text.replace(/@_user_\d+/g, '').trim()
}

function collectPostNode(node: unknown, parts: string[], attachments: FeishuAttachment[]): void {
  if (!node) return
  if (typeof node === 'string') {
    parts.push(node)
    return
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectPostNode(item, parts, attachments)
    }
    return
  }
  if (typeof node !== 'object') return

  const el = node as PostElement
  if (el.tag === 'img' && typeof el.image_key === 'string' && el.image_key) {
    attachments.push({ type: 'image', fileKey: el.image_key })
    return
  }
  if (typeof el.text === 'string') {
    parts.push(el.text)
  } else if (el.tag === 'a' && typeof el.href === 'string') {
    parts.push(el.href)
  }
  if (el.content !== undefined) {
    collectPostNode(el.content, parts, attachments)
  }
  if (el.children !== undefined) {
    collectPostNode(el.children, parts, attachments)
  }
}

function extractPostPayload(
  parsed: Record<string, unknown>
): { text: string; attachments: FeishuAttachment[] } | null {
  const body: PostBody | undefined = Array.isArray(parsed.content)
    ? (parsed as PostBody)
    : (Object.values(parsed).find(
        (v) => v && typeof v === 'object' && Array.isArray((v as PostBody).content)
      ) as PostBody | undefined)

  if (!body || !Array.isArray(body.content)) return null

  const lines: string[] = []
  const attachments: FeishuAttachment[] = []
  if (typeof body.title === 'string' && body.title.trim()) {
    lines.push(body.title.trim())
  }
  for (const paragraph of body.content) {
    const parts: string[] = []
    collectPostNode(paragraph, parts, attachments)
    const line = stripMentions(parts.join(''))
    if (line) {
      lines.push(line)
    }
  }

  const text = lines.join('\n')
  if (!text && attachments.length === 0) return null
  return { text, attachments }
}

/**
 * 解析飞书 text / post / image / file 消息正文与附件清单。
 */
export function extractFeishuPayload(
  messageType: string | undefined,
  rawContent: string | undefined
): { text: string; attachments: FeishuAttachment[] } | null {
  if (!rawContent || !messageType || !SUPPORTED_MESSAGE_TYPES.has(messageType)) return null
  try {
    const parsed = JSON.parse(rawContent) as Record<string, unknown>
    if (messageType === 'text') {
      if (typeof parsed.text !== 'string') return null
      const cleaned = stripMentions(parsed.text)
      return cleaned ? { text: cleaned, attachments: [] } : null
    }
    if (messageType === 'post') {
      return extractPostPayload(parsed)
    }
    if (messageType === 'image') {
      const imageKey = typeof parsed.image_key === 'string' ? parsed.image_key.trim() : ''
      return imageKey ? { text: '', attachments: [{ type: 'image', fileKey: imageKey }] } : null
    }
    if (messageType === 'file') {
      const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key.trim() : ''
      const fileName = typeof parsed.file_name === 'string' ? parsed.file_name.trim() : undefined
      return fileKey ? { text: '', attachments: [{ type: 'file', fileKey, fileName }] } : null
    }
    return null
  } catch {
    return null
  }
}

/**
 * 提取飞书文本 / 富文本(post)消息正文，并清理群聊 @机器人 占位符（如 @_user_1）。
 */
export function extractFeishuText(
  messageType: string | undefined,
  rawContent: string | undefined
): string | null {
  if (messageType !== 'text' && messageType !== 'post') return null
  const payload = extractFeishuPayload(messageType, rawContent)
  return payload?.text || null
}

function guessExtFromContentType(contentType: unknown, fallback: string): string {
  if (typeof contentType !== 'string') return fallback
  const ct = contentType.toLowerCase()
  if (ct.includes('png')) return '.png'
  if (ct.includes('jpeg') || ct.includes('jpg')) return '.jpg'
  if (ct.includes('webp')) return '.webp'
  if (ct.includes('gif')) return '.gif'
  if (ct.includes('pdf')) return '.pdf'
  return fallback
}

function sanitizeFileName(rawName: string): string {
  return basename(rawName).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, '_')
}

export class FeishuBridgeClient {
  readonly api: lark.Client
  private readonly wsClient: lark.WSClient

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
  }

  start(onMessage: (message: IncomingFeishuMessage) => void | Promise<void>): void {
    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': (raw: unknown) => {
        // 严格保证回调立刻返回（远小于飞书 3 秒超时限制），重逻辑异步派发
        const event = raw as RawMessageEvent
        const parsed = this.parseEvent(event)
        if (!parsed) return

        logger.info('[Feishu] 收到消息事件', {
          traceId: parsed.traceId,
          eventId: parsed.eventId,
          messageId: parsed.messageId,
          chatId: parsed.chatId,
          chatType: parsed.chatType,
          senderOpenId: parsed.senderOpenId,
          attachments: parsed.attachments?.length ?? 0,
          unsupportedType: parsed.unsupportedType,
        })

        queueMicrotask(() => {
          Promise.resolve(onMessage(parsed)).catch((err) => {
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

    const eventId = raw.event_id || raw.header?.event_id || msg.message_id
    const traceId = createTraceId(eventId)
    const senderOpenId = raw.sender?.sender_id?.open_id || ''
    const createTimeMs = Number.parseInt(msg.create_time ?? '0', 10) || Date.now()
    const payload = extractFeishuPayload(msg.message_type, msg.content)

    if (!payload) {
      const messageType = msg.message_type || 'unknown'
      logger.warn('[Feishu] 收到暂不支持或无法解析内容的消息事件', {
        traceId,
        eventId,
        messageId: msg.message_id,
        chatId: msg.chat_id,
        messageType,
        contentPreview: msg.content?.slice(0, 300),
      })
      return {
        traceId,
        eventId,
        messageId: msg.message_id,
        chatId: msg.chat_id,
        chatType: msg.chat_type || 'p2p',
        rootId: msg.root_id || undefined,
        parentId: msg.parent_id || undefined,
        senderOpenId,
        text: '',
        unsupportedType: messageType,
        createTimeMs,
      }
    }

    return {
      traceId,
      eventId,
      messageId: msg.message_id,
      chatId: msg.chat_id,
      chatType: msg.chat_type || 'p2p',
      rootId: msg.root_id || undefined,
      parentId: msg.parent_id || undefined,
      senderOpenId,
      text: payload.text,
      attachments: payload.attachments.length > 0 ? payload.attachments : undefined,
      createTimeMs,
    }
  }

  async getMessageSummary(messageId: string): Promise<string | null> {
    try {
      const resp = await this.api.im.v1.message.get({
        path: { message_id: messageId },
      })
      const item = resp.data?.items?.[0]
      if (!item?.msg_type || !item.body?.content) return null

      if (item.msg_type === 'text' || item.msg_type === 'post') {
        const payload = extractFeishuPayload(item.msg_type, item.body.content)
        const text = payload?.text.trim()
        return text ? text.slice(0, 800) : null
      }

      if (item.msg_type === 'interactive') {
        const card = JSON.parse(item.body.content) as {
          header?: { title?: { content?: string } }
          body?: { elements?: Array<{ content?: string; text?: { content?: string } }> }
          elements?: Array<{ content?: string; text?: { content?: string } }>
        }
        const parts: string[] = []
        if (card.header?.title?.content) parts.push(card.header.title.content)
        for (const el of card.body?.elements ?? card.elements ?? []) {
          if (typeof el.content === 'string') parts.push(el.content)
          else if (typeof el.text?.content === 'string') parts.push(el.text.content)
        }
        const text = parts.join('\n').trim()
        return text ? text.slice(0, 800) : null
      }

      return null
    } catch (err) {
      logger.debug('[Feishu] 拉取引用消息失败（忽略并降级）', { messageId, err })
      return null
    }
  }

  async downloadAttachment(
    messageId: string,
    attachment: FeishuAttachment,
    targetDir: string
  ): Promise<string> {
    const res = await this.api.im.v1.messageResource.get({
      params: { type: attachment.type },
      path: {
        message_id: messageId,
        file_key: attachment.fileKey,
      },
    })

    mkdirSync(targetDir, { recursive: true })
    const keyPrefix = attachment.fileKey.replace(/[^a-zA-Z0-9_-]/g, '').slice(-12) || 'res'
    const fallbackExt = attachment.type === 'image' ? '.png' : '.bin'
    const safeName = attachment.fileName
      ? sanitizeFileName(attachment.fileName)
      : `${attachment.type}${guessExtFromContentType(res.headers?.['content-type'], fallbackExt)}`
    const finalName = extname(safeName)
      ? `${keyPrefix}_${safeName}`
      : `${keyPrefix}_${safeName}${fallbackExt}`
    const destPath = resolve(targetDir, finalName)

    await res.writeFile(destPath)
    return destPath
  }

  async replyText(messageId: string, text: string): Promise<void> {
    const resp = await this.api.im.v1.message.reply({
      path: { message_id: messageId },
      data: {
        msg_type: 'text',
        content: JSON.stringify({ text }),
      },
    })
    if (typeof resp.code === 'number' && resp.code !== 0) {
      throw new Error(`im.message.reply 失败 (code=${resp.code}, msg=${resp.msg ?? ''})`)
    }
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
