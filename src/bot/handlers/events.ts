import { and, asc, eq, gte } from 'drizzle-orm';
import type { Bot } from 'grammy';
import type { Database } from '../../db/index.js';
import { events, users, type Event } from '../../db/schema.js';
import {
  formatJalaliDate,
  formatJalaliDisplay,
  formatJalaliTime,
  getZonedDateKey,
  getZonedDayRange,
  TEHRAN_TIME_ZONE,
  toPersianDigits,
} from '../../services/time.js';
import { escapeHtml } from '../formatters.js';

export const EVENTS_LIST_LIMIT = 10;

const EMPTY_EVENTS_MESSAGE = [
  '📅 <b>رویدادی ثبت نشده.</b>',
  'هر جلسه یا قرار آینده‌ای رو بفرست تا با تاریخ شمسی و ساعت اینجا نشون بدم.',
].join('\n\n');

export interface EventsHandlerDependencies {
  db: Database;
  timeZone?: string;
  now?: () => Date;
}

export interface EventsView {
  text: string;
}

export const getUpcomingEvents = (
  db: Database,
  telegramId: number,
  now: Date,
  timeZone: string = TEHRAN_TIME_ZONE,
  limit: number = EVENTS_LIST_LIMIT,
): Event[] => {
  const user = db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.telegramId, telegramId))
    .get();

  if (!user) {
    return [];
  }

  const { start } = getZonedDayRange(now, timeZone);

  return db
    .select()
    .from(events)
    .where(and(eq(events.userId, user.id), gte(events.startAt, start)))
    .orderBy(asc(events.startAt), asc(events.id))
    .limit(limit)
    .all();
};

const relativeDayLabel = (startAt: Date, now: Date, timeZone: string): string => {
  const startKey = getZonedDateKey(startAt, timeZone);
  const todayKey = getZonedDateKey(now, timeZone);

  if (startKey === todayKey) {
    return 'امروز';
  }

  if (startKey === getZonedDateKey(getZonedDayRange(now, timeZone, 1).start, timeZone)) {
    return 'فردا';
  }

  return '';
};

const formatEventTime = (event: Event, timeZone: string): string => {
  const startLabel = formatJalaliTime(event.startAt, timeZone);

  if (!event.endAt) {
    return startLabel;
  }

  if (getZonedDateKey(event.endAt, timeZone) === getZonedDateKey(event.startAt, timeZone)) {
    return `${startLabel}–${formatJalaliTime(event.endAt, timeZone)}`;
  }

  return `${startLabel} تا ${formatJalaliDisplay(event.endAt.toISOString(), timeZone)}`;
};

const formatEventLine = (event: Event, timeZone: string): string => {
  const location = event.location ? ` · 📍 ${escapeHtml(event.location)}` : '';

  return `🕒 <b>${escapeHtml(event.title)}</b> · ${formatEventTime(event, timeZone)}${location}`;
};

const groupByDay = (list: readonly Event[], timeZone: string): Event[][] => {
  const groups: Event[][] = [];

  for (const event of list) {
    const current = groups[groups.length - 1];

    if (current) {
      const last = current[current.length - 1];

      if (
        last &&
        getZonedDateKey(last.startAt, timeZone) === getZonedDateKey(event.startAt, timeZone)
      ) {
        current.push(event);
        continue;
      }
    }

    groups.push([event]);
  }

  return groups;
};

export const buildEventsView = (
  upcomingEvents: readonly Event[],
  now: Date = new Date(),
  timeZone: string = TEHRAN_TIME_ZONE,
): EventsView => {
  if (upcomingEvents.length === 0) {
    return { text: EMPTY_EVENTS_MESSAGE };
  }

  const heading = `📅 <b>رویدادها</b> · ${toPersianDigits(String(upcomingEvents.length))} مورد`;
  const daySections = groupByDay(upcomingEvents, timeZone).map((dayEvents) => {
    const first = dayEvents[0]!;
    const relative = relativeDayLabel(first.startAt, now, timeZone);
    const dateLabel = escapeHtml(formatJalaliDate(first.startAt, timeZone));
    const title = relative ? `${relative} · ${dateLabel}` : dateLabel;

    return [
      `<b>${title}</b>`,
      ...dayEvents.map((event) => formatEventLine(event, timeZone)),
    ].join('\n');
  });

  return { text: [heading, ...daySections].join('\n\n') };
};

export const registerEventsHandlers = (
  bot: Bot,
  dependencies: EventsHandlerDependencies,
): void => {
  const timeZone = dependencies.timeZone ?? TEHRAN_TIME_ZONE;
  const now = dependencies.now ?? (() => new Date());

  bot.command('events', async (ctx) => {
    const telegramId = ctx.from?.id;

    if (telegramId === undefined) {
      return;
    }

    const runNow = now();
    const upcomingEvents = getUpcomingEvents(dependencies.db, telegramId, runNow, timeZone);
    const { text } = buildEventsView(upcomingEvents, runNow, timeZone);

    await ctx.reply(text, { parse_mode: 'HTML' });
  });
};
