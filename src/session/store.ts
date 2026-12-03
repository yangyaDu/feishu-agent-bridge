import { Database } from 'bun:sqlite'
import { eq, lt, sql } from 'drizzle-orm'
import { drizzle, type BunSQLiteDatabase } from 'drizzle-orm/bun-sqlite'
import { migrate } from 'drizzle-orm/bun-sqlite/migrator'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { ExecutionMode } from '../config'
import * as schema from '../db/schema'
import { processedEvents, sessions } from '../db/schema'

export interface SessionRecord {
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

const EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const MIGRATIONS_FOLDER = resolve(import.meta.dir, '../../drizzle')

export class SessionStore {
  private readonly sqlite: Database
  private readonly db: BunSQLiteDatabase<typeof schema>

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.sqlite = new Database(dbPath)
    this.db = drizzle(this.sqlite, { schema })
    this.db.run(sql`PRAGMA journal_mode = WAL`)
    migrate(this.db, { migrationsFolder: MIGRATIONS_FOLDER })
  }

  private normalizeRow(row: typeof sessions.$inferSelect): SessionRecord {
    return {
      ...row,
      mode: row.mode === 'execute' ? 'execute' : 'plan',
    }
  }

  getSession(sessionKey: string): SessionRecord | null {
    const row = this.db.select().from(sessions).where(eq(sessions.sessionKey, sessionKey)).get()
    return row ? this.normalizeRow(row) : null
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

    this.db.insert(sessions).values(record).run()
    return record
  }

  updateExternalSessionId(sessionKey: string, externalSessionId: string): void {
    this.db
      .update(sessions)
      .set({ externalSessionId, updatedAt: Date.now() })
      .where(eq(sessions.sessionKey, sessionKey))
      .run()
  }

  incrementTurn(sessionKey: string): void {
    this.db
      .update(sessions)
      .set({
        turnCount: sql`${sessions.turnCount} + 1`,
        updatedAt: Date.now(),
      })
      .where(eq(sessions.sessionKey, sessionKey))
      .run()
  }

  resetSession(sessionKey: string, pendingSummary: string | null = null): void {
    this.db
      .update(sessions)
      .set({
        externalSessionId: null,
        turnCount: 0,
        pendingSummary,
        updatedAt: Date.now(),
      })
      .where(eq(sessions.sessionKey, sessionKey))
      .run()
  }

  clearPendingSummary(sessionKey: string): void {
    this.db
      .update(sessions)
      .set({ pendingSummary: null, updatedAt: Date.now() })
      .where(eq(sessions.sessionKey, sessionKey))
      .run()
  }

  setProject(sessionKey: string, projectKey: string): void {
    // 切换项目目录时自动清空底层会话与摘要，避免跨仓库上下文污染
    this.db
      .update(sessions)
      .set({
        projectKey,
        externalSessionId: null,
        turnCount: 0,
        pendingSummary: null,
        updatedAt: Date.now(),
      })
      .where(eq(sessions.sessionKey, sessionKey))
      .run()
  }

  setMode(sessionKey: string, mode: ExecutionMode): void {
    this.db
      .update(sessions)
      .set({ mode, updatedAt: Date.now() })
      .where(eq(sessions.sessionKey, sessionKey))
      .run()
  }

  setProvider(sessionKey: string, provider: string): void {
    // 切换底层引擎时自动清空旧引擎的会话 ID 与摘要
    this.db
      .update(sessions)
      .set({
        provider,
        externalSessionId: null,
        turnCount: 0,
        pendingSummary: null,
        updatedAt: Date.now(),
      })
      .where(eq(sessions.sessionKey, sessionKey))
      .run()
  }

  /**
   * 原子记录事件 ID，返回 true 表示首次处理，返回 false 表示重复推送应丢弃。
   */
  markEventProcessed(eventId: string): boolean {
    const now = Date.now()
    const inserted = this.db
      .insert(processedEvents)
      .values({ eventId, createdAt: now })
      .onConflictDoNothing()
      .returning({ eventId: processedEvents.eventId })
      .get()

    if (inserted) {
      // 顺手清理超过 7 天的去重记录
      this.db
        .delete(processedEvents)
        .where(lt(processedEvents.createdAt, now - EVENT_RETENTION_MS))
        .run()
      return true
    }
    return false
  }

  close(): void {
    this.sqlite.close()
  }
}
