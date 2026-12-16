import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export type LogContext = {
  traceId?: string
  sessionKey?: string
  eventId?: string
  messageId?: string
  [key: string]: unknown
}

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
}

const DEFAULT_LOG_DIR = './data/logs'
const LOG_PREFIX = 'bridge'
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024 // 单文件上限 10 MB
const DEFAULT_RETENTION_DAYS = 14 // 默认保留最近 14 天日志
const DATE_LOG_PATTERN = /^bridge-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/

const readyDirs = new Set<string>()
const lastPrunedDateByDir = new Map<string, string>()

function parseLevel(raw: string | undefined): LogLevel {
  const normalized = raw?.trim().toLowerCase()
  if (
    normalized === 'debug' ||
    normalized === 'info' ||
    normalized === 'warn' ||
    normalized === 'error'
  ) {
    return normalized
  }
  return 'info'
}

export function formatLocalDateKey(date: Date = new Date()): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function resolveDefaultLogDir(): string | null {
  // 单元测试运行期间默认不写生产日志文件，避免污染 data/logs
  if (process.env.NODE_ENV === 'test' || process.argv.some((arg) => arg.includes('.test.'))) {
    return null
  }
  return DEFAULT_LOG_DIR
}

function buildLogFileName(dateKey: string, part: number): string {
  return part === 0 ? `${LOG_PREFIX}-${dateKey}.log` : `${LOG_PREFIX}-${dateKey}.${part}.log`
}

/**
 * 按「日期 + 单文件字节上限」解析当前应写入的日志文件路径：
 * - 当天首个文件：bridge-YYYY-MM-DD.log
 * - 写入后将超过 maxFileBytes 时，自动递增分片号：bridge-YYYY-MM-DD.1.log、.2.log...
 */
export function resolveLogFilePath(
  logDir: string,
  dateKey: string,
  maxFileBytes: number,
  incomingBytes: number
): string {
  let latestPart = 0
  if (existsSync(logDir)) {
    for (const name of readdirSync(logDir)) {
      const match = DATE_LOG_PATTERN.exec(name)
      if (!match || match[1] !== dateKey) continue
      const part = match[2] ? Number.parseInt(match[2], 10) : 0
      if (part > latestPart) latestPart = part
    }
  }

  let candidate = join(logDir, buildLogFileName(dateKey, latestPart))
  if (existsSync(candidate)) {
    const currentSize = statSync(candidate).size
    if (currentSize > 0 && currentSize + incomingBytes > maxFileBytes) {
      candidate = join(logDir, buildLogFileName(dateKey, latestPart + 1))
    }
  }
  return candidate
}

/**
 * 清理超过 retentionDays 天的历史日期日志文件。
 */
export function pruneExpiredLogs(
  logDir: string,
  now: Date,
  retentionDays: number = DEFAULT_RETENTION_DAYS
): void {
  if (!existsSync(logDir)) return
  const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - retentionDays)
  const cutoffKey = formatLocalDateKey(cutoff)

  for (const name of readdirSync(logDir)) {
    const match = DATE_LOG_PATTERN.exec(name)
    if (!match) continue
    if (match[1]! < cutoffKey) {
      try {
        unlinkSync(join(logDir, name))
      } catch {
        // 忽略清理单文件失败
      }
    }
  }
}

function serializeContext(context: LogContext): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(context)) {
    if (value === undefined) continue
    out[key] =
      value instanceof Error
        ? { name: value.name, message: value.message, stack: value.stack }
        : value
  }
  return out
}

function formatConsoleLine(
  timestamp: string,
  level: LogLevel,
  message: string,
  serialized: Record<string, unknown>
): string {
  const tagParts: string[] = []
  if (typeof serialized.traceId === 'string') tagParts.push(`trace=${serialized.traceId}`)
  if (typeof serialized.sessionKey === 'string') tagParts.push(`session=${serialized.sessionKey}`)

  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(serialized)) {
    if (key === 'traceId' || key === 'sessionKey') continue
    rest[key] = value
  }

  const tag = tagParts.length > 0 ? ` [${tagParts.join(' ')}]` : ''
  const extra = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : ''
  return `${timestamp} [${level.toUpperCase()}]${tag} ${message}${extra}`
}

function appendJsonLine(
  logDir: string,
  maxFileBytes: number,
  retentionDays: number,
  now: Date,
  level: LogLevel,
  message: string,
  serialized: Record<string, unknown>
): void {
  try {
    if (!readyDirs.has(logDir)) {
      mkdirSync(logDir, { recursive: true })
      readyDirs.add(logDir)
    }

    const dateKey = formatLocalDateKey(now)
    if (lastPrunedDateByDir.get(logDir) !== dateKey) {
      pruneExpiredLogs(logDir, now, retentionDays)
      lastPrunedDateByDir.set(logDir, dateKey)
    }

    const payload = { ts: now.toISOString(), level, msg: message, ...serialized }
    const line = `${JSON.stringify(payload)}\n`
    const targetPath = resolveLogFilePath(
      logDir,
      dateKey,
      maxFileBytes,
      Buffer.byteLength(line, 'utf-8')
    )
    appendFileSync(targetPath, line, 'utf-8')
  } catch {
    // 日志落盘失败不影响主流程
  }
}

export type LoggerOptions = {
  level?: LogLevel
  logDir?: string | null
  maxFileBytes?: number
  retentionDays?: number
  context?: LogContext
}

export class Logger {
  private readonly level: LogLevel
  private readonly logDir: string | null
  private readonly maxFileBytes: number
  private readonly retentionDays: number
  private readonly baseContext: LogContext

  constructor(options?: LoggerOptions) {
    this.level = options?.level ?? parseLevel(process.env.LOG_LEVEL)
    this.logDir = options?.logDir !== undefined ? options.logDir : resolveDefaultLogDir()
    this.maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    this.retentionDays = options?.retentionDays ?? DEFAULT_RETENTION_DAYS
    this.baseContext = options?.context ?? {}
  }

  child(context: LogContext): Logger {
    return new Logger({
      level: this.level,
      logDir: this.logDir,
      maxFileBytes: this.maxFileBytes,
      retentionDays: this.retentionDays,
      context: { ...this.baseContext, ...context },
    })
  }

  debug(message: string, context?: LogContext): void {
    this.write('debug', message, context)
  }

  info(message: string, context?: LogContext): void {
    this.write('info', message, context)
  }

  warn(message: string, context?: LogContext): void {
    this.write('warn', message, context)
  }

  error(message: string, context?: LogContext): void {
    this.write('error', message, context)
  }

  private write(level: LogLevel, message: string, context?: LogContext): void {
    if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[this.level]) return

    const now = new Date()
    const timestamp = now.toISOString()
    const serialized = serializeContext({ ...this.baseContext, ...context })
    const line = formatConsoleLine(timestamp, level, message, serialized)

    if (level === 'error') {
      console.error(line)
    } else if (level === 'warn') {
      console.warn(line)
    } else {
      console.log(line)
    }

    if (this.logDir) {
      appendJsonLine(
        this.logDir,
        this.maxFileBytes,
        this.retentionDays,
        now,
        level,
        message,
        serialized
      )
    }
  }
}

export function createTraceId(seed?: string): string {
  if (seed && seed.length >= 8) {
    return seed.slice(-8)
  }
  return crypto.randomUUID().slice(0, 8)
}

export const logger = new Logger()
