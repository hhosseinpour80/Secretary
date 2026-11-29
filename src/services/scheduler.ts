import { and, asc, eq, gte, inArray, isNull, lt, lte, ne, or } from 'drizzle-orm';
import { GrammyError } from 'grammy';
import type { Database } from '../db/index.js';
import {
  events,
  reminders,
  tasks,
  users,
  type Event,
  type Reminder,
  type Task,
} from '../db/schema.js';
import {
  formatJalaliDate,
  formatJalaliTime,
  getZonedDateKey,
  getZonedDayRange,
  getZonedTimeOnDay,
  TEHRAN_TIME_ZONE,
} from './time.js';

export type DailyOverviewVariant = 'today' | 'briefing';

export interface DailyOverview {
  telegramId: number;
  timeZone: string;
  dateLabel: string;
  dayStart: Date;
  dayEnd: Date;
  tasks: Task[];
  overdueTasks: Task[];
  events: Event[];
  reminders: Reminder[];
}

export interface FormatDailyOverviewOptions {
  variant?: DailyOverviewVariant;
  timeZone?: string;
}

export interface BriefingAudioContext {
  telegramId: number;
  overview: DailyOverview;
}

export type BriefingAudioSynthesizer = (
  text: string,
  context: BriefingAudioContext,
) => Promise<Buffer | null>;

export type BriefingVoiceSender = (
  telegramId: number,
  audio: Buffer,
  caption?: string,
) => Promise<void>;

export interface SchedulerDependencies {
  db: Database;
  telegramIds: readonly number[];
  sendMessage: (telegramId: number, text: string) => Promise<void>;
  now?: () => Date;
  timeZone?: string;
  intervalMs?: number;
  briefingHour?: number;
  briefingEnabled?: boolean;
  synthesizeBriefingAudio?: BriefingAudioSynthesizer;
  sendBriefingAudio?: BriefingVoiceSender;
}

export interface SchedulerRunResult {
  sentReminders: number;
  sentBriefings: number;
  failed: number;
}

export interface Scheduler {
  runOnce: (now?: Date) => Promise<SchedulerRunResult>;
  start: () => void;
  stop: () => Promise<void>;
}

const OVERVIEW_TASK_LIMIT = 10;
const OVERVIEW_OVERDUE_LIMIT = 5;
const OVERVIEW_EVENT_LIMIT = 10;
const OVERVIEW_REMINDER_LIMIT = 10;
const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_BRIEFING_HOUR = 5;
const BRIEFING_MESSAGE = 'خلاصهٔ صبح';
const DUE_BATCH_LIMIT = 100;
export const DELIVERY_LEASE_MS = 2 * 60_000;
const MAX_DELIVERY_ATTEMPTS = 4;

const PRIORITY_ICONS: Record<Task['priority'], string> = {
  high: '🔴',
  medium: '🟡',
  low: '🟢',
};

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);

const HTML_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
};

const toPlainText = (html: string): string =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39);/g, (entity) => HTML_ENTITIES[entity] ?? entity)
    .replace(/\s+/g, ' ')
    .trim();

export const getDailyOverview = (
  db: Database,
  telegramId: number,
  now: Date = new Date(),
  timeZone: string = TEHRAN_TIME_ZONE,
): DailyOverview | null => {
  const user = db.select().from(users).where(eq(users.telegramId, telegramId)).get();

  if (!user) {
    return null;
  }

  const { start, end } = getZonedDayRange(now, timeZone);

  const todaysTasks = db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.userId, user.id),
        inArray(tasks.status, ['pending', 'in_progress']),
        gte(tasks.dueAt, start),
        lt(tasks.dueAt, end),
      ),
    )
    .orderBy(asc(tasks.dueAt), asc(tasks.id))
    .limit(OVERVIEW_TASK_LIMIT)
    .all();

  const overdueTasks = db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.userId, user.id),
        inArray(tasks.status, ['pending', 'in_progress']),
        lt(tasks.dueAt, start),
      ),
    )
    .orderBy(asc(tasks.dueAt), asc(tasks.id))
    .limit(OVERVIEW_OVERDUE_LIMIT)
    .all();

  const todaysEvents = db
    .select()
    .from(events)
    .where(and(eq(events.userId, user.id), gte(events.startAt, start), lt(events.startAt, end)))
    .orderBy(asc(events.startAt), asc(events.id))
    .limit(OVERVIEW_EVENT_LIMIT)
    .all();

  const todaysReminders = db
    .select()
    .from(reminders)
    .where(
      and(
        eq(reminders.userId, user.id),
        eq(reminders.status, 'scheduled'),
        gte(reminders.remindAt, start),
        lt(reminders.remindAt, end),
        ne(reminders.targetType, 'briefing'),
      ),
    )
    .orderBy(asc(reminders.remindAt), asc(reminders.id))
    .limit(OVERVIEW_REMINDER_LIMIT)
    .all();

  return {
    telegramId,
    timeZone,
    dateLabel: formatJalaliDate(now, timeZone),
    dayStart: start,
    dayEnd: end,
    tasks: todaysTasks,
    overdueTasks,
    events: todaysEvents,
    reminders: todaysReminders,
  };
};

