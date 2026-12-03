import { isUndefined, mapValues, omit, omitBy } from 'es-toolkit'
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogContext {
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

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024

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

function serializeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message,
      stack: err.stack,
    }
  }
  return { value: String(err) }
}

function normalizeContext(context: LogContext): Record<string, unknown> {
  return mapValues(omitBy(context, isUndefined), (value) =>
    value instanceof Error ? serializeError(value) : value
  )
}

function formatConsoleLine(
  timestamp: string,
  level: LogLevel,
  message: string,
  context: LogContext
): string {
  const tagParts: string[] = []
  if (context.traceId) tagParts.push(`trace=${context.traceId}`)
  if (context.sessionKey) tagParts.push(`session=${context.sessionKey}`)

  const rest = normalizeContext(omit(context, ['traceId', 'sessionKey']))
  const tag = tagParts.length > 0 ? ` [${tagParts.join(' ')}]` : ''
  const extra = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : ''
  return `${timestamp} [${level.toUpperCase()}]${tag} ${message}${extra}`
}

export class Logger {
  private readonly level: LogLevel
  private readonly logFilePath: string | null
  private readonly baseContext: LogContext
  private dirReady = false

  constructor(options?: { level?: LogLevel; logFilePath?: string | null; context?: LogContext }) {
    this.level = options?.level ?? parseLevel(process.env.LOG_LEVEL)
    const envFile = process.env.LOG_FILE?.trim()
    if (options?.logFilePath !== undefined) {
      this.logFilePath = options.logFilePath
    } else if (envFile === 'none' || envFile === 'false') {
      this.logFilePath = null
    } else {
      this.logFilePath = envFile || './data/bridge.log'
    }
    this.baseContext = options?.context ?? {}
  }

  child(context: LogContext): Logger {
    return new Logger({
      level: this.level,
      logFilePath: this.logFilePath,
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

    const merged: LogContext = { ...this.baseContext, ...context }
    const timestamp = new Date().toISOString()
    const line = formatConsoleLine(timestamp, level, message, merged)

    if (level === 'error') {
      console.error(line)
    } else if (level === 'warn') {
      console.warn(line)
    } else {
      console.log(line)
    }

    this.appendToFile(timestamp, level, message, merged)
  }

  private appendToFile(
    timestamp: string,
    level: LogLevel,
    message: string,
    context: LogContext
  ): void {
    if (!this.logFilePath) return

    try {
      if (!this.dirReady) {
        mkdirSync(dirname(this.logFilePath), { recursive: true })
        this.dirReady = true
      }

      if (existsSync(this.logFilePath) && statSync(this.logFilePath).size >= DEFAULT_MAX_BYTES) {
        renameSync(this.logFilePath, `${this.logFilePath}.1`)
      }

      const payload = {
        ts: timestamp,
        level,
        msg: message,
        ...normalizeContext(context),
      }

      appendFileSync(this.logFilePath, `${JSON.stringify(payload)}\n`, 'utf-8')
    } catch {
      // 日志落盘失败不应影响主业务流程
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
