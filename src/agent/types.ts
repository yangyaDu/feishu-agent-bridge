import type { ExecutionMode } from '../config'

export type AgentEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type AgentUsage = {
  inputTokens?: number
  outputTokens?: number
  thinkingTokens?: number
  totalTokens?: number
}

export type AgentEvent =
  | { type: 'session'; sessionId: string }
  | { type: 'delta'; text: string }
  | { type: 'tool'; name: string; status: 'running' | 'done'; detail?: string }
  | { type: 'done'; finalText: string; durationSeconds?: number; usage?: AgentUsage }
  | { type: 'aborted'; reason?: string }
  | { type: 'error'; message: string }

export type AgentRunOptions = {
  prompt: string
  cwd: string
  addDirs?: string[]
  sessionId?: string
  mode: ExecutionMode
  model?: string
  effort?: AgentEffort
  timeoutMs?: number
  signal?: AbortSignal
}

export type AgentModelInfo = {
  id: string
  label: string
}

/**
 * 极简 Agent Provider 接口：只负责消息中转与流式事件归一化，
 * 不介入底层 Agent 自身的 Tool Loop 与 Prompt 编排。
 */
export type AgentProvider = {
  readonly name: string
  run(options: AgentRunOptions): AsyncIterable<AgentEvent>
  listModels?(): Promise<AgentModelInfo[]>
}