const buildOverviewHeading = (dateLabel: string, variant: DailyOverviewVariant): string =>
  variant === 'briefing'
    ? `☀️ <b>صبح بخیر!</b>\n<i>برنامهٔ امروز · ${escapeHtml(dateLabel)}</i>`
    : `📅 <b>برنامهٔ امروز</b>\n<i>${escapeHtml(dateLabel)}</i>`;

const formatOverviewTask = (task: Task, timeZone: string): string =>
  `${PRIORITY_ICONS[task.priority]} ${escapeHtml(task.title)}${
    task.dueAt ? ` · ⏰ ${formatJalaliTime(task.dueAt, timeZone)}` : ''
  }`;

const formatOverdueTask = (task: Task, timeZone: string): string =>
  `${PRIORITY_ICONS[task.priority]} ${escapeHtml(task.title)}${
    task.dueAt
      ? ` · ⏰ ${formatJalaliDate(task.dueAt, timeZone)} — ${formatJalaliTime(task.dueAt, timeZone)}`
      : ''
  } <i>(عقب‌افتاده)</i>`;

const formatOverviewEvent = (event: Event, timeZone: string): string => {
  const startLabel = formatJalaliTime(event.startAt, timeZone);
  const endAt = event.endAt;
  const endLabel =
    endAt !== null &&
    getZonedDateKey(endAt, timeZone) === getZonedDateKey(event.startAt, timeZone)
      ? formatJalaliTime(endAt, timeZone)
      : null;
  const time = endLabel ? `${startLabel}–${endLabel}` : startLabel;
  const location = event.location ? ` · 📍 ${escapeHtml(event.location)}` : '';

  return `🕒 <b>${escapeHtml(event.title)}</b> · ${time}${location}`;
};

const formatOverviewReminder = (reminder: Reminder, timeZone: string): string =>
  `⏰ ${formatJalaliTime(reminder.remindAt, timeZone)} — ${escapeHtml(reminder.message)}`;

export const formatDailyOverview = (
  overview: DailyOverview,
  options: FormatDailyOverviewOptions = {},
): string => {
  const variant = options.variant ?? 'today';
  const timeZone = options.timeZone ?? overview.timeZone;
  const sections: string[] = [buildOverviewHeading(overview.dateLabel, variant)];

  if (overview.overdueTasks.length > 0) {
    sections.push(
      ['🔴 <b>عقب‌افتاده</b>', ...overview.overdueTasks.map((task) => formatOverdueTask(task, timeZone))].join(
        '\n',
      ),
    );
  }

  if (overview.tasks.length > 0) {
    sections.push(
      ['📌 <b>تسک‌های امروز</b>', ...overview.tasks.map((task) => formatOverviewTask(task, timeZone))].join(
        '\n',
      ),
    );
  }

  if (overview.events.length > 0) {
    sections.push(
      ['📅 <b>رویدادهای امروز</b>', ...overview.events.map((event) => formatOverviewEvent(event, timeZone))].join(
        '\n',
      ),
    );
  }

  if (overview.reminders.length > 0) {
    sections.push(
      [
        '⏰ <b>یادآورهای امروز</b>',
        ...overview.reminders.map((reminder) => formatOverviewReminder(reminder, timeZone)),
      ].join('\n'),
    );
  }

  if (sections.length === 1) {
    sections.push(
      variant === 'briefing'
        ? '<i>برای امروز چیزی ثبت نشده؛ یک روز سبک داری. اگر چیزی ذهنت رو مشغول کرده، همین حالا بفرستش.</i>'
        : '<i>برای امروز تسک، رویداد یا یادآوری‌ای ثبت نشده.</i>',
    );
  }

  return sections.join('\n\n');
};

