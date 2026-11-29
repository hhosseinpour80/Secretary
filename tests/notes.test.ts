import { type InlineKeyboard, type Transformer } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBot } from '../src/bot/index.js';
import { createDatabase, runMigrations, type DatabaseConnection } from '../src/db/index.js';
import { saveCaptureBundle } from '../src/services/capture.js';

const USER_ID = 123_456_789;
const OTHER_USER_ID = 987_654_321;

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
): { bot: ReturnType<typeof createBot>; calls: RecordedApiCall[] } => {
  const bot = createBot(
    '123456:test-token',
    { db: connection.db },
    { allowedUserIds, botInfo: BOT_INFO },
  );

  return { bot, calls: installApiMock(bot) };
};

const sentText = (calls: RecordedApiCall[]): string =>
  String(calls.find((call) => call.method === 'sendMessage')?.payload.text);

const sentKeyboard = (calls: RecordedApiCall[]): InlineKeyboard | undefined =>
  calls.find((call) => call.method === 'sendMessage')?.payload.reply_markup as
    | InlineKeyboard
    | undefined;

describe('Notes command', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createDatabase(':memory:');
    runMigrations(connection.db);
  });

  afterEach(() => {
    connection.close();
  });

  it('lists stored notes with type icons, escaped content, and tags', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'یادداشت‌ها',
      memories: [
        {
          type: 'idea',
          subject: 'اپ <جدید>',
          content: 'یک ایده <مهم> برای محصول',
          tags: ['product', '#ایده'],
        },
        {
          type: 'note',
          subject: 'یادداشت خرید',
          content: 'نان و شیر',
          tags: [],
        },
      ],
    });
    saveCaptureBundle(connection.db, {
      telegramId: OTHER_USER_ID,
      rawText: 'یادداشت دیگران',
      memories: [{ type: 'note', subject: 'خصوصی', content: 'نباید دیده شود' }],
    });
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(commandUpdate('/notes'));

    const text = sentText(calls);

    expect(text).toContain('🗒 <b>یادداشت‌ها</b> · ۲ مورد');
    expect(text).toContain('💡 <b>اپ &lt;جدید&gt;</b>');
    expect(text).toContain('<blockquote>یک ایده &lt;مهم&gt; برای محصول</blockquote>');
    expect(text).toContain('#product #ایده');
    expect(text).toContain('🗒 <b>یادداشت خرید</b>');
    expect(text).not.toContain('خصوصی');
    expect(text).not.toContain('نباید دیده شود');
    expect(sentKeyboard(calls)).toBeUndefined();
  });

  it('filters notes by memory type', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'انواع یادداشت',
      memories: [
        { type: 'idea', subject: 'ایده اول', content: 'متن ایده' },
        { type: 'note', subject: 'یادداشت اول', content: 'متن یادداشت' },
        { type: 'goal', subject: 'هدف اول', content: 'متن هدف' },
      ],
    });
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(commandUpdate('/notes idea'));

    const text = sentText(calls);

    expect(text).toContain('· 💡 ایده · ۱ مورد');
    expect(text).toContain('ایده اول');
    expect(text).not.toContain('یادداشت اول');
    expect(text).not.toContain('هدف اول');
  });

  it('rejects unknown note types with usage guidance', async () => {
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(commandUpdate('/notes reminder'));

    expect(sentText(calls)).toContain('این نوع یادداشت رو نمی‌شناسم');
  });

  it('shows a friendly empty state when the user has no notes', async () => {
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(commandUpdate('/notes'));

    expect(sentText(calls)).toContain('یادداشتی ثبت نشده');
  });

  it('scopes notes to the requesting Telegram user', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'یادداشت خودم',
      memories: [{ type: 'note', subject: 'مال خودم', content: 'یادداشت شخصی' }],
    });
    saveCaptureBundle(connection.db, {
      telegramId: OTHER_USER_ID,
      rawText: 'یادداشت دیگران',
      memories: [{ type: 'note', subject: 'مال دیگری', content: 'محرمانه' }],
    });
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(commandUpdate('/notes'));

    const text = sentText(calls);

    expect(text).toContain('مال خودم');
    expect(text).not.toContain('مال دیگری');
    expect(text).not.toContain('محرمانه');
  });
});
