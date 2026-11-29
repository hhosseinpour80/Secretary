import { and, asc, count, eq, gte, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import cron from 'node-cron';
import type { Database } from '../db/index.js';
import {
  briefingDeliveries,
  events,
  tasks,
  users,
  type Event,
  type Task,
  type TaskPriority,
  type TaskStatus,
} from '../db/schema.js';
import {
  formatDisplayDate,
  formatDisplayDateTime,
  formatDisplayTime,
  getZonedDateKey,
  getZonedDayRange,
  getZonedTimeOnDay,
  TEHRAN_TIME_ZONE,
} from '../services/time.js';
import { synthesizeSpeech, type SynthesizeSpeechFn } from '../services/tts.js';
import { DELIVERY_LEASE_MS } from '../services/scheduler.js';
import { escapeHtml } from './formatters.js';

export const MORNING_BRIEFING_CRON = '* 6-23 * * *';
export const MORNING_BRIEFING_HOUR = 6;
const TELEGRAM_MESSAGE_LIMIT = 4_096;

const PRIORITY_ICONS: Record<TaskPriority, string> = {
  high: '🔴',
  medium: '🟡',
  low: '🟢',
};

const COMPLETED_TASK_STATUSES: TaskStatus[] = ['done', 'cancelled'];

export interface CronJobHandle {
  stop: () => void | Promise<void>;
}

export type CronRegistrar = (
  expression: string,
  task: () => void,
  options: { timezone: string },
) => CronJobHandle;

export type SendBriefingVoiceFn = (telegramId: number, audio: Buffer) => Promise<void>;

export interface MorningBriefingDependencies {
  db: Database;
  telegramIds: readonly number[];
  sendMessage: (telegramId: number, text: string) => Promise<void>;
  sendVoice?: SendBriefingVoiceFn;
  synthesizeSpeech?: SynthesizeSpeechFn;
  now?: () => Date;
  timeZone?: string;
  scheduleCron?: CronRegistrar;
}

export interface MorningBriefingRunResult {
  sent: number;
  skipped: number;
  failed: number;
}

export interface MorningBriefingScheduler {
  start: () => void;
  stop: () => Promise<void>;
  runCatchUp: (now?: Date) => Promise<MorningBriefingRunResult>;
}

const defaultCronRegistrar: CronRegistrar = (expression, task, options) =>
  cron.schedule(expression, task, options);

export const isMorningBriefingDue = (
  now: Date,
  timeZone: string = TEHRAN_TIME_ZONE,
): boolean =>
  now.getTime() >= getZonedTimeOnDay(now, timeZone, 0, MORNING_BRIEFING_HOUR).getTime();

export const buildEmptyMorningBriefing = (
  now: Date = new Date(),
  timeZone: string = TEHRAN_TIME_ZONE,
): string =>
  [
    '☀️ Good morning!',
    `Today’s agenda · ${formatDisplayDate(now, timeZone)}`,
    '',
    'Nothing is scheduled for today. Send a message if you have something to add.',
  ].join('\n');

export const getTodayTasksForBriefing = (
  db: Database,
  telegramId: number,
  now: Date,
  timeZone: string = TEHRAN_TIME_ZONE,
): Task[] => {
  const dateKey = getZonedDateKey(now, timeZone);
  const { start, end } = getZonedDayRange(now, timeZone);
  const dayStartEpochMs = start.getTime();
  const dayEndEpochMs = end.getTime();
  const dateFilter =
    'due_at < dayEndEpochMs OR (start_at >= dayStartEpochMs AND start_at < dayEndEpochMs)';
  const briefingCondition = or(
    lt(tasks.dueAt, end),
    and(gte(tasks.startAt, start), lt(tasks.startAt, end)),
  );

  const user = db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.telegramId, telegramId))
    .get();

  if (!user) {
    console.info('[morning-briefing] today task query', {
      telegramId,
      userId: null,
      timeZone,
      dateKey,
      dayStartIso: start.toISOString(),
      dayEndIso: end.toISOString(),
      dayStartEpochMs,
      dayEndEpochMs,
      dueAtStorage: 'epoch milliseconds',
      dateFilter,
      excludedStatuses: COMPLETED_TASK_STATUSES,
      sql: null,
      params: null,
      tasksInRange: 0,
      activeTasksMatched: 0,
      completedTasksInRange: 0,
      undatedActiveTasksExcluded: 0,
    });

    return [];
  }

  const activeQuery = db
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.userId, user.id),
        notInArray(tasks.status, COMPLETED_TASK_STATUSES),
        briefingCondition,
      ),
    )
    .orderBy(
      sql`case when ${tasks.dueAt} is null then 1 else 0 end`,
      asc(tasks.dueAt),
      asc(tasks.startAt),
      asc(tasks.id),
    );

  const { sql: querySql, params } = activeQuery.toSQL();

  const tasksInRange =
    db
      .select({ value: count() })
      .from(tasks)
      .where(and(eq(tasks.userId, user.id), briefingCondition))
      .get()?.value ?? 0;

  const undatedActiveTasksExcluded =
    db
      .select({ value: count() })
      .from(tasks)
      .where(
        and(
          eq(tasks.userId, user.id),
          isNull(tasks.dueAt),
          isNull(tasks.startAt),
          notInArray(tasks.status, COMPLETED_TASK_STATUSES),
        ),
      )
      .get()?.value ?? 0;

  const rows = activeQuery.all();

  console.info('[morning-briefing] today task query', {
    telegramId,
    userId: user.id,
    timeZone,
    dateKey,
    dayStartIso: start.toISOString(),
    dayEndIso: end.toISOString(),
    dayStartEpochMs,
    dayEndEpochMs,
    dueAtStorage: 'epoch milliseconds',
    dateFilter,
    excludedStatuses: COMPLETED_TASK_STATUSES,
    sql: querySql,
    params,
    tasksInRange,
    activeTasksMatched: rows.length,
    completedTasksInRange: tasksInRange - rows.length,
    undatedActiveTasksExcluded,
  });

  return rows;
};

