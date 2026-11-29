import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import {
  captures,
  events,
  memories,
  reminders,
  rules,
  tasks,
  telegramCaptures,
  users,
  type Capture,
  type CaptureSourceType,
  type CaptureStatus,
  type Event,
  type Memory,
  type MemoryType,
  type Reminder,
  type Rule,
  type Task,
  type TaskPriority,
  type TaskStatus,
  type User,
} from '../db/schema.js';

export interface TaskInput {
  title: string;
  status?: TaskStatus;
  priority?: TaskPriority;
  category?: string | null;
  dueAt?: Date | null;
  startAt?: Date | null;
  endAt?: Date | null;
}

export interface EventInput {
  title: string;
  startAt: Date;
  endAt?: Date | null;
  location?: string | null;
  category?: string | null;
}

export interface MemoryInput {
  type?: MemoryType;
  subject?: string | null;
  content: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export interface RuleInput {
  naturalRule: string;
  isActive?: boolean;
}

export interface ReminderInput {
  message: string;
  remindAt: Date;
}

export interface CaptureBundleInput {
  telegramId: number;
  rawText: string;
  sourceType?: CaptureSourceType;
  telegramMessageId?: number | null;
  status?: CaptureStatus;
  timezone?: string;
  tasks?: TaskInput[];
  events?: EventInput[];
  memories?: MemoryInput[];
  rules?: RuleInput[];
  reminders?: ReminderInput[];
}

export interface CaptureBundle {
  user: User;
  capture: Capture;
  tasks: Task[];
  events: Event[];
  memories: Memory[];
  rules: Rule[];
  reminders: Reminder[];
}

const resolveCaptureUser = (db: Database, telegramId: number, timezone?: string): User => {
  const user = db.select().from(users).where(eq(users.telegramId, telegramId)).get()
    ?? db.insert(users).values({ telegramId, timezone }).returning().get();

  if (!user) {
    throw new Error('Unable to persist capture owner');
  }
  return user;
};

const unresolvedCapture = (captureId: number) => and(
  eq(captures.id, captureId),
  inArray(captures.status, ['pending', 'failed']),
);

type TelegramCaptureInput = Pick<CaptureBundleInput, 'sourceType' | 'timezone'> & {
  telegramId: number;
  chatId: number;
  messageId: number;
  rawText: string;
  createdAt: Date;
  telegramFileId?: string;
  audioMimeType?: string;
};

export const reserveTelegramCapture = (db: Database, input: TelegramCaptureInput): Capture | null =>
  db.transaction((tx) => {
    const existing = tx.select({ messageId: telegramCaptures.messageId }).from(telegramCaptures)
      .where(and(eq(telegramCaptures.chatId, input.chatId), eq(telegramCaptures.messageId, input.messageId)))
      .get();
    if (existing) return null;

    const user = resolveCaptureUser(tx, input.telegramId, input.timezone);
    const capture = tx.insert(captures).values({
      userId: user.id,
      rawText: input.rawText,
      sourceType: input.sourceType,
      telegramMessageId: input.messageId,
      telegramFileId: input.telegramFileId,
      audioMimeType: input.audioMimeType,
      createdAt: input.createdAt,
      status: 'pending',
    }).returning().get();
    if (!capture) throw new Error('Unable to persist capture');

    tx.insert(telegramCaptures).values({
      chatId: input.chatId, messageId: input.messageId, captureId: capture.id,
    }).run();
    return capture;
  }, { behavior: 'immediate' });

export const findRecoverableCapture = (db: Database, telegramId: number): Capture | undefined =>
  db.select({ capture: captures }).from(captures)
    .innerJoin(users, eq(captures.userId, users.id))
    .where(and(eq(users.telegramId, telegramId), inArray(captures.status, ['pending', 'failed'])))
    .orderBy(desc(captures.id)).get()?.capture;

export const saveCaptureTranscript = (db: Database, captureId: number, rawText: string): boolean =>
  db.update(captures).set({ rawText, telegramFileId: null, audioMimeType: null })
    .where(unresolvedCapture(captureId)).run().changes > 0;

export const failCapture = (db: Database, captureId: number): boolean =>
  db.update(captures).set({ status: 'failed' }).where(unresolvedCapture(captureId)).run().changes > 0;

const writeCaptureBundle = (db: Database, input: CaptureBundleInput, captureId?: number): CaptureBundle | null =>
  db.transaction((tx) => {
    const user = resolveCaptureUser(tx, input.telegramId, input.timezone);

    const capture = captureId !== undefined
      ? tx.update(captures).set({ status: 'processed' })
        .where(and(unresolvedCapture(captureId), eq(captures.userId, user.id)))
        .returning().get()
      : tx
      .insert(captures)
      .values({
        userId: user.id,
        rawText: input.rawText,
        sourceType: input.sourceType ?? 'text',
        telegramMessageId: input.telegramMessageId ?? null,
        status: input.status ?? 'processed',
      })
      .returning()
      .get();

    if (!capture) {
      return null;
    }

    const createdTasks: Task[] =
      input.tasks && input.tasks.length > 0
        ? tx
            .insert(tasks)
            .values(
              input.tasks.map((task) => ({
                userId: user.id,
                captureId: capture.id,
                title: task.title,
                status: task.status ?? 'pending',
                priority: task.priority ?? 'medium',
                category: task.category ?? null,
                dueAt: task.dueAt ?? null,
                startAt: task.startAt ?? null,
                endAt: task.endAt ?? null,
              })),
            )
            .returning()
            .all()
        : [];

    const createdEvents: Event[] =
      input.events && input.events.length > 0
        ? tx
            .insert(events)
            .values(
              input.events.map((event) => ({
                userId: user.id,
                captureId: capture.id,
                title: event.title,
                startAt: event.startAt,
                endAt: event.endAt ?? null,
                location: event.location ?? null,
                category: event.category ?? null,
              })),
            )
            .returning()
            .all()
        : [];

    const createdMemories: Memory[] =
      input.memories && input.memories.length > 0
        ? tx
            .insert(memories)
            .values(
              input.memories.map((memory) => ({
                userId: user.id,
                captureId: capture.id,
                type: memory.type ?? 'note',
                subject: memory.subject ?? null,
                content: memory.content,
                tags: memory.tags ?? [],
                metadata: memory.metadata ?? {},
              })),
            )
            .returning()
            .all()
        : [];

    const createdRules: Rule[] =
      input.rules && input.rules.length > 0
        ? tx
            .insert(rules)
            .values(
              input.rules.map((rule) => ({
                userId: user.id,
                captureId: capture.id,
                naturalRule: rule.naturalRule,
                isActive: rule.isActive ?? true,
              })),
            )
            .returning()
            .all()
        : [];

    const createdReminders: Reminder[] =
      input.reminders && input.reminders.length > 0
        ? tx
            .insert(reminders)
            .values(
              input.reminders.map((reminder) => ({
                userId: user.id,
                targetType: 'capture' as const,
                targetId: capture.id,
                message: reminder.message,
                remindAt: reminder.remindAt,
              })),
            )
            .returning()
            .all()
        : [];

    return {
      user,
      capture,
      tasks: createdTasks,
      events: createdEvents,
      memories: createdMemories,
      rules: createdRules,
      reminders: createdReminders,
    };
  }, { behavior: 'immediate' });

export const saveCaptureBundle = (db: Database, input: CaptureBundleInput): CaptureBundle => {
  const bundle = writeCaptureBundle(db, input);
  if (!bundle) throw new Error('Unable to persist capture');
  return bundle;
};

export const completeTelegramCapture = (db: Database, captureId: number, input: CaptureBundleInput): CaptureBundle | null =>
  writeCaptureBundle(db, input, captureId);

export interface CaptureOwnership {
  captureId: number;
  telegramId: number;
}

export interface UndoCaptureResult {
  capture: Capture;
  deletedEntities: number;
}

export interface CompleteCaptureTasksResult {
  capture: Capture;
  completedTaskIds: number[];
}

export const undoCaptureBundle = (
  db: Database,
  input: CaptureOwnership,
): UndoCaptureResult | null =>
  db.transaction((tx) => {
    const user = tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.telegramId, input.telegramId))
      .get();

