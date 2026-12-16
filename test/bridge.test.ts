import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type * as lark from '@larksuiteoapi/node-sdk'
import { buildAgyArgs, parseAgyStreamLine } from '../src/agent/providers/agy'
import { AgentRegistry } from '../src/agent/registry'
import type { AgentEvent, AgentProvider, AgentRunOptions } from '../src/agent/types'
import type { AppConfig } from '../src/config'
import { extractFeishuPayload, extractFeishuText } from '../src/feishu/client'
import { StreamingCardSession, truncateByBytes } from '../src/feishu/streaming-card'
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
        { prompt: 'fix', mode: 'execute', addDirs: ['/tmp/attachments'] },
        { sandbox: true, executeMode: 'auto', skipPermissions: true }
      )
    ).toEqual([
      '-p',
      'fix',
      '--output-format',
      'stream-json',
      '--add-dir',
      '/tmp/attachments',
      '--mode',
      'auto',
      '--dangerously-skip-permissions',
      '--sandbox',
    ])
  })
})

describe('truncateByBytes & extractFeishuText', () => {
  test('truncates multi-byte utf8 strings safely', () => {
    const { head, overflow } = truncateByBytes('你好世界hello', 6)
    expect(new TextEncoder().encode(head).length).toBeLessThanOrEqual(6)
    expect(head + overflow).toBe('你好世界hello')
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

    const router = new MessageRouter({ config, store, registry, feishu })
    return { store, replies, cardUpdates, cardFinishes, cardFooters, runCalls, router }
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
    expect(cardFinishes[0]).toContain('工作目录')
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
    const { router, cardFinishes, runCalls, store } = createHarness()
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
