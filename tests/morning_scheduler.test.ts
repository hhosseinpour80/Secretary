import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MORNING_BRIEFING_CRON,
  buildEmptyMorningBriefing,
  createMorningBriefingScheduler,
  formatMorningBriefingSpeech,
} from '../src/bot/scheduler.js';
import { createDatabase, runMigrations, type DatabaseConnection } from '../src/db/index.js';
import { briefingDeliveries } from '../src/db/schema.js';
import { saveCaptureBundle } from '../src/services/capture.js';

const USER_ID = 123_456_789;
const TIME_ZONE = 'Asia/Tehran';

const BEFORE_0600 = new Date('2026-10-31T02:00:00.000Z');
const AFTER_0600 = new Date('2026-10-31T03:00:00.000Z');
const NEXT_DAY = new Date('2026-11-01T03:00:00.000Z');

const TODAY_TASK_DUE = new Date('2026-10-31T06:00:00.000Z');
const TODAY_TASK_LATER = new Date('2026-10-31T08:30:00.000Z');
const TOMORROW_TASK_DUE = new Date('2026-11-01T06:00:00.000Z');

const EMPTY_GREETING = [
  '☀️ Good morning!',
  'Today’s agenda · Saturday, 31 October 2026',
  '',
  'Nothing is scheduled for today. Send a message if you have something to add.',
].join('\n');

const createConnection = (): DatabaseConnection => {
  const connection = createDatabase(':memory:');
  runMigrations(connection.db);
  return connection;
};

const createSendMessageMock = () =>
  vi.fn(async (_telegramId: number, _text: string): Promise<void> => {});

const createSendVoiceMock = () =>
  vi.fn(async (_telegramId: number, _audio: Buffer): Promise<void> => {});

const createSpeechMock = (audio: Buffer = Buffer.from('OggS morning briefing')) =>
  vi.fn(async (_text: string): Promise<Buffer> => audio);