    if (!user) {
      return null;
    }

    const capture = tx
      .select()
      .from(captures)
      .where(and(eq(captures.id, input.captureId), eq(captures.userId, user.id)))
      .get();

    if (!capture) {
      return null;
    }

    const deletedTasks = tx
      .delete(tasks)
      .where(and(eq(tasks.captureId, capture.id), eq(tasks.userId, user.id)))
      .run();
    const deletedEvents = tx
      .delete(events)
      .where(and(eq(events.captureId, capture.id), eq(events.userId, user.id)))
      .run();
    const deletedMemories = tx
      .delete(memories)
      .where(and(eq(memories.captureId, capture.id), eq(memories.userId, user.id)))
      .run();
    const deletedRules = tx
      .delete(rules)
      .where(and(eq(rules.captureId, capture.id), eq(rules.userId, user.id)))
      .run();
    const deletedReminders = tx
      .delete(reminders)
      .where(
        and(
          eq(reminders.userId, user.id),
          eq(reminders.targetType, 'capture'),
          eq(reminders.targetId, capture.id),
        ),
      )
      .run();

    tx.delete(captures)
      .where(and(eq(captures.id, capture.id), eq(captures.userId, user.id)))
      .run();

    return {
      capture,
      deletedEntities:
        deletedTasks.changes +
        deletedEvents.changes +
        deletedMemories.changes +
        deletedRules.changes +
        deletedReminders.changes,
    };
  });

export const completeCaptureTasks = (
  db: Database,
  input: CaptureOwnership,
): CompleteCaptureTasksResult | null =>
  db.transaction((tx) => {
    const user = tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.telegramId, input.telegramId))
      .get();

    if (!user) {
      return null;
    }

    const capture = tx
      .select()
      .from(captures)
      .where(and(eq(captures.id, input.captureId), eq(captures.userId, user.id)))
      .get();

    if (!capture) {
      return null;
    }

    const completed = tx
      .update(tasks)
      .set({ status: 'done' })
      .where(
        and(
          eq(tasks.captureId, capture.id),
          eq(tasks.userId, user.id),
          inArray(tasks.status, ['pending', 'in_progress']),
        ),
      )
      .returning({ id: tasks.id })
      .all();

    return {
      capture,
      completedTaskIds: completed.map((task) => task.id),
    };
  });

export const getActiveRules = (db: Database, telegramId: number): string[] => {
  const user = db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.telegramId, telegramId))
    .get();

  if (!user) {
    return [];
  }

  return db
    .select({ naturalRule: rules.naturalRule })
    .from(rules)
    .where(and(eq(rules.userId, user.id), eq(rules.isActive, true)))
    .orderBy(asc(rules.createdAt), asc(rules.id))
    .all()
    .map((rule) => rule.naturalRule);
};
