import type { AgentUsage } from '../agent/types'
import type { ExecutionMode } from '../config'
import type { IncomingFeishuMessage } from '../feishu/client'

export const COMPACT_PROMPT = [
  '请将我们目前为止的对话上下文压缩成一份精炼的中文交接摘要，控制在 500 字以内，供后续新会话无缝继续。',
  '请仅输出摘要正文（不要寒暄），包含以下要点：',
  '1. 当前目标与已完成事项',
  '2. 涉及的关键文件路径、符号或命令结论',
  '3. 尚未解决的问题与下一步建议',
].join('\n')

export type ToolTimelineItem = {
  name: string
  detail?: string
  status: 'running' | 'done'
  startedAt: number
  durationMs?: number
}

export function formatEventTimeline(items: ToolTimelineItem[], maxVisible = 8): string {
  if (items.length === 0) return ''
  const hiddenCount = Math.max(0, items.length - maxVisible)
  const visible = items.slice(-maxVisible)
  const lines = visible.map((item) => {
    const icon = item.status === 'running' ? '⏳' : '✅'
    const detail = item.detail ? ` \`${item.detail}\`` : ''
    const duration =
      item.status === 'done' && typeof item.durationMs === 'number'
        ? ` (${(item.durationMs / 1000).toFixed(1)}s)`
        : ''
    return `- ${icon} \`${item.name}\`${detail}${duration}`
  })
  if (hiddenCount > 0) {
    lines.unshift(`- … 前置已完成 ${hiddenCount} 步`)
  }
  return `**💭 执行过程（共 ${items.length} 步）**\n${lines.join('\n')}`
}

function formatTokenCount(count: number): string {
  if (count >= 1000) {
    return `${(count / 1000).toFixed(1)}k`
  }
  return String(count)
}

export function formatUsageText(usage?: AgentUsage): string | null {
  if (!usage) return null
  const total = usage.totalTokens
  const detailParts: string[] = []
  if (typeof usage.inputTokens === 'number' && usage.inputTokens > 0) {
    detailParts.push(`in ${formatTokenCount(usage.inputTokens)}`)
  }
  if (typeof usage.outputTokens === 'number' && usage.outputTokens > 0) {
    detailParts.push(`out ${formatTokenCount(usage.outputTokens)}`)
  }
  if (typeof usage.thinkingTokens === 'number' && usage.thinkingTokens > 0) {
    detailParts.push(`think ${formatTokenCount(usage.thinkingTokens)}`)
  }

  if (typeof total === 'number' && total > 0) {
    return detailParts.length > 0
      ? `Tokens: ${formatTokenCount(total)} (${detailParts.join(' / ')})`
      : `Tokens: ${formatTokenCount(total)}`
  }
  if (detailParts.length > 0) {
    return `Tokens: ${detailParts.join(' / ')}`
  }
  return null
}

export function formatUsageFooter(params: {
  provider: string
  projectKey: string
  projectPath: string
  mode: ExecutionMode
  sessionId?: string | null
  stepCount?: number
  durationSeconds?: number
  usage?: AgentUsage
  traceId?: string
}): string {
  const parts: string[] = [
    `引擎: ${params.provider}`,
    `项目: ${params.projectKey} (${params.projectPath})`,
    `模式: ${params.mode}`,
  ]
  if (params.sessionId) {
    parts.push(`会话: ${params.sessionId.slice(0, 8)}`)
  }
  if (typeof params.stepCount === 'number' && params.stepCount > 0) {
    parts.push(`步骤: ${params.stepCount} 步`)
  }
  if (typeof params.durationSeconds === 'number') {
    parts.push(`耗时: ${params.durationSeconds.toFixed(1)}s`)
  }
  const usageText = formatUsageText(params.usage)
  if (usageText) {
    parts.push(usageText)
  }
  if (params.traceId) {
    parts.push(`Trace: ${params.traceId}`)
  }
  return parts.join(' | ')
}

export function buildSessionKey(
  msg: Pick<IncomingFeishuMessage, 'chatType' | 'chatId' | 'rootId' | 'messageId'>
): string {
  if (msg.chatType === 'p2p') {
    return `p2p:${msg.chatId}`
  }
  return `thread:${msg.chatId}:${msg.rootId || msg.messageId}`
}
