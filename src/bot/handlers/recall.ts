import type { Bot, Context } from 'grammy';
import {
  answerRecallQuestion,
  type RecallAnswer,
  type RecallOptions,
  type RecallQuery,
  type RecallSource,
} from '../../ai/recall.js';
import type { Database } from '../../db/index.js';
import {
  formatDailyOverview,
  formatEmptyDailyOverview,
  getDailyOverview,
  type DailyOverviewVariant,
} from '../../services/scheduler.js';
import { TEHRAN_TIME_ZONE } from '../../services/time.js';
import { escapeHtml } from '../formatters.js';

export type RecallFn = (query: RecallQuery, options?: RecallOptions) => Promise<RecallAnswer>;

export interface RecallHandlerDependencies {
  db: Database;
  recall?: RecallFn;
  now?: () => Date;
  timeZone?: string;
}

const QUESTION_STARTERS = new Set([
  'آیا',
  'چی',
  'چیه',
  'چیست',
  'چه',
  'کی',
  'کجا',
  'چرا',
  'چطور',
  'چطوره',
  'چگونه',
  'چند',
  'چندم',
  'چندتا',
  'کدام',
  'کدوم',
  'میشه',
  'ممکنه',
  'یادت',
  'یادته',
  'بگو',
  'what',
  'when',
  'where',
  'who',
  'whom',
  'whose',
  'why',
  'how',
  'which',
  'is',
  'are',
  'was',
  'were',
  'do',
  'does',
  'did',
  'can',
  'could',
  'should',
  'would',
  'will',
  'have',
  'has',
  'tell',
  'show',
  'list',
  'give',
  'remind',
]);

const ASK_USAGE = [
  '❓ <b>What would you like to know?</b>',
  'Add your question after the command.',
  '<code>/ask What meetings do I have tomorrow?</code>',
].join('\n');

const RECALL_FAILURE =
  '⚠️ <b>I couldn’t answer that question.</b>\nTry again or rephrase your question.';

const normalizeFirstToken = (text: string): string | null => {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[يى]/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/\u200c/g, ' ');
  const match = normalized.match(/[\p{L}\p{N}]+/u);

  return match?.[0] ?? null;
};

export const isRecallQuestion = (text: string): boolean => {
  const trimmed = text.trim();

  if (trimmed === '' || trimmed.startsWith('/')) {
    return false;
  }

  if (/[?؟]\s*$/.test(trimmed)) {
    return true;
  }

  const first = normalizeFirstToken(trimmed);

  return first !== null && QUESTION_STARTERS.has(first);
};

const formatSources = (sources: readonly RecallSource[]): string | null => {
  if (sources.length === 0) {
    return null;
  }

  const unique = new Map<string, RecallSource>();

  for (const source of sources) {
    unique.set(source.ref, source);
  }

  const labels = [...unique.values()]
    .slice(0, 5)
    .map((source) => `${source.ref} ${escapeHtml(source.label.replace(/\s+/g, ' '))}`);

  return `📚 <i>Sources: ${labels.join(' · ')}</i>`;
};

export const formatRecallReply = (result: RecallAnswer): string => {
  const parts = [escapeHtml(result.answer)];
  const sources = formatSources(result.sources);

  if (sources) {
    parts.push(sources);
  }

  return parts.join('\n\n');
};

export const registerRecallHandlers = (
  bot: Bot,
  dependencies: RecallHandlerDependencies,
): void => {
  const { db } = dependencies;
  const recall = dependencies.recall ?? answerRecallQuestion;
  const now = dependencies.now ?? (() => new Date());
  const timeZone = dependencies.timeZone ?? TEHRAN_TIME_ZONE;

  const answerQuestion = async (ctx: Context, question: string): Promise<void> => {
    const telegramId = ctx.from?.id;

    if (telegramId === undefined) {
      return;
    }

    try {
      const result = await recall({ db, telegramId, question, now: now(), timeZone });
      await ctx.reply(formatRecallReply(result), { parse_mode: 'HTML' });
    } catch {
      console.error('Recall request failed');
      await ctx.reply(RECALL_FAILURE, { parse_mode: 'HTML' });
    }
  };

  const replyOverview = async (ctx: Context, variant: DailyOverviewVariant): Promise<void> => {
    const telegramId = ctx.from?.id;

    if (telegramId === undefined) {
      return;
    }

    const runNow = now();
    const overview = getDailyOverview(db, telegramId, runNow, timeZone);
    const text = overview
      ? formatDailyOverview(overview, { variant, timeZone })
      : formatEmptyDailyOverview(runNow, { variant, timeZone });

    await ctx.reply(text, { parse_mode: 'HTML' });
  };

  bot.command('ask', async (ctx) => {
    const question = typeof ctx.match === 'string' ? ctx.match.trim() : '';

    if (question === '') {
      await ctx.reply(ASK_USAGE, { parse_mode: 'HTML' });
      return;
    }

    await answerQuestion(ctx, question);
  });

  bot.command('today', async (ctx) => {
    await replyOverview(ctx, 'today');
  });

  bot.command('briefing', async (ctx) => {
    await replyOverview(ctx, 'briefing');
  });

  bot.on('message:text', async (ctx, next) => {
    if (!isRecallQuestion(ctx.message.text)) {
      await next();
      return;
    }

    await answerQuestion(ctx, ctx.message.text.trim());
  });
};
