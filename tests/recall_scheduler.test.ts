import { eq } from 'drizzle-orm';
import type { Transformer } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  answerRecallQuestion,
  retrieveRecallRecords,
  type RecallAnswer,
  type RecallQuery,
} from '../src/ai/recall.js';
import type { ExtractContentOptions, ExtractContentParams } from '../src/ai/extractor.js';
import type { ExtractionResult } from '../src/ai/schemas.js';
import { createBot, type BotDependencies } from '../src/bot/index.js';
import { isRecallQuestion } from '../src/bot/handlers/recall.js';
import { createDatabase, runMigrations, type DatabaseConnection } from '../src/db/index.js';
import { captures, reminders } from '../src/db/schema.js';
import { saveCaptureBundle } from '../src/services/capture.js';
import {
  createScheduler,
  type BriefingAudioContext,
  type SchedulerDependencies,
} from '../src/services/scheduler.js';

const USER_ID = 123_456_789;
const OTHER_USER_ID = 987_654_321;

const FIXED_NOW = new Date('2026-10-30T11:30:00.000Z');
const TODAY_TASK_DUE = new Date('2026-10-30T20:29:00.000Z');
const TODAY_EVENT_START = new Date('2026-10-30T14:00:00.000Z');
const TODAY_EVENT_END = new Date('2026-10-30T14:30:00.000Z');
const TOMORROW_EVENT_START = new Date('2026-10-31T11:30:00.000Z');
const TOMORROW_EVENT_END = new Date('2026-10-31T12:30:00.000Z');

const PRE_BRIEFING = new Date('2026-10-31T00:30:00.000Z');
const BRIEFING_DAY = new Date('2026-10-31T01:30:00.000Z');
const MORNING_TASK_DUE = new Date('2026-10-31T06:00:00.000Z');
const MORNING_EVENT_START = new Date('2026-10-31T08:00:00.000Z');
const MORNING_EVENT_END = new Date('2026-10-31T09:00:00.000Z');
const MORNING_REMINDER = new Date('2026-10-31T08:30:00.000Z');
const OVERDUE_TASK_DUE = new Date('2026-10-29T10:00:00.000Z');
const DUE_REMINDER_AT = new Date('2026-10-31T00:00:00.000Z');

