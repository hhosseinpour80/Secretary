import { eq } from 'drizzle-orm';
import { type InlineKeyboard, type Transformer } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ExtractContentOptions,
  type ExtractContentParams,
} from '../src/ai/extractor.js';
import type { ExtractionResult } from '../src/ai/schemas.js';
import { createBot, type BotDependencies } from '../src/bot/index.js';
import { buildCaptureKeyboard } from '../src/bot/formatters.js';
import { getTodayTasksForBriefing } from '../src/bot/scheduler.js';
import { getTasksForView } from '../src/bot/handlers/tasks.js';
import type { TemporaryVoiceFile } from '../src/bot/handlers/voice.js';
import { parseEnv } from '../src/config/env.js';
import type { TranscribeOptions } from '../src/services/stt.js';
import {
  createDatabase,
  runMigrations,
  type DatabaseConnection,
} from '../src/db/index.js';
import { captures, events, memories, reminders, rules, tasks } from '../src/db/schema.js';
import { saveCaptureBundle } from '../src/services/capture.js';
import { createScheduler } from '../src/services/scheduler.js';

const USER_ID = 123_456_789;
const OTHER_USER_ID = 987_654_321;
const FIXED_ISO = '2026-10-30T11:30:00.000Z';
const FIXED_NOW = (): Date => new Date(FIXED_ISO);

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

const voiceUpdate = (
  options: { userId?: number; messageId?: number; caption?: string } = {},
): Update => {
  const userId = options.userId ?? USER_ID;
  const messageId = options.messageId ?? 2;

  return {
    update_id: messageId,
    message: {
      message_id: messageId,
      date: 1_700_000_000,
      chat: privateChat(userId),
      from: fromUser(userId),
      caption: options.caption,
      voice: {
        file_id: 'voice-file-id',
        file_unique_id: 'voice-unique-id',
        duration: 4,
        mime_type: 'audio/ogg',
      },
    },
  };
};

const audioUpdate = (
  options: { userId?: number; messageId?: number } = {},
): Update => {
  const userId = options.userId ?? USER_ID;
  const messageId = options.messageId ?? 4;

  return {
    update_id: messageId,
    message: {
      message_id: messageId,
      date: 1_700_000_000,
      chat: privateChat(userId),
      from: fromUser(userId),
      audio: {
        file_id: 'audio-file-id',
        file_unique_id: 'audio-unique-id',
        duration: 30,
        mime_type: 'audio/mpeg',
      },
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
        text: '✅ Saved',
      },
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

const sampleResult = (): ExtractionResult => ({
  tasks: [
    {
      title: 'ارسال گزارش <فوری>',
      priority: 'high',
      category: 'work',
      due_at: '2026-10-30T20:29:00.000Z',
    },
  ],
  events: [
    {
      title: 'جلسه با تیم',
      start_at: '2026-10-31T11:30:00.000Z',
      end_at: '2026-10-31T13:00:00.000Z',
      location: 'اتاق <جلسات>',
      category: 'work',
    },
  ],
  memories: [
    {
      type: 'idea',
      subject: 'اپ جدید',
      content: 'یک تور <تعاملی> بسازیم',
      tags: ['product', 'ایده'],
    },
  ],
  rules: [{ natural_rule: 'همیشه <کار> را اول انجام بده' }],
  reminders: [
    {
      message: 'زنگ زدن به مامان <فوری>',
      remind_at: '2026-10-30T17:30:00.000Z',
    },
  ],
});

const createExtractor = (result: ExtractionResult) =>
  vi.fn(
    async (
      _params: ExtractContentParams,
      _options?: ExtractContentOptions,
    ): Promise<ExtractionResult> => result,
  );

const TEST_VOICE_PATH = '/tmp/secretary-voice-test/voice.ogg';

const createVoiceFileSaver = (path = TEST_VOICE_PATH) => {
  const cleanup = vi.fn(async (): Promise<void> => {});
  const saveVoiceFile = vi.fn(
    async (_ctx: unknown, _fileId: string): Promise<TemporaryVoiceFile> => ({ path, cleanup }),
  );

  return { saveVoiceFile, cleanup };
};

const createTranscriber = (transcript: string) =>
  vi.fn(
    async (_audio: Buffer | string, _options?: TranscribeOptions): Promise<string> => transcript,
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
  allowedUserIds: readonly number[] = [USER_ID],
): { bot: ReturnType<typeof createBot>; calls: RecordedApiCall[] } => {
  const bot = createBot(
    '123456:test-token',
    {
      db: connection.db,
      extract: createExtractor(emptyResult()),
      saveVoiceFile: createVoiceFileSaver().saveVoiceFile,
      transcribe: createTranscriber('یک یادداشت صوتی'),
      now: FIXED_NOW,
      ...overrides,
    },
    { allowedUserIds, botInfo: BOT_INFO },
  );

  return { bot, calls: installApiMock(bot) };
};

const findCall = (calls: RecordedApiCall[], method: string): RecordedApiCall | undefined =>
  calls.find((call) => call.method === method);

const replyKeyboard = (call: RecordedApiCall | undefined): InlineKeyboard => {
  expect(call).toBeDefined();
  return call!.payload.reply_markup as InlineKeyboard;
};

describe('Telegram allowlist configuration', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createDatabase(':memory:');
    runMigrations(connection.db);
  });

  afterEach(() => {
    connection.close();
  });

  it('parses comma-separated numeric ids and ignores blank segments', () => {
    const parsed = parseEnv({
      NODE_ENV: 'test',
      TELEGRAM_ALLOWED_USER_IDS: ' 111, 222 ,,333 ',
    });

    expect(parsed.TELEGRAM_ALLOWED_USER_IDS).toEqual([111, 222, 333]);
  });

  it('rejects malformed user ids', () => {
    expect(() =>
      parseEnv({ NODE_ENV: 'test', TELEGRAM_ALLOWED_USER_IDS: '123,abc' }),
    ).toThrow(/Invalid Telegram user id/);
  });

  it('requires a non-empty allowlist in production', () => {
    expect(() =>
      parseEnv({
        NODE_ENV: 'production',
        TELEGRAM_BOT_TOKEN: 'token',
        OPENROUTER_API_KEY: 'key',
        TELEGRAM_ALLOWED_USER_IDS: '',
      }),
    ).toThrow(/TELEGRAM_ALLOWED_USER_IDS/);
  });

  it('refuses to create a bot without an allowlist', () => {
    expect(() =>
      createBot(
        'token',
        { db: connection.db },
        { allowedUserIds: [], botInfo: BOT_INFO },
      ),
    ).toThrow(/allowlist/);
  });
});

