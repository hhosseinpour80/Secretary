import { differenceInCalendarDays, format as formatGregorian, isValid, parseISO } from 'date-fns';
import { toZonedTime } from 'date-fns-tz';
import { InlineKeyboard } from 'grammy';
import type {
  Event,
  Memory,
  MemoryType,
  Reminder,
  Rule,
  Task,
  TaskPriority,
} from '../db/schema.js';
import type { CaptureBundle } from '../services/capture.js';
import type { ScheduleConflict } from '../services/conflicts.js';
import {
  formatJalaliDate,
  formatJalaliDisplay,
  formatJalaliTime,
  getZonedDateKey,
  TEHRAN_TIME_ZONE,
  toPersianDigits,
} from '../services/time.js';

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);

interface FormatOptions {
  now?: Date;
  timeZone?: string;
}

const PRIORITY_META: Record<TaskPriority, { icon: string; label: string }> = {
  high: { icon: '🔴', label: 'زیاد' },
  medium: { icon: '🟡', label: 'متوسط' },
  low: { icon: '🟢', label: 'کم' },
};

const CATEGORY_LABELS: Record<string, string> = {
  work: 'شرکت',
  personal: 'شخصی',
  startup: 'استارتاپ',
  general: 'عمومی',
};

const MEMORY_META: Record<MemoryType, { icon: string; label: string }> = {
  note: { icon: '🧠', label: 'یادداشت' },
  memory: { icon: '🧠', label: 'حافظه' },
  fact: { icon: '🧠', label: 'حافظه' },
  quote: { icon: '🧠', label: 'نقل‌قول' },
  reference: { icon: '🧠', label: 'مرجع' },
  idea: { icon: '💡', label: 'ایده' },
  goal: { icon: '🎯', label: 'هدف' },
};

const formatCategory = (category: string | null): string | null => {
  if (category === null || category === '' || category === 'general') {
    return null;
  }

  return `🏷 #${escapeHtml(CATEGORY_LABELS[category] ?? category)}`;
};

const relativeDayLabel = (iso: string, now: Date, timeZone: string): string | null => {
  const target = parseISO(iso);

  if (!isValid(target)) {
    return null;
  }

  const zonedTarget = toZonedTime(target, timeZone);
  const zonedNow = toZonedTime(now, timeZone);
  const dayDifference = differenceInCalendarDays(zonedTarget, zonedNow);

  switch (dayDifference) {
    case 0:
      return 'امروز';
    case 1:
      return 'فردا';
    case 2:
      return 'پس‌فردا';
    case -1:
      return 'دیروز';
    default:
      return formatGregorian(zonedTarget, 'd MMM yyyy');
  }
};

const sameTehranDay = (first: Date, second: Date, timeZone: string): boolean =>
  formatGregorian(toZonedTime(first, timeZone), 'yyyy-MM-dd') ===
  formatGregorian(toZonedTime(second, timeZone), 'yyyy-MM-dd');

export const formatTimeRange = (
  start: Date,
  end: Date,
  timeZone: string = TEHRAN_TIME_ZONE,
): string => {
  if (getZonedDateKey(start, timeZone) === getZonedDateKey(end, timeZone)) {
    return `${formatJalaliDate(start, timeZone)} · ${formatJalaliTime(start, timeZone)}–${formatJalaliTime(end, timeZone)}`;
  }

  return `${formatJalaliDisplay(start.toISOString(), timeZone)} تا ${formatJalaliDisplay(end.toISOString(), timeZone)}`;
};

export const formatConflictWarning = (
  conflicts: readonly ScheduleConflict[],
  timeZone: string = TEHRAN_TIME_ZONE,
): string => {
  const blocks = conflicts.map((conflict) => {
    const icon = conflict.kind === 'event' ? '📅' : '📌';

    return `${icon} <b>${escapeHtml(conflict.title)}</b>\n<i>${formatTimeRange(conflict.startAt, conflict.endAt, timeZone)}</i>`;
  });

  return ['⚠️ <b>تداخل زمانی</b>', 'این بازه با موارد زیر هم‌پوشانی دارد:', ...blocks].join('\n');
};

const formatTask = (task: Task, now: Date, timeZone: string): string => {
  const priority = PRIORITY_META[task.priority];
  const details = [`${priority.icon} ${priority.label}`];

  if (task.startAt && task.endAt) {
    details.push(`🕒 ${formatTimeRange(task.startAt, task.endAt, timeZone)}`);
  }

  if (task.dueAt) {
    const iso = task.dueAt.toISOString();
    const relative = relativeDayLabel(iso, now, timeZone);
    const deadline = relative
      ? `⏰ ${formatJalaliDisplay(iso, timeZone)} (${relative})`
      : `⏰ ${formatJalaliDisplay(iso, timeZone)}`;
    details.push(deadline);
  }

  const category = formatCategory(task.category);

  if (category) {
    details.push(category);
  }

  return `📌 <b>${escapeHtml(task.title)}</b>\n<i>${details.join(' · ')}</i>`;
};