const BOT_INFO: UserFromGetMe = {
  id: 900_000_001,
  is_bot: true,
  first_name: 'Secretary',
  username: 'secretary_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

const createConnection = (): DatabaseConnection => {
  const connection = createDatabase(':memory:');
  runMigrations(connection.db);
  return connection;
};

const privateChat = (userId: number): { id: number; type: 'private'; first_name: string } => ({
  id: userId,
  type: 'private',
  first_name: 'Tester',
});

const fromUser = (userId: number): { id: number; is_bot: false; first_name: string } => ({
  id: userId,
  is_bot: false,
  first_name: 'Tester',
});

const textUpdate = (
  text: string,
  options: { userId?: number; messageId?: number } = {},
): Update => {
  const userId = options.userId ?? USER_ID;
  const messageId = options.messageId ?? 1;
  const command = text.split(/\s+/)[0] ?? text;

  if (text.startsWith('/')) {
    return {
      update_id: messageId,
      message: {
        message_id: messageId,
        date: 1_700_000_000,
        chat: privateChat(userId),
        from: fromUser(userId),
        text,
        entities: [{ type: 'bot_command', offset: 0, length: command.length }],
      },
    };
  }

  return {
    update_id: messageId,
    message: {
      message_id: messageId,
      date: 1_700_000_000,
      chat: privateChat(userId),
      from: fromUser(userId),
      text,
    },
  };
};

const emptyResult = (): ExtractionResult => ({
  tasks: [],
  events: [],
  memories: [],
  rules: [],
  reminders: [],
});

const createExtractor = () =>
  vi.fn(
    async (
      _params: ExtractContentParams,
      _options?: ExtractContentOptions,
    ): Promise<ExtractionResult> => emptyResult(),
  );

interface RecordedApiCall {
  method: string;
  payload: Record<string, unknown>;
}

const installApiMock = (bot: ReturnType<typeof createBot>): RecordedApiCall[] => {
  const calls: RecordedApiCall[] = [];

  bot.api.config.use(
    (async (_previous, method, payload) => {
      calls.push({ method, payload: payload as unknown as Record<string, unknown> });
      return { ok: true, result: true } as never;
    }) as Transformer,
  );

  return calls;
};

const createTestBot = (
  connection: DatabaseConnection,
  overrides: Partial<BotDependencies> = {},
): {
  bot: ReturnType<typeof createBot>;
  calls: RecordedApiCall[];
  extract: ReturnType<typeof createExtractor>;
} => {
  const extract = createExtractor();

  const bot = createBot(
    '123456:test-token',
    {
      db: connection.db,
      extract,
      now: () => FIXED_NOW,
      timeZone: 'Asia/Tehran',
      ...overrides,
    },
    { allowedUserIds: [USER_ID], botInfo: BOT_INFO },
  );

  return { bot, calls: installApiMock(bot), extract };
};

const findCall = (calls: RecordedApiCall[], method: string): RecordedApiCall | undefined =>
  calls.find((call) => call.method === method);

const sentTexts = (calls: RecordedApiCall[]): string[] =>
  calls
    .filter((call) => call.method === 'sendMessage')
    .map((call) => String(call.payload.text ?? ''));

const createFakeGenerator = (text: string | undefined) => {
  const generate = vi.fn(
    async (_prompt: string, _systemInstruction?: string): Promise<string> => text ?? '',
  );

  return { generate };
};

const seedRecallData = (db: DatabaseConnection['db']) =>
  saveCaptureBundle(db, {
    telegramId: USER_ID,
    rawText: 'یادداشت اولیه دربارهٔ گزارش مالی',
    timezone: 'Asia/Tehran',
    tasks: [
      {
        title: 'ارسال گزارش مالی',
        dueAt: TODAY_TASK_DUE,
        priority: 'high',
        category: 'work',
      },
      { title: 'خرید نان', priority: 'low' },
    ],
    events: [
      {
        title: 'تماس با شریک',
        startAt: TODAY_EVENT_START,
        endAt: TODAY_EVENT_END,
        category: 'work',
      },
      {
        title: 'جلسه با تیم محصول',
        startAt: TOMORROW_EVENT_START,
        endAt: TOMORROW_EVENT_END,
        location: 'اتاق جلسات',
        category: 'work',
      },
    ],
    memories: [
      {
        type: 'idea',
        subject: 'اپ عادت‌ها',
        content: 'یک اپلیکیشن برای پیگیری عادت‌ها بسازیم',
        tags: ['product', 'ایده'],
      },
    ],
  });

const seedReminder = (
  db: DatabaseConnection['db'],
  message = 'زنگ زدن به مامان <فوری>',
  remindAt = DUE_REMINDER_AT,
) =>
  saveCaptureBundle(db, {
    telegramId: USER_ID,
    rawText: 'یادآور آزمایشی',
    reminders: [{ message, remindAt }],
  });

const createSendMessageMock = () =>
  vi.fn(async (_telegramId: number, _text: string): Promise<void> => {});

const createSchedulerForTest = (
  connection: DatabaseConnection,
  overrides: Partial<SchedulerDependencies> = {},
) =>
  createScheduler({
    db: connection.db,
    telegramIds: [USER_ID],
    sendMessage: createSendMessageMock(),
    timeZone: 'Asia/Tehran',
    ...overrides,
  });

const seedMorningAgenda = (db: DatabaseConnection['db']) =>
  saveCaptureBundle(db, {
    telegramId: USER_ID,
    rawText: 'برنامهٔ صبح',
    tasks: [
      {
        title: 'آماده کردن <اسلایدها>',
        dueAt: MORNING_TASK_DUE,
        priority: 'high',
        category: 'work',
      },
      {
        title: 'پرداخت قبض',
        dueAt: OVERDUE_TASK_DUE,
        priority: 'medium',
      },
    ],
    events: [
      {
        title: 'جلسه با تیم',
        startAt: MORNING_EVENT_START,
        endAt: MORNING_EVENT_END,
        category: 'work',
      },
    ],
    reminders: [{ message: 'تماس با دکتر', remindAt: MORNING_REMINDER }],
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Grounded recall retrieval', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createConnection();
  });

  afterEach(() => {
    connection.close();
  });

  it('retrieves user-scoped records and grounds the AI answer in them', async () => {
    seedRecallData(connection.db);
    const { generate } = createFakeGenerator('گزارش مالی را تا امشب بفرست [T1].');

    const result = await answerRecallQuestion(
      {
        db: connection.db,
        telegramId: USER_ID,
        question: 'گزارش مالی را کِی باید بفرستم؟',
        now: FIXED_NOW,
      },
      { generate },
    );

    expect(generate).toHaveBeenCalledTimes(1);
    const request = generate.mock.calls[0]!;
    expect(request[1]).toContain('Use ONLY the CONTEXT RECORDS');
    expect(request[0]).toContain('ارسال گزارش مالی');
    expect(request[0]).toContain('USER QUESTION');
    expect(request[0]).toContain('گزارش مالی را کِی باید بفرستم؟');
    expect(result.grounded).toBe(true);
    expect(result.answer).toContain('گزارش مالی');
    expect(result.sources.map((source) => source.ref)).toEqual(['T1']);
    expect(result.records.some((record) => record.type === 'capture')).toBe(true);
  });

  it('rejects an answer with an unknown reference even if it also cites a real record', async () => {
    seedRecallData(connection.db);
    const { generate } = createFakeGenerator('ساعت ۹ [T1] [E999].');
    const result = await answerRecallQuestion({
      db: connection.db, telegramId: USER_ID, question: 'گزارش مالی را کی بفرستم؟', now: FIXED_NOW,
    }, { generate });
    expect(result).toMatchObject({ grounded: false, sources: [] });
    expect(result.answer).not.toContain('E999');
  });

  it('never calls the model and states that nothing was found when no record matches', async () => {
    seedRecallData(connection.db);
    const { generate } = createFakeGenerator('این پاسخ نباید تولید شود.');

    const result = await answerRecallQuestion(
      {
        db: connection.db,
        telegramId: USER_ID,
        question: 'دربارهٔ قایق بادبانی چه می‌دانی؟',
        now: FIXED_NOW,
      },
      { generate },
    );

    expect(generate).not.toHaveBeenCalled();
    expect(result.grounded).toBe(false);
    expect(result.records).toHaveLength(0);
    expect(result.sources).toHaveLength(0);
    expect(result.answer).toContain("couldn't find anything");
  });

  it('scopes retrieval to the requesting Telegram user', () => {
    saveCaptureBundle(connection.db, {
      telegramId: OTHER_USER_ID,
      rawText: 'راز کاربر دیگر',
      tasks: [{ title: 'قایق بادبانی محرمانه' }],
    });

    const retrieval = retrieveRecallRecords({
      db: connection.db,
      telegramId: USER_ID,
      question: 'قایق بادبانی',
      now: FIXED_NOW,
    });

    expect(retrieval.records).toHaveLength(0);
  });

  it('returns nothing found without touching the model for an unknown user', async () => {
    const { generate } = createFakeGenerator('نباید صدا زده شود.');

    const result = await answerRecallQuestion(
      {
        db: connection.db,
        telegramId: OTHER_USER_ID,
        question: 'برنامهٔ فردا چیست؟',
        now: FIXED_NOW,
      },
      { generate },
    );

    expect(generate).not.toHaveBeenCalled();
    expect(result.grounded).toBe(false);
    expect(result.answer).toContain("couldn't find anything");
  });

  it('applies Tehran today and tomorrow filters to dated records', () => {
    seedRecallData(connection.db);

    const today = retrieveRecallRecords({
      db: connection.db,
      telegramId: USER_ID,
      question: 'امروز چه کارهایی دارم؟',
      now: FIXED_NOW,
    });

    expect(today.dateFilter).toBe('today');
    expect(today.records.map((record) => record.label)).toContain('ارسال گزارش مالی');
    expect(today.records.map((record) => record.label)).not.toContain('جلسه با تیم محصول');

    const tomorrow = retrieveRecallRecords({
      db: connection.db,
      telegramId: USER_ID,
      question: 'فردا چه برنامه‌ای دارم؟',
      now: FIXED_NOW,
    });

    expect(tomorrow.dateFilter).toBe('tomorrow');
    expect(tomorrow.records.map((record) => record.label)).toEqual(['جلسه با تیم محصول']);
  });

  it('falls back to a recent overview for generic questions with no keywords', () => {
    seedRecallData(connection.db);

    const retrieval = retrieveRecallRecords({
      db: connection.db,
      telegramId: USER_ID,
      question: 'چه خبر؟',
      now: FIXED_NOW,
    });

    expect(retrieval.records.some((record) => record.type === 'task')).toBe(true);
    expect(retrieval.records.some((record) => record.type === 'event')).toBe(true);
    expect(retrieval.records.some((record) => record.type === 'memory')).toBe(true);
  });

  it('throws a typed error for empty recall questions', async () => {
    await expect(
      answerRecallQuestion({
        db: connection.db,
        telegramId: USER_ID,
        question: '   ',
        now: FIXED_NOW,
      }),
    ).rejects.toThrow(/between 1 and/);
  });
});