describe('Morning briefing scheduler', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createConnection();
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    connection.close();
    vi.restoreAllMocks();
  });

  it('does not send before 06:00 Tehran time', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'Today’s agenda',
      tasks: [{ title: 'بررسی قرارداد', dueAt: TODAY_TASK_DUE }],
    });
    const sendMessage = createSendMessageMock();
    const scheduler = createMorningBriefingScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      timeZone: TIME_ZONE,
    });

    await expect(scheduler.runCatchUp(BEFORE_0600)).resolves.toEqual({
      sent: 0,
      skipped: 0,
      failed: 0,
    });

    expect(sendMessage).not.toHaveBeenCalled();
    expect(connection.db.select().from(briefingDeliveries).all()).toHaveLength(0);
  });

  it('sends the exact empty greeting after 06:00 and only once per day', async () => {
    const sendMessage = createSendMessageMock();
    const scheduler = createMorningBriefingScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      timeZone: TIME_ZONE,
    });

    await expect(scheduler.runCatchUp(AFTER_0600)).resolves.toEqual({
      sent: 1,
      skipped: 0,
      failed: 0,
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(USER_ID, EMPTY_GREETING);
    expect(buildEmptyMorningBriefing(AFTER_0600, TIME_ZONE)).toBe(EMPTY_GREETING);

    const deliveries = connection.db.select().from(briefingDeliveries).all();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      telegramId: USER_ID,
      briefingDate: '2026-10-31',
    });

    await expect(
      scheduler.runCatchUp(new Date(AFTER_0600.getTime() + 60_000)),
    ).resolves.toEqual({ sent: 0, skipped: 1, failed: 0 });

    const restartedScheduler = createMorningBriefingScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      timeZone: TIME_ZONE,
    });
    await expect(restartedScheduler.runCatchUp(AFTER_0600)).resolves.toEqual({
      sent: 0,
      skipped: 1,
      failed: 0,
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);

    await expect(restartedScheduler.runCatchUp(NEXT_DAY)).resolves.toEqual({
      sent: 1,
      skipped: 0,
      failed: 0,
    });
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1]?.[1]).toContain('1 November 2026');
  });

  it('sends both the HTML briefing and a synthesized voice note once per day', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'Today’s agenda',
      tasks: [{ title: 'بررسی قرارداد', dueAt: TODAY_TASK_DUE, priority: 'high' }],
    });
    const audio = Buffer.from('OggS synthesized briefing');
    const sendMessage = createSendMessageMock();
    const sendVoice = createSendVoiceMock();
    const synthesizeSpeech = createSpeechMock(audio);
    const scheduler = createMorningBriefingScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      sendVoice,
      synthesizeSpeech,
      timeZone: TIME_ZONE,
    });

    await expect(scheduler.runCatchUp(AFTER_0600)).resolves.toEqual({
      sent: 1,
      skipped: 0,
      failed: 0,
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(String(sendMessage.mock.calls[0]?.[1])).toContain('📌 <b>Today’s tasks</b>');

    expect(synthesizeSpeech).toHaveBeenCalledTimes(1);
    const speech = synthesizeSpeech.mock.calls[0]?.[0] ?? '';
    expect(speech).toContain('Good morning!');
    expect(speech).toContain('بررسی قرارداد');
    expect(speech).toContain('due at 09:30');
    expect(speech).not.toContain('<b>');
    expect(sendVoice).toHaveBeenCalledTimes(1);
    expect(sendVoice).toHaveBeenCalledWith(USER_ID, audio);

    await expect(
      scheduler.runCatchUp(new Date(AFTER_0600.getTime() + 60_000)),
    ).resolves.toEqual({ sent: 0, skipped: 1, failed: 0 });
    expect(sendVoice).toHaveBeenCalledTimes(1);
  });

  it('falls back to the text briefing when TTS synthesis fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sendMessage = createSendMessageMock();
    const sendVoice = createSendVoiceMock();
    const synthesizeSpeech = vi.fn(async (_text: string): Promise<Buffer> => {
      throw new Error('TTS provider is down');
    });
    const scheduler = createMorningBriefingScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      sendVoice,
      synthesizeSpeech,
      timeZone: TIME_ZONE,
    });

    await expect(scheduler.runCatchUp(AFTER_0600)).resolves.toEqual({
      sent: 1,
      skipped: 0,
      failed: 0,
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendVoice).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(
      'Morning briefing audio failed after text delivery',
    );
    expect(connection.db.select().from(briefingDeliveries).all()).toHaveLength(1);
  });

  it('keeps the text delivery when sending the voice note fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sendMessage = createSendMessageMock();
    const sendVoice = vi.fn(async (_telegramId: number, _audio: Buffer): Promise<void> => {
      throw new Error('Telegram voice upload failed');
    });
    const synthesizeSpeech = createSpeechMock();
    const scheduler = createMorningBriefingScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      sendVoice,
      synthesizeSpeech,
      timeZone: TIME_ZONE,
    });

    await expect(scheduler.runCatchUp(AFTER_0600)).resolves.toEqual({
      sent: 1,
      skipped: 0,
      failed: 0,
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendVoice).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(
      'Morning briefing audio failed after text delivery',
    );
    expect(connection.db.select().from(briefingDeliveries).all()).toHaveLength(1);
  });

  it('builds plain speech text without HTML markup', () => {
    const task = {
      id: 1,
      userId: 1,
      captureId: null,
      title: 'آماده کردن <اسلایدها>',
      status: 'pending' as const,
      priority: 'high' as const,
      category: 'work',
      dueAt: TODAY_TASK_DUE,
      startAt: null,
      endAt: null,
      reminderSentAt: null,
      reminderClaimUntil: null,
      createdAt: TODAY_TASK_DUE,
    };

    expect(formatMorningBriefingSpeech([task], [], AFTER_0600, TIME_ZONE)).toBe(
      [
        'Good morning! Today’s agenda, Saturday, 31 October 2026.',
        'Today’s tasks:',
        '1. آماده کردن <اسلایدها>, due at 09:30, high priority',
        'Today’s events and meetings:',
        'No events today.',
      ].join('\n'),
    );
  });

  it('summarizes only today’s actionable tasks', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'Today’s agenda',
      tasks: [
        {
          title: 'آماده کردن <اسلایدها>',
          dueAt: TODAY_TASK_DUE,
          priority: 'high',
        },
        {
          title: 'پرداخت قبض',
          dueAt: TODAY_TASK_LATER,
          priority: 'medium',
        },
        {
          title: 'کار تمام‌شده',
          dueAt: TODAY_TASK_DUE,
          priority: 'low',
          status: 'done',
        },
        {
          title: 'کار فردا',
          dueAt: TOMORROW_TASK_DUE,
          priority: 'low',
        },
      ],
    });
    const sendMessage = createSendMessageMock();
    const scheduler = createMorningBriefingScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      timeZone: TIME_ZONE,
    });

    await scheduler.runCatchUp(AFTER_0600);

    const text = sendMessage.mock.calls[0]?.[1] ?? '';

    expect(text).toContain('☀️ <b>Good morning!</b>');
    expect(text).toContain('Today’s agenda · Saturday, 31 October 2026');
    expect(text).toContain('📌 <b>Today’s tasks</b>');
    expect(text).toContain('🔴 آماده کردن &lt;اسلایدها&gt; · ⏰ 09:30');
    expect(text).not.toContain('<اسلایدها>');
    expect(text).toContain('🟡 پرداخت قبض · ⏰ 12:00');
    expect(text).not.toContain('کار تمام‌شده');
    expect(text).not.toContain('کار فردا');
    expect(text).not.toContain('Nothing is scheduled for today');
  });

  it('matches the exact Tehran day bounds, excludes completed tasks, and logs query diagnostics', async () => {
    const LAST_MINUTE_TODAY = new Date('2026-10-31T20:29:59.000Z');
    const FIRST_MINUTE_TOMORROW = new Date('2026-10-31T20:30:00.000Z');

    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'مرز روز',
      tasks: [
        { title: 'آخرین دقیقهٔ امروز', dueAt: LAST_MINUTE_TODAY, priority: 'high' },
        { title: 'کار انجام‌شده', dueAt: TODAY_TASK_LATER, status: 'done' },
        { title: 'کار لغوشده', dueAt: TODAY_TASK_LATER, status: 'cancelled' },
        { title: 'اولین دقیقهٔ فردا', dueAt: FIRST_MINUTE_TOMORROW },
        { title: 'بدون موعد' },
      ],
    });
    const sendMessage = createSendMessageMock();
    const scheduler = createMorningBriefingScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      timeZone: TIME_ZONE,
    });

    await scheduler.runCatchUp(AFTER_0600);

    const text = sendMessage.mock.calls[0]?.[1] ?? '';
    expect(text).toContain('آخرین دقیقهٔ امروز');
    expect(text).not.toContain('کار انجام‌شده');
    expect(text).not.toContain('کار لغوشده');
    expect(text).not.toContain('اولین دقیقهٔ فردا');
    expect(text).not.toContain('بدون موعد');

    const infoSpy = vi.mocked(console.info);
    const diagnostics = infoSpy.mock.calls.find(
      ([message]) => message === '[morning-briefing] today task query',
    )?.[1];

    expect(diagnostics).toMatchObject({
      telegramId: USER_ID,
      timeZone: TIME_ZONE,
      dateKey: '2026-10-31',
      dayStartIso: '2026-10-30T20:30:00.000Z',
      dayEndIso: '2026-10-31T20:30:00.000Z',
      dayStartEpochMs: Date.parse('2026-10-30T20:30:00.000Z'),
      dayEndEpochMs: Date.parse('2026-10-31T20:30:00.000Z'),
      dueAtStorage: 'epoch milliseconds',
      dateFilter:
        'due_at < dayEndEpochMs OR (start_at >= dayStartEpochMs AND start_at < dayEndEpochMs)',
      excludedStatuses: ['done', 'cancelled'],
      tasksInRange: 3,
      activeTasksMatched: 1,
      completedTasksInRange: 2,
      undatedActiveTasksExcluded: 1,
    });
    expect(diagnostics?.sql).toContain('due_at');
    expect(diagnostics?.params?.slice(1)).toEqual([
      'done',
      'cancelled',
      Date.parse('2026-10-31T20:30:00.000Z'),
      Date.parse('2026-10-30T20:30:00.000Z'),
      Date.parse('2026-10-31T20:30:00.000Z'),
    ]);
  });

  it('includes overdue tasks and today’s events in the HTML and spoken briefing', async () => {
    const YESTERDAY_TASK_DUE = new Date('2026-10-30T05:00:00.000Z');
    const TODAY_BLOCK_START = new Date('2026-10-31T10:00:00.000Z');
    const TODAY_BLOCK_END = new Date('2026-10-31T10:30:00.000Z');
    const TODAY_EVENT_START = new Date('2026-10-31T08:00:00.000Z');
    const TODAY_EVENT_END = new Date('2026-10-31T09:00:00.000Z');
    const TOMORROW_EVENT_START = new Date('2026-11-01T08:00:00.000Z');
    const TOMORROW_EVENT_END = new Date('2026-11-01T09:00:00.000Z');

    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'برنامهٔ کامل',
      tasks: [
        { title: 'کار عقب‌افتاده', dueAt: YESTERDAY_TASK_DUE, priority: 'high' },
        {
          title: 'پرداخت قبض',
          dueAt: TODAY_TASK_LATER,
          priority: 'medium',
          status: 'in_progress',
        },
        { title: 'کار انجام‌شده', dueAt: TODAY_TASK_DUE, status: 'done' },
        { title: 'کار فردا', dueAt: TOMORROW_TASK_DUE },
        {
          title: 'بلوک کاری',
          startAt: TODAY_BLOCK_START,
          endAt: TODAY_BLOCK_END,
          priority: 'low',
        },
      ],
      events: [
        {
          title: 'جلسهٔ <تیم>',
          startAt: TODAY_EVENT_START,
          endAt: TODAY_EVENT_END,
          location: 'دفتر <مرکزی>',
        },
        {
          title: 'رویداد فردا',
          startAt: TOMORROW_EVENT_START,
          endAt: TOMORROW_EVENT_END,
        },
      ],
    });

    const sendMessage = createSendMessageMock();
    const synthesizeSpeech = createSpeechMock();
    const scheduler = createMorningBriefingScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      sendVoice: createSendVoiceMock(),
      synthesizeSpeech,
      timeZone: TIME_ZONE,
    });

    await scheduler.runCatchUp(AFTER_0600);

    const text = sendMessage.mock.calls[0]?.[1] ?? '';

    expect(text).toContain('📌 <b>Today’s tasks</b>');
    expect(text).toContain('📅 <b>Today’s events and meetings</b>');
    expect(text).toContain(
      '🔴 کار عقب‌افتاده · ⚠️ overdue since Friday, 30 October 2026 · ⏰ 08:30',
    );
    expect(text).toContain('🟡 پرداخت قبض · ⏰ 12:00');
    expect(text).toContain('🟢 بلوک کاری · 🕒 13:30–14:00');
    expect(text).toContain(
      '🕒 <b>جلسهٔ &lt;تیم&gt;</b> · 11:30–12:30 · 📍 دفتر &lt;مرکزی&gt;',
    );
    expect(text).not.toContain('کار انجام‌شده');
    expect(text).not.toContain('کار فردا');
    expect(text).not.toContain('رویداد فردا');
    expect(text).not.toContain('<تیم>');
    expect(text).not.toContain('<مرکزی>');

    const speech = synthesizeSpeech.mock.calls[0]?.[0] ?? '';

    expect(speech).toContain('Today’s tasks:');
    expect(speech).toContain('Today’s events and meetings:');
    expect(speech).toContain(
      '1. کار عقب‌افتاده, overdue since Friday, 30 October 2026, due at 08:30, high priority',
    );
    expect(speech).toContain('2. پرداخت قبض, due at 12:00, medium priority');
    expect(speech).toContain('3. بلوک کاری, from 13:30 to 14:00, low priority');
    expect(speech).toContain('1. جلسهٔ <تیم>, from 11:30 to 12:30, at دفتر <مرکزی>');
    expect(speech).not.toContain('کار انجام‌شده');
    expect(speech).not.toContain('کار فردا');
    expect(speech).not.toContain('رویداد فردا');
    expect(speech).not.toContain('<b>');
  });

  it('releases the delivery claim when Telegram delivery fails so the next run retries', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sendMessage = createSendMessageMock();
    sendMessage.mockRejectedValueOnce(new Error('Telegram is down'));

    const scheduler = createMorningBriefingScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      timeZone: TIME_ZONE,
    });

    await expect(scheduler.runCatchUp(AFTER_0600)).resolves.toEqual({
      sent: 0,
      skipped: 0,
      failed: 1,
    });
    expect(errorSpy).toHaveBeenCalled();
    expect(connection.db.select().from(briefingDeliveries).get()).toMatchObject({
      sentAt: null, claimUntil: null, pendingMessages: [EMPTY_GREETING],
    });

    await expect(
      scheduler.runCatchUp(new Date(AFTER_0600.getTime() + 60_000)),
    ).resolves.toEqual({ sent: 1, skipped: 0, failed: 0 });
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(connection.db.select().from(briefingDeliveries).all()).toHaveLength(1);
  });

  it('checks delivery every minute from 06:00 Tehran time and catches up on start', async () => {
    const stop = vi.fn();
    const scheduleCron = vi.fn(
      (_expression: string, _task: () => void, _options: { timezone: string }) => ({ stop }),
    );
    const sendMessage = createSendMessageMock();
    const scheduler = createMorningBriefingScheduler({
      db: connection.db,
      telegramIds: [USER_ID],
      sendMessage,
      now: () => AFTER_0600,
      timeZone: TIME_ZONE,
      scheduleCron,
    });

    scheduler.start();

    expect(scheduleCron).toHaveBeenCalledTimes(1);
    const [expression, , options] = scheduleCron.mock.calls[0]!;
    expect(expression).toBe(MORNING_BRIEFING_CRON);
    expect(expression).toBe('* 6-23 * * *');
    expect(options).toEqual({ timezone: TIME_ZONE });

    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));

    await scheduler.stop();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('splits a long digest and continues from the first unconfirmed message after a restart', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID, rawText: 'برنامهٔ طولانی',
      tasks: Array.from({ length: 30 }, (_, index) => ({
        title: `${index + 1}. ${'طراحی و بررسی جزئیات <محصول> '.repeat(7)}`, dueAt: TODAY_TASK_DUE,
      })),
    });
    const sendMessage = createSendMessageMock();
    sendMessage.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Telegram interrupted'));
    const dependencies = { db: connection.db, telegramIds: [USER_ID], sendMessage, timeZone: TIME_ZONE };
    const scheduler = createMorningBriefingScheduler(dependencies);
    expect((await scheduler.runCatchUp(AFTER_0600)).failed).toBe(1);
    const first = sendMessage.mock.calls[0]?.[1];
    const second = sendMessage.mock.calls[1]?.[1];
    expect(first).toContain('Good morning');
    expect(second).toContain('Today’s agenda, continued');
    expect(connection.db.select().from(briefingDeliveries).get()?.sentAt).toBeNull();

    const restarted = createMorningBriefingScheduler(dependencies);
    expect((await restarted.runCatchUp(new Date(AFTER_0600.getTime() + 60_000))).sent).toBe(1);
    expect(sendMessage.mock.calls[2]?.[1]).toBe(second);
    expect(sendMessage.mock.calls.filter(([, text]) => text === first)).toHaveLength(1);
    expect(sendMessage.mock.calls.every(([, text]) => text.length <= 4096)).toBe(true);
    expect(connection.db.select().from(briefingDeliveries).get()?.sentAt).toBeInstanceOf(Date);
  });
});