const formatEvent = (event: Event, now: Date, timeZone: string): string => {
  const startIso = event.startAt.toISOString();
  const details = [`🕒 ${formatJalaliDisplay(startIso, timeZone)}`];

  if (event.endAt) {
    const endLabel = sameTehranDay(event.startAt, event.endAt, timeZone)
      ? toPersianDigits(formatGregorian(toZonedTime(event.endAt, timeZone), 'HH:mm'))
      : formatJalaliDisplay(event.endAt.toISOString(), timeZone);
    details[0] = `${details[0]} (تا ${endLabel})`;
  }

  const relative = relativeDayLabel(startIso, now, timeZone);

  if (relative) {
    details.push(relative);
  }

  if (event.location) {
    details.push(`📍 ${escapeHtml(event.location)}`);
  }

  const category = formatCategory(event.category);

  if (category) {
    details.push(category);
  }

  return `📅 <b>${escapeHtml(event.title)}</b>\n<i>${details.join(' · ')}</i>`;
};

const formatMemory = (memory: Memory): string => {
  const meta = MEMORY_META[memory.type];
  const heading = memory.subject?.trim() ? memory.subject : meta.label;
  const tags =
    memory.tags.length > 0
      ? `\n<i>${memory.tags.map((tag) => `#${escapeHtml(tag.replace(/^#/, ''))}`).join(' ')}</i>`
      : '';

  return `${meta.icon} <b>${escapeHtml(heading)}</b>\n<blockquote>${escapeHtml(memory.content)}</blockquote>${tags}`;
};

const formatRule = (rule: Rule): string =>
  `⚙️ <b>قانون جدید</b>\n<blockquote>${escapeHtml(rule.naturalRule)}</blockquote>`;

const formatReminder = (reminder: Reminder, now: Date, timeZone: string): string => {
  const iso = reminder.remindAt.toISOString();
  const relative = relativeDayLabel(iso, now, timeZone);
  const when = relative
    ? `${formatJalaliDisplay(iso, timeZone)} (${relative})`
    : formatJalaliDisplay(iso, timeZone);

  return `⏰ <b>یادآور</b> · <i>${when}</i>\n<blockquote>${escapeHtml(reminder.message)}</blockquote>`;
};

export const formatCaptureConfirmation = (
  bundle: CaptureBundle,
  options: FormatOptions = {},
): string => {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone ?? TEHRAN_TIME_ZONE;
  const itemCount =
    bundle.tasks.length +
    bundle.events.length +
    bundle.memories.length +
    bundle.rules.length +
    bundle.reminders.length;

  const heading =
    bundle.capture.sourceType === 'voice'
      ? '✅ <b>پیام صوتی ثبت شد</b>'
      : '✅ <b>ثبت شد</b>';

  const summary = itemCount > 0 ? `${heading} · ${toPersianDigits(String(itemCount))} مورد` : heading;

  const blocks = [
    ...bundle.tasks.map((task) => formatTask(task, now, timeZone)),
    ...bundle.events.map((event) => formatEvent(event, now, timeZone)),
    ...bundle.memories.map((memory) => formatMemory(memory)),
    ...bundle.rules.map((rule) => formatRule(rule)),
    ...bundle.reminders.map((reminder) => formatReminder(reminder, now, timeZone)),
  ];

  if (blocks.length === 0) {
    blocks.push('<i>مورد قابل استخراجی پیدا نشد؛ متن خام ذخیره شد.</i>');
  }

  return [summary, ...blocks].join('\n\n');
};

export const formatCaptureFailure = (waitingForVoice = false): string =>
  waitingForVoice
    ? '⚠️ <b>پیام صوتی رو نتونستم پردازش کنم.</b>\nشناسهٔ فایل ذخیره شد. برای تلاش دوباره /retry رو بزن.'
    : '⚠️ <b>پردازش انجام نشد</b>\nمتن خام ذخیره شد. برای تلاش دوباره /retry رو بزن.';

export const buildCaptureKeyboard = (
  captureId: number,
  options: { canComplete: boolean },
): InlineKeyboard => {
  const keyboard = new InlineKeyboard();

  if (options.canComplete) {
    keyboard.text('✅ انجام شد', `capture:done:${captureId}`).row();
  }

  return keyboard.text('🗑 حذف و لغو', `capture:undo:${captureId}`);
};

export const buildUndoOnlyKeyboard = (captureId: number): InlineKeyboard =>
  new InlineKeyboard().text('🗑 حذف و لغو', `capture:undo:${captureId}`);

export const buildEmptyKeyboard = (): InlineKeyboard => new InlineKeyboard();
