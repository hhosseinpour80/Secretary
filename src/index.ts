import { InputFile } from 'grammy';
import { createHourlyReminderScheduler } from './bot/hourlyReminder.js';
import { createBot } from './bot/index.js';
import { createMorningBriefingScheduler } from './bot/scheduler.js';
import { env } from './config/env.js';
import { closeDatabase, getDatabase, runMigrations } from './db/index.js';
import { createScheduler } from './services/scheduler.js';

const main = async (): Promise<void> => {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error('TELEGRAM_BOT_TOKEN is not set. Add it to .env before starting the bot.');
  }

  if (env.TELEGRAM_ALLOWED_USER_IDS.length === 0) {
    throw new Error(
      'TELEGRAM_ALLOWED_USER_IDS is empty. Add at least one numeric Telegram user id to .env.',
    );
  }

  if (!env.OPENROUTER_API_KEY || !(env.AI_MODEL || env.GEMINI_MODEL)) {
    throw new Error('Set OPENROUTER_API_KEY and AI_MODEL in .env before starting the bot.');
  }

  if (!env.OPENAI_API_KEY && !env.GROQ_API_KEY) {
    console.warn(
      'Neither OPENAI_API_KEY nor GROQ_API_KEY is set; voice notes will receive a fallback message. Add one to .env to enable Whisper transcription.',
    );
  }

  if (!env.OPENAI_API_KEY) {
    console.warn(
      'OPENAI_API_KEY is not set; the 06:00 morning briefing will be text-only. Add it to .env to enable the spoken briefing.',
    );
  }

  const { db } = getDatabase();
  runMigrations(db);

  const bot = createBot(env.TELEGRAM_BOT_TOKEN, { db, timeZone: env.DEFAULT_TIMEZONE });

  const sendMessage = async (telegramId: number, text: string): Promise<void> => {
    await bot.api.sendMessage(telegramId, text, { parse_mode: 'HTML' });
  };

  const sendVoice = async (telegramId: number, audio: Buffer): Promise<void> => {
    await bot.api.sendVoice(telegramId, new InputFile(audio, 'morning-briefing.ogg'));
  };

  const scheduler = createScheduler({
    db,
    telegramIds: env.TELEGRAM_ALLOWED_USER_IDS,
    timeZone: env.DEFAULT_TIMEZONE,
    briefingEnabled: false,
    sendMessage,
  });

  const morningScheduler = createMorningBriefingScheduler({
    db,
    telegramIds: env.TELEGRAM_ALLOWED_USER_IDS,
    timeZone: env.DEFAULT_TIMEZONE,
    sendMessage,
    ...(env.OPENAI_API_KEY ? { sendVoice } : {}),
  });

  const taskReminderScheduler = createHourlyReminderScheduler({
    db,
    telegramIds: env.TELEGRAM_ALLOWED_USER_IDS,
    timeZone: env.DEFAULT_TIMEZONE,
    sendMessage,
  });

  let shuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    console.log(`Received ${signal}; stopping Secretary.`);
    await Promise.all([
      scheduler.stop(),
      morningScheduler.stop(),
      taskReminderScheduler.stop(),
    ]);
    await bot.stop();
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });

  try {
    await bot.start({
      onStart: (info) => {
        console.log(`Secretary is running as @${info.username}.`);
        scheduler.start();
        morningScheduler.start();
        taskReminderScheduler.start();
      },
    });
  } finally {
    await Promise.all([
      scheduler.stop(),
      morningScheduler.stop(),
      taskReminderScheduler.stop(),
    ]);
    closeDatabase();
    console.log('Secretary stopped.');
  }
};

main().catch((error) => {
  console.error('Secretary failed to start:', error);
  closeDatabase();
  process.exitCode = 1;
});
