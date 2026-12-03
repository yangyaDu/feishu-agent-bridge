import { describe, expect, test } from 'bun:test'
import { parseAgyStreamLine } from '../src/agent/providers/agy'
import { AgentRegistry } from '../src/agent/registry'
import type { AgentEvent, AgentProvider, AgentRunOptions } from '../src/agent/types'
import type { AppConfig } from '../src/config'
import { extractFeishuText } from '../src/feishu/client'
import { truncateByBytes } from '../src/feishu/streaming-card'
import { MessageRouter, type BridgeFeishuAdapter, buildSessionKey } from '../src/router'
import { SessionStore } from '../src/session/store'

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
})

describe('truncateByBytes & extractFeishuText', () => {
  test('truncates multi-byte utf8 strings safely', () => {
    const { head, overflow } = truncateByBytes('你好世界hello', 6)
    expect(new TextEncoder().encode(head).length).toBeLessThanOrEqual(6)
    expect(head + overflow).toBe('你好世界hello')
  })

  test('strips @mention placeholders from feishu text', () => {
    expect(extractFeishuText('text', JSON.stringify({ text: '@_user_1  /status ' }))).toBe(
      '/status'
    )
    expect(extractFeishuText('image', JSON.stringify({ text: 'hi' }))).toBeNull()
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
    const cardFinishes: string[] = []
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
      agyBin: 'agy',
      agentTimeoutMs: 60_000,
      messageMaxAgeMs: 300_000,
      dbPath: ':memory:',
      projectsConfigPath: './projects.json',
      lockFilePath: './data/test.lock',
      projectsConfig: {
        defaultProjectKey: 'cwd-proj',
        projects: new Map([
          ['cwd-proj', { key: 'cwd-proj', path: process.cwd(), description: 'current' }],
        ]),
      },
    }

    const router = new MessageRouter({ config, store, registry, feishu })
    return { store, replies, cardFinishes, runCalls, router }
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
    const { router, cardFinishes, runCalls, store } = createHarness()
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
    expect(cardFinishes[0]).toContain('工作目录')
    expect(cardFinishes[0]).toContain('收到:帮我看下代码')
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
})
