#!/usr/bin/env bun
import { Database } from 'bun:sqlite'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

type LogEntry = {
  ts: string
  level: string
  msg: string
  traceId?: string
  sessionKey?: string
  eventId?: string
  messageId?: string
  err?: { name?: string; message?: string; stack?: string } | string
  [key: string]: unknown
}

type SessionRow = {
  session_key: string
  provider: string
  external_session_id: string | null
  project_key: string
  mode: string
  turn_count: number
  pending_summary: string | null
  updated_at: number
}

type EventRow = {
  event_id: string
  created_at: number
}

const REPO_ROOT = resolve(import.meta.dir, '../../../..')

function parseArgs(argv: string[]) {
  const args = {
    trace: '',
    recent: 0,
    errors: 0,
    health: false,
    json: false,
    logPath: resolve(REPO_ROOT, 'data/logs'),
    dbPath: resolve(REPO_ROOT, 'data/bridge.sqlite'),
    lockPath: resolve(REPO_ROOT, 'data/bridge.lock'),
  }

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--trace' && argv[i + 1]) {
      args.trace = argv[++i]!.trim()
    } else if (token === '--recent') {
      const next = argv[i + 1]
      const parsed = next && !next.startsWith('--') ? Number.parseInt(argv[++i]!, 10) : 10
      args.recent = Number.isFinite(parsed) && parsed > 0 ? parsed : 10
    } else if (token === '--errors') {
      const next = argv[i + 1]
      const parsed = next && !next.startsWith('--') ? Number.parseInt(argv[++i]!, 10) : 15
      args.errors = Number.isFinite(parsed) && parsed > 0 ? parsed : 15
    } else if (token === '--health') {
      args.health = true
    } else if (token === '--json') {
      args.json = true
    } else if (token === '--log' && argv[i + 1]) {
      args.logPath = resolve(argv[++i]!)
    } else if (token === '--db' && argv[i + 1]) {
      args.dbPath = resolve(argv[++i]!)
    } else if (token === '--lock' && argv[i + 1]) {
      args.lockPath = resolve(argv[++i]!)
    }
  }

  if (!args.trace && !args.recent && !args.errors && !args.health) {
    args.recent = 10
  }
  return args
}

const DATE_LOG_PATTERN = /^bridge-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/

function listLogFiles(logPath: string): string[] {
  if (!existsSync(logPath)) {
    const legacy = resolve(REPO_ROOT, 'data/bridge.log')
    return existsSync(legacy) ? [legacy] : []
  }

  if (statSync(logPath).isDirectory()) {
    const matched: Array<{ path: string; date: string; part: number }> = []
    for (const name of readdirSync(logPath)) {
      const m = DATE_LOG_PATTERN.exec(name)
      if (!m) continue
      matched.push({
        path: join(logPath, name),
        date: m[1]!,
        part: m[2] ? Number.parseInt(m[2], 10) : 0,
      })
    }
    matched.sort((a, b) => (a.date !== b.date ? a.date.localeCompare(b.date) : a.part - b.part))
    return matched.map((item) => item.path)
  }

  return [`${logPath}.1`, logPath].filter((p) => existsSync(p))
}

function readJsonlLogs(logPath: string): LogEntry[] {
  const candidates = listLogFiles(logPath)
  const entries: LogEntry[] = []

  for (const file of candidates) {
    const raw = readFileSync(file, 'utf-8')
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || !trimmed.startsWith('{')) continue
      try {
        const parsed = JSON.parse(trimmed) as LogEntry
        if (parsed && typeof parsed.msg === 'string') {
          entries.push(parsed)
        }
      } catch {
        // 忽略损坏行
      }
    }
  }
  return entries
}

function checkProcessHealth(lockPath: string, logPath: string) {
  let pid: number | null = null
  let alive = false
  if (existsSync(lockPath)) {
    const parsed = Number.parseInt(readFileSync(lockPath, 'utf-8').trim(), 10)
    if (Number.isInteger(parsed) && parsed > 0) {
      pid = parsed
      try {
        process.kill(pid, 0)
        alive = true
      } catch {
        alive = false
      }
    }
  }

  const logFiles = listLogFiles(logPath)
  const latestLogFile = logFiles[logFiles.length - 1]
  const logStat = latestLogFile && existsSync(latestLogFile) ? statSync(latestLogFile) : null
  return {
    lockPath,
    pid,
    processAlive: alive,
    logExists: Boolean(logStat),
    logSizeBytes: logStat?.size ?? 0,
    logUpdatedAt: logStat ? logStat.mtime.toISOString() : null,
  }
}

function openReadonlyDb(dbPath: string): Database | null {
  if (!existsSync(dbPath)) return null
  try {
    return new Database(dbPath, { readonly: true })
  } catch {
    return null
  }
}

