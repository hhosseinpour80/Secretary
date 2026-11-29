import { Agent } from 'node:https';
import { Bot, type Context } from 'grammy';
import type { UserFromGetMe } from 'grammy/types';
import { env } from '../config/env.js';
import {
  registerCaptureHandlers,
  type CaptureHandlerDependencies,
} from './handlers/capture.js';
import { registerCallbackHandlers } from './handlers/callbacks.js';
import { registerEventsHandlers } from './handlers/events.js';
import { registerNotesHandlers } from './handlers/notes.js';
import { registerRecallHandlers, type RecallFn } from './handlers/recall.js';
import { registerTaskHandlers } from './handlers/tasks.js';
import { registerVoiceHandlers, type VoiceHandlerDependencies } from './handlers/voice.js';

export interface BotDependencies extends VoiceHandlerDependencies {
  recall?: RecallFn;
}

export interface CreateBotOptions {
  allowedUserIds?: readonly number[];
  botInfo?: UserFromGetMe;
}

export const WELCOME_MESSAGE = [
  '👋 <b>سلام! من سکرتری‌ام.</b>',
  'هر چیزی که تو ذهنته رو بنویس یا ویس بفرست؛ خودم تسک، رویداد، حافظه، قانون و یادآور رو ازش درمی‌آرم و ذخیره می‌کنم.',
  '💬 هر سؤالی دربارهٔ چیزهایی که ذخیره کردم داری، مستقیم بپرس.',
  '',
  '🗑 هر ثبت رو می‌تونی با دکمهٔ «حذف و لغو» برگردونی.',
].join('\n');

export const HELP_MESSAGE = [
  '<b>راهنمای سکرتری</b>',
  '📌 تسک، 📅 رویداد، 🧠 حافظه، 💡 ایده، ⚙️ قانون و ⏰ یادآور رو از متن یا ویس فارسی/انگلیسی جدا می‌کنم.',
  '⏰ زمان‌ها رو به تقویم شمسی و به وقت تهران نشون می‌دم.',
  '',
  '💬 سؤال: مستقیم بپرس یا <code>/ask سؤالت</code>',
  '🔁 ادامهٔ آخرین ثبت نیمه‌تمام: /retry',
  '📋 تسک‌ها: /tasks · 📅 رویدادها: /events · 🗒 یادداشت‌ها: /notes',
  '📅 برنامهٔ امروز: /today · ☀️ خلاصهٔ صبح: /briefing',
  '',
  'کافیه پیامت رو بفرستی؛ سؤالی نمی‌پرسم.',
].join('\n');

export const createBot = (
  token: string,
  dependencies: BotDependencies,
  options: CreateBotOptions = {},
): Bot => {
  const allowedUserIds = new Set(options.allowedUserIds ?? env.TELEGRAM_ALLOWED_USER_IDS);

  if (allowedUserIds.size === 0) {
    throw new Error(
      'The bot refuses to start without an allowlist. Set TELEGRAM_ALLOWED_USER_IDS to at least one numeric Telegram user id.',
    );
  }

  const useEnvProxy = process.env.NODE_USE_ENV_PROXY === '1' || process.execArgv.includes('--use-env-proxy');
  const proxyAgent = useEnvProxy ? new Agent({ keepAlive: true, proxyEnv: process.env }) : undefined;
  const bot = new Bot(token, {
    botInfo: options.botInfo,
    client: {
      timeoutSeconds: 60,
      ...(proxyAgent && { baseFetchConfig: { agent: proxyAgent } }),
    },
  });

  bot.use(async (ctx: Context, next) => {
    const userId = ctx.from?.id;

    if (ctx.chat?.type !== 'private' || userId === undefined || !allowedUserIds.has(userId)) {
      return;
    }

    await next();
  });

  bot.command('start', async (ctx) => {
    await ctx.reply(WELCOME_MESSAGE, { parse_mode: 'HTML' });
  });

  bot.command('help', async (ctx) => {
    await ctx.reply(HELP_MESSAGE, { parse_mode: 'HTML' });
  });

  registerRecallHandlers(bot, dependencies);
  registerTaskHandlers(bot, {
    db: dependencies.db,
    timeZone: dependencies.timeZone,
    now: dependencies.now,
  });
  registerNotesHandlers(bot, { db: dependencies.db });
  registerEventsHandlers(bot, {
    db: dependencies.db,
    timeZone: dependencies.timeZone,
    now: dependencies.now,
  });
  registerCaptureHandlers(bot, dependencies);
  registerVoiceHandlers(bot, dependencies);
  registerCallbackHandlers(bot, { db: dependencies.db });

  bot.catch(({ ctx }) => {
    console.error(`Unhandled error while processing update ${ctx.update.update_id}`);
  });

  return bot;
};
