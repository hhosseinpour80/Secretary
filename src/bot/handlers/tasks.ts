import { and, asc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { GrammyError, InlineKeyboard, type Bot, type Context } from 'grammy';
import type { Database } from '../../db/index.js';
import {
  TASK_STATUSES,
  events,
  tasks,
  users,
  type Event,
  type Task,
  type TaskPriority,
  type TaskStatus,
} from '../../db/schema.js';
import {
  formatJalaliDisplay,
  formatJalaliTime,
  getZonedDateKey,
  getZonedDayRange,
  TEHRAN_TIME_ZONE,
  toPersianDigits,
} from '../../services/time.js';
import { escapeHtml, formatTimeRange } from '../formatters.js';

export const TASK_LIST_LIMIT = 10;
export const TASK_EVENT_LIST_LIMIT = 5;

const TASK_VIEWS = ['active', 'all', 'pending', 'in_progress', 'done', 'cancelled'] as const;

export type TaskView = (typeof TASK_VIEWS)[number];

const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ['pending', 'in_progress'];

const TASK_VIEW_STATUSES: Record<TaskView, readonly TaskStatus[]> = {
  active: ACTIVE_TASK_STATUSES,
  all: TASK_STATUSES,
  pending: ['pending'],
  in_progress: ['in_progress'],
  done: ['done'],
  cancelled: ['cancelled'],
};

const TASK_VIEW_TITLES: Record<TaskView, string> = {
  active: 'تسک‌های فعال',
  all: 'همهٔ تسک‌ها',
  pending: 'تسک‌های در انتظار',
  in_progress: 'تسک‌های در حال انجام',
  done: 'تسک‌های انجام‌شده',
  cancelled: 'تسک‌های لغوشده',
};

const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  pending: 'در انتظار',
  in_progress: 'در حال انجام',
  done: 'انجام‌شده',
  cancelled: 'لغوشده',
};

const PRIORITY_ICONS: Record<TaskPriority, string> = {
  high: '🔴',
  medium: '🟡',
  low: '🟢',
};

const MAX_TITLE_LENGTH = 80;

const EMPTY_ACTIVE_MESSAGE = [
  '📋 <b>تسک فعالی نداری.</b>',
  'هر چیزی که ذهنت رو مشغول کرده بفرست تا برات ثبت کنم.',
].join('\n\n');

const TASKS_USAGE = [
  '📋 <b>این فیلتر رو نمی‌شناسم.</b>',
  'یکی از این‌ها رو امتحان کن:',
  '<code>/tasks</code> فعال · <code>/tasks all</code> همه · <code>/tasks done</code> انجام‌شده',
].join('\n');

export const TASK_ACTION_NOT_FOUND = 'این تسک پیدا نشد یا قبلاً تغییر کرده است.';

const TASK_ACTION_FAILURE = '⚠️ نشد این کار رو انجام بدم؛ یک بار دیگه امتحان کن.';

const TASK_CALLBACK_PATTERN = /^task:(done|delete):(\d+)$/;

export interface TaskHandlerDependencies {
  db: Database;
  timeZone?: string;
  now?: () => Date;
}

export interface TaskOwnership {
  taskId: number;
  telegramId: number;
}

export interface TaskListView {
  text: string;
  keyboard: InlineKeyboard;
}

export const parseTaskView = (raw: string): TaskView | null => {
  const normalized = raw.trim().toLowerCase();

  if (normalized === '') {
    return 'active';
  }

  return (TASK_VIEWS as readonly string[]).includes(normalized)
    ? (normalized as TaskView)
    : null;
};

const resolveUserId = (db: Database, telegramId: number): number | null =>
  db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.telegramId, telegramId))
    .get()?.id ?? null;

export const getTasksForView = (
  db: Database,
  telegramId: number,
  view: TaskView = 'active',
  limit: number = TASK_LIST_LIMIT,
): Task[] => {
  const userId = resolveUserId(db, telegramId);

  if (userId === null) {
    return [];
  }

  return db
    .select()
    .from(tasks)
    .where(and(eq(tasks.userId, userId), inArray(tasks.status, [...TASK_VIEW_STATUSES[view]])))
    .orderBy(
      sql`case when ${tasks.dueAt} is null then 1 else 0 end`,
      asc(tasks.dueAt),
      sql`case ${tasks.priority} when 'high' then 0 when 'medium' then 1 else 2 end`,
      asc(tasks.createdAt),
      asc(tasks.id),
    )
    .limit(limit)
    .all();
};