describe('Telegram authorization middleware', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createDatabase(':memory:');
    runMigrations(connection.db);
  });

  afterEach(() => {
    connection.close();
  });

  it('silently drops messages and callbacks from unauthorized users', async () => {
    const extract = createExtractor(sampleResult());
    const { saveVoiceFile } = createVoiceFileSaver();
    const transcribe = createTranscriber('متن نادیده‌گرفته‌شده');
    const { bot, calls } = createTestBot(connection, { extract, saveVoiceFile, transcribe });

    await bot.handleUpdate(textUpdate('این پیام باید نادیده گرفته شود', { userId: OTHER_USER_ID }));
    await bot.handleUpdate(voiceUpdate({ userId: OTHER_USER_ID }));
    await bot.handleUpdate(
      callbackUpdate('capture:undo:1', { userId: OTHER_USER_ID }),
    );

    expect(extract).not.toHaveBeenCalled();
    expect(saveVoiceFile).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(connection.db.select().from(captures).all()).toHaveLength(0);
  });

  it('does not treat /start as a capture', async () => {
    const extract = createExtractor(sampleResult());
    const { bot, calls } = createTestBot(connection, { extract });

    await bot.handleUpdate(textUpdate('/start', { messageId: 3 }));

    expect(extract).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('sendMessage');
    expect(String(calls[0]?.payload.text)).toContain('Hi! I’m Secretary.');
    expect(connection.db.select().from(captures).all()).toHaveLength(0);
  });

  it('ignores an allowlisted user in a group', async () => {
    const { bot, calls } = createTestBot(connection);
    const update = textUpdate('/tasks');
    if (!update.message) throw new Error('Expected a test message');
    update.message.chat = { id: -100, type: 'group', title: 'Group' };
    await bot.handleUpdate(update);
    expect(calls).toHaveLength(0);
  });

  it('demonstrates capture, deduplication, lists, delivery and undo through the bot', async () => {
    const sample = sampleResult();
    const result = {
      ...sample,
      tasks: sample.tasks.map((task) => ({ ...task, title: 'Send the report' })),
      events: sample.events.map((event) => ({ ...event, title: 'Team meeting' })),
      memories: [],
      rules: [],
      reminders: sample.reminders.map((reminder) => ({ ...reminder, message: 'Call the venue' })),
    };
    const extract = createExtractor(result);
    extract.mockImplementationOnce(async () => {
      expect(connection.db.select().from(captures).get()).toMatchObject({ status: 'pending' });
      return result;
    });
    const { bot, calls } = createTestBot(connection, {
      extract,
      timeZone: 'Europe/Stockholm',
      transcribe: createTranscriber('A voice note'),
    });
    const update = textUpdate(
      'I have a team meeting tomorrow. Send the report and remind me to call the venue.',
      { messageId: 120 },
    );
    await bot.handleUpdate(update);
    await bot.handleUpdate(update);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract.mock.calls[0]?.[1]?.timeZone).toBe('Europe/Stockholm');
    const capture = connection.db.select().from(captures).get()!;
    expect(capture.status).toBe('processed');

    await bot.handleUpdate(textUpdate('/tasks', { messageId: 121 }));
    await bot.handleUpdate(textUpdate('/events', { messageId: 122 }));
    expect(calls.some((call) => String(call.payload.text).includes('Send the report'))).toBe(true);
    expect(calls.some((call) => String(call.payload.text).includes('Team meeting'))).toBe(true);

    const scheduler = createScheduler({
      db: connection.db, telegramIds: [USER_ID], briefingEnabled: false,
      sendMessage: async (id, text) => { await bot.api.sendMessage(id, text, { parse_mode: 'HTML' }); },
    });
    const delivered = await scheduler.runOnce(new Date('2026-10-30T17:31:00Z'));
    expect(delivered.sentReminders).toBe(1);
    await bot.handleUpdate(callbackUpdate(`capture:undo:${capture.id}`, { messageId: 123 }));
    await bot.handleUpdate(update);
    expect(connection.db.select().from(captures).all()).toHaveLength(0);

    await bot.handleUpdate(voiceUpdate({ messageId: 124 }));
    expect(connection.db.select().from(captures).get()).toMatchObject({
      sourceType: 'voice', rawText: 'A voice note', status: 'processed', telegramFileId: null,
    });
  });
});

