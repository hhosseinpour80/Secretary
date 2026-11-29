import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, runMigrations, type DatabaseConnection } from '../src/db/index.js';
import { saveCaptureBundle } from '../src/services/capture.js';
import {
  findConflictsForRanges,
  findScheduleConflicts,
  resolveEffectiveRange,
  timeRangesOverlap,
} from '../src/services/conflicts.js';

const USER_ID = 123_456_789;
const OTHER_USER_ID = 987_654_321;

const at = (iso: string): Date => new Date(iso);

const range = (start: string, end: string) => ({ startAt: at(start), endAt: at(end) });

describe('timeRangesOverlap', () => {
  it('detects partial, contained, and containing overlaps', () => {
    const base = range('2026-11-02T09:00:00.000Z', '2026-11-02T10:00:00.000Z');

    expect(timeRangesOverlap(base, range('2026-11-02T09:30:00.000Z', '2026-11-02T10:30:00.000Z'))).toBe(true);
    expect(timeRangesOverlap(base, range('2026-11-02T09:15:00.000Z', '2026-11-02T09:45:00.000Z'))).toBe(true);
    expect(timeRangesOverlap(base, range('2026-11-02T08:00:00.000Z', '2026-11-02T11:00:00.000Z'))).toBe(true);
  });

  it('treats touching boundaries and disjoint ranges as non-overlapping', () => {
    const base = range('2026-11-02T09:00:00.000Z', '2026-11-02T10:00:00.000Z');

    expect(timeRangesOverlap(base, range('2026-11-02T10:00:00.000Z', '2026-11-02T11:00:00.000Z'))).toBe(false);
    expect(timeRangesOverlap(base, range('2026-11-02T08:00:00.000Z', '2026-11-02T09:00:00.000Z'))).toBe(false);
    expect(timeRangesOverlap(base, range('2026-11-02T12:00:00.000Z', '2026-11-02T13:00:00.000Z'))).toBe(false);
  });
});

