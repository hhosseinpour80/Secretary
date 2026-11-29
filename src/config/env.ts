import { config } from 'dotenv';
import { z } from 'zod';

config({ quiet: true });

const isValidTimeZone = (timeZone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
};

const optionalSecret = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().trim().min(1).optional(),
);

const telegramUserIdList = z
  .string()
  .trim()
  .default('')
  .transform((raw, ctx) => {
    const ids: number[] = [];

    for (const part of raw.split(',')) {
      const candidate = part.trim();

      if (candidate === '') {
        continue;
      }

      if (!/^\d+$/.test(candidate)) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid Telegram user id "${candidate}" (expected a positive integer)`,
        });
        return z.NEVER;
      }

      const id = Number(candidate);

      if (!Number.isSafeInteger(id) || id <= 0) {
        ctx.addIssue({
          code: 'custom',
          message: `Telegram user id "${candidate}" is out of range`,
        });
        return z.NEVER;
      }

      ids.push(id);
    }

    return ids;
  });

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL: z.string().trim().min(1).default('./data/secretary.db'),
    DEFAULT_TIMEZONE: z
      .string()
      .trim()
      .min(1)
      .refine(isValidTimeZone, 'Must be a valid IANA timezone, e.g. Asia/Tehran')
      .default('Asia/Tehran'),
    TELEGRAM_BOT_TOKEN: optionalSecret,
    TELEGRAM_ALLOWED_USER_IDS: telegramUserIdList,
    OPENROUTER_API_KEY: optionalSecret,
    AI_MODEL: optionalSecret,
    GEMINI_MODEL: optionalSecret,
    OPENAI_API_KEY: optionalSecret,
    OPENAI_TTS_URL: z.string().trim().url().default('https://api.openai.com/v1/audio/speech'),
    TTS_MODEL: z.string().trim().min(1).default('tts-1'),
    TTS_VOICE: z.string().trim().min(1).default('alloy'),
    TTS_RESPONSE_FORMAT: z.string().trim().min(1).default('opus'),
    GROQ_API_KEY: optionalSecret,
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV === 'production' && !value.TELEGRAM_BOT_TOKEN) {
      ctx.addIssue({
        code: 'custom',
        path: ['TELEGRAM_BOT_TOKEN'],
        message: 'TELEGRAM_BOT_TOKEN is required in production',
      });
    }

    if (value.NODE_ENV === 'production' && value.TELEGRAM_ALLOWED_USER_IDS.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['TELEGRAM_ALLOWED_USER_IDS'],
        message: 'TELEGRAM_ALLOWED_USER_IDS must contain at least one id in production',
      });
    }

    if (value.NODE_ENV === 'production' && !value.OPENROUTER_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['OPENROUTER_API_KEY'],
        message: 'OPENROUTER_API_KEY is required in production',
      });
    }
  });

export type AppEnv = z.infer<typeof envSchema>;

export const parseEnv = (source: NodeJS.ProcessEnv): AppEnv => {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('\n');

    throw new Error(`Invalid environment configuration:\n${details}`);
  }

  return result.data;
};

export const env: AppEnv = parseEnv(process.env);