export const getTodayEvents = (
  db: Database,
  telegramId: number,
  now: Date,
  timeZone: string = TEHRAN_TIME_ZONE,
  limit: number = TASK_EVENT_LIST_LIMIT,
): Event[] => {
  const userId = resolveUserId(db, telegramId);

  if (userId === null) {
    return [];
  }

  const { start, end } = getZonedDayRange(now, timeZone);

  return db
    .select()
    .from(events)
    .where(and(eq(events.userId, userId), gte(events.startAt, start), lt(events.startAt, end)))
    .orderBy(asc(events.startAt), asc(events.id))
    .limit(limit)
    .all();
};

export const completeTask = (db: Database, input: TaskOwnership): Task | null => {
  const userId = resolveUserId(db, input.telegramId);

  if (userId === null) {
    return null;
  }

  return (
    db
      .update(tasks)
      .set({ status: 'done' })
      .where(
        and(
          eq(tasks.id, input.taskId),
          eq(tasks.userId, userId),
          inArray(tasks.status, [...ACTIVE_TASK_STATUSES]),
        ),
      )
      .returning()
      .get() ?? null
  );
};

export const deleteTask = (db: Database, input: TaskOwnership): Task | null => {
  const userId = resolveUserId(db, input.telegramId);

  if (userId === null) {
    return null;
  }

  return (
    db
      .delete(tasks)
      .where(and(eq(tasks.id, input.taskId), eq(tasks.userId, userId)))
      .returning()
      .get() ?? null
  );
};

const truncateTitle = (title: string): string =>
  title.length > MAX_TITLE_LENGTH ? `${title.slice(0, MAX_TITLE_LENGTH - 1)}…` : title;

const isActiveTask = (task: Task): boolean => ACTIVE_TASK_STATUSES.includes(task.status);

const formatTaskBlock = (task: Task, index: number, timeZone: string): string => {
  const dueLabel =
    task.startAt && task.endAt
      ? `🕒 ${formatTimeRange(task.startAt, task.endAt, timeZone)}`
      : task.dueAt
        ? `⏰ ${formatJalaliDisplay(task.dueAt.toISOString(), timeZone)}`
        : '⏰ بدون زمان';
  const status = isActiveTask(task) ? '' : ` · ${TASK_STATUS_LABELS[task.status]}`;
  const category = task.category ? ` · #${escapeHtml(task.category)}` : '';

  return [
    `${toPersianDigits(String(index))}. ${PRIORITY_ICONS[task.priority]} <b>${escapeHtml(truncateTitle(task.title))}</b>`,
    `<i>${dueLabel}${status}${category}</i>`,
  ].join('\n');
};

const formatEventBlock = (event: Event, timeZone: string): string => {
  const startLabel = formatJalaliTime(event.startAt, timeZone);
  const endLabel =
    event.endAt !== null &&
    getZonedDateKey(event.endAt, timeZone) === getZonedDateKey(event.startAt, timeZone)
      ? formatJalaliTime(event.endAt, timeZone)
      : null;
  const time = endLabel ? `${startLabel}–${endLabel}` : startLabel;
  const location = event.location ? ` · 📍 ${escapeHtml(event.location)}` : '';

  return `🕒 <b>${escapeHtml(event.title)}</b> · ${time}${location}`;
};