describe('Text capture flow', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createDatabase(':memory:');
    runMigrations(connection.db);
  });

  afterEach(() => {
    connection.close();
  });

  it('extracts, persists, injects active rules, and renders a Gregorian confirmation', async () => {
    const seed = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'کپچر اولیه',
      rules: [
        { naturalRule: 'همیشه اولویت بالا بده' },
        { naturalRule: 'این قانون خاموش است', isActive: false },
      ],
    });
    const extract = createExtractor(sampleResult());
    const { bot, calls } = createTestBot(connection, { extract });
    const rawText = 'فردا ساعت ۹ جلسه دارم، گزارش رو هم بفرست و این ایده رو یادداشت کن';

    await bot.handleUpdate(textUpdate(rawText, { messageId: 11 }));

    expect(extract).toHaveBeenCalledTimes(1);
    const [params, options] = extract.mock.calls[0]!;
    expect(params).toEqual({
      rawText,
      activeRules: ['همیشه اولویت بالا بده'],
    });
    expect(options?.now?.toISOString()).toBe(FIXED_ISO);

    const capture = connection.db
      .select()
      .from(captures)
      .where(eq(captures.telegramMessageId, 11))
      .get();

    expect(capture).toBeDefined();
    expect(capture!.userId).toBe(seed.user.id);
    expect(capture!.sourceType).toBe('text');
    expect(capture!.status).toBe('processed');
    expect(capture!.rawText).toBe(rawText);

    const storedTasks = connection.db
      .select()
      .from(tasks)
      .where(eq(tasks.captureId, capture!.id))
      .all();
    const storedEvents = connection.db
      .select()
      .from(events)
      .where(eq(events.captureId, capture!.id))
      .all();
    const storedMemories = connection.db
      .select()
      .from(memories)
      .where(eq(memories.captureId, capture!.id))
      .all();
    const storedRules = connection.db
      .select()
      .from(rules)
      .where(eq(rules.captureId, capture!.id))
      .all();
    const storedReminders = connection.db
      .select()
      .from(reminders)
      .where(eq(reminders.targetId, capture!.id))
      .all();

    expect(storedTasks).toHaveLength(1);
    expect(storedTasks[0]?.priority).toBe('high');
    expect(storedTasks[0]?.dueAt?.toISOString()).toBe('2026-10-30T20:29:00.000Z');
    expect(storedEvents).toHaveLength(1);
    expect(storedEvents[0]?.startAt.toISOString()).toBe('2026-10-31T11:30:00.000Z');
    expect(storedMemories).toHaveLength(1);
    expect(storedMemories[0]?.type).toBe('idea');
    expect(storedMemories[0]?.tags).toEqual(['product', 'ایده']);
    expect(storedRules).toHaveLength(1);
    expect(storedReminders).toHaveLength(1);
    expect(storedReminders[0]?.targetType).toBe('capture');
    expect(storedReminders[0]?.targetId).toBe(capture!.id);
    expect(storedReminders[0]?.message).toBe('زنگ زدن به مامان <فوری>');
    expect(storedReminders[0]?.remindAt.toISOString()).toBe('2026-10-30T17:30:00.000Z');
    expect(storedReminders[0]?.status).toBe('scheduled');

    const send = findCall(calls, 'sendMessage');
    expect(send).toBeDefined();
    expect(send!.payload.parse_mode).toBe('HTML');

    const text = String(send!.payload.text);

    expect(text).toContain('✅ <b>Saved</b> · 5 items');
    expect(text).toContain('📌 <b>ارسال گزارش &lt;فوری&gt;</b>');
    expect(text).toContain('🔴 High');
    expect(text).toContain('Friday, 30 October 2026 · 23:59 (Today)');
    expect(text).toContain('📅 <b>جلسه با تیم</b>');
    expect(text).toContain('Saturday, 31 October 2026 · 15:00');
    expect(text).toContain('(until 16:30)');
    expect(text).toContain('Tomorrow');
    expect(text).toContain('📍 اتاق &lt;جلسات&gt;');
    expect(text).toContain('💡 <b>اپ جدید</b>');
    expect(text).toContain('<blockquote>یک تور &lt;تعاملی&gt; بسازیم</blockquote>');
    expect(text).toContain('#product #ایده');
    expect(text).toContain('⚙️ <b>New rule</b>');
    expect(text).toContain('همیشه &lt;کار&gt; را اول انجام بده');
    expect(text).toContain('⏰ <b>Reminder</b>');
    expect(text).toContain('Friday, 30 October 2026 · 21:00 (Today)');
    expect(text).toContain('<blockquote>زنگ زدن به مامان &lt;فوری&gt;</blockquote>');
    expect(text).not.toContain('<فوری>');
    expect(text).not.toContain('<تعاملی>');

    const keyboard = replyKeyboard(send);
    expect(keyboard.inline_keyboard).toEqual([
      [{ text: '✅ Mark done', callback_data: `capture:done:${capture!.id}` }],
      [{ text: '🗑 Undo capture', callback_data: `capture:undo:${capture!.id}` }],
    ]);
  });

  it('stores task time blocks and warns about an overlapping existing event', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'برنامهٔ موجود',
      events: [
        {
          title: 'جلسهٔ موجود',
          startAt: new Date('2026-10-31T12:00:00.000Z'),
          endAt: new Date('2026-10-31T13:00:00.000Z'),
        },
      ],
    });
    const extract = createExtractor({
      tasks: [
        {
          title: 'بلوک تمرکز',
          priority: 'high',
          category: 'work',
          due_at: null,
          start_at: '2026-10-31T11:30:00.000Z',
          end_at: '2026-10-31T12:30:00.000Z',
        },
      ],
      events: [],
      memories: [],
      rules: [],
      reminders: [],
    });
    const { bot, calls } = createTestBot(connection, { extract });

    await bot.handleUpdate(textUpdate('فردا ساعت ۳ تا ۴ تمرکز کن', { messageId: 31 }));

    const capture = connection.db
      .select()
      .from(captures)
      .where(eq(captures.telegramMessageId, 31))
      .get();
    const storedTask = connection.db
      .select()
      .from(tasks)
      .where(eq(tasks.captureId, capture!.id))
      .get();

    expect(storedTask?.startAt?.toISOString()).toBe('2026-10-31T11:30:00.000Z');
    expect(storedTask?.endAt?.toISOString()).toBe('2026-10-31T12:30:00.000Z');
    expect(storedTask?.status).toBe('pending');

    const text = String(findCall(calls, 'sendMessage')?.payload.text);
    expect(text).toContain('⚠️ <b>Schedule conflict</b>');
    expect(text).toContain('📅 <b>جلسهٔ موجود</b>');
  });

  it('does not warn when a task time block only touches an existing event', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'برنامهٔ موجود',
      events: [
        {
          title: 'جلسهٔ مجاور',
          startAt: new Date('2026-10-31T13:00:00.000Z'),
          endAt: new Date('2026-10-31T14:00:00.000Z'),
        },
      ],
    });
    const extract = createExtractor({
      tasks: [
        {
          title: 'بلوک بدون تداخل',
          priority: 'medium',
          category: 'general',
          due_at: null,
          start_at: '2026-10-31T12:00:00.000Z',
          end_at: '2026-10-31T13:00:00.000Z',
        },
      ],
      events: [],
      memories: [],
      rules: [],
      reminders: [],
    });
    const { bot, calls } = createTestBot(connection, { extract });

    await bot.handleUpdate(textUpdate('فردا ۳:۳۰ تا ۴:۳۰ تمرکز', { messageId: 32 }));

    const text = String(findCall(calls, 'sendMessage')?.payload.text);
    expect(text).toContain('بلوک بدون تداخل');
    expect(text).not.toContain('⚠️ <b>Schedule conflict</b>');
  });

  it('warns when a due-only task time falls inside an existing block', async () => {
    saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'بلوک موجود',
      events: [
        {
          title: 'بلوک طولانی',
          startAt: new Date('2026-10-31T11:30:00.000Z'),
          endAt: new Date('2026-10-31T13:00:00.000Z'),
        },
      ],
    });
    const extract = createExtractor({
      tasks: [
        {
          title: 'رفتن پیش دوستم',
          priority: 'medium',
          category: 'personal',
          due_at: '2026-10-31T12:00:00.000Z',
        },
      ],
      events: [],
      memories: [],
      rules: [],
      reminders: [],
    });
    const { bot, calls } = createTestBot(connection, { extract });

    await bot.handleUpdate(textUpdate('فردا ساعت ۱۲ بریم پیش دوستم', { messageId: 33 }));

    const capture = connection.db
      .select()
      .from(captures)
      .where(eq(captures.telegramMessageId, 33))
      .get();
    const storedTask = connection.db
      .select()
      .from(tasks)
      .where(eq(tasks.captureId, capture!.id))
      .get();

    expect(storedTask?.startAt?.toISOString()).toBe('2026-10-31T12:00:00.000Z');
    expect(storedTask?.endAt?.toISOString()).toBe('2026-10-31T13:00:00.000Z');

    const text = String(findCall(calls, 'sendMessage')?.payload.text);
    expect(text).toContain('⚠️ <b>Schedule conflict</b>');
    expect(text).toContain('📅 <b>بلوک طولانی</b>');
  });

  it('hides the complete button for captures without tasks', () => {
    const bundle = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'فقط یک یادداشت',
      memories: [{ content: 'یک واقعیت' }],
    });

    expect(buildCaptureKeyboard(bundle.capture.id, { canComplete: false }).inline_keyboard).toEqual([
      [{ text: '🗑 Undo capture', callback_data: `capture:undo:${bundle.capture.id}` }],
    ]);
  });
});

