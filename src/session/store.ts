import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ExecutionMode } from '../config'

export type SessionRecord = {
  sessionKey: string
  provider: string
  externalSessionId: string | null
  projectKey: string
  mode: ExecutionMode
  turnCount: number
  pendingSummary: string | null
  createdAt: number
  updatedAt: number
}

type SessionRow = {
  session_key: string
  provider: string
  external_session_id: string | null
  project_key: string
  mode: string
  turn_count: number
  pending_summary: string | null
  created_at: number
  updated_at: number
}

const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

const INIT_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  session_key TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL,
  external_session_id TEXT,
  project_key TEXT NOT NULL,
  mode TEXT NOT NULL,
  turn_count INTEGER NOT NULL DEFAULT 0,
  pending_summary TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_processed_events_created_at
  ON processed_events (created_at);
`

export class SessionStore {
  private readonly db: Database

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new Database(dbPath)
    this.db.run('PRAGMA journal_mode = WAL')
    this.db.run(INIT_SQL)
  }

  private mapRow(row: SessionRow): SessionRecord {
    return {
      sessionKey: row.session_key,
      provider: row.provider,
      externalSessionId: row.external_session_id,
      projectKey: row.project_key,
      mode: row.mode === 'execute' ? 'execute' : 'plan',
      turnCount: row.turn_count,
      pendingSummary: row.pending_summary,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private updateFields(sessionKey: string, fields: Record<string, string | number | null>): void {
    const entries = Object.entries({ ...fields, updated_at: Date.now() })
    const setClause = entries.map(([col]) => `${col} = ?`).join(', ')
    const values = entries.map(([, val]) => val)
    this.db.run(`UPDATE sessions SET ${setClause} WHERE session_key = ?`, [...values, sessionKey])
  }

  getSession(sessionKey: string): SessionRecord | null {
    const row = this.db
      .query<SessionRow, [string]>('SELECT * FROM sessions WHERE session_key = ?')
      .get(sessionKey)
    return row ? this.mapRow(row) : null
  }

  getOrCreateSession(
    sessionKey: string,
    defaults: { provider: string; projectKey: string; mode: ExecutionMode }
  ): SessionRecord {
    const existing = this.getSession(sessionKey)
    if (existing) return existing

    const now = Date.now()
    const record: SessionRecord = {
      sessionKey,
      provider: defaults.provider,
      externalSessionId: null,
      projectKey: defaults.projectKey,
      mode: defaults.mode,
      turnCount: 0,
      pendingSummary: null,
      createdAt: now,
      updatedAt: now,
    }

    this.db.run(
      `INSERT INTO sessions (
        session_key, provider, external_session_id, project_key,
        mode, turn_count, pending_summary, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.sessionKey,
        record.provider,
        record.externalSessionId,
        record.projectKey,
        record.mode,
        record.turnCount,
        record.pendingSummary,
        record.createdAt,
        record.updatedAt,
      ]
    )
    return record
  }

  updateExternalSessionId(sessionKey: string, externalSessionId: string): void {
    this.updateFields(sessionKey, { external_session_id: externalSessionId })
  }

  incrementTurn(sessionKey: string): void {
    this.db.run(
      'UPDATE sessions SET turn_count = turn_count + 1, updated_at = ? WHERE session_key = ?',
      [Date.now(), sessionKey]
    )
  }

  resetSession(sessionKey: string, pendingSummary: string | null = null): void {
    this.updateFields(sessionKey, {
      external_session_id: null,
      turn_count: 0,
      pending_summary: pendingSummary,
    })
  }

  clearPendingSummary(sessionKey: string): void {
    this.updateFields(sessionKey, { pending_summary: null })
  }

  setProject(sessionKey: string, projectKey: string): void {
    // 切换项目目录时自动清空底层会话与摘要，避免跨仓库上下文污染
    this.updateFields(sessionKey, {
      project_key: projectKey,
      external_session_id: null,
      turn_count: 0,
      pending_summary: null,
    })
  }

  setMode(sessionKey: string, mode: ExecutionMode): void {
    this.updateFields(sessionKey, { mode })
  }

  setProvider(sessionKey: string, provider: string): void {
    // 切换底层引擎时自动清空旧引擎的会话 ID 与摘要
    this.updateFields(sessionKey, {
      provider,
      external_session_id: null,
      turn_count: 0,
      pending_summary: null,
    })
  }

  /**
   * 原子记录事件 ID，返回 true 表示首次处理，返回 false 表示重复推送应丢弃。
   */
  markEventProcessed(eventId: string): boolean {
    const now = Date.now()
    const inserted = this.db
      .query<{ event_id: string }, [string, number]>(
        'INSERT OR IGNORE INTO processed_events (event_id, created_at) VALUES (?, ?) RETURNING event_id'
      )
      .get(eventId, now)

    if (inserted) {
      // 顺手清理超过 7 天的去重记录
      this.db.run('DELETE FROM processed_events WHERE created_at < ?', [now - EVENT_RETENTION_MS])
      return true
    }
    return false
  }

  close(): void {
    this.db.close()
  }
}