export const buildTaskListView = (
  list: readonly Task[],
  view: TaskView = 'active',
  options: { timeZone?: string; events?: readonly Event[] } = {},
): TaskListView => {
  const timeZone = options.timeZone ?? TEHRAN_TIME_ZONE;
  const keyboard = new InlineKeyboard();
  const activeEntries = list
    .map((task, position) => ({ task, position }))
    .filter(({ task }) => isActiveTask(task));

  activeEntries.forEach(({ task, position }, index) => {
    const label = toPersianDigits(String(position + 1));
    keyboard
      .text(`✅ انجام شد ${label}`, `task:done:${task.id}`)
      .text(`🗑 حذف ${label}`, `task:delete:${task.id}`);

    if (index < activeEntries.length - 1) {
      keyboard.row();
    }
  });

  const sections: string[] = [];

  if (list.length === 0) {
    sections.push(
      view === 'active'
        ? EMPTY_ACTIVE_MESSAGE
        : [`📋 <b>${TASK_VIEW_TITLES[view]}</b>`, '<i>موردی در این دسته پیدا نشد.</i>'].join(
            '\n\n',
          ),
    );
  } else {
    const heading = `📋 <b>${TASK_VIEW_TITLES[view]}</b> · ${toPersianDigits(String(list.length))} مورد`;
    const blocks = list.map((task, position) => formatTaskBlock(task, position + 1, timeZone));
    sections.push([heading, ...blocks].join('\n\n'));
  }

  const todayEvents = view === 'active' ? (options.events ?? []) : [];

  if (todayEvents.length > 0) {
    sections.push(
      ['📅 <b>رویدادهای امروز</b>', ...todayEvents.map((event) => formatEventBlock(event, timeZone))].join(
        '\n',
      ),
    );
  }

  return { text: sections.join('\n\n'), keyboard };
};

const isMessageNotModified = (error: unknown): boolean =>
  error instanceof GrammyError && /message is not modified/i.test(error.description);

const refreshTaskMessage = async (
  ctx: Context,
  db: Database,
  telegramId: number,
  timeZone: string,
  now: Date,
): Promise<void> => {
  const { text, keyboard } = buildTaskListView(
    getTasksForView(db, telegramId, 'active'),
    'active',
    {
      timeZone,
      events: getTodayEvents(db, telegramId, now, timeZone),
    },
  );

  try {
    await ctx.editMessageText(text, { parse_mode: 'HTML', reply_markup: keyboard });
  } catch (error) {
    if (!isMessageNotModified(error)) {
      console.error(`Failed to refresh task list for Telegram user ${telegramId}:`, error);
    }
  }
};

export const registerTaskHandlers = (
  bot: Bot,
  dependencies: TaskHandlerDependencies,
): void => {
  const { db } = dependencies;
  const timeZone = dependencies.timeZone ?? TEHRAN_TIME_ZONE;
  const now = dependencies.now ?? (() => new Date());

  bot.command('tasks', async (ctx) => {
    const telegramId = ctx.from?.id;

    if (telegramId === undefined) {
      return;
    }

    const view = parseTaskView(typeof ctx.match === 'string' ? ctx.match : '');

    if (view === null) {
      await ctx.reply(TASKS_USAGE, { parse_mode: 'HTML' });
      return;
    }

    const runNow = now();
    const todayEvents = view === 'active' ? getTodayEvents(db, telegramId, runNow, timeZone) : [];
    const { text, keyboard } = buildTaskListView(
      getTasksForView(db, telegramId, view),
      view,
      { timeZone, events: todayEvents },
    );

    await ctx.reply(text, { parse_mode: 'HTML', reply_markup: keyboard });
  });

  bot.on('callback_query:data', async (ctx, next) => {
    const match = TASK_CALLBACK_PATTERN.exec(ctx.callbackQuery.data);

    if (!match) {
      await next();
      return;
    }

    const action = match[1];
    const rawTaskId = match[2];
    const telegramId = ctx.from?.id;

    if (
      telegramId === undefined ||
      (action !== 'done' && action !== 'delete') ||
      rawTaskId === undefined
    ) {
      await ctx.answerCallbackQuery();
      return;
    }

    const taskId = Number(rawTaskId);

    if (!Number.isSafeInteger(taskId) || taskId <= 0) {
      await ctx.answerCallbackQuery({ text: TASK_ACTION_NOT_FOUND });
      return;
    }

    try {
      const updated =
        action === 'done'
          ? completeTask(db, { taskId, telegramId })
          : deleteTask(db, { taskId, telegramId });

      await ctx.answerCallbackQuery({
        text:
          updated === null
            ? TASK_ACTION_NOT_FOUND
            : action === 'done'
              ? '✅ تسک انجام شد.'
              : '🗑 تسک حذف شد.',
      });

      await refreshTaskMessage(ctx, db, telegramId, timeZone, now());
    } catch (error) {
      console.error(`Task callback failed for Telegram user ${telegramId}:`, error);

      try {
        await ctx.answerCallbackQuery({ text: TASK_ACTION_FAILURE });
      } catch {
        // The query may already have been answered; nothing else to do.
      }
    }
  });
};
