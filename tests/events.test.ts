import { type Transformer } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBot } from '../src/bot/index.js';
import { createDatabase, runMigrations, type DatabaseConnection } from '../src/db/index.js';
import { saveCaptureBundle } from '../src/services/capture.js';

const USER_ID = 123_456_789;
const OTHER_USER_ID = 987_654_321;
const NOW = new Date('2026-11-02T08:00:00.000Z');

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
): { bot: ReturnType<typeof createBot>; calls: RecordedApiCall[] } => {
  const bot = createBot(
    '123456:test-token',
    { db: connection.db, timeZone: 'Asia/Tehran', now: () => NOW },
    { allowedUserIds: [USER_ID, OTHER_USER_ID], botInfo: BOT_INFO },
  );

  return { bot, calls: installApiMock(bot) };
};

const sentText = (calls: RecordedApiCall[]): string =>
  String(calls.find((call) => call.method === 'sendMessage')?.payload.text);

describe('Events command', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createDatabase(':memory:');
    runMigrations(connection.db);
  });

  afterEach(() => {
    connection.close();
  });

  it('lists today’s and upcoming events grouped by local day with time ranges', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'برنامهٔ جلسات',
      events: [
        {
          title: 'جلسه صبح',
          startAt: new Date('2026-11-02T03:00:00.000Z'),
          endAt: new Date('2026-11-02T04:00:00.000Z'),
        },
        {
          title: 'جلسه هارمونی',
          startAt: new Date('2026-11-02T11:30:00.000Z'),
          endAt: new Date('2026-11-02T12:30:00.000Z'),
          location: 'اتاق <جلسات>',
        },
        {
          title: 'بررسی قرارداد',
          startAt: new Date('2026-11-03T05:00:00.000Z'),
          endAt: new Date('2026-11-03T06:00:00.000Z'),
        },
        {
          title: 'رویداد دیروز',
          startAt: new Date('2026-11-01T08:00:00.000Z'),
          endAt: new Date('2026-11-01T09:00:00.000Z'),
        },
      ],
    });
    saveCaptureBundle(connection.db, {
      telegramId: OTHER_USER_ID,
      rawText: 'جلسات دیگران',
      events: [
        {
          title: 'رویداد دیگران',
          startAt: new Date('2026-11-02T09:00:00.000Z'),
          endAt: new Date('2026-11-02T10:00:00.000Z'),
        },
      ],
    });
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(commandUpdate('/events'));

    const text = sentText(calls);

    expect(text).toContain('📅 <b>Events</b> · 3');
    expect(text).toContain('<b>Today · Monday, 2 November 2026</b>');
    expect(text).toContain('🕒 <b>جلسه صبح</b> · 06:30–07:30');
    expect(text).toContain(
      '🕒 <b>جلسه هارمونی</b> · 15:00–16:00 · 📍 اتاق &lt;جلسات&gt;',
    );
    expect(text).not.toContain('<جلسات>');
    expect(text).toContain('<b>Tomorrow · Tuesday, 3 November 2026</b>');
    expect(text).toContain('🕒 <b>بررسی قرارداد</b> · 08:30–09:30');
    expect(text).not.toContain('رویداد دیروز');
    expect(text).not.toContain('رویداد دیگران');
  });

  it('shows a friendly empty state when no upcoming events exist', async () => {
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(commandUpdate('/events'));

    expect(sentText(calls)).toContain('No upcoming events');
  });

  it('documents the events command in help', async () => {
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(commandUpdate('/help'));

    const text = sentText(calls);
    expect(text).toContain('/tasks');
    expect(text).toContain('/events');
    expect(text).toContain('/notes');
  });
});
