import { relations, sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const CAPTURE_SOURCE_TYPES = ['text', 'voice'] as const;
export const CAPTURE_STATUSES = ['pending', 'processed', 'failed'] as const;
export const TASK_STATUSES = ['pending', 'in_progress', 'done', 'cancelled'] as const;
export const TASK_PRIORITIES = ['low', 'medium', 'high'] as const;
export const MEMORY_TYPES = ['note', 'idea', 'fact', 'quote', 'reference', 'memory', 'goal'] as const;
export const REMINDER_TARGET_TYPES = [
  'task',
  'event',
  'memory',
  'rule',
  'capture',
  'briefing',
] as const;
export const REMINDER_STATUSES = ['scheduled', 'sending', 'sent', 'cancelled', 'failed'] as const;

const createdAtColumn = () =>
  integer('created_at', { mode: 'timestamp_ms' })
    .notNull()
    .default(sql`(unixepoch() * 1000)`);

export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  telegramId: integer('telegram_id').notNull().unique(),
  timezone: text('timezone').notNull().default('Asia/Tehran'),
  createdAt: createdAtColumn(),
});

export const captures = sqliteTable(
  'captures',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    rawText: text('raw_text').notNull(),
    sourceType: text('source_type', { enum: CAPTURE_SOURCE_TYPES }).notNull().default('text'),
    telegramMessageId: integer('telegram_message_id'),
    telegramFileId: text('telegram_file_id'),
    audioMimeType: text('audio_mime_type'),
    status: text('status', { enum: CAPTURE_STATUSES }).notNull().default('pending'),
    createdAt: createdAtColumn(),
  },
  (table) => [
    index('captures_user_created_idx').on(table.userId, table.createdAt),
    index('captures_telegram_message_idx').on(table.telegramMessageId),
  ],
);

export const telegramCaptures = sqliteTable('telegram_captures', {
  chatId: integer('chat_id').notNull(),
  messageId: integer('message_id').notNull(),
  captureId: integer('capture_id').references(() => captures.id, { onDelete: 'set null' }),
}, (table) => [primaryKey({ columns: [table.chatId, table.messageId] })]);

export const tasks = sqliteTable(
  'tasks',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    captureId: integer('capture_id').references(() => captures.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    status: text('status', { enum: TASK_STATUSES }).notNull().default('pending'),
    priority: text('priority', { enum: TASK_PRIORITIES }).notNull().default('medium'),
    category: text('category'),
    dueAt: integer('due_at', { mode: 'timestamp_ms' }),
    startAt: integer('start_at', { mode: 'timestamp_ms' }),
    endAt: integer('end_at', { mode: 'timestamp_ms' }),
    reminderSentAt: integer('reminder_sent_at', { mode: 'timestamp_ms' }),
    reminderClaimUntil: integer('reminder_claim_until', { mode: 'timestamp_ms' }),
    createdAt: createdAtColumn(),
  },
  (table) => [
    index('tasks_user_status_idx').on(table.userId, table.status),
    index('tasks_due_at_idx').on(table.dueAt),
  ],
);

export const events = sqliteTable(
  'events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    captureId: integer('capture_id').references(() => captures.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    startAt: integer('start_at', { mode: 'timestamp_ms' }).notNull(),
    endAt: integer('end_at', { mode: 'timestamp_ms' }),
    location: text('location'),
    category: text('category'),
    createdAt: createdAtColumn(),
  },
  (table) => [index('events_user_start_idx').on(table.userId, table.startAt)],
);

export const memories = sqliteTable(
  'memories',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    captureId: integer('capture_id').references(() => captures.id, { onDelete: 'set null' }),
    type: text('type', { enum: MEMORY_TYPES }).notNull().default('note'),
    subject: text('subject'),
    content: text('content').notNull(),
    tags: text('tags', { mode: 'json' }).$type<string[]>().notNull().$defaultFn(() => []),
    metadata: text('metadata', { mode: 'json' })
      .$type<Record<string, unknown>>()
      .notNull()
      .$defaultFn(() => ({})),
    createdAt: createdAtColumn(),
  },
  (table) => [index('memories_user_type_idx').on(table.userId, table.type)],
);

export const rules = sqliteTable(
  'rules',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    captureId: integer('capture_id').references(() => captures.id, { onDelete: 'set null' }),
    naturalRule: text('natural_rule').notNull(),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    createdAt: createdAtColumn(),
  },
  (table) => [index('rules_user_active_idx').on(table.userId, table.isActive)],
);

