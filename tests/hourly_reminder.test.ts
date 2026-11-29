import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HOURLY_REMINDER_CRON,
  createHourlyReminderScheduler,
} from '../src/bot/hourlyReminder.js';
import { createDatabase, runMigrations, type DatabaseConnection } from '../src/db/index.js';
import { tasks } from '../src/db/schema.js';
import { saveCaptureBundle } from '../src/services/capture.js';

const USER_ID = 123_456_789;
const OTHER_USER_ID = 987_654_321;
const TIME_ZONE = 'Asia/Tehran';

const NOW = new Date('2026-10-31T10:30:30.000Z');
const CURRENT_MINUTE_DUE = new Date('2026-10-31T10:30:00.000Z');
const OVERDUE_DUE = new Date('2026-10-31T10:29:00.000Z');
const NEXT_MINUTE_DUE = new Date('2026-10-31T10:31:00.000Z');
const ALREADY_SENT_AT = new Date('2026-10-31T09:00:00.000Z');

const createConnection = (): DatabaseConnection => {
  const connection = createDatabase(':memory:');
  runMigrations(connection.db);
  return connection;
};

const createSendMessageMock = () =>
  vi.fn(async (_telegramId: number, _text: string): Promise<void> => {});

describe('Hourly task reminder scheduler', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createConnection();
  });

  afterEach(() => {
    connection.close();
    vi.restoreAllMocks();
  });

  it('sends pending and overdue tasks in the current minute, then marks them as sent', async () => {
    const bundle = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'برنامهٔ تسک‌ها',
      tasks: [
        {
          title: 'پرداخت قبض <فوری>',
          dueAt: CURRENT_MINUTE_DUE,
          priority: 'high',
        },
        {
          title: 'تماس با تیم',
          dueAt: OVERDUE_DUE,
          status: 'in_progress',
        },
        { title: 'کار دقیقهٔ بعد', dueAt: NEXT_MINUTE_DUE },
        {
          title: 'کار تمام‌شده',
          dueAt: CURRENT_MINUTE_DUE,
          status: 'done',
        },
        {
          title: 'کار لغوشده',
          dueAt: CURRENT_MINUTE_DUE,
          status: 'cancelled',
        },
        { title: 'کار بدون موعد' },
        { title: 'از قبل یادآوری‌شده', dueAt: CURRENT_MINUTE_DUE },
      ],
    });

    const alreadySent = bundle.tasks.find((task) => task.title === 'از قبل یادآوری‌شده')!;
    connection.db
      .update(tasks)
      .set({ reminderSentAt: ALREADY_SENT_AT })
      .where(eq(tasks.id, alreadySent.id))
      .run();

    const sendMessage = createSendMessageMock();
    const scheduler = createHourlyReminderScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      now: () => NOW,
      timeZone: TIME_ZONE,
    });

    await expect(scheduler.runDueReminders(NOW)).resolves.toEqual({ sent: 2, failed: 0 });

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenNthCalledWith(
      1,
      USER_ID,
      expect.stringContaining('تماس با تیم'),
    );
    expect(sendMessage).toHaveBeenNthCalledWith(
      2,
      USER_ID,
      expect.stringContaining('پرداخت قبض &lt;فوری&gt;'),
    );

    const overdueMessage = String(sendMessage.mock.calls[0]?.[1]);
    const currentMessage = String(sendMessage.mock.calls[1]?.[1]);

    expect(overdueMessage).toContain('⏰ <b>Task reminder</b>');
    expect(overdueMessage).toContain('Saturday, 31 October 2026 · 13:59');
    expect(currentMessage).toContain('Saturday, 31 October 2026 · 14:00');
    expect(currentMessage).not.toContain('<فوری>');

    const stored = connection.db.select().from(tasks).all();
    const reminderState = new Map(
      stored.map((task) => [task.title, task.reminderSentAt?.toISOString() ?? null]),
    );

    expect(reminderState.get('تماس با تیم')).toBe(NOW.toISOString());
    expect(reminderState.get('پرداخت قبض <فوری>')).toBe(NOW.toISOString());
    expect(reminderState.get('کار دقیقهٔ بعد')).toBeNull();
    expect(reminderState.get('کار تمام‌شده')).toBeNull();
    expect(reminderState.get('کار لغوشده')).toBeNull();
    expect(reminderState.get('کار بدون موعد')).toBeNull();
    expect(reminderState.get('از قبل یادآوری‌شده')).toBe(ALREADY_SENT_AT.toISOString());
  });

  it('does not send the same task reminder twice', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'یک تسک',
      tasks: [{ title: 'تسک یک‌باره', dueAt: CURRENT_MINUTE_DUE }],
    });
    const sendMessage = createSendMessageMock();
    const scheduler = createHourlyReminderScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      now: () => NOW,
      timeZone: TIME_ZONE,
    });

    await expect(scheduler.runDueReminders(NOW)).resolves.toEqual({ sent: 1, failed: 0 });
    await expect(
      scheduler.runDueReminders(new Date(NOW.getTime() + 10_000)),
    ).resolves.toEqual({ sent: 0, failed: 0 });
    await expect(
      scheduler.runDueReminders(new Date(NOW.getTime() + 60_000)),
    ).resolves.toEqual({ sent: 0, failed: 0 });

    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('releases the sent claim when delivery fails so the next minute retries', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'تسک تلاش مجدد',
      tasks: [{ title: 'ارسال گزارش', dueAt: CURRENT_MINUTE_DUE }],
    });
    const sendMessage = createSendMessageMock();
    sendMessage.mockRejectedValueOnce(new Error('Telegram is down'));

    const scheduler = createHourlyReminderScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      now: () => NOW,
      timeZone: TIME_ZONE,
    });

    await expect(scheduler.runDueReminders(NOW)).resolves.toEqual({ sent: 0, failed: 1 });
    expect(errorSpy).toHaveBeenCalled();

    const afterFailure = connection.db.select().from(tasks).get();
    expect(afterFailure?.reminderSentAt).toBeNull();

    await expect(
      scheduler.runDueReminders(new Date(NOW.getTime() + 60_000)),
    ).resolves.toEqual({ sent: 1, failed: 0 });

    const afterRetry = connection.db.select().from(tasks).get();
    expect(afterRetry?.reminderSentAt).toEqual(new Date(NOW.getTime() + 60_000));
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('only notifies tasks owned by an allowed Telegram user', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'تسک کاربر مجاز',
      tasks: [{ title: 'تسک مجاز', dueAt: CURRENT_MINUTE_DUE }],
    });
    saveCaptureBundle(connection.db, {
      telegramId: OTHER_USER_ID,
      rawText: 'تسک کاربر دیگر',
      tasks: [{ title: 'تسک غیرمجاز', dueAt: CURRENT_MINUTE_DUE }],
    });

    const sendMessage = createSendMessageMock();
    const scheduler = createHourlyReminderScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      now: () => NOW,
      timeZone: TIME_ZONE,
    });

    await expect(scheduler.runDueReminders(NOW)).resolves.toEqual({ sent: 1, failed: 0 });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]?.[0]).toBe(USER_ID);
    expect(String(sendMessage.mock.calls[0]?.[1])).toContain('تسک مجاز');

    const stored = connection.db.select().from(tasks).all();
    const state = new Map(stored.map((task) => [task.title, task.reminderSentAt]));

    expect(state.get('تسک مجاز')).toEqual(NOW);
    expect(state.get('تسک غیرمجاز')).toBeNull();
  });

  it('registers a per-minute cron job and runs a catch-up tick on start', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'تسک کرون',
      tasks: [{ title: 'تسک زمان‌بندی‌شده', dueAt: CURRENT_MINUTE_DUE }],
    });
    const stop = vi.fn();
    const scheduleCron = vi.fn(
      (_expression: string, _task: () => void, _options: { timezone: string }) => ({ stop }),
    );
    const sendMessage = createSendMessageMock();
    const scheduler = createHourlyReminderScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      now: () => NOW,
      timeZone: TIME_ZONE,
      scheduleCron,
    });

    scheduler.start();

    expect(scheduleCron).toHaveBeenCalledTimes(1);
    const [expression, , options] = scheduleCron.mock.calls[0]!;
    expect(expression).toBe(HOURLY_REMINDER_CRON);
    expect(expression).toBe('* * * * *');
    expect(options).toEqual({ timezone: TIME_ZONE });

    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));

    await scheduler.stop();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
