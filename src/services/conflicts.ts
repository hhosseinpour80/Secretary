import {
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
} from 'drizzle-orm';
import type { Database } from '../db/index.js';
import {
  events,
  tasks,
  users,
  type TaskStatus,
} from '../db/schema.js';
import { addDefaultTimeBlockDuration, DEFAULT_TIME_BLOCK_DURATION_MS } from './time.js';

const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = ['pending', 'in_progress'];

export interface TimeRange {
  startAt: Date;
  endAt: Date;
}

export type ConflictKind = 'task' | 'event';

export interface ScheduleConflict extends TimeRange {
  kind: ConflictKind;
  id: number;
  title: string;
}

export interface ConflictQueryOptions {
  excludeTaskIds?: readonly number[];
  excludeEventIds?: readonly number[];
}

export const timeRangesOverlap = (first: TimeRange, second: TimeRange): boolean =>
  first.startAt.getTime() < second.endAt.getTime() &&
  first.endAt.getTime() > second.startAt.getTime();

export const resolveEffectiveRange = (
  startAt: Date,
  endAt: Date | null | undefined,
): TimeRange => ({
  startAt,
  endAt:
    endAt != null && endAt.getTime() > startAt.getTime()
      ? endAt
      : addDefaultTimeBlockDuration(startAt),
});

const normalizeCandidate = (candidate: TimeRange): TimeRange | null => {
  if (Number.isNaN(candidate.startAt.getTime()) || Number.isNaN(candidate.endAt.getTime())) {
    return null;
  }

  return resolveEffectiveRange(candidate.startAt, candidate.endAt);
};

const resolveUserId = (db: Database, telegramId: number): number | null =>
  db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.telegramId, telegramId))
    .get()?.id ?? null;

export const findScheduleConflicts = (
  db: Database,
  telegramId: number,
  candidate: TimeRange,
  options: ConflictQueryOptions = {},
): ScheduleConflict[] => {
  const effective = normalizeCandidate(candidate);

  if (effective === null) {
    return [];
  }

  const userId = resolveUserId(db, telegramId);

  if (userId === null) {
    return [];
  }

  const defaultEndThreshold = new Date(
    effective.startAt.getTime() - DEFAULT_TIME_BLOCK_DURATION_MS,
  );

  const taskConditions: SQL[] = [
    eq(tasks.userId, userId),
    inArray(tasks.status, [...ACTIVE_TASK_STATUSES]),
    or(
      and(
        isNotNull(tasks.startAt),
        lt(tasks.startAt, effective.endAt),
        or(
          gt(tasks.endAt, effective.startAt),
          and(isNull(tasks.endAt), gt(tasks.startAt, defaultEndThreshold)),
        )!,
      ),
      and(
        isNull(tasks.startAt),
        isNotNull(tasks.dueAt),
        lt(tasks.dueAt, effective.endAt),
        or(
          gt(tasks.endAt, effective.startAt),
          and(isNull(tasks.endAt), gt(tasks.dueAt, defaultEndThreshold)),
        )!,
      ),
    )!,
  ];

  if (options.excludeTaskIds && options.excludeTaskIds.length > 0) {
    taskConditions.push(notInArray(tasks.id, [...options.excludeTaskIds]));
  }

  const eventConditions: SQL[] = [
    eq(events.userId, userId),
    isNotNull(events.startAt),
    lt(events.startAt, effective.endAt),
    or(
      gt(events.endAt, effective.startAt),
      and(isNull(events.endAt), gt(events.startAt, defaultEndThreshold)),
    )!,
  ];

  if (options.excludeEventIds && options.excludeEventIds.length > 0) {
    eventConditions.push(notInArray(events.id, [...options.excludeEventIds]));
  }

  const taskConflicts: ScheduleConflict[] = db
    .select({
      id: tasks.id,
      title: tasks.title,
      startAt: tasks.startAt,
      endAt: tasks.endAt,
      dueAt: tasks.dueAt,
    })
    .from(tasks)
    .where(and(...taskConditions))
    .all()
    .flatMap((task) => {
      const startAt = task.startAt ?? task.dueAt;

      if (startAt === null) {
        return [];
      }

      const range = resolveEffectiveRange(startAt, task.endAt);

      return [
        {
          kind: 'task' as const,
          id: task.id,
          title: task.title,
          startAt: range.startAt,
          endAt: range.endAt,
        },
      ];
    });

  const eventConflicts: ScheduleConflict[] = db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
      endAt: events.endAt,
    })
    .from(events)
    .where(and(...eventConditions))
    .all()
    .map((event) => {
      const range = resolveEffectiveRange(event.startAt, event.endAt);

      return {
        kind: 'event' as const,
        id: event.id,
        title: event.title,
        startAt: range.startAt,
        endAt: range.endAt,
      };
    });

  return [...taskConflicts, ...eventConflicts].sort(
    (first, second) =>
      first.startAt.getTime() - second.startAt.getTime() ||
      first.kind.localeCompare(second.kind) ||
      first.id - second.id,
  );
};

export const findConflictsForRanges = (
  db: Database,
  telegramId: number,
  ranges: readonly TimeRange[],
  options: ConflictQueryOptions = {},
): ScheduleConflict[] => {
  const seen = new Set<string>();
  const conflicts: ScheduleConflict[] = [];

  for (const range of ranges) {
    for (const conflict of findScheduleConflicts(db, telegramId, range, options)) {
      const key = `${conflict.kind}:${conflict.id}`;

      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      conflicts.push(conflict);
    }
  }

  return conflicts;
};
