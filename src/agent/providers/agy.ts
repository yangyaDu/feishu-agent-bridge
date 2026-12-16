import { execFile, spawn } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { promisify } from 'node:util'
import type { AgyExecuteMode } from '../../config'
import { logger } from '../../utils/logger'
import type { AgentEvent, AgentModelInfo, AgentProvider, AgentRunOptions } from '../types'

const execFileAsync = promisify(execFile)
const MODELS_CACHE_TTL_MS = 5 * 60 * 1000
const MODEL_LINE_PATTERN = /^([a-zA-Z0-9][a-zA-Z0-9._-]*)(?:\t+|\s{2,})(.+)$/

export function parseAgyModelsOutput(raw: string): AgentModelInfo[] {
  const models: AgentModelInfo[] = []
  for (const segment of raw.split(/\r?\n/)) {
    // 清理 spinner 使用的 \r 覆盖片段
    const lastPart = segment.split('\r').pop()?.trim() ?? ''
    if (!lastPart || lastPart.startsWith('Fetching')) continue
    const match = MODEL_LINE_PATTERN.exec(lastPart)
    if (match) {
      models.push({ id: match[1]!, label: match[2]!.trim() })
    }
  }
  return models
}

export type AgyProviderConfig = {
  bin?: string
  sandbox?: boolean
  executeMode?: AgyExecuteMode
  skipPermissions?: boolean
}

type RawAgyToolInfo = {
  name?: string
  parameters?: Record<string, unknown>
}

type RawAgyStepUpdate = {
  conversation_id?: string
  state?: string
  step_type?: string
  text_delta?: string
  tool_name?: string
  tool_info?: RawAgyToolInfo
}

type RawAgyUsage = {
  input_tokens?: number
  output_tokens?: number
  thinking_tokens?: number
  total_tokens?: number
}

type RawAgyResult = {
  conversation_id?: string
  status?: string
  response?: string
  error?: string
  duration_seconds?: number
  usage?: RawAgyUsage
}

type RawAgyEvent = {
  event?: string
  conversation_id?: string
  step_update?: RawAgyStepUpdate
  result?: RawAgyResult
}

function summarizeToolDetail(params?: Record<string, unknown>): string | undefined {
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
  return undefined
}

/**
 * 解析 agy --output-format stream-json 的单行 NDJSON 输出。
 */
export function parseAgyStreamLine(line: string): AgentEvent[] {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return []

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
      const detail = summarizeToolDetail(step.tool_info?.parameters)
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
  }, 1500).unref?.()
}

const MODEL_EFFORT_SUFFIX_PATTERN = /-(low|medium|high|xhigh|max)$/i

export function buildAgyArgs(
  options: Pick<
    AgentRunOptions,
    'prompt' | 'sessionId' | 'mode' | 'model' | 'effort' | 'timeoutMs' | 'addDirs'
  >,
  config: { sandbox: boolean; executeMode: AgyExecuteMode; skipPermissions: boolean }
): string[] {
  const args = ['-p', options.prompt, '--output-format', 'stream-json']

  if (options.sessionId) {
    args.push('--conversation', options.sessionId)
  }

  if (options.model) {
    args.push('--model', options.model)
  }

  // agy 中带强度后缀的模型 ID（如 gemini-4-hydrogen-high）与 --effort 互斥，跳过 --effort 避免 CLI 报冲突
  if (options.effort && (!options.model || !MODEL_EFFORT_SUFFIX_PATTERN.test(options.model))) {
    args.push('--effort', options.effort)
  }

  if (options.addDirs) {
    for (const dir of options.addDirs) {
      args.push('--add-dir', dir)
    }
  }

  if (options.mode === 'plan') {
    args.push('--mode', 'plan')
  } else {
    args.push('--mode', config.executeMode)
    if (config.skipPermissions) {
      args.push('--dangerously-skip-permissions')
    }
  }

  if (config.sandbox) {
    args.push('--sandbox')
  }

  if (options.timeoutMs && options.timeoutMs > 0) {
    args.push('--print-timeout', `${Math.ceil(options.timeoutMs / 1000)}s`)
  }

  return args
}

export class AgyProvider implements AgentProvider {
  readonly name = 'agy'
  private readonly bin: string
  private readonly sandbox: boolean
  private readonly executeMode: AgyExecuteMode
  private readonly skipPermissions: boolean
  private modelsCache: { items: AgentModelInfo[]; fetchedAt: number } | null = null

  constructor(config: AgyProviderConfig = {}) {
    this.bin = config.bin ?? 'agy'
    this.sandbox = config.sandbox ?? true
    this.executeMode = config.executeMode ?? 'auto'
    this.skipPermissions = config.skipPermissions ?? false
  }

  async listModels(): Promise<AgentModelInfo[]> {
    const now = Date.now()
    if (this.modelsCache && now - this.modelsCache.fetchedAt < MODELS_CACHE_TTL_MS) {
      return this.modelsCache.items
    }
    try {
      const { stdout } = await execFileAsync(this.bin, ['models'], {
        timeout: 10_000,
        maxBuffer: 256 * 1024,
      })
      const items = parseAgyModelsOutput(stdout)
      if (items.length > 0) {
        this.modelsCache = { items, fetchedAt: now }
      } else {
        logger.warn('[Agy] agy models 未解析出任何模型', {
          stdoutPreview: stdout.slice(0, 300),
        })
      }
      return items
    } catch (err) {
      logger.warn('[Agy] 执行 agy models 失败', { err })
      return this.modelsCache?.items ?? []
    }
  }

  async *run(options: AgentRunOptions): AsyncIterable<AgentEvent> {
    const args = buildAgyArgs(options, {
      sandbox: this.sandbox,
      executeMode: this.executeMode,
      skipPermissions: this.skipPermissions,
    })

    const child = spawn(this.bin, args, {
      cwd: options.cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    })

    let aborted = false
    let timedOut = false
    let stderrText = ''
    let rl: Interface | undefined

    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf-8')
      if (stderrText.length > 4000) {
        stderrText = stderrText.slice(-4000)
      }
    })

    const onAbort = () => {
      aborted = true
      killProcessGroup(child.pid)
      rl?.close()
      child.stdout.destroy()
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
        rl?.close()
        child.stdout.destroy()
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
      rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
      if (aborted) {
        rl.close()
        child.stdout.destroy()
      } else {
        for await (const line of rl) {
          if (aborted) break
          const events = parseAgyStreamLine(line)
          for (const ev of events) {
            if (aborted) break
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
      }

      if (aborted) {
        await Promise.race([
          exitPromise.catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 500)),
        ])
        yield { type: 'aborted', reason: '任务已被主动中止（/stop）。' }
        return
      }

      const { code, signal } = await exitPromise

      if (timedOut) {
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
      if (aborted) {
        yield { type: 'aborted', reason: '任务已被主动中止（/stop）。' }
      } else {
        const message = err instanceof Error ? err.message : String(err)
        yield { type: 'error', message: `启动 agy 失败：${message}` }
      }
    } finally {
      rl?.close()
      if (timeoutHandle) clearTimeout(timeoutHandle)
      options.signal?.removeEventListener('abort', onAbort)
    }
  }
}
