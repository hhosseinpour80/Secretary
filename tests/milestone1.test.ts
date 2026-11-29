import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDatabase,
  runMigrations,
  type DatabaseConnection,
} from '../src/db/index.js';
import {
  captures,
  events,
  memories,
  reminders,
  rules,
  tasks,
  users,
} from '../src/db/schema.js';
import { saveCaptureBundle } from '../src/services/capture.js';
import {
  formatJalaliDisplay,
  getTemporalContext,
  toPersianDigits,
} from '../src/services/time.js';

const FIXED_ISO = '2026-10-30T11:30:00.000Z';

const createTestConnection = (): DatabaseConnection => {
  const connection = createDatabase(':memory:');
  runMigrations(connection.db);
  return connection;
};

describe('Drizzle SQLite schema', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createTestConnection();
  });

  afterEach(() => {
    connection.close();
  });

  it('persists the full relational graph with column defaults', () => {
    const { db } = connection;

    const user = db.insert(users).values({ telegramId: 123_456_789 }).returning().get();
    expect(user).toBeDefined();
    expect(user!.timezone).toBe('Asia/Tehran');
    expect(user!.createdAt).toBeInstanceOf(Date);

    const capture = db
      .insert(captures)
      .values({
        userId: user!.id,
        rawText: 'فردا ساعت ۵ جلسه با تیم دارم و باید گزارش رو بفرستم',
        telegramMessageId: 42,
      })
      .returning()
      .get();
    expect(capture).toBeDefined();
    expect(capture!.sourceType).toBe('text');
    expect(capture!.status).toBe('pending');
    expect(capture!.createdAt).toBeInstanceOf(Date);

    const dueAt = new Date('2026-10-31T08:30:00.000Z');
    const task = db
      .insert(tasks)
      .values({
        userId: user!.id,
        captureId: capture!.id,
        title: 'ارسال گزارش',
        priority: 'high',
        category: 'work',
        dueAt,
      })
      .returning()
      .get();
    expect(task).toBeDefined();
    expect(task!.status).toBe('pending');
    expect(task!.priority).toBe('high');
    expect(task!.dueAt?.toISOString()).toBe(dueAt.toISOString());

    const startAt = new Date('2026-10-31T11:30:00.000Z');
    const endAt = new Date('2026-10-31T12:30:00.000Z');
    const event = db
      .insert(events)
      .values({
        userId: user!.id,
        captureId: capture!.id,
        title: 'جلسه با تیم',
        startAt,
        endAt,
        location: 'اتاق جلسات',
        category: 'work',
      })
      .returning()
      .get();
    expect(event).toBeDefined();
    expect(event!.startAt.toISOString()).toBe(startAt.toISOString());
    expect(event!.endAt?.toISOString()).toBe(endAt.toISOString());

    const memory = db
      .insert(memories)
      .values({
        userId: user!.id,
        captureId: capture!.id,
        type: 'idea',
        subject: 'بهبود onboarding',
        content: 'یک تور تعاملی کوتاه برای اولین ورود کاربر بسازیم.',
        tags: ['product', 'onboarding'],
        metadata: { source: 'voice-note', confidence: 0.92 },
      })
      .returning()
      .get();
    expect(memory).toBeDefined();
    expect(memory!.tags).toEqual(['product', 'onboarding']);
    expect(memory!.metadata).toEqual({ source: 'voice-note', confidence: 0.92 });

    const memoryWithDefaults = db
      .insert(memories)
      .values({ userId: user!.id, content: 'یادداشت بدون تگ' })
      .returning()
      .get();
    expect(memoryWithDefaults).toBeDefined();
    expect(memoryWithDefaults!.type).toBe('note');
    expect(memoryWithDefaults!.tags).toEqual([]);
    expect(memoryWithDefaults!.metadata).toEqual({});

    const rule = db
      .insert(rules)
      .values({
        userId: user!.id,
        captureId: capture!.id,
        naturalRule: 'همیشه یادآورها را ۱۰ دقیقه قبل از رویداد بفرست',
      })
      .returning()
      .get();
    expect(rule).toBeDefined();
    expect(rule!.isActive).toBe(true);

    const remindAt = new Date('2026-10-31T08:20:00.000Z');
    const reminder = db
      .insert(reminders)
      .values({
        userId: user!.id,
        targetType: 'task',
        targetId: task!.id,
        message: 'گزارش را آماده کن',
        remindAt,
      })
      .returning()
      .get();
    expect(reminder).toBeDefined();
    expect(reminder!.status).toBe('scheduled');
    expect(reminder!.remindAt.toISOString()).toBe(remindAt.toISOString());
    expect(reminder!.targetType).toBe('task');
    expect(reminder!.targetId).toBe(task!.id);

    const loaded = db.query.users
      .findFirst({
        where: eq(users.id, user!.id),
        with: {
          captures: true,
          tasks: true,
          events: true,
          memories: true,
          rules: true,
          reminders: true,
        },
      })
      .sync();

    expect(loaded?.captures).toHaveLength(1);
    expect(loaded?.tasks).toHaveLength(1);
    expect(loaded?.events).toHaveLength(1);
    expect(loaded?.memories).toHaveLength(2);
    expect(loaded?.rules).toHaveLength(1);
    expect(loaded?.reminders).toHaveLength(1);
    expect(loaded?.tasks[0]?.captureId).toBe(capture!.id);
  });

  it('cascades deletion of a user to every owned row', () => {
    const { db } = connection;

    const user = db.insert(users).values({ telegramId: 987_654_321 }).returning().get();
    const capture = db
      .insert(captures)
      .values({ userId: user!.id, rawText: 'برای تست آبشاری' })
      .returning()
      .get();
    const task = db
      .insert(tasks)
      .values({ userId: user!.id, captureId: capture!.id, title: 'تسک' })
      .returning()
      .get();
    db.insert(events)
      .values({
        userId: user!.id,
        captureId: capture!.id,
        title: 'رویداد',
        startAt: new Date('2026-11-01T10:00:00.000Z'),
      })
      .run();
    db.insert(memories)
      .values({ userId: user!.id, captureId: capture!.id, content: 'حافظه' })
      .run();
    db.insert(rules)
      .values({ userId: user!.id, captureId: capture!.id, naturalRule: 'قانون' })
      .run();
    db.insert(reminders)
      .values({
        userId: user!.id,
        targetType: 'task',
        targetId: task!.id,
        message: 'یادآور',
        remindAt: new Date('2026-11-01T09:00:00.000Z'),
      })
      .run();

    db.delete(users).where(eq(users.id, user!.id)).run();

    expect(db.select().from(users).all()).toHaveLength(0);
    expect(db.select().from(captures).all()).toHaveLength(0);
    expect(db.select().from(tasks).all()).toHaveLength(0);
    expect(db.select().from(events).all()).toHaveLength(0);
    expect(db.select().from(memories).all()).toHaveLength(0);
    expect(db.select().from(rules).all()).toHaveLength(0);
    expect(db.select().from(reminders).all()).toHaveLength(0);
  });

  it('detaches structured rows when their source capture is deleted', () => {
    const { db } = connection;

    const user = db.insert(users).values({ telegramId: 111_222_333 }).returning().get();
    const capture = db
      .insert(captures)
      .values({ userId: user!.id, rawText: 'حذف کپچر' })
      .returning()
      .get();
    const task = db
      .insert(tasks)
      .values({ userId: user!.id, captureId: capture!.id, title: 'باقی بمان' })
      .returning()
      .get();

    db.delete(captures).where(eq(captures.id, capture!.id)).run();

    const persistedTask = db.select().from(tasks).where(eq(tasks.id, task!.id)).get();
    expect(persistedTask).toBeDefined();
    expect(persistedTask!.captureId).toBeNull();
    expect(persistedTask!.title).toBe('باقی بمان');
  });
});

