import { and, desc, eq } from 'drizzle-orm';
import type { Bot } from 'grammy';
import type { Database } from '../../db/index.js';
import {
  MEMORY_TYPES,
  memories,
  users,
  type Memory,
  type MemoryType,
} from '../../db/schema.js';
import { toPersianDigits } from '../../services/time.js';
import { escapeHtml } from '../formatters.js';

export const NOTES_LIST_LIMIT = 8;

const MAX_SUBJECT_LENGTH = 80;
const MAX_CONTENT_LENGTH = 240;
const MAX_TAGS = 5;

export type NoteView = 'all' | MemoryType;

const NOTE_TYPE_META: Record<MemoryType, { icon: string; label: string }> = {
  note: { icon: '🗒', label: 'یادداشت' },
  memory: { icon: '🧠', label: 'حافظه' },
  fact: { icon: '🧠', label: 'حقیقت' },
  quote: { icon: '💬', label: 'نقل‌قول' },
  reference: { icon: '📚', label: 'مرجع' },
  idea: { icon: '💡', label: 'ایده' },
  goal: { icon: '🎯', label: 'هدف' },
};

const NOTES_USAGE = [
  '🗒 <b>این نوع یادداشت رو نمی‌شناسم.</b>',
  'یکی از این‌ها رو امتحان کن:',
  '<code>/notes</code> همه · <code>/notes idea</code> ایده‌ها · <code>/notes note</code> یادداشت‌ها',
].join('\n');

export interface NotesHandlerDependencies {
  db: Database;
}

export interface NotesView {
  text: string;
}

export const parseNoteView = (raw: string): NoteView | null => {
  const normalized = raw.trim().toLowerCase();

  if (normalized === '' || normalized === 'all') {
    return 'all';
  }

  return (MEMORY_TYPES as readonly string[]).includes(normalized)
    ? (normalized as MemoryType)
    : null;
};

export const getNotes = (
  db: Database,
  telegramId: number,
  view: NoteView = 'all',
  limit: number = NOTES_LIST_LIMIT,
): Memory[] => {
  const user = db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.telegramId, telegramId))
    .get();

  if (!user) {
    return [];
  }

  const scope =
    view === 'all'
      ? eq(memories.userId, user.id)
      : and(eq(memories.userId, user.id), eq(memories.type, view));

  return db
    .select()
    .from(memories)
    .where(scope)
    .orderBy(desc(memories.createdAt), desc(memories.id))
    .limit(limit)
    .all();
};

const truncate = (value: string, maxLength: number): string =>
  value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;

const formatNoteBlock = (note: Memory): string => {
  const meta = NOTE_TYPE_META[note.type];
  const subject = note.subject?.trim() || meta.label;
  const tags =
    note.tags.length > 0
      ? `\n<i>${note.tags
          .slice(0, MAX_TAGS)
          .map((tag) => `#${escapeHtml(tag.replace(/^#/, ''))}`)
          .join(' ')}</i>`
      : '';

  return [
    `${meta.icon} <b>${escapeHtml(truncate(subject, MAX_SUBJECT_LENGTH))}</b>`,
    `<blockquote>${escapeHtml(truncate(note.content, MAX_CONTENT_LENGTH))}</blockquote>`,
  ].join('\n') + tags;
};

export const buildNotesView = (notes: readonly Memory[], view: NoteView = 'all'): NotesView => {
  if (notes.length === 0) {
    const text =
      view === 'all'
        ? [
            '🗒 <b>یادداشتی ثبت نشده.</b>',
            'هر نکته، ایده یا چیزی که می‌خوای نگه داری رو بفرست تا اینجا ذخیره کنم.',
          ].join('\n\n')
        : [
            `🗒 <b>یادداشتی از نوع «${NOTE_TYPE_META[view].label}» پیدا نشد.</b>`,
            'با <code>/notes</code> همهٔ یادداشت‌ها رو ببین.',
          ].join('\n\n');

    return { text };
  }

  const filter =
    view === 'all' ? '' : ` · ${NOTE_TYPE_META[view].icon} ${NOTE_TYPE_META[view].label}`;
  const heading = `🗒 <b>یادداشت‌ها</b>${filter} · ${toPersianDigits(String(notes.length))} مورد`;

  return { text: [heading, ...notes.map(formatNoteBlock)].join('\n\n') };
};

export const registerNotesHandlers = (
  bot: Bot,
  dependencies: NotesHandlerDependencies,
): void => {
  bot.command('notes', async (ctx) => {
    const telegramId = ctx.from?.id;

    if (telegramId === undefined) {
      return;
    }

    const view = parseNoteView(typeof ctx.match === 'string' ? ctx.match : '');

    if (view === null) {
      await ctx.reply(NOTES_USAGE, { parse_mode: 'HTML' });
      return;
    }

    const { text } = buildNotesView(getNotes(dependencies.db, telegramId, view), view);
    await ctx.reply(text, { parse_mode: 'HTML' });
  });
};