export const getTodayEventsForBriefing = (
  db: Database,
  telegramId: number,
  now: Date,
  timeZone: string = TEHRAN_TIME_ZONE,
): Event[] => {
  const user = db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.telegramId, telegramId))
    .get();

  if (!user) {
    return [];
  }

  const { start, end } = getZonedDayRange(now, timeZone);

  return db
    .select()
    .from(events)
    .where(and(eq(events.userId, user.id), gte(events.startAt, start), lt(events.startAt, end)))
    .orderBy(asc(events.startAt), asc(events.id))
    .all();
};

const EMPTY_TASKS_HTML = '<i>No tasks today.</i>';
const EMPTY_EVENTS_HTML = '<i>No events today.</i>';
const EMPTY_TASKS_SPEECH = 'No tasks today.';
const EMPTY_EVENTS_SPEECH = 'No events today.';

const isSameZonedDay = (first: Date, second: Date, timeZone: string): boolean =>
  getZonedDateKey(first, timeZone) === getZonedDateKey(second, timeZone);

const isOverdueTask = (task: Task, now: Date): boolean =>
  task.dueAt !== null && task.dueAt.getTime() < now.getTime();

const formatHtmlRange = (start: Date, end: Date, timeZone: string): string =>
  isSameZonedDay(start, end, timeZone)
    ? `${formatDisplayTime(start, timeZone)}–${formatDisplayTime(end, timeZone)}`
    : `${formatDisplayTime(start, timeZone)} to ${formatDisplayDateTime(end.toISOString(), timeZone)}`;

const formatBriefingField = (value: string): string => {
  const characters = [...value.replace(/\s+/g, ' ').trim()];
  return escapeHtml(characters.length > 240 ? `${characters.slice(0, 239).join('')}…` : characters.join(''));
};

const formatHtmlTaskLine = (task: Task, now: Date, timeZone: string): string => {
  let time = '';

  if (task.dueAt && isOverdueTask(task, now)) {
    const dueTime = formatDisplayTime(task.dueAt, timeZone);
    time = isSameZonedDay(task.dueAt, now, timeZone)
      ? ` · ⚠️ overdue · ⏰ ${dueTime}`
      : ` · ⚠️ overdue since ${escapeHtml(formatDisplayDate(task.dueAt, timeZone))} · ⏰ ${dueTime}`;
  } else if (task.startAt && task.endAt) {
    time = ` · 🕒 ${formatHtmlRange(task.startAt, task.endAt, timeZone)}`;
  } else if (task.dueAt) {
    time = ` · ⏰ ${formatDisplayTime(task.dueAt, timeZone)}`;
  }

  return `${PRIORITY_ICONS[task.priority]} ${formatBriefingField(task.title)}${time}`;
};

const formatHtmlEventLine = (event: Event, timeZone: string): string => {
  const time = event.endAt
    ? formatHtmlRange(event.startAt, event.endAt, timeZone)
    : formatDisplayTime(event.startAt, timeZone);
  const location = event.location ? ` · 📍 ${formatBriefingField(event.location)}` : '';

  return `🕒 <b>${formatBriefingField(event.title)}</b> · ${time}${location}`;
};