export const reminders = sqliteTable(
  'reminders',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    targetType: text('target_type', { enum: REMINDER_TARGET_TYPES }).notNull(),
    targetId: integer('target_id').notNull(),
    message: text('message').notNull(),
    remindAt: integer('remind_at', { mode: 'timestamp_ms' }).notNull(),
    status: text('status', { enum: REMINDER_STATUSES }).notNull().default('scheduled'),
    deliveryAttempts: integer('delivery_attempts').notNull().default(0),
    deliveryAvailableAt: integer('delivery_available_at', { mode: 'timestamp_ms' }),
    createdAt: createdAtColumn(),
  },
  (table) => [
    index('reminders_due_idx').on(table.status, table.remindAt),
    index('reminders_user_idx').on(table.userId),
    index('reminders_target_idx').on(table.targetType, table.targetId),
  ],
);

export const briefingDeliveries = sqliteTable(
  'briefing_deliveries',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    telegramId: integer('telegram_id').notNull(),
    briefingDate: text('briefing_date').notNull(),
    sentAt: integer('sent_at', { mode: 'timestamp_ms' }),
    claimUntil: integer('claim_until', { mode: 'timestamp_ms' }),
    pendingMessages: text('pending_messages', { mode: 'json' }).$type<string[]>(),
  },
  (table) => [
    uniqueIndex('briefing_deliveries_telegram_date_unique').on(
      table.telegramId,
      table.briefingDate,
    ),
  ],
);

export const usersRelations = relations(users, ({ many }) => ({
  captures: many(captures),
  tasks: many(tasks),
  events: many(events),
  memories: many(memories),
  rules: many(rules),
  reminders: many(reminders),
}));

export const capturesRelations = relations(captures, ({ one, many }) => ({
  user: one(users, {
    fields: [captures.userId],
    references: [users.id],
  }),
  tasks: many(tasks),
  events: many(events),
  memories: many(memories),
  rules: many(rules),
}));

export const tasksRelations = relations(tasks, ({ one }) => ({
  user: one(users, {
    fields: [tasks.userId],
    references: [users.id],
  }),
  capture: one(captures, {
    fields: [tasks.captureId],
    references: [captures.id],
  }),
}));

export const eventsRelations = relations(events, ({ one }) => ({
  user: one(users, {
    fields: [events.userId],
    references: [users.id],
  }),
  capture: one(captures, {
    fields: [events.captureId],
    references: [captures.id],
  }),
}));

export const memoriesRelations = relations(memories, ({ one }) => ({
  user: one(users, {
    fields: [memories.userId],
    references: [users.id],
  }),
  capture: one(captures, {
    fields: [memories.captureId],
    references: [captures.id],
  }),
}));

export const rulesRelations = relations(rules, ({ one }) => ({
  user: one(users, {
    fields: [rules.userId],
    references: [users.id],
  }),
  capture: one(captures, {
    fields: [rules.captureId],
    references: [captures.id],
  }),
}));

export const remindersRelations = relations(reminders, ({ one }) => ({
  user: one(users, {
    fields: [reminders.userId],
    references: [users.id],
  }),
}));

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Capture = typeof captures.$inferSelect;
export type NewCapture = typeof captures.$inferInsert;
export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;
export type Event = typeof events.$inferSelect;
export type NewEvent = typeof events.$inferInsert;
export type Memory = typeof memories.$inferSelect;
export type NewMemory = typeof memories.$inferInsert;
export type Rule = typeof rules.$inferSelect;
export type NewRule = typeof rules.$inferInsert;
export type Reminder = typeof reminders.$inferSelect;
export type NewReminder = typeof reminders.$inferInsert;
export type BriefingDelivery = typeof briefingDeliveries.$inferSelect;
export type NewBriefingDelivery = typeof briefingDeliveries.$inferInsert;

export type CaptureSourceType = (typeof CAPTURE_SOURCE_TYPES)[number];
export type CaptureStatus = (typeof CAPTURE_STATUSES)[number];
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export type MemoryType = (typeof MEMORY_TYPES)[number];
export type ReminderTargetType = (typeof REMINDER_TARGET_TYPES)[number];
export type ReminderStatus = (typeof REMINDER_STATUSES)[number];