function fmtLocalTime(msOrIso: number | string): string {
  const d = typeof msOrIso === 'number' ? new Date(msOrIso) : new Date(msOrIso)
  if (Number.isNaN(d.getTime())) return String(msOrIso)
  return d.toLocaleString('zh-CN', { hour12: false })
}

function extractErrSummary(err: LogEntry['err']): string {
  if (!err) return ''
  if (typeof err === 'string') return err
  return err.message || err.name || JSON.stringify(err)
}

function inspectTrace(
  traceQuery: string,
  entries: LogEntry[],
  db: Database | null,
  health: ReturnType<typeof checkProcessHealth>,
  asJson: boolean
) {
  const matchedLogs = entries.filter(
    (e) =>
      e.traceId === traceQuery ||
      e.eventId === traceQuery ||
      e.messageId === traceQuery ||
      (typeof e.eventId === 'string' && e.eventId.endsWith(traceQuery))
  )

  const sessionKeys = Array.from(
    new Set(matchedLogs.map((e) => e.sessionKey).filter((s): s is string => Boolean(s)))
  )

  let matchedEvents: EventRow[] = []
  let matchedSessions: SessionRow[] = []

  if (db) {
    matchedEvents = db
      .query<EventRow, [string, string]>(
        'SELECT event_id, created_at FROM processed_events WHERE event_id = ? OR event_id LIKE ? ORDER BY created_at DESC LIMIT 5'
      )
      .all(traceQuery, `%${traceQuery}`)

    if (sessionKeys.length > 0) {
      const placeholders = sessionKeys.map(() => '?').join(', ')
      matchedSessions = db
        .query<SessionRow, string[]>(
          `SELECT * FROM sessions WHERE session_key IN (${placeholders})`
        )
        .all(...sessionKeys)
    } else {
      matchedSessions = db
        .query<SessionRow, []>('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT 3')
        .all()
    }
  }

  const report = {
    query: traceQuery,
    health,
    logCount: matchedLogs.length,
    timeline: matchedLogs,
    processedEvents: matchedEvents.map((e) => ({
      eventId: e.event_id,
      receivedAt: fmtLocalTime(e.created_at),
    })),
    sessions: matchedSessions.map((s) => ({
      sessionKey: s.session_key,
      provider: s.provider,
      projectKey: s.project_key,
      mode: s.mode,
      externalSessionId: s.external_session_id,
      turnCount: s.turn_count,
      hasPendingSummary: Boolean(s.pending_summary),
      updatedAt: fmtLocalTime(s.updated_at),
    })),
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  console.log(`=== Trace 诊断报告: ${traceQuery} ===`)
  console.log(
    `服务状态: PID=${health.pid ?? '无'} (${health.processAlive ? '运行中' : '未运行'}) | 日志更新=${health.logUpdatedAt ? fmtLocalTime(health.logUpdatedAt) : '无日志文件'}`
  )
  console.log('')

  console.log(`[1] 日志时间线 (共 ${matchedLogs.length} 条):`)
  if (matchedLogs.length === 0) {
    console.log('  (未在日志文件中匹配到该 traceId / eventId / messageId)')
  } else {
    for (const item of matchedLogs) {
      const extra: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(item)) {
        if (['ts', 'level', 'msg', 'traceId', 'err'].includes(k)) continue
        extra[k] = v
      }
      const extraStr = Object.keys(extra).length > 0 ? ` ${JSON.stringify(extra)}` : ''
      console.log(
        `  - ${fmtLocalTime(item.ts)} [${item.level.toUpperCase()}] ${item.msg}${extraStr}`
      )
      if (item.err) {
        console.log(`    ERROR: ${extractErrSummary(item.err)}`)
        if (typeof item.err === 'object' && item.err.stack) {
          const topStack = item.err.stack.split('\n').slice(0, 4).join('\n    ')
          console.log(`    ${topStack}`)
        }
      }
    }
  }
  console.log('')

  console.log(`[2] SQLite 去重表匹配 (共 ${report.processedEvents.length} 条):`)
  if (report.processedEvents.length === 0) {
    console.log('  (未命中 processed_events，可能未到达 MessageRouter 或已被 7 天清理)')
  } else {
    for (const ev of report.processedEvents) {
      console.log(`  - eventId=${ev.eventId} | receivedAt=${ev.receivedAt}`)
    }
  }
  console.log('')

  console.log(`[3] 相关会话状态 (${sessionKeys.length > 0 ? '按 trace 匹配' : '最近活跃会话'}):`)
  if (report.sessions.length === 0) {
    console.log('  (无会话记录)')
  } else {
    for (const s of report.sessions) {
      console.log(
        `  - ${s.sessionKey} | project=${s.projectKey} | provider=${s.provider} | mode=${s.mode} | turns=${s.turnCount} | extSession=${s.externalSessionId ?? 'null'} | updated=${s.updatedAt}`
      )
    }
  }
}