describe('saveCaptureBundle atomic persistence', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createTestConnection();
  });

  afterEach(() => {
    connection.close();
  });

  it('creates the user, capture, and every extracted entity in one transaction', () => {
    const { db } = connection;
    const dueAt = new Date('2026-10-31T08:30:00.000Z');
    const startAt = new Date('2026-10-31T11:30:00.000Z');
    const endAt = new Date('2026-10-31T12:30:00.000Z');

    const bundle = saveCaptureBundle(db, {
      telegramId: 555_000_111,
      rawText: 'فردا ساعت ۱۵ جلسه با تیم دارم، یادم باشه گزارش رو هم بفرستم',
      sourceType: 'voice',
      telegramMessageId: 501,
      tasks: [
        {
          title: 'ارسال گزارش',
          priority: 'high',
          category: 'work',
          dueAt,
        },
      ],
      events: [
        {
          title: 'جلسه با تیم',
          startAt,
          endAt,
          location: 'اتاق جلسات',
          category: 'work',
        },
      ],
      memories: [
        {
          type: 'idea',
          subject: 'بهبود onboarding',
          content: 'یک تور تعاملی کوتاه برای اولین ورود کاربر بسازیم.',
          tags: ['product'],
          metadata: { source: 'voice-note' },
        },
      ],
      rules: [{ naturalRule: 'یادآور جلسات را ۱۰ دقیقه قبل بفرست' }],
    });

    expect(bundle.user.telegramId).toBe(555_000_111);
    expect(bundle.user.timezone).toBe('Asia/Tehran');
    expect(bundle.capture.userId).toBe(bundle.user.id);
    expect(bundle.capture.sourceType).toBe('voice');
    expect(bundle.capture.telegramMessageId).toBe(501);
    expect(bundle.capture.status).toBe('processed');

    expect(bundle.tasks).toHaveLength(1);
    expect(bundle.tasks[0]?.captureId).toBe(bundle.capture.id);
    expect(bundle.tasks[0]?.status).toBe('pending');
    expect(bundle.tasks[0]?.priority).toBe('high');
    expect(bundle.tasks[0]?.dueAt?.toISOString()).toBe(dueAt.toISOString());

    expect(bundle.events).toHaveLength(1);
    expect(bundle.events[0]?.captureId).toBe(bundle.capture.id);
    expect(bundle.events[0]?.startAt.toISOString()).toBe(startAt.toISOString());
    expect(bundle.events[0]?.endAt?.toISOString()).toBe(endAt.toISOString());

    expect(bundle.memories).toHaveLength(1);
    expect(bundle.memories[0]?.captureId).toBe(bundle.capture.id);
    expect(bundle.memories[0]?.tags).toEqual(['product']);
    expect(bundle.memories[0]?.metadata).toEqual({ source: 'voice-note' });

    expect(bundle.rules).toHaveLength(1);
    expect(bundle.rules[0]?.captureId).toBe(bundle.capture.id);
    expect(bundle.rules[0]?.isActive).toBe(true);

    const persistedCaptures = db
      .select()
      .from(captures)
      .where(eq(captures.userId, bundle.user.id))
      .all();
    expect(persistedCaptures).toHaveLength(1);

    const persistedTasks = db.select().from(tasks).all();
    const persistedEvents = db.select().from(events).all();
    const persistedMemories = db.select().from(memories).all();
    const persistedRules = db.select().from(rules).all();

    expect(persistedTasks).toHaveLength(1);
    expect(persistedEvents).toHaveLength(1);
    expect(persistedMemories).toHaveLength(1);
    expect(persistedRules).toHaveLength(1);
    expect(persistedTasks[0]?.userId).toBe(bundle.user.id);
    expect(persistedEvents[0]?.userId).toBe(bundle.user.id);
    expect(persistedMemories[0]?.userId).toBe(bundle.user.id);
    expect(persistedRules[0]?.userId).toBe(bundle.user.id);
  });

  it('reuses an existing user across subsequent captures', () => {
    const { db } = connection;

    const first = saveCaptureBundle(db, {
      telegramId: 42,
      rawText: 'اولین کپچر',
    });
    const second = saveCaptureBundle(db, {
      telegramId: 42,
      rawText: 'دومین کپچر',
    });

    expect(second.user.id).toBe(first.user.id);
    expect(db.select().from(users).all()).toHaveLength(1);
    expect(db.select().from(captures).all()).toHaveLength(2);
    expect(first.tasks).toEqual([]);
    expect(second.events).toEqual([]);
  });

  it('rolls back the entire bundle when any insert fails', () => {
    const { db } = connection;

    // Force a NOT NULL violation after the user and capture rows are inserted.
    expect(() =>
      saveCaptureBundle(db, {
        telegramId: 777_888_999,
        rawText: 'این کپچر نباید ذخیره شود',
        tasks: [{ title: null as unknown as string }],
      }),
    ).toThrow();

    expect(db.select().from(users).all()).toHaveLength(0);
    expect(db.select().from(captures).all()).toHaveLength(0);
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });
});

