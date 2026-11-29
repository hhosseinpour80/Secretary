import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or } from 'drizzle-orm';
import cron from 'node-cron';
import type { Database } from '../db/index.js';
import { tasks, users, type Task, type TaskStatus } from '../db/schema.js';
import { DELIVERY_LEASE_MS } from '../services/scheduler.js';
import {
  formatJalaliDate,
  formatJalaliTime,
  TEHRAN_TIME_ZONE,
} from '../services/time.js';
import { escapeHtml } from './formatters.js';
import type { CronJobHandle, CronRegistrar } from './scheduler.js';

export const HOURLY_REMINDER_CRON = '* * * * *';
export const TASK_REMINDER_BATCH_LIMIT = 100;

const ACTIVE_TASK_STATUSES: TaskStatus[] = ['pending', 'in_progress'];
const MINUTE_MS = 60_000;

export interface HourlyReminderDependencies {
  db: Database;
  telegramIds: readonly number[];
  sendMessage: (telegramId: number, text: string) => Promise<void>;
  now?: () => Date;
  timeZone?: string;
  scheduleCron?: CronRegistrar;
}

export interface HourlyReminderRunResult {
  sent: number;
  failed: number;
}

export interface HourlyReminderScheduler {
  start: () => void;
  stop: () => Promise<void>;
  runDueReminders: (now?: Date) => Promise<HourlyReminderRunResult>;
}

export interface DueTaskReminder {
  task: Task;
  telegramId: number;
}

const defaultCronRegistrar: CronRegistrar = (expression, task, options) =>
  cron.schedule(expression, task, options);

const getMinuteEnd = (now: Date): Date =>
  new Date(Math.floor(now.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS);

const canClaimReminder = (now: Date) => and(
  inArray(tasks.status, ACTIVE_TASK_STATUSES), lt(tasks.dueAt, getMinuteEnd(now)),
  isNull(tasks.reminderSentAt), or(isNull(tasks.reminderClaimUntil), lte(tasks.reminderClaimUntil, now)),
);

export const getDueTaskReminders = (
  db: Database,
  telegramIds: readonly number[],
  now: Date,
): DueTaskReminder[] => {
  if (telegramIds.length === 0) {
    return [];
  }

  return db
    .select({ task: tasks, telegramId: users.telegramId })
    .from(tasks)
    .innerJoin(users, eq(tasks.userId, users.id))
    .where(
      and(
        inArray(users.telegramId, [...telegramIds]),
        isNotNull(tasks.dueAt),
        canClaimReminder(now),
      ),
    )
    .orderBy(asc(tasks.dueAt), asc(tasks.id))
    .limit(TASK_REMINDER_BATCH_LIMIT)
    .all();
};

export const formatTaskReminder = (
  task: Task,
  timeZone: string = TEHRAN_TIME_ZONE,
): string => {
  const dueLabel = task.dueAt
    ? `${formatJalaliDate(task.dueAt, timeZone)} — ساعت ${formatJalaliTime(task.dueAt, timeZone)}`
    : 'بدون زمان مشخص';

  return [
    '⏰ <b>یادآور تسک</b>',
    `<blockquote>📌 ${escapeHtml(task.title)}</blockquote>`,
    `🕒 ${dueLabel}`,
  ].join('\n');
};

const claimReminder = (db: Database, taskId: number, now: Date, claimUntil: Date): boolean =>
  db
    .update(tasks)
    .set({ reminderClaimUntil: claimUntil })
    .where(and(eq(tasks.id, taskId), canClaimReminder(now)))
    .run().changes > 0;

export const createHourlyReminderScheduler = (
  dependencies: HourlyReminderDependencies,
): HourlyReminderScheduler => {
  const { db, sendMessage, telegramIds } = dependencies;
  const timeZone = dependencies.timeZone ?? TEHRAN_TIME_ZONE;
  const now = dependencies.now ?? (() => new Date());
  const scheduleCron = dependencies.scheduleCron ?? defaultCronRegistrar;

  const runDueReminders = async (
    runNow: Date = now(),
  ): Promise<HourlyReminderRunResult> => {
    const result: HourlyReminderRunResult = { sent: 0, failed: 0 };
    const dueTasks = getDueTaskReminders(db, telegramIds, runNow);

    for (const { task, telegramId } of dueTasks) {
      const claimUntil = new Date(runNow.getTime() + DELIVERY_LEASE_MS);
      if (!claimReminder(db, task.id, runNow, claimUntil)) {
        continue;
      }
      const claimed = and(eq(tasks.id, task.id), eq(tasks.reminderClaimUntil, claimUntil));

      try {
        await sendMessage(telegramId, formatTaskReminder(task, timeZone));
      } catch {
        console.error(`Task reminder delivery failed for task ${task.id}`);
        db.update(tasks).set({ reminderClaimUntil: null }).where(claimed).run();
        result.failed += 1;
        continue;
      }
      db.update(tasks).set({ reminderSentAt: runNow, reminderClaimUntil: null }).where(claimed).run();
      result.sent += 1;
    }

    return result;
  };

  let job: CronJobHandle | null = null;
  let activeRun: Promise<HourlyReminderRunResult> | null = null;

  const tick = (): Promise<HourlyReminderRunResult> => {
    if (activeRun !== null) {
      return activeRun;
    }

    activeRun = runDueReminders(now())
      .catch((error: unknown) => {
        console.error('Task reminder run failed:', error);
        return { sent: 0, failed: 1 };
      })
      .finally(() => {
        activeRun = null;
      });

    return activeRun;
  };

  return {
    start: () => {
      if (job !== null) {
        return;
      }

      job = scheduleCron(
        HOURLY_REMINDER_CRON,
        () => {
          void tick();
        },
        { timezone: timeZone },
      );

      void tick();
    },
    stop: async () => {
      if (job !== null) {
        const scheduledJob = job;
        job = null;
        await scheduledJob.stop();
      }

      await activeRun;
    },
    runDueReminders,
  };
};