describe('findScheduleConflicts', () => {
  let connection: DatabaseConnection;

  beforeEach(() => {
    connection = createDatabase(':memory:');
    runMigrations(connection.db);
  });

  afterEach(() => {
    connection.close();
  });

  const seedSchedule = () => {
    const owner = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'برنامه',
      tasks: [
        {
          title: 'تسک باز',
          status: 'pending',
          startAt: at('2026-11-02T09:00:00.000Z'),
          endAt: at('2026-11-02T10:00:00.000Z'),
        },
        {
          title: 'تسک در حال انجام',
          status: 'in_progress',
          startAt: at('2026-11-02T10:30:00.000Z'),
          endAt: at('2026-11-02T11:30:00.000Z'),
        },
        {
          title: 'تسک انجام‌شده',
          status: 'done',
          startAt: at('2026-11-02T09:00:00.000Z'),
          endAt: at('2026-11-02T10:00:00.000Z'),
        },
        {
          title: 'تسک لغوشده',
          status: 'cancelled',
          startAt: at('2026-11-02T09:00:00.000Z'),
          endAt: at('2026-11-02T10:00:00.000Z'),
        },
        {
          title: 'تسک بدون پایان',
          status: 'pending',
          startAt: at('2026-11-02T09:00:00.000Z'),
          endAt: null,
        },
      ],
      events: [
        {
          title: 'جلسهٔ هم‌پوشان',
          startAt: at('2026-11-02T09:15:00.000Z'),
          endAt: at('2026-11-02T09:45:00.000Z'),
        },
        {
          title: 'رویداد بدون پایان',
          startAt: at('2026-11-02T09:15:00.000Z'),
          endAt: null,
        },
      ],
    });

    saveCaptureBundle(connection.db, {
      telegramId: OTHER_USER_ID,
      rawText: 'برنامهٔ کاربر دیگر',
      tasks: [
        {
          title: 'تسک کاربر دیگر',
          status: 'pending',
          startAt: at('2026-11-02T09:00:00.000Z'),
          endAt: at('2026-11-02T10:00:00.000Z'),
        },
      ],
      events: [
        {
          title: 'رویداد کاربر دیگر',
          startAt: at('2026-11-02T09:00:00.000Z'),
          endAt: at('2026-11-02T10:00:00.000Z'),
        },
      ],
    });

    return owner;
  };

  it('returns active tasks and events, applying a default duration to open-ended items', () => {
    seedSchedule();

    const conflicts = findScheduleConflicts(
      connection.db,
      USER_ID,
      range('2026-11-02T09:30:00.000Z', '2026-11-02T10:15:00.000Z'),
    );

    expect(conflicts.map((conflict) => `${conflict.kind}:${conflict.title}`)).toEqual([
      'task:تسک باز',
      'task:تسک بدون پایان',
      'event:جلسهٔ هم‌پوشان',
      'event:رویداد بدون پایان',
    ]);
    expect(conflicts[0]?.startAt.toISOString()).toBe('2026-11-02T09:00:00.000Z');
    expect(conflicts[0]?.endAt.toISOString()).toBe('2026-11-02T10:00:00.000Z');
    expect(conflicts[3]?.endAt.toISOString()).toBe('2026-11-02T10:15:00.000Z');
  });

  it('catches a single-point item inside an active block and skips touching boundaries', () => {
    seedSchedule();

    const pointConflicts = findScheduleConflicts(
      connection.db,
      USER_ID,
      range('2026-11-02T11:00:00.000Z', '2026-11-02T11:00:00.000Z'),
    );

    expect(pointConflicts.map((conflict) => conflict.title)).toEqual(['تسک در حال انجام']);
    expect(pointConflicts[0]?.startAt.toISOString()).toBe('2026-11-02T10:30:00.000Z');
    expect(pointConflicts[0]?.endAt.toISOString()).toBe('2026-11-02T11:30:00.000Z');

    const point = at('2026-11-02T11:00:00.000Z');
    expect(resolveEffectiveRange(point, point)).toEqual({
      startAt: point,
      endAt: new Date('2026-11-02T12:00:00.000Z'),
    });

    expect(
      findScheduleConflicts(
        connection.db,
        USER_ID,
        range('2026-11-02T10:15:00.000Z', '2026-11-02T10:30:00.000Z'),
      ),
    ).toEqual([]);
  });

  it('honors the task and event exclusion lists', () => {
    const bundle = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'خود تسک',
      tasks: [
        {
          title: 'تسک جدید',
          startAt: at('2026-11-02T09:00:00.000Z'),
          endAt: at('2026-11-02T10:00:00.000Z'),
        },
      ],
    });
    const existingEvent = saveCaptureBundle(connection.db, {
      telegramId: USER_ID,
      rawText: 'رویداد موجود',
      events: [
        {
          title: 'رویداد موجود',
          startAt: at('2026-11-02T09:30:00.000Z'),
          endAt: at('2026-11-02T10:30:00.000Z'),
        },
      ],
    }).events[0]!;

    expect(
      findScheduleConflicts(
        connection.db,
        USER_ID,
        range('2026-11-02T09:00:00.000Z', '2026-11-02T10:00:00.000Z'),
      ).map((conflict) => conflict.title),
    ).toEqual(['تسک جدید', 'رویداد موجود']);

    expect(
      findScheduleConflicts(
        connection.db,
        USER_ID,
        range('2026-11-02T09:00:00.000Z', '2026-11-02T10:00:00.000Z'),
        { excludeTaskIds: [bundle.tasks[0]!.id], excludeEventIds: [existingEvent.id] },
      ),
    ).toEqual([]);
  });

  it('returns no conflicts for an unknown Telegram user', () => {
    seedSchedule();

    expect(
      findScheduleConflicts(
        connection.db,
        555_555_555,
        range('2026-11-02T09:30:00.000Z', '2026-11-02T10:15:00.000Z'),
      ),
    ).toEqual([]);
  });

  it('deduplicates conflicts across multiple candidate ranges', () => {
    seedSchedule();

    const conflicts = findConflictsForRanges(connection.db, USER_ID, [
      range('2026-11-02T09:05:00.000Z', '2026-11-02T09:20:00.000Z'),
      range('2026-11-02T09:30:00.000Z', '2026-11-02T09:50:00.000Z'),
    ]);

    expect(conflicts.map((conflict) => conflict.title)).toEqual([
      'تسک باز',
      'تسک بدون پایان',
      'جلسهٔ هم‌پوشان',
      'رویداد بدون پایان',
    ]);
  });
});