describe('Jalali and Tehran time service', () => {
  it('formats a UTC instant in the Tehran Jalali calendar', () => {
    expect(formatJalaliDisplay(FIXED_ISO)).toBe('جمعه ۸ آبان ۱۴۰۵ — ساعت ۱۵:۰۰');
  });

  it('crosses the Jalali new year boundary in Tehran time', () => {
    expect(formatJalaliDisplay('2026-03-20T20:31:00.000Z')).toBe(
      'شنبه ۱ فروردین ۱۴۰۵ — ساعت ۰۰:۰۱',
    );
  });

  it('normalizes explicit UTC offsets to Tehran time', () => {
    expect(formatJalaliDisplay('2026-10-30T15:00:00+03:30')).toBe(
      'جمعه ۸ آبان ۱۴۰۵ — ساعت ۱۵:۰۰',
    );
  });

  it('rejects invalid ISO input', () => {
    expect(() => formatJalaliDisplay('not-a-date')).toThrow(RangeError);
  });

  it('returns a complete temporal context for prompt injection', () => {
    const context = getTemporalContext(new Date(FIXED_ISO));

    expect(context.timeZone).toBe('Asia/Tehran');
    expect(context.iso).toBe(FIXED_ISO);
    expect(context.gregorian).toEqual({
      date: '2026-10-30',
      time: '15:00',
      weekday: 'Friday',
      dateTime: '2026-10-30 15:00',
    });
    expect(context.jalali).toEqual({
      date: '1405/08/08',
      weekday: 'جمعه',
      year: 1405,
      month: 8,
      day: 8,
      time: '۱۵:۰۰',
      display: 'جمعه ۸ آبان ۱۴۰۵ — ساعت ۱۵:۰۰',
    });
    expect(context.prompt).toContain('Asia/Tehran');
    expect(context.prompt).toContain('Friday, 2026-10-30 15:00');
    expect(context.prompt).toContain('جمعه, 1405/08/08');
    expect(context.prompt).toContain('جمعه ۸ آبان ۱۴۰۵ — ساعت ۱۵:۰۰');
    expect(context.prompt).toContain(FIXED_ISO);
  });

  it('converts Latin digits to Persian digits', () => {
    expect(toPersianDigits('1405/08/02 — 15:00')).toBe('۱۴۰۵/۰۸/۰۲ — ۱۵:۰۰');
  });
});