function inspectRecent(limit: number, entries: LogEntry[], asJson: boolean) {
  const byTrace = new Map<string, LogEntry[]>()
  for (const e of entries) {
    if (!e.traceId) continue
    const list = byTrace.get(e.traceId) ?? []
    list.push(e)
    byTrace.set(e.traceId, list)
  }

  const summaries = Array.from(byTrace.entries())
    .map(([traceId, logs]) => {
      const first = logs[0]!
      const last = logs[logs.length - 1]!
      const hasError = logs.some((l) => l.level === 'error')
      const hasWarn = logs.some((l) => l.level === 'warn')
      const status = hasError ? 'ERROR' : hasWarn ? 'WARN' : 'OK'
      const lastErr = [...logs].reverse().find((l) => l.err)?.err
      return {
        traceId,
        startedAt: first.ts,
        lastAt: last.ts,
        status,
        count: logs.length,
        lastMsg: last.msg,
        error: extractErrSummary(lastErr),
      }
    })
    .slice(-limit)
    .reverse()

  if (asJson) {
    console.log(JSON.stringify(summaries, null, 2))
    return
  }

  console.log(`=== 最近 ${summaries.length} 条 Trace 汇总 ===`)
  if (summaries.length === 0) {
    console.log('  (暂无带 traceId 的日志记录)')
    return
  }
  for (const s of summaries) {
    const errPart = s.error ? ` | err=${s.error}` : ''
    console.log(
      `- [${s.status}] trace=${s.traceId} | ${fmtLocalTime(s.startedAt)} | ${s.count}条 | ${s.lastMsg}${errPart}`
    )
  }
}

function inspectErrors(limit: number, entries: LogEntry[], asJson: boolean) {
  const errs = entries
    .filter((e) => e.level === 'error' || e.level === 'warn')
    .slice(-limit)
    .reverse()

  if (asJson) {
    console.log(JSON.stringify(errs, null, 2))
    return
  }

  console.log(`=== 最近 ${errs.length} 条 WARN/ERROR 日志 ===`)
  if (errs.length === 0) {
    console.log('  (暂无 WARN/ERROR 记录)')
    return
  }
  for (const e of errs) {
    const tracePart = e.traceId ? ` trace=${e.traceId}` : ''
    const errPart = e.err ? ` | ${extractErrSummary(e.err)}` : ''
    console.log(`- ${fmtLocalTime(e.ts)} [${e.level.toUpperCase()}]${tracePart} ${e.msg}${errPart}`)
  }
}

function inspectHealth(
  health: ReturnType<typeof checkProcessHealth>,
  db: Database | null,
  asJson: boolean
) {
  let latestEvents: EventRow[] = []
  let sessions: SessionRow[] = []
  if (db) {
    latestEvents = db
      .query<EventRow, []>(
        'SELECT event_id, created_at FROM processed_events ORDER BY created_at DESC LIMIT 5'
      )
      .all()
    sessions = db
      .query<SessionRow, []>('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT 5')
      .all()
  }

  const report = {
    health,
    latestEvents: latestEvents.map((e) => ({
      eventId: e.event_id,
      traceId: e.event_id.slice(-8),
      receivedAt: fmtLocalTime(e.created_at),
    })),
    sessions: sessions.map((s) => ({
      sessionKey: s.session_key,
      projectKey: s.project_key,
      provider: s.provider,
      mode: s.mode,
      turnCount: s.turn_count,
      updatedAt: fmtLocalTime(s.updated_at),
    })),
  }

  if (asJson) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  console.log('=== Bridge 服务健康检查 ===')
  console.log(
    `进程: PID=${health.pid ?? '无'} (${health.processAlive ? '运行中' : '未运行'}) | 日志: ${health.logExists ? `${health.logSizeBytes} bytes, 更新于 ${fmtLocalTime(health.logUpdatedAt!)}` : '不存在'}`
  )
  console.log('\n最近到达的事件 (processed_events):')
  for (const ev of report.latestEvents) {
    console.log(`  - trace=${ev.traceId} | eventId=${ev.eventId} | ${ev.receivedAt}`)
  }
  console.log('\n最近活跃会话 (sessions):')
  for (const s of report.sessions) {
    console.log(
      `  - ${s.sessionKey} | project=${s.projectKey} | provider=${s.provider} | mode=${s.mode} | turns=${s.turnCount} | ${s.updatedAt}`
    )
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const health = checkProcessHealth(args.lockPath, args.logPath)
  const db = openReadonlyDb(args.dbPath)

  try {
    if (args.health) {
      inspectHealth(health, db, args.json)
      return
    }
    const entries = readJsonlLogs(args.logPath)
    if (args.trace) {
      inspectTrace(args.trace, entries, db, health, args.json)
    } else if (args.errors > 0) {
      inspectErrors(args.errors, entries, args.json)
    } else {
      inspectRecent(args.recent, entries, args.json)
    }
  } finally {
    db?.close()
  }
}

main()
