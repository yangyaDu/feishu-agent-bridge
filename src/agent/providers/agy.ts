import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { AgentEvent, AgentProvider, AgentRunOptions } from '../types'

export interface AgyProviderConfig {
  bin?: string
  sandbox?: boolean
}

interface RawAgyEvent {
  event?: string
  conversation_id?: string
  step_update?: {
    conversation_id?: string
    state?: string
    step_type?: string
    text_delta?: string
    tool_name?: string
    tool_info?: {
      name?: string
      parameters?: Record<string, unknown>
    }
  }
  result?: {
    conversation_id?: string
    status?: string
    response?: string
    error?: string
    duration_seconds?: number
    usage?: {
      input_tokens?: number
      output_tokens?: number
      thinking_tokens?: number
      total_tokens?: number
    }
  }
}

function summarizeToolDetail(
  toolName: string,
  params?: Record<string, unknown>
): string | undefined {
  if (!params) return undefined
  const command = params.CommandLine ?? params.command
  if (typeof command === 'string' && command.trim()) {
    return command.length > 80 ? `${command.slice(0, 77)}...` : command
  }
  const path = params.Path ?? params.path ?? params.TargetFile ?? params.DirectoryPath
  if (typeof path === 'string' && path.trim()) {
    return path
  }
  const query = params.Query ?? params.query
  if (typeof query === 'string' && query.trim()) {
    return query.length > 60 ? `${query.slice(0, 57)}...` : query
  }
  return toolName ? undefined : undefined
}

/**
 * 解析 agy --output-format stream-json 的单行 NDJSON 输出。
 */
export function parseAgyStreamLine(line: string): AgentEvent[] {
  const trimmed = line.trim()
  if (!trimmed || !trimmed.startsWith('{')) return []

  let raw: RawAgyEvent
  try {
    raw = JSON.parse(trimmed) as RawAgyEvent
  } catch {
    return []
  }

  const events: AgentEvent[] = []

  if (raw.event === 'init' && raw.conversation_id) {
    events.push({ type: 'session', sessionId: raw.conversation_id })
    return events
  }

  if (raw.event === 'step_update' && raw.step_update) {
    const step = raw.step_update
    if (
      step.step_type === 'agent_response' &&
      typeof step.text_delta === 'string' &&
      step.text_delta.length > 0
    ) {
      events.push({ type: 'delta', text: step.text_delta })
    } else if (step.step_type === 'tool') {
      const name = step.tool_name || step.tool_info?.name || 'tool'
      const status = step.state === 'DONE' ? 'done' : 'running'
      const detail = summarizeToolDetail(name, step.tool_info?.parameters)
      events.push({ type: 'tool', name, status, detail })
    }
    return events
  }

  if (raw.event === 'result' && raw.result) {
    const res = raw.result
    if (res.conversation_id) {
      events.push({ type: 'session', sessionId: res.conversation_id })
    }
    if (res.status && res.status !== 'SUCCESS') {
      events.push({
        type: 'error',
        message: res.error || res.response || `agy 执行失败，状态: ${res.status}`,
      })
    } else {
      events.push({
        type: 'done',
        finalText: (res.response ?? '').trim(),
        durationSeconds: res.duration_seconds,
        usage: res.usage
          ? {
              inputTokens: res.usage.input_tokens,
              outputTokens: res.usage.output_tokens,
              thinkingTokens: res.usage.thinking_tokens,
              totalTokens: res.usage.total_tokens,
            }
          : undefined,
      })
    }
  }

  return events
}

function killProcessGroup(pid: number | undefined): void {
  if (!pid) return
  try {
    // 负 PID 表示向整个进程组发送信号，确保清理 agy 拉起的 language server 子进程
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      return
    }
  }

  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // 进程已退出
    }
  }, 3000).unref?.()
}

export class AgyProvider implements AgentProvider {
  readonly name = 'agy'
  private readonly bin: string
  private readonly sandbox: boolean

  constructor(config: AgyProviderConfig = {}) {
    this.bin = config.bin ?? 'agy'
    this.sandbox = config.sandbox ?? true
  }

  async *run(options: AgentRunOptions): AsyncIterable<AgentEvent> {
    const args = ['-p', options.prompt, '--output-format', 'stream-json']

    if (options.sessionId) {
      args.push('--conversation', options.sessionId)
    }

    if (options.mode === 'plan') {
      args.push('--mode', 'plan')
    }

    if (this.sandbox) {
      args.push('--sandbox')
    }

    if (options.timeoutMs && options.timeoutMs > 0) {
      args.push('--print-timeout', `${Math.ceil(options.timeoutMs / 1000)}s`)
    }

    const child = spawn(this.bin, args, {
      cwd: options.cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    })

    let aborted = false
    let timedOut = false
    let stderrText = ''

    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf-8')
      if (stderrText.length > 4000) {
        stderrText = stderrText.slice(-4000)
      }
    })

    const onAbort = () => {
      aborted = true
      killProcessGroup(child.pid)
    }

    if (options.signal?.aborted) {
      onAbort()
    } else {
      options.signal?.addEventListener('abort', onAbort, { once: true })
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    if (options.timeoutMs && options.timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true
        killProcessGroup(child.pid)
      }, options.timeoutMs + 5000)
    }

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once('error', reject)
        child.once('close', (code, signal) => resolve({ code, signal }))
      }
    )

    let sawDone = false
    let sawError = false
    let accumulatedText = ''

    try {
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
      for await (const line of rl) {
        const events = parseAgyStreamLine(line)
        for (const ev of events) {
          if (ev.type === 'delta') {
            accumulatedText += ev.text
          } else if (ev.type === 'done') {
            sawDone = true
          } else if (ev.type === 'error') {
            sawError = true
          }
          yield ev
        }
      }

      const { code, signal } = await exitPromise

      if (aborted) {
        yield { type: 'error', message: '任务已被主动中止（/stop）。' }
      } else if (timedOut) {
        yield {
          type: 'error',
          message: `任务执行超时（超过 ${Math.ceil((options.timeoutMs ?? 0) / 1000)} 秒）。`,
        }
      } else if (!sawDone && !sawError) {
        if (code === 0) {
          yield { type: 'done', finalText: accumulatedText.trim() || '（执行完成，无文本输出）' }
        } else {
          const detail =
            stderrText.trim() || `退出码 ${code ?? 'null'} (signal=${signal ?? 'none'})`
          yield { type: 'error', message: `agy 异常退出：${detail}` }
        }
      }
    } catch (err) {
      killProcessGroup(child.pid)
      const message = err instanceof Error ? err.message : String(err)
      yield { type: 'error', message: `启动 agy 失败：${message}` }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      options.signal?.removeEventListener('abort', onAbort)
    }
  }
}