export const formatEmptyDailyOverview = (
  now: Date = new Date(),
  options: FormatDailyOverviewOptions = {},
): string => {
  const variant = options.variant ?? 'today';
  const timeZone = options.timeZone ?? TEHRAN_TIME_ZONE;
  const heading = buildOverviewHeading(formatJalaliDate(now, timeZone), variant);
  const body =
    variant === 'briefing'
      ? 'هنوز چیزی ثبت نکردی. کافیه اولین پیامت رو بفرستی تا از فردا خلاصهٔ صبح داشته باشی.'
      : 'هنوز چیزی ثبت نکردی. هر چیزی تو ذهنته رو بفرست تا برات سازمان‌دهی کنم.';

  return `${heading}\n\n<i>${body}</i>`;
};

export const formatReminderNotification = (reminder: Reminder): string =>
  `⏰ <b>یادآور</b>\n<blockquote>${escapeHtml(reminder.message)}</blockquote>`;

const hasBriefingReminder = (db: Database, userId: number, remindAt: Date): boolean =>
  db
    .select({ id: reminders.id })
    .from(reminders)
    .where(
      and(
        eq(reminders.userId, userId),
        eq(reminders.targetType, 'briefing'),
        eq(reminders.targetId, userId),
        eq(reminders.remindAt, remindAt),
      ),
    )
    .get() !== undefined;

const ensureBriefingReminder = (db: Database, userId: number, remindAt: Date): void => {
  if (hasBriefingReminder(db, userId, remindAt)) {
    return;
  }

  db.insert(reminders)
    .values({
      userId,
      targetType: 'briefing',
      targetId: userId,
      message: BRIEFING_MESSAGE,
      remindAt,
    })
    .run();
};

const ensureBriefingSchedules = (
  db: Database,
  telegramIds: number[],
  now: Date,
  timeZone: string,
  briefingHour: number,
): void => {
  const userIds = db.select({ id: users.id }).from(users)
    .where(inArray(users.telegramId, telegramIds)).all();

  if (userIds.length === 0) {
    return;
  }

  const todayAt = getZonedTimeOnDay(now, timeZone, 0, briefingHour);
  const tomorrowAt = getZonedTimeOnDay(now, timeZone, 1, briefingHour);

  for (const user of userIds) {
    ensureBriefingReminder(db, user.id, todayAt);

    if (now.getTime() >= todayAt.getTime()) {
      ensureBriefingReminder(db, user.id, tomorrowAt);
    }
  }
};

const availableForDelivery = (now: Date) => and(
  inArray(reminders.status, ['scheduled', 'sending']),
  or(isNull(reminders.deliveryAvailableAt), lte(reminders.deliveryAvailableAt, now)),
);

const claimReminder = (db: Database, reminder: Reminder, now: Date): number | null => {
  const attempt = reminder.deliveryAttempts + 1;
  const criteria = and(eq(reminders.id, reminder.id), eq(reminders.deliveryAttempts, reminder.deliveryAttempts),
    availableForDelivery(now));
  if (attempt > MAX_DELIVERY_ATTEMPTS) {
    db.update(reminders).set({ status: 'failed', deliveryAvailableAt: null }).where(criteria).run();
    return null;
  }

  return db.update(reminders).set({
    status: 'sending', deliveryAttempts: attempt,
    deliveryAvailableAt: new Date(now.getTime() + DELIVERY_LEASE_MS),
  }).where(criteria).run().changes > 0 ? attempt : null;
};

const nextReminderAttempt = (error: unknown, attempt: number, now: Date): Date | null => {
  if (attempt >= MAX_DELIVERY_ATTEMPTS) return null;
  if (error instanceof GrammyError && error.error_code < 500 && error.error_code !== 429) return null;

  const retryAfterSeconds = error instanceof GrammyError ? error.parameters.retry_after ?? 0 : 0;
  const delayMs = Math.max((2 ** (attempt - 1)) * 60_000, retryAfterSeconds * 1000);
  return new Date(now.getTime() + delayMs);
};