describe('Recall question routing and commands', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createConnection();
  });

  afterEach(() => {
    connection.close();
  });

  it('recognizes Farsi and English questions without capturing commands or statements', () => {
    expect(isRecallQuestion('فردا چه جلسه‌ای دارم؟')).toBe(true);
    expect(isRecallQuestion('کی باید گزارش رو بفرستم')).toBe(true);
    expect(isRecallQuestion('Where is my meeting?')).toBe(true);
    expect(isRecallQuestion('/today')).toBe(false);
    expect(isRecallQuestion('فردا ساعت ۹ جلسه دارم')).toBe(false);
    expect(isRecallQuestion('خرید نان')).toBe(false);
  });

  it('answers a direct question without creating a capture', async () => {
    const recall = vi.fn(
      async (_query: RecallQuery): Promise<RecallAnswer> => ({
        answer: 'گزارش مالی را تا امشب بفرست [T1].',
        grounded: true,
        records: [],
        sources: [{ ref: 'T1', type: 'task', id: 1, label: 'ارسال گزارش مالی' }],
      }),
    );
    const { bot, calls, extract } = createTestBot(connection, { recall });

    await bot.handleUpdate(textUpdate('گزارش مالی رو کِی باید بفرستم؟', { messageId: 71 }));

    expect(recall).toHaveBeenCalledTimes(1);
    expect(recall.mock.calls[0]?.[0].question).toBe('گزارش مالی رو کِی باید بفرستم؟');
    expect(extract).not.toHaveBeenCalled();
    expect(connection.db.select().from(captures).all()).toHaveLength(0);

    const text = sentTexts(calls).join('\n');
    expect(text).toContain('گزارش مالی را تا امشب');
    expect(text).toContain('📚');
    expect(text).toContain('T1');
  });

  it('handles /ask with the question text and shows usage when empty', async () => {
    const recall = vi.fn(
      async (query: RecallQuery): Promise<RecallAnswer> => ({
        answer: `پاسخ به ${query.question}`,
        grounded: true,
        records: [],
        sources: [],
      }),
    );
    const { bot, calls } = createTestBot(connection, { recall });

    await bot.handleUpdate(textUpdate('/ask فردا چه جلسه‌ای دارم؟', { messageId: 72 }));
    await bot.handleUpdate(textUpdate('/ask', { messageId: 73 }));

    expect(recall).toHaveBeenCalledTimes(1);
    expect(recall.mock.calls[0]?.[0].question).toBe('فردا چه جلسه‌ای دارم؟');

    const texts = sentTexts(calls);
    expect(texts[0]).toContain('پاسخ به فردا چه جلسه‌ای دارم؟');
    expect(texts[1]).toContain('What would you like to know?');
    expect(connection.db.select().from(captures).all()).toHaveLength(0);
  });

  it('still captures ordinary statements after the recall handler declines them', async () => {
    const recall = vi.fn(
      async (_query: RecallQuery): Promise<RecallAnswer> => ({
        answer: 'نباید اجرا شود.',
        grounded: false,
        records: [],
        sources: [],
      }),
    );
    const { bot, extract } = createTestBot(connection, { recall });

    await bot.handleUpdate(textUpdate('فردا ساعت ۹ جلسه دارم', { messageId: 74 }));

    expect(recall).not.toHaveBeenCalled();
    expect(extract).toHaveBeenCalledTimes(1);

    const capture = connection.db
      .select()
      .from(captures)
      .where(eq(captures.telegramMessageId, 74))
      .get();
    expect(capture).toBeDefined();
  });

  it('replies with the English daily agenda for /today and /briefing', async () => {
    seedRecallData(connection.db);
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(textUpdate('/today', { messageId: 75 }));
    await bot.handleUpdate(textUpdate('/briefing', { messageId: 76 }));

    const texts = sentTexts(calls);

    expect(texts[0]).toContain('📅 <b>Today’s agenda</b>');
    expect(texts[0]).toContain('Friday, 30 October 2026');
    expect(texts[0]).toContain('ارسال گزارش مالی');
    expect(texts[0]).toContain('تماس با شریک');
    expect(texts[1]).toContain('☀️ <b>Good morning!</b>');
    expect(texts[1]).toContain('Friday, 30 October 2026');
    expect(texts[1]).toContain('ارسال گزارش مالی');
    expect(connection.db.select().from(captures).all()).toHaveLength(1);
  });

  it('shows a friendly empty state when /today has no stored user yet', async () => {
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(textUpdate('/today', { messageId: 77 }));

    const text = sentTexts(calls)[0] ?? '';
    expect(text).toContain('Today’s agenda');
    expect(text).toContain('Nothing saved yet');
  });
});