export const formatMorningBriefing = (
  todayTasks: readonly Task[],
  todayEvents: readonly Event[] = [],
  now: Date = new Date(),
  timeZone: string = TEHRAN_TIME_ZONE,
): string => {
  if (todayTasks.length === 0 && todayEvents.length === 0) {
    return buildEmptyMorningBriefing(now, timeZone);
  }

  const taskLines =
    todayTasks.length > 0
      ? todayTasks.map((task) => formatHtmlTaskLine(task, now, timeZone))
      : [EMPTY_TASKS_HTML];
  const eventLines =
    todayEvents.length > 0
      ? todayEvents.map((event) => formatHtmlEventLine(event, timeZone))
      : [EMPTY_EVENTS_HTML];

  return [
    '☀️ <b>Good morning!</b>',
    `<i>Today’s agenda · ${escapeHtml(formatDisplayDate(now, timeZone))}</i>`,
    ['📌 <b>Today’s tasks</b>', ...taskLines].join('\n'),
    ['📅 <b>Today’s events and meetings</b>', ...eventLines].join('\n'),
  ].join('\n\n');
};

const formatMorningMessages = (todayTasks: Task[], todayEvents: Event[], now: Date, timeZone: string): string[] => {
  const messages: string[] = [];
  let current = '';
  for (const line of formatMorningBriefing(todayTasks, todayEvents, now, timeZone).split('\n')) {
    if (current.length + line.length + 1 > TELEGRAM_MESSAGE_LIMIT) {
      messages.push(current.trimEnd());
      current = '<b>Today’s agenda, continued</b>';
    }
    current = current ? `${current}\n${line}` : line;
  }
  messages.push(current);
  return messages;
};

