import { eq } from 'drizzle-orm';
import { type InlineKeyboard, type Transformer } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBot } from '../src/bot/index.js';
import { buildEmptyKeyboard } from '../src/bot/formatters.js';
import { createDatabase, runMigrations, type DatabaseConnection } from '../src/db/index.js';
import { tasks } from '../src/db/schema.js';
import { saveCaptureBundle } from '../src/services/capture.js';
import { formatDisplayDateTime } from '../src/services/time.js';

const USER_ID = 123_456_789;
const OTHER_USER_ID = 987_654_321;
const DUE_AT = new Date('2026-10-31T20:29:00.000Z');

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

interface RecordedApiCall {
  method: string;
  payload: Record<string, unknown>;
}

const privateChat = (userId: number): { id: number; type: 'private'; first_name: string } => ({
  id: userId,
  type: 'private',
  first_name: 'Tester',
});

const fromUser = (
  userId: number,
): { id: number; is_bot: false; first_name: string } => ({
  id: userId,
  is_bot: false,
  first_name: 'Tester',
});

const commandUpdate = (
  text: string,
  options: { userId?: number; messageId?: number } = {},
): Update => {
  const userId = options.userId ?? USER_ID;
  const messageId = options.messageId ?? 1;
  const command = text.split(/\s+/)[0] ?? text;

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
};

const callbackUpdate = (
  data: string,
  options: { userId?: number; messageId?: number } = {},
): Update => {
  const userId = options.userId ?? USER_ID;
  const messageId = options.messageId ?? 50;

  return {
    update_id: messageId,
    callback_query: {
      id: `callback-${messageId}`,
      from: fromUser(userId),
      chat_instance: 'test-chat-instance',
      data,
      message: {
        message_id: messageId,
        date: 1_700_000_000,
        chat: privateChat(userId),
        text: '📋 تسک‌های فعال',
      },
    },
  };
};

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
  allowedUserIds: readonly number[] = [USER_ID],
  now?: () => Date,
): { bot: ReturnType<typeof createBot>; calls: RecordedApiCall[] } => {
  const bot = createBot(
    '123456:test-token',
    { db: connection.db, timeZone: 'Asia/Tehran', ...(now ? { now } : {}) },
    { allowedUserIds, botInfo: BOT_INFO },
  );

  return { bot, calls: installApiMock(bot) };
};

const findCall = (calls: RecordedApiCall[], method: string): RecordedApiCall | undefined =>
  calls.find((call) => call.method === method);

const keyboardOf = (call: RecordedApiCall | undefined): InlineKeyboard =>
  call?.payload.reply_markup as InlineKeyboard;

const taskButtonRows = (
  list: readonly { id: number; position: string }[],
): { text: string; callback_data: string }[][] =>
  list.map(({ id, position }) => [
    { text: `✅ Done ${position}`, callback_data: `task:done:${id}` },
    { text: `🗑 Delete ${position}`, callback_data: `task:delete:${id}` },
  ]);

