import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const sessions = sqliteTable('sessions', {
  sessionKey: text('session_key').primaryKey(),
  provider: text('provider').notNull(),
  externalSessionId: text('external_session_id'),
  projectKey: text('project_key').notNull(),
  mode: text('mode').notNull(),
  turnCount: integer('turn_count').notNull().default(0),
  pendingSummary: text('pending_summary'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
})

export const processedEvents = sqliteTable(
  'processed_events',
  {
    eventId: text('event_id').primaryKey(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [index('idx_processed_events_created_at').on(table.createdAt)]
)