describe('Durable reminder scheduler', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createConnection();
  });

  afterEach(() => {
    connection.close();
  });

  it('delivers a due reminder exactly once across reruns and a scheduler restart', async () => {
    seedReminder(connection.db);
    const sendMessage = createSendMessageMock();
    const scheduler = createSchedulerForTest(connection, { sendMessage });

    const first = await scheduler.runOnce(PRE_BRIEFING);
    expect(first).toEqual({ sentReminders: 1, sentBriefings: 0, failed: 0 });
    expect(sendMessage).toHaveBeenCalledTimes(1);

    const delivered = sentTexts([
      { method: 'sendMessage', payload: { text: sendMessage.mock.calls[0]?.[1] } },
    ])[0];
    expect(delivered).toContain('⏰ <b>Reminder</b>');
    expect(delivered).toContain('زنگ زدن به مامان &lt;فوری&gt;');
    expect(delivered).not.toContain('<فوری>');

    const stored = connection.db
      .select()
      .from(reminders)
      .where(eq(reminders.targetType, 'capture'))
      .all();
    expect(stored).toHaveLength(1);
    expect(stored[0]?.status).toBe('sent');

    const second = await scheduler.runOnce(new Date(PRE_BRIEFING.getTime() + 60_000));
    expect(second.sentReminders).toBe(0);

    const restarted = createSchedulerForTest(connection, { sendMessage });
    const afterRestart = await restarted.runOnce(new Date(PRE_BRIEFING.getTime() + 120_000));
    expect(afterRestart.sentReminders).toBe(0);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('retries a temporary delivery failure after the backoff', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    seedReminder(connection.db);
    const sendMessage = vi.fn(
      async (_telegramId: number, _text: string): Promise<void> => {
        throw new Error('Telegram is down');
      },
    );
    const scheduler = createSchedulerForTest(connection, { sendMessage });

    const first = await scheduler.runOnce(PRE_BRIEFING);
    expect(first).toEqual({ sentReminders: 0, sentBriefings: 0, failed: 1 });
    expect(errorSpy).toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(1);

    const stored = connection.db
      .select()
      .from(reminders)
      .where(eq(reminders.targetType, 'capture'))
      .get();
    expect(stored).toMatchObject({ status: 'scheduled', deliveryAttempts: 1 });

    sendMessage.mockImplementation(async (_telegramId: number, _text: string): Promise<void> => {});
    const second = await scheduler.runOnce(new Date(PRE_BRIEFING.getTime() + 60_000));
    expect(second.sentReminders).toBe(1);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('skips revoked recipients and restores a claimed reminder after an interruption', async () => {
    const bundle = seedReminder(connection.db);
    const sendMessage = createSendMessageMock().mockImplementation(async () => {
      expect(connection.db.select().from(reminders).where(eq(reminders.id, bundle.reminders[0]!.id)).get())
        .toMatchObject({ status: 'sending', deliveryAttempts: 2 });
    });
    const revoked = createSchedulerForTest(connection, { telegramIds: [], sendMessage, briefingEnabled: false });
    await revoked.runOnce(PRE_BRIEFING);
    expect(sendMessage).not.toHaveBeenCalled();

    const availableAt = new Date(PRE_BRIEFING.getTime() + 120_000);
    connection.db.update(reminders).set({ status: 'sending', deliveryAvailableAt: availableAt, deliveryAttempts: 1 })
      .where(eq(reminders.id, bundle.reminders[0]!.id)).run();
    const restarted = createSchedulerForTest(connection, { sendMessage, briefingEnabled: false });
    await restarted.runOnce(PRE_BRIEFING);
    expect(sendMessage).not.toHaveBeenCalled();
    expect((await restarted.runOnce(availableAt)).sentReminders).toBe(1);
    expect(connection.db.select().from(reminders).get()?.status).toBe('sent');
  });

  it('sends the 05:00 Tehran briefing once and schedules the next day', async () => {
    seedMorningAgenda(connection.db);
    const sendMessage = createSendMessageMock();
    const scheduler = createSchedulerForTest(connection, { sendMessage });

    const first = await scheduler.runOnce(BRIEFING_DAY);
    expect(first.sentBriefings).toBe(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    const briefingText = sendMessage.mock.calls[0]?.[1] ?? '';
    expect(briefingText).toContain('☀️ <b>Good morning!</b>');
    expect(briefingText).toContain('Saturday, 31 October 2026');
    expect(briefingText).toContain('آماده کردن &lt;اسلایدها&gt;');
    expect(briefingText).not.toContain('<اسلایدها>');
    expect(briefingText).toContain('پرداخت قبض');
    expect(briefingText).toContain('overdue');
    expect(briefingText).toContain('جلسه با تیم');
    expect(briefingText).toContain('تماس با دکتر');

    const briefingRows = connection.db
      .select()
      .from(reminders)
      .where(eq(reminders.targetType, 'briefing'))
      .all();
    expect(briefingRows).toHaveLength(2);
    expect(briefingRows.filter((row) => row.status === 'sent')).toHaveLength(1);
    expect(briefingRows.filter((row) => row.status === 'scheduled')).toHaveLength(1);

    const second = await scheduler.runOnce(new Date(BRIEFING_DAY.getTime() + 60_000));
    expect(second.sentBriefings).toBe(0);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    const midday = await scheduler.runOnce(MORNING_REMINDER);
    expect(midday).toEqual({ sentReminders: 1, sentBriefings: 0, failed: 0 });
    expect(sendMessage).toHaveBeenCalledTimes(2);

    const nextDay = await scheduler.runOnce(new Date('2026-11-01T01:30:00.000Z'));
    expect(nextDay.sentBriefings).toBe(1);
    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(sendMessage.mock.calls[2]?.[1]).toContain('1 November 2026');
  });

  it('catches up on the morning briefing right after a restart past 05:00', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: OTHER_USER_ID,
      rawText: 'کاربر تازه',
      tasks: [{ title: 'بررسی قرارداد', dueAt: new Date('2026-10-31T10:00:00.000Z') }],
    });
    const sendMessage = createSendMessageMock();
    const scheduler = createSchedulerForTest(connection, { sendMessage, telegramIds: [OTHER_USER_ID] });
    const catchUpNow = new Date('2026-10-31T06:00:00.000Z');

    const result = await scheduler.runOnce(catchUpNow);

    expect(result.sentBriefings).toBe(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const text = sendMessage.mock.calls[0]?.[1] ?? '';
    expect(text).toContain('Good morning');
    expect(text).toContain('Saturday, 31 October 2026');
    expect(text).toContain('بررسی قرارداد');

    const again = await scheduler.runOnce(new Date(catchUpNow.getTime() + 60_000));
    expect(again.sentBriefings).toBe(0);
  });

  it('can delegate briefings to the 06:00 scheduler while keeping reminders enabled', async () => {
    seedMorningAgenda(connection.db);
    const sendMessage = createSendMessageMock();
    const scheduler = createSchedulerForTest(connection, {
      sendMessage,
      briefingEnabled: false,
    });

    const result = await scheduler.runOnce(BRIEFING_DAY);

    expect(result).toEqual({ sentReminders: 0, sentBriefings: 0, failed: 0 });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(
      connection.db.select().from(reminders).where(eq(reminders.targetType, 'briefing')).all(),
    ).toHaveLength(0);
  });

  it('adds optional TTS audio after the text briefing when configured', async () => {
    seedMorningAgenda(connection.db);
    const sendMessage = createSendMessageMock();
    const synthesize = vi.fn(
      async (_text: string, _context: BriefingAudioContext): Promise<Buffer | null> =>
        Buffer.from('mp3-briefing-audio'),
    );
    const sendVoice = vi.fn(
      async (_telegramId: number, _audio: Buffer, _caption?: string): Promise<void> => {},
    );
    const scheduler = createSchedulerForTest(connection, {
      sendMessage,
      synthesizeBriefingAudio: synthesize,
      sendBriefingAudio: sendVoice,
    });

    await scheduler.runOnce(BRIEFING_DAY);

    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(synthesize).toHaveBeenCalledTimes(1);
    const speechText = synthesize.mock.calls[0]?.[0] ?? '';
    expect(speechText).not.toContain('<b>');
    expect(speechText).not.toContain('&lt;');
    expect(speechText).toContain('آماده کردن <اسلایدها>');
    expect(speechText).toContain('Good morning');
    expect(sendVoice).toHaveBeenCalledTimes(1);
    expect(sendVoice.mock.calls[0]?.[1].toString()).toBe('mp3-briefing-audio');
  });

  it('keeps the clean text briefing when TTS synthesis fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    seedMorningAgenda(connection.db);
    const sendMessage = createSendMessageMock();
    const synthesize = vi.fn(
      async (_text: string, _context: BriefingAudioContext): Promise<Buffer | null> => {
        throw new Error('TTS exploded');
      },
    );
    const sendVoice = vi.fn(
      async (_telegramId: number, _audio: Buffer, _caption?: string): Promise<void> => {},
    );
    const scheduler = createSchedulerForTest(connection, {
      sendMessage,
      synthesizeBriefingAudio: synthesize,
      sendBriefingAudio: sendVoice,
    });

    const result = await scheduler.runOnce(BRIEFING_DAY);

    expect(result.sentBriefings).toBe(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendVoice).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();

    const todayBriefing = connection.db
      .select()
      .from(reminders)
      .where(eq(reminders.targetType, 'briefing'))
      .all()
      .filter((row) => row.remindAt.getTime() === BRIEFING_DAY.getTime())
      .at(0);
    expect(todayBriefing?.status).toBe('sent');
  });
});
