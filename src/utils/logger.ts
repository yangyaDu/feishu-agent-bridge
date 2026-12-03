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

function formatConsoleLine(level: LogLevel, message: string, context: LogContext): string {
  const tagParts: string[] = []
  if (context.traceId) tagParts.push(`trace=${context.traceId}`)
  if (context.sessionKey) tagParts.push(`session=${context.sessionKey}`)

  const rest: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(context)) {
    if (key === 'traceId' || key === 'sessionKey' || value === undefined) continue
    rest[key] =
      value instanceof Error
        ? { name: value.name, message: value.message, stack: value.stack }
        : value
  }

  const tag = tagParts.length > 0 ? ` [${tagParts.join(' ')}]` : ''
  const extra = Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : ''
  return `${new Date().toISOString()} [${level.toUpperCase()}]${tag} ${message}${extra}`
}

export class Logger {
  private readonly level: LogLevel
  private readonly baseContext: LogContext

  constructor(options?: { level?: LogLevel; context?: LogContext }) {
    this.level = options?.level ?? parseLevel(process.env.LOG_LEVEL)
    this.baseContext = options?.context ?? {}
  }

  child(context: LogContext): Logger {
    return new Logger({
      level: this.level,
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

    const line = formatConsoleLine(level, message, { ...this.baseContext, ...context })
    if (level === 'error') {
      console.error(line)
    } else if (level === 'warn') {
      console.warn(line)
    } else {
      console.log(line)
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