export const createScheduler = (dependencies: SchedulerDependencies): Scheduler => {
  const { db, sendMessage, synthesizeBriefingAudio, sendBriefingAudio } = dependencies;
  const telegramIds = [...new Set(dependencies.telegramIds)];
  const timeZone = dependencies.timeZone ?? TEHRAN_TIME_ZONE;
  const now = dependencies.now ?? (() => new Date());
  const intervalMs = dependencies.intervalMs ?? DEFAULT_INTERVAL_MS;
  const briefingHour = dependencies.briefingHour ?? DEFAULT_BRIEFING_HOUR;
  const briefingEnabled = dependencies.briefingEnabled ?? true;

  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError(`intervalMs must be a positive number, received ${intervalMs}`);
  }

  if (!Number.isInteger(briefingHour) || briefingHour < 0 || briefingHour > 23) {
    throw new RangeError(`briefingHour must be an integer between 0 and 23, received ${briefingHour}`);
  }

  const sendBriefing = async (telegramId: number, runNow: Date): Promise<void> => {
    const overview = getDailyOverview(db, telegramId, runNow, timeZone);
    const text = overview
      ? formatDailyOverview(overview, { variant: 'briefing', timeZone })
      : formatEmptyDailyOverview(runNow, { variant: 'briefing', timeZone });

    await sendMessage(telegramId, text);

    if (!overview || !synthesizeBriefingAudio || !sendBriefingAudio) {
      return;
    }

    try {
      const audio = await synthesizeBriefingAudio(toPlainText(text), { telegramId, overview });

      if (audio && audio.length > 0) {
        await sendBriefingAudio(telegramId, audio, '☀️ خلاصهٔ صبح');
      }
    } catch (error) {
      console.error(`Briefing audio failed for Telegram user ${telegramId}:`, error);
    }
  };

  const runOnce = async (runNow: Date = now()): Promise<SchedulerRunResult> => {
    if (briefingEnabled) {
      ensureBriefingSchedules(db, telegramIds, runNow, timeZone, briefingHour);
    }

    const dueConditions = [availableForDelivery(runNow), lte(reminders.remindAt, runNow)];

    if (!briefingEnabled) {
      dueConditions.push(ne(reminders.targetType, 'briefing'));
    }

    const dueRows = db
      .select({ reminder: reminders, telegramId: users.telegramId })
      .from(reminders)
      .innerJoin(users, eq(reminders.userId, users.id))
      .where(and(inArray(users.telegramId, telegramIds), ...dueConditions))
      .orderBy(asc(reminders.remindAt), asc(reminders.id))
      .limit(DUE_BATCH_LIMIT)
      .all();

    const result: SchedulerRunResult = {
      sentReminders: 0,
      sentBriefings: 0,
      failed: 0,
    };

    for (const { reminder, telegramId } of dueRows) {
      const attempt = claimReminder(db, reminder, runNow);
      if (attempt === null) {
        continue;
      }
      const claimed = and(eq(reminders.id, reminder.id), eq(reminders.status, 'sending'),
        eq(reminders.deliveryAttempts, attempt));

      try {
        if (reminder.targetType === 'briefing') {
          await sendBriefing(telegramId, runNow);
        } else {
          await sendMessage(telegramId, formatReminderNotification(reminder));
        }
      } catch (error) {
        const retryAt = nextReminderAttempt(error, attempt, runNow);
        console.error(`Failed to deliver reminder ${reminder.id} (attempt ${attempt})`);
        db.update(reminders)
          .set({ status: retryAt ? 'scheduled' : 'failed', deliveryAvailableAt: retryAt })
          .where(claimed)
          .run();
        result.failed += 1;
        continue;
      }
      db.update(reminders).set({ status: 'sent', deliveryAvailableAt: null }).where(claimed).run();
      if (reminder.targetType === 'briefing') result.sentBriefings += 1;
      else result.sentReminders += 1;
    }

    return result;
  };

  let timer: NodeJS.Timeout | null = null;
  let activeRun: Promise<void> | null = null;

  const tick = (): void => {
    if (activeRun) {
      return;
    }

    activeRun = runOnce()
      .then(() => undefined)
      .catch((error: unknown) => {
        console.error('Scheduler tick failed:', error);
      })
      .finally(() => {
        activeRun = null;
      });
  };

  return {
    runOnce,
    start: () => {
      if (timer !== null) {
        return;
      }

      tick();
      timer = setInterval(tick, intervalMs);
      timer.unref();
    },
    stop: async () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }

      await activeRun;
    },
  };
};