describe('Task management handlers', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createDatabase(':memory:');
    runMigrations(connection.db);
  });

  afterEach(() => {
    connection.close();
    vi.restoreAllMocks();
  });

  it('lists active tasks with done and delete buttons', async () => {
    const bundle = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'لیست تسک',
      tasks: [
        { title: 'ارسال گزارش <فوری>', priority: 'high', dueAt: DUE_AT },
        { title: 'خرید نان', priority: 'low' },
        { title: 'تسک تمام‌شده', status: 'done' },
        { title: 'تسک لغوشده', status: 'cancelled' },
      ],
    });
    const dated = bundle.tasks[0]!;
    const undated = bundle.tasks[1]!;
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(commandUpdate('/tasks'));

    const send = findCall(calls, 'sendMessage');
    const text = String(send?.payload.text);

    expect(send?.payload.parse_mode).toBe('HTML');
    expect(text).toContain('📋 <b>Active tasks</b> · 2');
    expect(text).toContain('ارسال گزارش &lt;فوری&gt;');
    expect(text).toContain(formatDisplayDateTime(DUE_AT.toISOString()));
    expect(text).toContain('خرید نان');
    expect(text).not.toContain('تسک تمام‌شده');
    expect(text).not.toContain('تسک لغوشده');

    expect(keyboardOf(send).inline_keyboard).toEqual(
      taskButtonRows([
        { id: dated.id, position: '1' },
        { id: undated.id, position: '2' },
      ]),
    );
  });

  it('supports status filters and rejects unknown ones', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'فیلترها',
      tasks: [
        { title: 'تسک باز', status: 'pending' },
        { title: 'تسک انجام‌شده', status: 'done' },
      ],
    });
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(commandUpdate('/tasks done', { messageId: 10 }));

    const filtered = findCall(calls, 'sendMessage');
    expect(String(filtered?.payload.text)).toContain('تسک انجام‌شده');
    expect(String(filtered?.payload.text)).not.toContain('تسک باز');
    expect(keyboardOf(filtered).inline_keyboard).toEqual(buildEmptyKeyboard().inline_keyboard);

    calls.length = 0;
    await bot.handleUpdate(commandUpdate('/tasks nonsense', { messageId: 11 }));

    expect(String(findCall(calls, 'sendMessage')?.payload.text)).toContain('Unknown task filter');
  });

  it('shows a friendly empty state when there are no active tasks', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'همه انجام شده',
      tasks: [{ title: 'تموم شد', status: 'done' }],
    });
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(commandUpdate('/tasks'));

    const send = findCall(calls, 'sendMessage');
    expect(String(send?.payload.text)).toContain('No active tasks');
    expect(keyboardOf(send).inline_keyboard).toEqual(buildEmptyKeyboard().inline_keyboard);
  });

  it('marks a task done from the callback and edits the list in place', async () => {
    const bundle = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'دو تسک',
      tasks: [{ title: 'تسک اول' }, { title: 'تسک دوم', priority: 'high' }],
    });
    const [first, second] = bundle.tasks;
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(callbackUpdate(`task:done:${first!.id}`, { messageId: 60 }));

    const stored = connection.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, first!.id))
      .get();
    expect(stored?.status).toBe('done');

    expect(findCall(calls, 'answerCallbackQuery')?.payload.text).toBe('✅ Task completed.');

    const edit = findCall(calls, 'editMessageText');
    expect(edit?.payload.parse_mode).toBe('HTML');
    expect(String(edit?.payload.text)).not.toContain('تسک اول');
    expect(String(edit?.payload.text)).toContain('تسک دوم');
    expect(keyboardOf(edit).inline_keyboard).toEqual(
      taskButtonRows([{ id: second!.id, position: '1' }]),
    );
  });

  it('deletes a task from the callback and removes its buttons', async () => {
    const bundle = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'تسک حذفی',
      tasks: [{ title: 'قابل حذف' }],
    });
    const task = bundle.tasks[0]!;
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(callbackUpdate(`task:delete:${task.id}`, { messageId: 61 }));

    expect(
      connection.db.select().from(tasks).where(eq(tasks.id, task.id)).get(),
    ).toBeUndefined();
    expect(findCall(calls, 'answerCallbackQuery')?.payload.text).toBe('🗑 Task deleted.');

    const edit = findCall(calls, 'editMessageText');
    expect(String(edit?.payload.text)).toContain('No active tasks');
    expect(keyboardOf(edit).inline_keyboard).toEqual(buildEmptyKeyboard().inline_keyboard);
  });

  it('scopes task callbacks to their owner', async () => {
    const bundle = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'تسک مالک',
      tasks: [{ title: 'تسک محافظت‌شده' }],
    });
    const task = bundle.tasks[0]!;
    const { bot, calls } = createTestBot(connection, [USER_ID, OTHER_USER_ID]);

    await bot.handleUpdate(
      callbackUpdate(`task:done:${task.id}`, {
        userId: OTHER_USER_ID,
        messageId: 62,
      }),
    );

    expect(
      connection.db.select().from(tasks).where(eq(tasks.id, task.id)).get()?.status,
    ).toBe('pending');
    expect(String(findCall(calls, 'answerCallbackQuery')?.payload.text)).toContain('could not be found');
  });

  it('answers not-found for stale or unknown task callbacks without crashing', async () => {
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(callbackUpdate('task:done:999999', { messageId: 63 }));

    expect(String(findCall(calls, 'answerCallbackQuery')?.payload.text)).toContain('could not be found');
    expect(findCall(calls, 'editMessageText')).toBeDefined();
  });

  it('shows today’s events alongside active tasks and keeps them after a task action', async () => {
    const bundle = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'جلسه و تسک',
      tasks: [{ title: 'پیگیری نتیجهٔ جلسه' }],
      events: [
        {
          title: 'جلسه هارمونی',
          startAt: new Date('2026-11-02T11:30:00.000Z'),
          endAt: new Date('2026-11-02T12:30:00.000Z'),
          location: 'اتاق <جلسات>',
        },
      ],
    });
    const task = bundle.tasks[0]!;
    const now = (): Date => new Date('2026-11-02T08:00:00.000Z');
    const { bot, calls } = createTestBot(connection, [USER_ID], now);

    await bot.handleUpdate(commandUpdate('/tasks'));

    const send = findCall(calls, 'sendMessage');
    const text = String(send?.payload.text);

    expect(text).toContain('📋 <b>Active tasks</b> · 1');
    expect(text).toContain('پیگیری نتیجهٔ جلسه');
    expect(text).toContain('📅 <b>Today’s events</b>');
    expect(text).toContain('🕒 <b>جلسه هارمونی</b> · 15:00–16:00 · 📍 اتاق &lt;جلسات&gt;');
    expect(keyboardOf(send).inline_keyboard).toEqual(
      taskButtonRows([{ id: task.id, position: '1' }]),
    );

    calls.length = 0;
    await bot.handleUpdate(callbackUpdate(`task:done:${task.id}`, { messageId: 64 }));

    const edit = findCall(calls, 'editMessageText');
    expect(String(edit?.payload.text)).toContain('No active tasks');
    expect(String(edit?.payload.text)).toContain('جلسه هارمونی');
    expect(keyboardOf(edit).inline_keyboard).toEqual(buildEmptyKeyboard().inline_keyboard);
  });
});