describe('Voice capture flow', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createDatabase(':memory:');
    runMigrations(connection.db);
  });

  afterEach(() => {
    connection.close();
  });

  it('downloads the ogg voice note, transcribes it, and stores the Persian transcript', async () => {
    const extract = createExtractor(sampleResult());
    const { saveVoiceFile, cleanup } = createVoiceFileSaver();
    const transcript = 'فردا ساعت ۹ جلسه دارم و گزارش رو بفرست';
    const transcribe = createTranscriber(transcript);
    const { bot, calls } = createTestBot(connection, {
      extract,
      saveVoiceFile,
      transcribe,
    });

    await bot.handleUpdate(voiceUpdate({ messageId: 21, caption: 'یادداشت صوتی' }));

    expect(saveVoiceFile).toHaveBeenCalledTimes(1);
    expect(saveVoiceFile.mock.calls[0]?.[1]).toBe('voice-file-id');
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe).toHaveBeenCalledWith(TEST_VOICE_PATH, {
      fileName: 'audio.ogg',
      mimeType: 'audio/ogg',
    });
    expect(cleanup).toHaveBeenCalledTimes(1);

    const [params, options] = extract.mock.calls[0]!;
    expect(params).toEqual({ rawText: transcript, activeRules: [] });
    expect(options?.now?.toISOString()).toBe(FIXED_ISO);

    const capture = connection.db
      .select()
      .from(captures)
      .where(eq(captures.telegramMessageId, 21))
      .get();

    expect(capture).toBeDefined();
    expect(capture!.sourceType).toBe('voice');
    expect(capture!.rawText).toBe(transcript);
    expect(capture!.status).toBe('processed');

    const storedTasks = connection.db
      .select()
      .from(tasks)
      .where(eq(tasks.captureId, capture!.id))
      .all();

    expect(storedTasks).toHaveLength(1);
    expect(storedTasks[0]?.title).toBe('ارسال گزارش <فوری>');
    expect(storedTasks[0]?.status).toBe('pending');
    expect(storedTasks[0]?.priority).toBe('high');

    expect(getTasksForView(connection.db, USER_ID, 'active').map((task) => task.id)).toContain(
      storedTasks[0]?.id,
    );

    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const briefingTasks = getTodayTasksForBriefing(
      connection.db,
      USER_ID,
      new Date(FIXED_ISO),
    );
    infoSpy.mockRestore();

    expect(briefingTasks.map((task) => task.id)).toContain(storedTasks[0]?.id);

    const send = findCall(calls, 'sendMessage');
    expect(String(send?.payload.text)).toContain('✅ <b>Voice note saved</b> · 5 items');
  });

  it('routes an actionable voice task to the pending tasks table and shows it in /tasks', async () => {
    const extract = createExtractor({
      tasks: [
        {
          title: 'جلسه هارمونی',
          priority: 'high',
          category: 'work',
          due_at: '2026-10-31T11:30:00.000Z',
        },
      ],
      events: [],
      memories: [
        {
          type: 'note',
          subject: 'یادداشت جلسه',
          content: 'صورت‌جلسه را بعداً بنویس',
          tags: ['harmony'],
        },
      ],
      rules: [],
      reminders: [],
    });
    const { saveVoiceFile, cleanup } = createVoiceFileSaver();
    const transcribe = createTranscriber('امروز جلسه هارمونی دارم و باید صورت‌جلسه بنویسم');
    const { bot, calls } = createTestBot(connection, {
      extract,
      saveVoiceFile,
      transcribe,
    });

    await bot.handleUpdate(voiceUpdate({ messageId: 25 }));

    expect(cleanup).toHaveBeenCalledTimes(1);

    const capture = connection.db
      .select()
      .from(captures)
      .where(eq(captures.telegramMessageId, 25))
      .get();

    expect(capture!.sourceType).toBe('voice');

    const storedTasks = connection.db
      .select()
      .from(tasks)
      .where(eq(tasks.captureId, capture!.id))
      .all();
    const storedMemories = connection.db
      .select()
      .from(memories)
      .where(eq(memories.captureId, capture!.id))
      .all();

    expect(storedTasks).toHaveLength(1);
    expect(storedTasks[0]?.title).toBe('جلسه هارمونی');
    expect(storedTasks[0]?.status).toBe('pending');
    expect(getTasksForView(connection.db, USER_ID, 'active').map((task) => task.id)).toContain(
      storedTasks[0]?.id,
    );

    expect(storedMemories).toHaveLength(1);
    expect(storedMemories[0]?.subject).toBe('یادداشت جلسه');

    await bot.handleUpdate(textUpdate('/tasks', { messageId: 26 }));

    const taskList = calls.filter((call) => call.method === 'sendMessage').at(-1);
    const taskListText = String(taskList?.payload.text);

    expect(taskListText).toContain('جلسه هارمونی');
    expect(
      (taskList?.payload.reply_markup as InlineKeyboard).inline_keyboard[0]?.[0],
    ).toEqual({
      text: '✅ Done 1',
      callback_data: `task:done:${storedTasks[0]!.id}`,
    });
  });

  it('transcribes uploaded audio with its real MIME type', async () => {
    const extract = createExtractor(emptyResult());
    const audioPath = '/tmp/secretary-voice-test/audio.mp3';
    const { saveVoiceFile, cleanup } = createVoiceFileSaver(audioPath);
    const transcribe = createTranscriber('یک یادداشت صوتی');
    const { bot, calls } = createTestBot(connection, {
      extract,
      saveVoiceFile,
      transcribe,
    });

    await bot.handleUpdate(audioUpdate({ messageId: 22 }));

    expect(saveVoiceFile.mock.calls[0]?.[1]).toBe('audio-file-id');
    expect(transcribe).toHaveBeenCalledWith(audioPath, {
      mimeType: 'audio/mpeg',
    });
    expect(cleanup).toHaveBeenCalledTimes(1);

    const [params] = extract.mock.calls[0]!;
    expect(params).toEqual({ rawText: 'یک یادداشت صوتی', activeRules: [] });

    const capture = connection.db
      .select()
      .from(captures)
      .where(eq(captures.telegramMessageId, 22))
      .get();

    expect(capture).toBeDefined();
    expect(capture!.sourceType).toBe('voice');
    expect(capture!.rawText).toBe('یک یادداشت صوتی');

    const send = findCall(calls, 'sendMessage');
    expect(String(send?.payload.text)).toContain('✅ <b>Voice note saved</b>');
    expect(String(send?.payload.text)).toContain('No structured entries found');
  });

  it('sends a polite fallback and cleans up when transcription fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const extract = createExtractor(emptyResult());
    const { saveVoiceFile, cleanup } = createVoiceFileSaver();
    const transcribe = vi.fn(
      async (_audio: Buffer | string, _options?: TranscribeOptions): Promise<string> => {
        throw new Error('Whisper is down');
      },
    );
    const { bot, calls } = createTestBot(connection, {
      extract,
      saveVoiceFile,
      transcribe,
    });

    await bot.handleUpdate(voiceUpdate({ messageId: 23 }));

    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(extract).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalled();
    expect(connection.db.select().from(captures).get()).toMatchObject({
      status: 'failed', telegramFileId: 'voice-file-id', rawText: '',
    });

    const send = findCall(calls, 'sendMessage');
    expect(String(send?.payload.text)).toContain('Voice note processing failed');
    expect(send?.payload.parse_mode).toBe('HTML');

    transcribe.mockResolvedValueOnce('ویس بازیابی شد');
    await bot.handleUpdate(textUpdate('/retry', { messageId: 123 }));
    expect(connection.db.select().from(captures).all()).toEqual([
      expect.objectContaining({ status: 'processed', telegramFileId: null, rawText: 'ویس بازیابی شد' }),
    ]);
  });

  it('sends the fallback when the Telegram file download fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const extract = createExtractor(emptyResult());
    const saveVoiceFile = vi.fn(
      async (_ctx: unknown, _fileId: string): Promise<TemporaryVoiceFile> => {
        throw new Error('Telegram is down');
      },
    );
    const transcribe = createTranscriber('این متن هرگز استفاده نمی‌شود');
    const { bot, calls } = createTestBot(connection, {
      extract,
      saveVoiceFile,
      transcribe,
    });

    await bot.handleUpdate(voiceUpdate({ messageId: 24 }));

    expect(transcribe).not.toHaveBeenCalled();
    expect(extract).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    expect(connection.db.select().from(captures).get()).toMatchObject({
      status: 'failed', telegramFileId: 'voice-file-id', rawText: '',
    });
    expect(String(findCall(calls, 'sendMessage')?.payload.text)).toContain(
      'Voice note processing failed',
    );
  });

  it('keeps the raw capture and offers undo when extraction fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const extract = vi.fn(
      async (
        _params: ExtractContentParams,
        _options?: ExtractContentOptions,
      ): Promise<ExtractionResult> => {
        throw new Error('AI provider exploded');
      },
    );
    const { bot, calls } = createTestBot(connection, { extract });
    const rawText = 'فردا ساعت ۹ یادم باشه زنگ بزنم';

    await bot.handleUpdate(textUpdate(rawText, { messageId: 31 }));

    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();

    const capture = connection.db
      .select()
      .from(captures)
      .where(eq(captures.telegramMessageId, 31))
      .get();

    expect(capture).toBeDefined();
    expect(capture!.status).toBe('failed');
    expect(capture!.rawText).toBe(rawText);
    expect(connection.db.select().from(tasks).all()).toHaveLength(0);

    const send = findCall(calls, 'sendMessage');
    const text = String(send?.payload.text);

    expect(text).toContain('⚠️ <b>Processing failed</b>');
    expect(text).toContain('Your original text was saved');
    expect(replyKeyboard(send).inline_keyboard).toEqual([
      [{ text: '🗑 Undo capture', callback_data: `capture:undo:${capture!.id}` }],
    ]);
  });
});