const SPEECH_PRIORITY_LABELS: Record<TaskPriority, string> = {
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

const formatSpeechRange = (start: Date, end: Date, timeZone: string): string =>
  isSameZonedDay(start, end, timeZone)
    ? `from ${formatDisplayTime(start, timeZone)} to ${formatDisplayTime(end, timeZone)}`
    : `from ${formatDisplayDateTime(start.toISOString(), timeZone)} to ${formatDisplayDateTime(end.toISOString(), timeZone)}`;

const formatSpeechTaskLine = (
  task: Task,
  index: number,
  now: Date,
  timeZone: string,
): string => {
  const position = String(index + 1);
  const priority = SPEECH_PRIORITY_LABELS[task.priority];

  if (task.dueAt && isOverdueTask(task, now)) {
    const dueTime = formatDisplayTime(task.dueAt, timeZone);
    const overdue = isSameZonedDay(task.dueAt, now, timeZone)
      ? `overdue, due at ${dueTime}`
      : `overdue since ${formatDisplayDate(task.dueAt, timeZone)}, due at ${dueTime}`;

    return `${position}. ${task.title}, ${overdue}, ${priority.toLowerCase()} priority`;
  }

  if (task.startAt && task.endAt) {
    return `${position}. ${task.title}, ${formatSpeechRange(task.startAt, task.endAt, timeZone)}, ${priority.toLowerCase()} priority`;
  }

  if (task.dueAt) {
    return `${position}. ${task.title}, due at ${formatDisplayTime(task.dueAt, timeZone)}, ${priority.toLowerCase()} priority`;
  }

  return `${position}. ${task.title}, ${priority.toLowerCase()} priority`;
};

const formatSpeechEventLine = (
  event: Event,
  index: number,
  timeZone: string,
): string => {
  const position = String(index + 1);
  const when = event.endAt
    ? formatSpeechRange(event.startAt, event.endAt, timeZone)
    : `at ${formatDisplayTime(event.startAt, timeZone)}`;
  const location = event.location ? `, at ${event.location}` : '';

  return `${position}. ${event.title}, ${when}${location}`;
};

export const formatMorningBriefingSpeech = (
  todayTasks: readonly Task[],
  todayEvents: readonly Event[] = [],
  now: Date = new Date(),
  timeZone: string = TEHRAN_TIME_ZONE,
): string => {
  const date = formatDisplayDate(now, timeZone);

  if (todayTasks.length === 0 && todayEvents.length === 0) {
    return `Good morning! Today’s agenda, ${date}. Nothing is scheduled for today. Send a message if you have something to add.`;
  }

  const taskLines =
    todayTasks.length > 0
      ? todayTasks.map((task, index) => formatSpeechTaskLine(task, index, now, timeZone))
      : [EMPTY_TASKS_SPEECH];
  const eventLines =
    todayEvents.length > 0
      ? todayEvents.map((event, index) => formatSpeechEventLine(event, index, timeZone))
      : [EMPTY_EVENTS_SPEECH];

  return [
    `Good morning! Today’s agenda, ${date}.`,
    'Today’s tasks:',
    ...taskLines,
    'Today’s events and meetings:',
    ...eventLines,
  ].join('\n');
};

export const createMorningBriefingScheduler = (
  dependencies: MorningBriefingDependencies,
): MorningBriefingScheduler => {
  const { db, sendMessage, sendVoice, telegramIds } = dependencies;
  const synthesize = dependencies.synthesizeSpeech ?? synthesizeSpeech;
  const timeZone = dependencies.timeZone ?? TEHRAN_TIME_ZONE;
  const now = dependencies.now ?? (() => new Date());
  const scheduleCron = dependencies.scheduleCron ?? defaultCronRegistrar;

  const claimDelivery = (telegramId: number, runNow: Date, claimUntil: Date, draft: () => string[]) => {
    const briefingDate = getZonedDateKey(runNow, timeZone);
    const existing = db.select().from(briefingDeliveries).where(and(
      eq(briefingDeliveries.telegramId, telegramId), eq(briefingDeliveries.briefingDate, briefingDate),
    )).get();

    if (!existing) {
      return db.insert(briefingDeliveries).values({
        telegramId, briefingDate, claimUntil, pendingMessages: draft(),
      }).onConflictDoNothing().returning().get();
    }

    return db.update(briefingDeliveries).set({ claimUntil }).where(and(
      eq(briefingDeliveries.id, existing.id), isNull(briefingDeliveries.sentAt),
      or(isNull(briefingDeliveries.claimUntil), lte(briefingDeliveries.claimUntil, runNow)),
    )).returning().get();
  };

  const deliverBriefing = async (
    telegramId: number,
    runNow: Date,
  ): Promise<'sent' | 'skipped'> => {
    let agenda: { tasks: Task[]; events: Event[] } | undefined;
    const getAgenda = () => agenda ??= {
      tasks: getTodayTasksForBriefing(db, telegramId, runNow, timeZone),
      events: getTodayEventsForBriefing(db, telegramId, runNow, timeZone),
    };
    const startedAt = performance.now();
    let claimUntil = new Date(runNow.getTime() + DELIVERY_LEASE_MS);
    const delivery = claimDelivery(telegramId, runNow, claimUntil, () => {
      const { tasks, events } = getAgenda();
      return formatMorningMessages(tasks, events, runNow, timeZone);
    });

    if (!delivery || !delivery.pendingMessages?.length) {
      return 'skipped';
    }

    const claimed = () => and(eq(briefingDeliveries.id, delivery.id), eq(briefingDeliveries.claimUntil, claimUntil));
    try {
      for (let index = 0; index < delivery.pendingMessages.length; index += 1) {
        await sendMessage(telegramId, delivery.pendingMessages[index]!);
        const pendingMessages = delivery.pendingMessages.slice(index + 1);
        const confirmedAt = new Date(runNow.getTime() + Math.floor(performance.now() - startedAt));
        const nextClaim = new Date(confirmedAt.getTime() + DELIVERY_LEASE_MS);
        const saved = db.update(briefingDeliveries).set({
          pendingMessages: pendingMessages.length ? pendingMessages : null,
          claimUntil: pendingMessages.length ? nextClaim : null,
          sentAt: pendingMessages.length ? null : confirmedAt,
        }).where(claimed()).run();
        if (saved.changes === 0) return 'skipped';
        claimUntil = nextClaim;
      }
    } catch (error) {
      db.update(briefingDeliveries).set({ claimUntil: null }).where(claimed()).run();
      throw error;
    }

    if (sendVoice) {
      try {
        const { tasks, events } = getAgenda();
        const speech = formatMorningBriefingSpeech(tasks, events, runNow, timeZone);
        const audio = await synthesize(speech.length > 4_000 ? `${speech.slice(0, 3_950)}… See the text message for the rest.` : speech);
        await sendVoice(telegramId, audio);
      } catch {
        console.error('Morning briefing audio failed after text delivery');
      }
    }

    return 'sent';
  };

  const runCatchUp = async (runNow: Date = now()): Promise<MorningBriefingRunResult> => {
    const result: MorningBriefingRunResult = { sent: 0, skipped: 0, failed: 0 };

    if (!isMorningBriefingDue(runNow, timeZone)) {
      return result;
    }

    for (const telegramId of telegramIds) {
      try {
        const outcome = await deliverBriefing(telegramId, runNow);
        result[outcome] += 1;
      } catch {
        result.failed += 1;
        console.error('Morning briefing text delivery failed');
      }
    }

    return result;
  };

  let job: CronJobHandle | null = null;
  let activeRun: Promise<MorningBriefingRunResult> | null = null;

  const tick = (): Promise<MorningBriefingRunResult> => {
    if (activeRun !== null) {
      return activeRun;
    }

    activeRun = runCatchUp(now())
      .catch((error: unknown) => {
        console.error('Morning briefing run failed:', error);
        return { sent: 0, skipped: 0, failed: 1 };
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

      job = scheduleCron(MORNING_BRIEFING_CRON, () => {
        void tick();
      }, { timezone: timeZone });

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
    runCatchUp,
  };
};
