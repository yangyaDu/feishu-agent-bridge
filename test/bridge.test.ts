import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as lark from '@larksuiteoapi/node-sdk'
import { buildAgyArgs, parseAgyModelsOutput, parseAgyStreamLine } from '../src/agent/providers/agy'
import { AgentRegistry } from '../src/agent/registry'
import type { AgentEvent, AgentProvider, AgentRunOptions } from '../src/agent/types'
import type { AppConfig } from '../src/config'
import { extractFeishuPayload, extractFeishuText } from '../src/feishu/client'
import { buildCardJson, StreamingCardSession, truncateByBytes } from '../src/feishu/streaming-card'
import { type BridgeFeishuAdapter, buildSessionKey, MessageRouter } from '../src/router'
import { SessionStore } from '../src/session/store'
import {
  formatLocalDateKey,
  Logger,
  pruneExpiredLogs,
  resolveLogFilePath,
} from '../src/utils/logger'

describe('parseAgyStreamLine', () => {
  test('parses init, delta, tool, and result events', () => {
    expect(parseAgyStreamLine('{"event":"init","conversation_id":"conv-123"}')).toEqual([
      { type: 'session', sessionId: 'conv-123' },
    ])

    expect(
      parseAgyStreamLine(
        '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"你好"}}'
      )
    ).toEqual([{ type: 'delta', text: '你好' }])

    expect(
      parseAgyStreamLine(
        '{"event":"step_update","step_update":{"step_type":"tool","state":"RUNNING","tool_name":"run_command","tool_info":{"parameters":{"CommandLine":"bun test"}}}}'
      )
    ).toEqual([{ type: 'tool', name: 'run_command', status: 'running', detail: 'bun test' }])

    expect(
      parseAgyStreamLine(
        '{"event":"result","result":{"conversation_id":"conv-123","status":"SUCCESS","response":"完成","duration_seconds":2.5,"usage":{"total_tokens":42}}}'
      )
    ).toEqual([
      { type: 'session', sessionId: 'conv-123' },
      { type: 'done', finalText: '完成', durationSeconds: 2.5, usage: { totalTokens: 42 } },
    ])
  })

  test('ignores non-json noise and parses failure status', () => {
    expect(parseAgyStreamLine('loading...')).toEqual([])
    expect(
      parseAgyStreamLine('{"event":"result","result":{"status":"ERROR","error":"boom"}}')
    ).toEqual([{ type: 'error', message: 'boom' }])
  })

  test('builds distinct CLI args for plan vs execute modes', () => {
    expect(
      buildAgyArgs(
        { prompt: 'hi', mode: 'plan' },
        { sandbox: true, executeMode: 'auto', skipPermissions: true }
      )
    ).toEqual(['-p', 'hi', '--output-format', 'stream-json', '--mode', 'plan', '--sandbox'])

    expect(
      buildAgyArgs(
        { prompt: 'fix', mode: 'execute', sessionId: 's1' },
        { sandbox: true, executeMode: 'accept-edits', skipPermissions: false }
      )
    ).toEqual([
      '-p',
      'fix',
      '--output-format',
      'stream-json',
      '--conversation',
      's1',
      '--mode',
      'accept-edits',
      '--sandbox',
    ])

    expect(
      buildAgyArgs(
        {
          prompt: 'fix',
          mode: 'execute',
          model: 'gemini-2.5-flash',
          effort: 'low',
          addDirs: ['/tmp/attachments'],
        },
        { sandbox: true, executeMode: 'auto', skipPermissions: true }
      )
    ).toEqual([
      '-p',
      'fix',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-2.5-flash',
      '--effort',
      'low',
      '--add-dir',
      '/tmp/attachments',
      '--mode',
      'auto',
      '--dangerously-skip-permissions',
      '--sandbox',
    ])

    expect(
      buildAgyArgs(
        { prompt: 'fix', mode: 'plan', model: 'gemini-4-hydrogen-high', effort: 'low' },
        { sandbox: true, executeMode: 'auto', skipPermissions: false }
      )
    ).toEqual([
      '-p',
      'fix',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-4-hydrogen-high',
      '--mode',
      'plan',
      '--sandbox',
    ])

    expect(
      parseAgyModelsOutput(
        'gemini-4-neon-low\tGemini 4 Neon (Low)\nclaude-sonnet-5-5-medium       Claude Sonnet 5.5 (Medium)\n'
      )
    ).toEqual([
      { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
      { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
    ])
  })
})

describe('truncateByBytes & extractFeishuText', () => {
  test('truncates multi-byte utf8 strings safely without splitting emoji or code fences', () => {
    const { head, overflow } = truncateByBytes('你好世界hello', 6)
    expect(Buffer.byteLength(head, 'utf8')).toBeLessThanOrEqual(6)
    expect(head + overflow).toBe('你好世界hello')

    // emoji（UTF-16 代理对，4 字节）在字节边界恰好卡一半时不能产生孤立代理项
    const emojiSplit = truncateByBytes('ab🚀cd', 4)
    expect(emojiSplit.head).toBe('ab')
    expect(emojiSplit.overflow).toBe('🚀cd')

    // 代码块跨页截断时自动闭合与续开围栏
    const fenced = '```ts\nconst a = 1\nconst b = 2\nconst c = 3\n```'
    const fenceSplit = truncateByBytes(fenced, 28)
    expect(fenceSplit.head.endsWith('\n```')).toBe(true)
    expect(fenceSplit.overflow.startsWith('```ts\n')).toBe(true)
  })

  test('strips @mention placeholders from feishu text and parses post messages', () => {
    expect(extractFeishuText('text', JSON.stringify({ text: '@_user_1  /status ' }))).toBe(
      '/status'
    )
    expect(
      extractFeishuText(
        'post',
        JSON.stringify({
          title: '标题',
          content: [[{ tag: 'text', text: '@_user_1 第一行' }], [{ tag: 'text', text: '第二行' }]],
        })
      )
    ).toBe('标题\n第一行\n第二行')
    expect(
      extractFeishuText(
        'post',
        JSON.stringify({
          zh_cn: {
            content: [[{ tag: 'text', text: '切换到 feishu-agent-bridge' }]],
          },
        })
      )
    ).toBe('切换到 feishu-agent-bridge')
    expect(extractFeishuText('image', JSON.stringify({ image_key: 'img_1' }))).toBeNull()
    expect(extractFeishuPayload('image', JSON.stringify({ image_key: 'img_1' }))).toEqual({
      text: '',
      attachments: [{ type: 'image', fileKey: 'img_1' }],
    })
    expect(
      extractFeishuPayload('file', JSON.stringify({ file_key: 'file_1', file_name: 'report.pdf' }))
    ).toEqual({
      text: '',
      attachments: [{ type: 'file', fileKey: 'file_1', fileName: 'report.pdf' }],
    })
    expect(
      extractFeishuPayload(
        'post',
        JSON.stringify({
          content: [
            [{ tag: 'text', text: '看下这张图' }],
            [{ tag: 'img', image_key: 'img_in_post' }],
          ],
        })
      )
    ).toEqual({
      text: '看下这张图',
      attachments: [{ type: 'image', fileKey: 'img_in_post' }],
    })
    expect(
      extractFeishuPayload(
        'post',
        JSON.stringify({
          content: [
            [
              {
                tag: 'ol',
                children: [[{ tag: 'text', text: '希望发停止能够停止' }]],
              },
            ],
            [
              {
                tag: 'ol',
                content: [{ tag: 'text', text: '需要清理这些停止的message么' }],
              },
            ],
          ],
        })
      )
    ).toEqual({
      text: '希望发停止能够停止\n需要清理这些停止的message么',
      attachments: [],
    })
  })

  test('falls back to plain text messages when card creation fails', async () => {
    const sentTexts: string[] = []
    const mockClient = {
      cardkit: {
        v1: {
          card: {
            create: async () => ({ code: 99991672, msg: 'no permission' }),
          },
        },
      },
      im: {
        v1: {
          message: {
            reply: async () => ({ code: 230001, msg: 'card rejected' }),
            create: async (req: { data: { msg_type: string; content: string } }) => {
              if (req.data.msg_type === 'text') {
                sentTexts.push((JSON.parse(req.data.content) as { text: string }).text)
                return { code: 0, data: { message_id: 'om_text_1' } }
              }
              return { code: 230001, msg: 'card rejected' }
            },
          },
        },
      },
    } as unknown as lark.Client

    const card = new StreamingCardSession({
      client: mockClient,
      chatId: 'oc_test',
      replyToMessageId: 'om_req',
      title: 'agy · test',
    })

    await card.start('正在处理…')
    card.update('中间流式更新')
    await card.finish('最终回复结果', 'footer')

    expect(sentTexts.length).toBe(2)
    expect(sentTexts[0]).toContain('正在处理…')
    expect(sentTexts[1]).toContain('最终回复结果')
  })

  test('remembers cardkit permission denial across sessions on the same client', async () => {
    let createCalls = 0
    const mockClient = {
      cardkit: {
        v1: {
          card: {
            create: async () => {
              createCalls += 1
              return { code: 99991672, msg: 'no permission' }
            },
          },
        },
      },
      im: {
        v1: {
          message: {
            create: async () => ({ code: 0, data: { message_id: 'om_patch_1' } }),
          },
        },
      },
    } as unknown as lark.Client

    const card1 = new StreamingCardSession({ client: mockClient, chatId: 'oc_1', title: 't1' })
    await card1.start('hi')
    const card2 = new StreamingCardSession({ client: mockClient, chatId: 'oc_1', title: 't2' })
    await card2.start('hi2')

    expect(createCalls).toBe(1)
  })

  test('closes cardkit streaming_mode via settings without header and updates status color via card.update', async () => {
    const captured: {
      settings?: Record<string, unknown>
      updateCardJson?: { header?: { template?: string } }
    } = {}

    const mockClient = {
      cardkit: {
        v1: {
          card: {
            create: async () => ({ code: 0, data: { card_id: 'card_ok' } }),
            settings: async (req: { data: { settings: string } }) => {
              captured.settings = JSON.parse(req.data.settings) as Record<string, unknown>
              return { code: 0 }
            },
            update: async (req: { data: { card: { data: string } } }) => {
              captured.updateCardJson = JSON.parse(req.data.card.data) as {
                header?: { template?: string }
              }
              return { code: 0 }
            },
          },
          cardElement: {
            content: async () => ({ code: 0 }),
          },
        },
      },
      im: {
        v1: {
          message: {
            create: async () => ({ code: 0, data: { message_id: 'om_card_1' } }),
          },
        },
      },
    } as unknown as lark.Client

    const card = new StreamingCardSession({ client: mockClient, chatId: 'oc_2', title: 'agy' })
    await card.start('init')
    await card.finish('done', 'footer', 'aborted')

    expect(captured.settings).toEqual({ config: { streaming_mode: false } })
    expect(captured.updateCardJson?.header?.template).toBe('orange')
  })

  test('includes fast streaming_config and coalesces inflight updates into latest snapshot', async () => {
    const streamingJson = buildCardJson('title', 'init', true) as {
      config?: {
        streaming_config?: {
          print_frequency_ms?: { default?: number }
          print_step?: { default?: number }
          print_strategy?: string
        }
      }
    }
    expect(streamingJson.config?.streaming_config?.print_frequency_ms?.default).toBe(30)
    expect(streamingJson.config?.streaming_config?.print_step?.default).toBe(4)
    expect(streamingJson.config?.streaming_config?.print_strategy).toBe('fast')

    const nonStreamingJson = buildCardJson('title', 'done', false) as {
      config?: Record<string, unknown>
    }
    expect(nonStreamingJson.config?.streaming_config).toBeUndefined()

    const pushedContents: string[] = []
    let releaseFirstPush!: () => void
    const firstPushGate = new Promise<void>((resolve) => {
      releaseFirstPush = resolve
    })

    const mockClient = {
      cardkit: {
        v1: {
          card: {
            create: async () => ({ code: 0, data: { card_id: 'card_fast' } }),
            settings: async () => ({ code: 0 }),
            update: async () => ({ code: 0 }),
          },
          cardElement: {
            content: async (req: { data: { content: string } }) => {
              pushedContents.push(req.data.content)
              if (pushedContents.length === 1) {
                await firstPushGate
              }
              return { code: 0 }
            },
          },
        },
      },
      im: {
        v1: {
          message: {
            create: async () => ({ code: 0, data: { message_id: 'om_fast_1' } }),
          },
        },
      },
    } as unknown as lark.Client

    const card = new StreamingCardSession({ client: mockClient, chatId: 'oc_fast', title: 'agy' })
    await card.start('init')

    // 首次 update 立即发出请求；在请求未返回期间连续到达多次更新，只应合并发送最新一次快照
    card.update('step-1')
    card.update('step-2')
    card.update('step-3')
    await new Promise((r) => setTimeout(r, 120))
    card.update('step-4')
    releaseFirstPush()

    await new Promise((r) => setTimeout(r, 150))
    await card.finish('final')

    expect(pushedContents[0]).toBe('step-1')
    expect(pushedContents).toContain('step-4')
    expect(pushedContents).not.toContain('step-2')
    expect(pushedContents).not.toContain('step-3')
  })
})

describe('SessionStore', () => {
  test('persists sessions, resets on project switch, and deduplicates events', () => {
    const store = new SessionStore(':memory:')
    const session = store.getOrCreateSession('p2p:chat1', {
      provider: 'agy',
      projectKey: 'projA',
      mode: 'plan',
    })
    expect(session.externalSessionId).toBeNull()

    store.updateExternalSessionId('p2p:chat1', 'ext-1')
    store.incrementTurn('p2p:chat1')
    expect(store.getSession('p2p:chat1')?.turnCount).toBe(1)

    store.setProject('p2p:chat1', 'projB')
    const afterSwitch = store.getSession('p2p:chat1')
    expect(afterSwitch?.projectKey).toBe('projB')
    expect(afterSwitch?.externalSessionId).toBeNull()
    expect(afterSwitch?.turnCount).toBe(0)

    // 切回 projA 应自动恢复之前保留的底层会话与轮次
    const restored = store.setProject('p2p:chat1', 'projA')
    expect(restored.hasSession).toBe(true)
    expect(restored.restoredTurns).toBe(1)
    const backToA = store.getSession('p2p:chat1')
    expect(backToA?.externalSessionId).toBe('ext-1')
    expect(backToA?.turnCount).toBe(1)

    expect(store.markEventProcessed('evt-1')).toBe(true)
    expect(store.markEventProcessed('evt-1')).toBe(false)
    store.close()
  })
})

describe('MessageRouter', () => {
  function createHarness() {
    const store = new SessionStore(':memory:')
    const replies: string[] = []
    const cardUpdates: string[] = []
    const cardFinishes: string[] = []
    const cardFooters: Array<string | undefined> = []
    const runCalls: AgentRunOptions[] = []

    const mockProvider: AgentProvider = {
      name: 'mock',
      async listModels() {
        return [
          { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
          { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
        ]
      },
      async *run(options: AgentRunOptions): AsyncIterable<AgentEvent> {
        runCalls.push(options)
        yield { type: 'session', sessionId: 'ext-session-1' }
        if (options.prompt.includes('压缩成一份精炼的中文交接摘要')) {
          yield { type: 'delta', text: '摘要：已完成 A，下一步 B。' }
          yield { type: 'done', finalText: '摘要：已完成 A，下一步 B。' }
          return
        }
        yield { type: 'tool', name: 'view_file', status: 'running', detail: 'src/index.ts' }
        yield { type: 'tool', name: 'view_file', status: 'done', detail: 'src/index.ts' }
        yield { type: 'delta', text: `收到:${options.prompt}` }
        yield { type: 'done', finalText: `收到:${options.prompt}`, durationSeconds: 1.2 }
      },
    }

    const registry = new AgentRegistry()
    registry.register(mockProvider)

    const feishu: BridgeFeishuAdapter = {
      async replyText(_messageId, text) {
        replies.push(text)
      },
      async downloadAttachment(_messageId, attachment, targetDir) {
        return `${targetDir}/${attachment.fileName ?? `${attachment.fileKey}.png`}`
      },
      async getMessageSummary(messageId) {
        return messageId === 'm_parent' ? '上次我们讨论了登录接口超时问题' : null
      },
      createStreamingCard() {
        return {
          async start() {},
          update(fullText: string) {
            cardUpdates.push(fullText)
          },
          async finish(finalText: string, footerNote?: string) {
            cardFinishes.push(finalText)
            cardFooters.push(footerNote)
          },
        }
      },
    }

    const config: AppConfig = {
      feishuAppId: 'cli_test',
      feishuAppSecret: 'sec_test',
      allowedOpenIds: new Set(['ou_allowed']),
      defaultProvider: 'mock',
      defaultMode: 'plan',
      agySandbox: true,
      agySkipPermissions: false,
      agentTimeoutMs: 60_000,
      messageMaxAgeMs: 300_000,
      dbPath: ':memory:',
      lockFilePath: './data/test.lock',
      projectsConfig: {
        defaultProjectKey: 'cwd-proj',
        projects: new Map([
          ['cwd-proj', { key: 'cwd-proj', path: tmpdir(), description: 'temp workspace' }],
        ]),
      },
    }

    const router = new MessageRouter({
      config,
      store,
      registry,
      feishu,
      debounceMs: { text: 0, attachment: 0, maxWait: 0 },
    })
    return { store, registry, replies, cardUpdates, cardFinishes, cardFooters, runCalls, router }
  }

  test('rejects unauthorized sender with open_id hint and drops stale messages', async () => {
    const { router, replies, store } = createHarness()
    await router.handleMessage({
      eventId: 'e1',
      traceId: 't1',
      messageId: 'm1',
      chatId: 'c1',
      chatType: 'p2p',
      senderOpenId: 'ou_stranger',
      text: 'hello',
      createTimeMs: Date.now(),
    })
    expect(replies[0]).toContain('ou_stranger')

    await router.handleMessage({
      eventId: 'e2',
      traceId: 't2',
      messageId: 'm2',
      chatId: 'c1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: 'hello',
      createTimeMs: Date.now() - 400_000,
    })
    expect(replies[1]).toContain('过期')
    store.close()
  })

  async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
    const start = Date.now()
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error('Timed out waiting for condition')
      }
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  test('handles normal prompt and soft /compact lifecycle', async () => {
    const { router, cardUpdates, cardFinishes, cardFooters, runCalls, store } = createHarness()
    await router.handleMessage({
      eventId: 'e10',
      traceId: 't10',
      messageId: 'm10',
      chatId: 'c1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '帮我看下代码',
      createTimeMs: Date.now(),
    })

    // 等待队列异步任务完成
    await waitUntil(() => cardFinishes.length >= 1)
    expect(
      cardUpdates.some((text) => text.includes('执行过程') && text.includes('view_file'))
    ).toBe(true)
    expect(cardFinishes[0]).toContain('cwd-proj')
    expect(cardFinishes[0]).toContain('收到:帮我看下代码')
    expect(cardFinishes[0]).not.toContain('执行过程')
    expect(cardFooters[0]).toContain('步骤: 1 步')
    expect(store.getSession('p2p:c1')?.externalSessionId).toBe('ext-session-1')

    await router.handleMessage({
      eventId: 'e11',
      traceId: 't11',
      messageId: 'm11',
      chatId: 'c1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '/compact',
      createTimeMs: Date.now(),
    })
    await waitUntil(() => cardFinishes.length >= 2)

    const afterCompact = store.getSession('p2p:c1')
    expect(afterCompact?.externalSessionId).toBeNull()
    expect(afterCompact?.pendingSummary).toContain('摘要：已完成 A')

    await router.handleMessage({
      eventId: 'e12',
      traceId: 't12',
      messageId: 'm12',
      chatId: 'c1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '继续下一步',
      createTimeMs: Date.now(),
    })
    await waitUntil(() => cardFinishes.length >= 3)

    expect(runCalls[2]?.prompt).toContain('【前序会话压缩摘要】')
    expect(runCalls[2]?.prompt).toContain('继续下一步')
    expect(store.getSession('p2p:c1')?.pendingSummary).toBeNull()
    store.close()
  })

  test('builds distinct session keys for p2p and group threads', () => {
    expect(buildSessionKey({ chatType: 'p2p', chatId: 'c1', messageId: 'm1' })).toBe('p2p:c1')
    expect(
      buildSessionKey({ chatType: 'group', chatId: 'c2', rootId: 'r1', messageId: 'm2' })
    ).toBe('thread:c2:r1')
  })

  test('downloads attachments and passes addDirs into provider.run', async () => {
    const { router, registry, cardFinishes, runCalls, store } = createHarness()
    await router.handleMessage({
      eventId: 'e20',
      traceId: 't20',
      messageId: 'm20',
      chatId: 'c1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '',
      attachments: [{ type: 'image', fileKey: 'img_abc' }],
      createTimeMs: Date.now(),
    })

    await waitUntil(() => cardFinishes.length >= 1)
    expect(runCalls[0]?.prompt).toContain('img_abc.png')
    expect(runCalls[0]?.addDirs?.length).toBe(1)
    expect(runCalls[0]?.addDirs?.[0]).toContain('t20')

    // 部分附件下载失败时，应向用户显式提示失败项，同时不阻塞成功附件与文本
    let callIdx = 0
    const partialFeishu: BridgeFeishuAdapter = {
      async replyText() {},
      async downloadAttachment(_messageId, attachment, targetDir) {
        callIdx += 1
        if (callIdx === 2) {
          throw new Error('403 forbidden')
        }
        return `${targetDir}/${attachment.fileKey}.png`
      },
      createStreamingCard() {
        return {
          async start() {},
          update() {},
          async finish(finalText: string) {
            cardFinishes.push(finalText)
          },
        }
      },
    }
    const partialRouter = new MessageRouter({
      config: {
        feishuAppId: 'cli_test',
        feishuAppSecret: 'sec_test',
        allowedOpenIds: new Set(['ou_allowed']),
        defaultProvider: 'mock',
        defaultMode: 'plan',
        agySandbox: true,
        agySkipPermissions: false,
        agentTimeoutMs: 60_000,
        messageMaxAgeMs: 300_000,
        dbPath: ':memory:',
        lockFilePath: './data/test.lock',
        projectsConfig: {
          defaultProjectKey: 'cwd-proj',
          projects: new Map([
            ['cwd-proj', { key: 'cwd-proj', path: tmpdir(), description: 'tmp' }],
          ]),
        },
      },
      store,
      registry,
      feishu: partialFeishu,
      debounceMs: { text: 0, attachment: 0, maxWait: 0 },
    })

    await partialRouter.handleMessage({
      eventId: 'e21',
      traceId: 't21',
      messageId: 'm21',
      chatId: 'c1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '对比这两张图',
      attachments: [
        { type: 'image', fileKey: 'ok_img' },
        { type: 'image', fileKey: 'bad_img' },
      ],
      createTimeMs: Date.now(),
    })
    await waitUntil(() => cardFinishes.length >= 2)
    expect(cardFinishes[1]).toContain('部分附件下载失败')
    expect(cardFinishes[1]).toContain('bad_img')
    store.close()
  })

  test('replies with queue hint, handles shortcut "停止", and clears queued tasks', async () => {
    const store = new SessionStore(':memory:')
    const replies: string[] = []
    const executedPrompts: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const slowProvider: AgentProvider = {
      name: 'mock',
      async *run(options: AgentRunOptions): AsyncIterable<AgentEvent> {
        executedPrompts.push(options.prompt)
        if (options.prompt === 'first') {
          await new Promise<void>((resolve) => {
            const onAbort = () => resolve()
            options.signal?.addEventListener('abort', onAbort, { once: true })
            void firstGate.then(resolve)
          })
          if (options.signal?.aborted) {
            yield { type: 'error', message: '任务已被主动中止（/stop）。' }
            return
          }
        }
        yield { type: 'done', finalText: `done:${options.prompt}` }
      },
    }

    const registry = new AgentRegistry()
    registry.register(slowProvider)

    const feishu: BridgeFeishuAdapter = {
      async replyText(_messageId, text) {
        replies.push(text)
      },
      createStreamingCard() {
        return {
          async start() {},
          update() {},
          async finish() {},
        }
      },
    }

    const config: AppConfig = {
      feishuAppId: 'cli_test',
      feishuAppSecret: 'sec_test',
      allowedOpenIds: new Set(['ou_allowed']),
      defaultProvider: 'mock',
      defaultMode: 'plan',
      agySandbox: true,
      agySkipPermissions: false,
      agentTimeoutMs: 60_000,
      messageMaxAgeMs: 300_000,
      dbPath: ':memory:',
      lockFilePath: './data/test.lock',
      projectsConfig: {
        defaultProjectKey: 'cwd-proj',
        projects: new Map([['cwd-proj', { key: 'cwd-proj', path: tmpdir(), description: 'tmp' }]]),
      },
    }

    const router = new MessageRouter({
      config,
      store,
      registry,
      feishu,
      debounceMs: { text: 0, attachment: 0, maxWait: 0 },
    })

    // 第 1 条开始执行
    await router.handleMessage({
      eventId: 'q1',
      traceId: 'tq1',
      messageId: 'mq1',
      chatId: 'cq1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: 'first',
      createTimeMs: Date.now(),
    })
    await waitUntil(() => executedPrompts.length === 1)

    // 第 2、3 条入队，应收到排队提示与合并提示
    await router.handleMessage({
      eventId: 'q2',
      traceId: 'tq2',
      messageId: 'mq2',
      chatId: 'cq1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: 'second',
      createTimeMs: Date.now(),
    })
    await router.handleMessage({
      eventId: 'q3',
      traceId: 'tq3',
      messageId: 'mq3',
      chatId: 'cq1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: 'third',
      createTimeMs: Date.now(),
    })
    await waitUntil(() => replies.length >= 2)
    expect(replies[0]).toContain('前面还有 1 条任务')
    expect(replies[1]).toContain('已合并到当前排队任务（共 2 条')

    // 快捷词「状态」应立即回复，不进队列
    await router.handleMessage({
      eventId: 'q4',
      traceId: 'tq4',
      messageId: 'mq4',
      chatId: 'cq1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '状态',
      createTimeMs: Date.now(),
    })
    expect(replies.some((r) => r.includes('执行中（排队 1 条）'))).toBe(true)

    // 快捷词「停止」应中止当前任务并清空合并后的排队消息
    await router.handleMessage({
      eventId: 'q5',
      traceId: 'tq5',
      messageId: 'mq5',
      chatId: 'cq1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '停止',
      createTimeMs: Date.now(),
    })
    releaseFirst()
    await new Promise((r) => setTimeout(r, 30))

    expect(replies.some((r) => r.includes('清空 1 条排队消息'))).toBe(true)
    expect(executedPrompts).toEqual(['first'])
    store.close()
  })

  test('debounces consecutive image + text into a single provider.run call', async () => {
    const store = new SessionStore(':memory:')
    const runCalls: AgentRunOptions[] = []
    const downloadMsgIds: string[] = []
    const cardFinishes: string[] = []

    const mockProvider: AgentProvider = {
      name: 'mock',
      async listModels() {
        return [
          { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
          { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
        ]
      },
      async *run(options: AgentRunOptions): AsyncIterable<AgentEvent> {
        runCalls.push(options)
        yield { type: 'done', finalText: 'ok' }
      },
    }

    const registry = new AgentRegistry()
    registry.register(mockProvider)

    const feishu: BridgeFeishuAdapter = {
      async replyText() {},
      async downloadAttachment(messageId, attachment, targetDir) {
        downloadMsgIds.push(messageId)
        return `${targetDir}/${attachment.fileKey}.png`
      },
      async getMessageSummary(messageId) {
        return messageId === 'm_quoted' ? '被引用的原消息内容' : null
      },
      createStreamingCard() {
        return {
          async start() {},
          update() {},
          async finish(finalText: string) {
            cardFinishes.push(finalText)
          },
        }
      },
    }

    const config: AppConfig = {
      feishuAppId: 'cli_test',
      feishuAppSecret: 'sec_test',
      allowedOpenIds: new Set(['ou_allowed']),
      defaultProvider: 'mock',
      defaultMode: 'plan',
      agySandbox: true,
      agySkipPermissions: false,
      agentTimeoutMs: 60_000,
      messageMaxAgeMs: 300_000,
      dbPath: ':memory:',
      lockFilePath: './data/test.lock',
      projectsConfig: {
        defaultProjectKey: 'cwd-proj',
        projects: new Map([['cwd-proj', { key: 'cwd-proj', path: tmpdir(), description: 'tmp' }]]),
      },
    }

    const router = new MessageRouter({
      config,
      store,
      registry,
      feishu,
      debounceMs: { text: 30, attachment: 60, maxWait: 120 },
    })

    // 先发截图（带引用 parentId），20ms 后补发文字说明（不带 parentId）
    await router.handleMessage({
      eventId: 'd1',
      traceId: 'td1',
      messageId: 'm_img',
      chatId: 'cd1',
      chatType: 'p2p',
      parentId: 'm_quoted',
      senderOpenId: 'ou_allowed',
      text: '',
      attachments: [{ type: 'image', fileKey: 'img_debounce' }],
      createTimeMs: Date.now(),
    })
    await new Promise((r) => setTimeout(r, 20))
    await router.handleMessage({
      eventId: 'd2',
      traceId: 'td2',
      messageId: 'm_txt',
      chatId: 'cd1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '帮我分析这个报错',
      createTimeMs: Date.now(),
    })

    await waitUntil(() => cardFinishes.length >= 1)
    expect(runCalls.length).toBe(1)
    expect(runCalls[0]?.prompt).toContain('被引用的原消息内容')
    expect(runCalls[0]?.prompt).toContain('帮我分析这个报错')
    expect(runCalls[0]?.prompt).toContain('img_debounce.png')
    expect(downloadMsgIds).toEqual(['m_img'])
    store.close()
  })

  test('supports /model, low-effort /compact, and token breakdown + bloat hint', async () => {
    const store = new SessionStore(':memory:')
    const replies: string[] = []
    const cardFinishes: string[] = []
    const cardFooters: Array<string | undefined> = []
    const runCalls: AgentRunOptions[] = []

    const mockProvider: AgentProvider = {
      name: 'mock',
      async listModels() {
        return [
          { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
          { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
        ]
      },
      async *run(options: AgentRunOptions): AsyncIterable<AgentEvent> {
        runCalls.push(options)
        yield { type: 'session', sessionId: 'ext-s3' }
        yield {
          type: 'done',
          finalText: 'ok',
          durationSeconds: 1.5,
          usage: {
            inputTokens: 85_000,
            outputTokens: 1_200,
            thinkingTokens: 3_000,
            totalTokens: 89_200,
          },
        }
      },
    }

    const registry = new AgentRegistry()
    registry.register(mockProvider)

    const feishu: BridgeFeishuAdapter = {
      async replyText(_messageId, text) {
        replies.push(text)
      },
      createStreamingCard() {
        return {
          async start() {},
          update() {},
          async finish(finalText: string, footerNote?: string) {
            cardFinishes.push(finalText)
            cardFooters.push(footerNote)
          },
        }
      },
    }

    const config: AppConfig = {
      feishuAppId: 'cli_test',
      feishuAppSecret: 'sec_test',
      allowedOpenIds: new Set(['ou_allowed']),
      defaultProvider: 'mock',
      defaultMode: 'plan',
      agySandbox: true,
      agySkipPermissions: false,
      agentTimeoutMs: 60_000,
      messageMaxAgeMs: 300_000,
      dbPath: ':memory:',
      lockFilePath: './data/test.lock',
      projectsConfig: {
        defaultProjectKey: 'cwd-proj',
        projects: new Map([['cwd-proj', { key: 'cwd-proj', path: tmpdir(), description: 'tmp' }]]),
      },
    }

    const router = new MessageRouter({
      config,
      store,
      registry,
      feishu,
      debounceMs: { text: 0, attachment: 0, maxWait: 0 },
    })

    // 非法以 / 开头的模型名应被拒绝
    await router.handleMessage({
      eventId: 'm0',
      traceId: 'tm0',
      messageId: 'mm0',
      chatId: 'cm1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '/model /status',
      createTimeMs: Date.now(),
    })
    expect(replies[0]).toContain('无效的模型名称')

    // 按编号切换模型
    await router.handleMessage({
      eventId: 'm1',
      traceId: 'tm1',
      messageId: 'mm1',
      chatId: 'cm1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '/model 2',
      createTimeMs: Date.now(),
    })
    expect(replies[1]).toContain('claude-sonnet-5-5-medium')

    await router.handleMessage({
      eventId: 'm3',
      traceId: 'tm3',
      messageId: 'mm3',
      chatId: 'cm1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '帮我查个问题',
      createTimeMs: Date.now(),
    })
    await waitUntil(() => cardFinishes.length >= 1)
    expect(runCalls[0]?.model).toBe('claude-sonnet-5-5-medium')
    expect(cardFooters[0]).toContain('Tokens: 89.2k (in 85.0k / out 1.2k / think 3.0k)')
    expect(cardFinishes[0]).toContain('上下文较长')

    await router.handleMessage({
      eventId: 'm4',
      traceId: 'tm4',
      messageId: 'mm4',
      chatId: 'cm1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '/compact',
      createTimeMs: Date.now(),
    })
    await waitUntil(() => cardFinishes.length >= 2)
    expect(runCalls[1]?.effort).toBe('low')
    store.close()
  })

  test('injects parentId quoted message context and enforces allowlist on unsupported types', async () => {
    const { router, replies, cardFinishes, runCalls, store } = createHarness()

    // 非白名单用户发不支持的消息类型，也必须先走白名单拦截
    await router.handleMessage({
      eventId: 'u1',
      traceId: 'tu1',
      messageId: 'mu1',
      chatId: 'cu1',
      chatType: 'p2p',
      senderOpenId: 'ou_stranger',
      text: '',
      unsupportedType: 'audio',
      createTimeMs: Date.now(),
    })
    expect(replies[0]).toContain('ou_stranger')

    // 白名单用户发不支持类型，提示暂不支持
    await router.handleMessage({
      eventId: 'u2',
      traceId: 'tu2',
      messageId: 'mu2',
      chatId: 'cu1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '',
      unsupportedType: 'audio',
      createTimeMs: Date.now(),
    })
    expect(replies[1]).toContain('audio')

    // 带 parentId 引用回复时，自动拉取原消息并注入 prompt
    await router.handleMessage({
      eventId: 'u3',
      traceId: 'tu3',
      messageId: 'mu3',
      chatId: 'cu1',
      chatType: 'p2p',
      parentId: 'm_parent',
      senderOpenId: 'ou_allowed',
      text: '把这里改成重试 3 次',
      createTimeMs: Date.now(),
    })
    await waitUntil(() => cardFinishes.length >= 1)
    expect(runCalls[0]?.prompt).toContain('【引用的历史消息】')
    expect(runCalls[0]?.prompt).toContain('登录接口超时问题')
    expect(runCalls[0]?.prompt).toContain('把这里改成重试 3 次')
    store.close()
  })

  test('aborts during startup window and supports group-level /stop fallback without reply', async () => {
    const store = new SessionStore(':memory:')
    const replies: string[] = []
    const cardFinishes: Array<{ text: string; status?: string }> = []
    const runCalls: AgentRunOptions[] = []
    let downloadStarted = false
    let releaseDownload!: () => void
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve
    })
    let releaseGroupRun!: () => void
    const groupRunGate = new Promise<void>((resolve) => {
      releaseGroupRun = resolve
    })

    const provider: AgentProvider = {
      name: 'mock',
      async *run(options: AgentRunOptions): AsyncIterable<AgentEvent> {
        runCalls.push(options)
        await new Promise<void>((resolve) => {
          options.signal?.addEventListener('abort', () => resolve(), { once: true })
          void groupRunGate.then(resolve)
        })
        if (options.signal?.aborted) {
          yield { type: 'aborted', reason: '任务已被主动中止（/stop）。' }
          return
        }
        yield { type: 'done', finalText: 'ok' }
      },
    }

    const registry = new AgentRegistry()
    registry.register(provider)

    const feishu: BridgeFeishuAdapter = {
      async replyText(_messageId, text) {
        replies.push(text)
      },
      async downloadAttachment(_messageId, attachment, targetDir) {
        downloadStarted = true
        await downloadGate
        return `${targetDir}/${attachment.fileKey}.png`
      },
      createStreamingCard() {
        return {
          async start() {},
          update() {},
          async finish(finalText: string, _footerNote?: string, status?: string) {
            cardFinishes.push({ text: finalText, status })
          },
        }
      },
    }

    const config: AppConfig = {
      feishuAppId: 'cli_test',
      feishuAppSecret: 'sec_test',
      allowedOpenIds: new Set(['ou_allowed']),
      defaultProvider: 'mock',
      defaultMode: 'plan',
      agySandbox: true,
      agySkipPermissions: false,
      agentTimeoutMs: 60_000,
      messageMaxAgeMs: 300_000,
      dbPath: ':memory:',
      lockFilePath: './data/test.lock',
      projectsConfig: {
        defaultProjectKey: 'cwd-proj',
        projects: new Map([['cwd-proj', { key: 'cwd-proj', path: tmpdir(), description: 'tmp' }]]),
      },
    }

    const router = new MessageRouter({
      config,
      store,
      registry,
      feishu,
      debounceMs: { text: 0, attachment: 0, maxWait: 0 },
    })

    // 1. 附件下载启动窗口期内发送 /stop，不应再调用 provider.run
    await router.handleMessage({
      eventId: 'sw1',
      traceId: 'tsw1',
      messageId: 'msw1',
      chatId: 'c_win',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '看这张图',
      attachments: [{ type: 'image', fileKey: 'img_win' }],
      createTimeMs: Date.now(),
    })
    await waitUntil(() => downloadStarted)
    await router.handleMessage({
      eventId: 'sw2',
      traceId: 'tsw2',
      messageId: 'msw2',
      chatId: 'c_win',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '/stop',
      createTimeMs: Date.now(),
    })
    releaseDownload()
    await waitUntil(() => cardFinishes.length >= 1)
    expect(runCalls.length).toBe(0)
    expect(cardFinishes[0]?.status).toBe('aborted')

    // 2. 群聊话题运行中，直接发 /stop（未回复原消息）应兜底中止同群活跃任务
    await router.handleMessage({
      eventId: 'sg1',
      traceId: 'tsg1',
      messageId: 'msg_root_1',
      chatId: 'c_group_stop',
      chatType: 'group',
      senderOpenId: 'ou_allowed',
      text: '开始执行一个长任务',
      createTimeMs: Date.now(),
    })
    await waitUntil(() => runCalls.length === 1)

    await router.handleMessage({
      eventId: 'sg2',
      traceId: 'tsg2',
      messageId: 'msg_stop_direct',
      chatId: 'c_group_stop',
      chatType: 'group',
      senderOpenId: 'ou_allowed',
      text: '/stop',
      createTimeMs: Date.now(),
    })
    releaseGroupRun()
    await waitUntil(() => cardFinishes.length >= 2)
    expect(replies.some((r) => r.includes('正在停止当前任务'))).toBe(true)
    expect(cardFinishes[1]?.status).toBe('aborted')
    expect(cardFinishes[1]?.text).toContain('任务已中止')
    store.close()
  })

  test('keeps docs/BRIDGE_GUIDE.md aligned with all /help commands', async () => {
    const { router, replies, store } = createHarness()
    await router.handleMessage({
      eventId: 'help_doc_1',
      traceId: 'thd1',
      messageId: 'mhd1',
      chatId: 'chd1',
      chatType: 'p2p',
      senderOpenId: 'ou_allowed',
      text: '命令',
      createTimeMs: Date.now(),
    })
    const helpReply = replies[0] ?? ''
    const guideText = readFileSync(join(process.cwd(), 'docs/BRIDGE_GUIDE.md'), 'utf-8')
    const commandsInHelp = Array.from(helpReply.matchAll(/^(\/[a-z]+)/gm), (m) => m[1]!)
    expect(commandsInHelp.length).toBeGreaterThan(8)
    for (const cmd of commandsInHelp) {
      expect(guideText).toContain(cmd)
    }
    store.close()
  })
})

describe('Logger rotation (date + size)', () => {
  test('rotates log files by date and maxFileBytes and prunes expired logs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-log-test-'))
    try {
      const todayKey = formatLocalDateKey()
      const maxBytes = 180
      const testLogger = new Logger({ level: 'info', logDir: dir, maxFileBytes: maxBytes })

      // 连续写入多条，触发当天按大小切分片
      testLogger.info('first message payload 11111111111111111111111111111111')
      testLogger.info('second message payload 2222222222222222222222222222222')
      testLogger.info('third message payload 33333333333333333333333333333333')

      const files = readdirSync(dir).sort()
      expect(files).toContain(`bridge-${todayKey}.log`)
      expect(files).toContain(`bridge-${todayKey}.1.log`)
      for (const f of files) {
        expect(statSync(join(dir, f)).size).toBeLessThanOrEqual(maxBytes)
      }

      // 模拟跨天与过期日志清理
      expect(resolveLogFilePath(dir, '2026-12-17', maxBytes, 50)).toBe(
        join(dir, 'bridge-2026-12-17.log')
      )
      writeFileSync(join(dir, 'bridge-2026-11-01.log'), '{"msg":"old"}\n')
      writeFileSync(join(dir, 'bridge-2026-12-15.log'), '{"msg":"recent"}\n')
      pruneExpiredLogs(dir, new Date('2026-12-16T12:00:00'), 14)

      const remaining = readdirSync(dir)
      expect(remaining).not.toContain('bridge-2026-11-01.log')
      expect(remaining).toContain('bridge-2026-12-15.log')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