describe('Inline callback actions', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createDatabase(':memory:');
    runMigrations(connection.db);
  });

  afterEach(() => {
    connection.close();
  });

  it('marks the capture tasks done and removes the complete button', async () => {
    const bundle = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'سه تسک',
      tasks: [
        { title: 'تسک اول' },
        { title: 'تسک دوم', status: 'in_progress' },
        { title: 'تسک سوم', status: 'done' },
      ],
    });
    const { bot, calls } = createTestBot(connection);
    const messageId = 60;

    await bot.handleUpdate(
      callbackUpdate(`capture:done:${bundle.capture.id}`, { messageId }),
    );

    const storedTasks = connection.db
      .select()
      .from(tasks)
      .where(eq(tasks.captureId, bundle.capture.id))
      .all();

    expect(storedTasks.every((task) => task.status === 'done')).toBe(true);

    const answer = findCall(calls, 'answerCallbackQuery');
    expect(answer?.payload.text).toBe('✅ 2 tasks completed.');

    const edit = findCall(calls, 'editMessageReplyMarkup');
    expect(edit).toBeDefined();
    const keyboard = edit!.payload.reply_markup as InlineKeyboard;
    expect(keyboard.inline_keyboard).toEqual([
      [{ text: '🗑 Undo capture', callback_data: `capture:undo:${bundle.capture.id}` }],
    ]);
  });

  it('deletes every entity and the capture when undo is pressed', async () => {
    const bundle = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'کپچر برای حذف',
      tasks: [{ title: 'تسک' }],
      events: [{ title: 'رویداد', startAt: new Date('2026-10-31T11:30:00.000Z') }],
      memories: [{ content: 'حافظه' }],
      rules: [{ naturalRule: 'قانون' }],
      reminders: [
        {
          message: 'یادآور برای حذف',
          remindAt: new Date('2026-10-30T17:30:00.000Z'),
        },
      ],
    });
    const { bot, calls } = createTestBot(connection);

    await bot.handleUpdate(
      callbackUpdate(`capture:undo:${bundle.capture.id}`, { messageId: 61 }),
    );

    expect(
      connection.db
        .select()
        .from(captures)
        .where(eq(captures.id, bundle.capture.id))
        .all(),
    ).toHaveLength(0);
    expect(connection.db.select().from(tasks).all()).toHaveLength(0);
    expect(connection.db.select().from(events).all()).toHaveLength(0);
    expect(connection.db.select().from(memories).all()).toHaveLength(0);
    expect(connection.db.select().from(rules).all()).toHaveLength(0);
    expect(connection.db.select().from(reminders).all()).toHaveLength(0);

    const answer = findCall(calls, 'answerCallbackQuery');
    expect(answer?.payload.text).toBe('🗑 Deleted.');

    const edit = findCall(calls, 'editMessageText');
    expect(edit).toBeDefined();
    expect(String(edit!.payload.text)).toContain('Capture undone');
  });

  it('scopes callbacks to the capture owner', async () => {
    const bundle = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'کپچر مالک',
      tasks: [{ title: 'تسک محافظت‌شده' }],
    });
    const { bot, calls } = createTestBot(
      connection,
      {},
      [USER_ID, OTHER_USER_ID],
    );

    await bot.handleUpdate(
      callbackUpdate(`capture:undo:${bundle.capture.id}`, {
        userId: OTHER_USER_ID,
        messageId: 62,
      }),
    );

    expect(
      connection.db
        .select()
        .from(captures)
        .where(eq(captures.id, bundle.capture.id))
        .all(),
    ).toHaveLength(1);
    expect(connection.db.select().from(tasks).all()).toHaveLength(1);

    const answer = findCall(calls, 'answerCallbackQuery');
    expect(answer?.payload.text).toContain('could not be found');
    expect(findCall(calls, 'editMessageText')).toBeUndefined();
  });
});
