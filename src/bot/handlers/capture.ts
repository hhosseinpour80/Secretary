import type { Bot, Context } from 'grammy';
import {
  extractContent,
  type ExtractContentParams,
  type ExtractContentOptions,
} from '../../ai/extractor.js';
import type { ExtractionResult } from '../../ai/schemas.js';
import type { Database } from '../../db/index.js';
import type { Capture, CaptureSourceType } from '../../db/schema.js';
import {
  completeTelegramCapture,
  failCapture,
  getActiveRules,
  reserveTelegramCapture,
  saveCaptureTranscript,
  type CaptureBundle,
  type CaptureBundleInput,
} from '../../services/capture.js';
import {
  findConflictsForRanges,
  type ScheduleConflict,
  type TimeRange,
} from '../../services/conflicts.js';
import { addDefaultTimeBlockDuration, TEHRAN_TIME_ZONE } from '../../services/time.js';
import {
  buildCaptureKeyboard,
  formatCaptureConfirmation,
  formatCaptureFailure,
  formatConflictWarning,
} from '../formatters.js';

export type ExtractContentFn = (
  params: ExtractContentParams,
  options?: ExtractContentOptions,
) => Promise<ExtractionResult>;

export interface CaptureHandlerDependencies {
  db: Database;
  extract?: ExtractContentFn;
  now?: () => Date;
  timeZone?: string;
}

export interface CaptureProcessInput {
  rawText: string;
  sourceType: CaptureSourceType;
  telegramMessageId: number;
  telegramFileId?: string;
  audioMimeType?: string;
}

export type CaptureTranscriber = (ctx: Context, fileId: string, mimeType?: string) => Promise<string>;

export interface CaptureProcessDependencies {
  db: Database;
  extract: ExtractContentFn;
  now: () => Date;
  timeZone: string;
}

const resolveTaskBlock = (
  task: ExtractionResult['tasks'][number],
): { startAt: Date | null; endAt: Date | null } => {
  const startAt = task.start_at
    ? new Date(task.start_at)
    : task.due_at
      ? new Date(task.due_at)
      : null;

  if (startAt === null) {
    return { startAt: null, endAt: null };
  }

  const endAt = task.end_at ? new Date(task.end_at) : addDefaultTimeBlockDuration(startAt);

  return {
    startAt,
    endAt:
      endAt.getTime() > startAt.getTime() ? endAt : addDefaultTimeBlockDuration(startAt),
  };
};

const resolveEventEnd = (startAt: Date, endAt: string | null): Date => {
  const resolved = endAt ? new Date(endAt) : addDefaultTimeBlockDuration(startAt);

  return resolved.getTime() > startAt.getTime() ? resolved : addDefaultTimeBlockDuration(startAt);
};

const toBundleInput = (
  result: ExtractionResult,
  rawText: string,
  telegramId: number,
  timeZone: string,
): CaptureBundleInput => ({
  telegramId,
  rawText,
  timezone: timeZone,
  tasks: result.tasks.map((task) => {
    const block = resolveTaskBlock(task);

    return {
      title: task.title,
      status: 'pending',
      priority: task.priority,
      category: task.category,
      dueAt: task.due_at ? new Date(task.due_at) : null,
      startAt: block.startAt,
      endAt: block.endAt,
    };
  }),
  events: result.events.map((event) => {
    const startAt = new Date(event.start_at);

    return {
      title: event.title,
      startAt,
      endAt: resolveEventEnd(startAt, event.end_at ?? null),
      location: event.location,
      category: event.category,
    };
  }),
  memories: result.memories.map((memory) => ({
    type: memory.type,
    subject: memory.subject,
    content: memory.content,
    tags: memory.tags,
  })),
  rules: result.rules.map((rule) => ({ naturalRule: rule.natural_rule })),
  reminders: result.reminders.map((reminder) => ({
    message: reminder.message,
    remindAt: new Date(reminder.remind_at),
  })),
});

export const resolveCaptureDependencies = (
  dependencies: CaptureHandlerDependencies,
): CaptureProcessDependencies => ({
  db: dependencies.db,
  extract: dependencies.extract ?? extractContent,
  now: dependencies.now ?? (() => new Date()),
  timeZone: dependencies.timeZone ?? TEHRAN_TIME_ZONE,
});

const collectCaptureConflicts = (
  db: Database,
  telegramId: number,
  bundle: CaptureBundle,
): ScheduleConflict[] => {
  const ranges: TimeRange[] = [];

  for (const task of bundle.tasks) {
    const startAt = task.startAt ?? task.dueAt;

    if (startAt) {
      ranges.push({ startAt, endAt: task.endAt ?? startAt });
    }
  }

  for (const event of bundle.events) {
    ranges.push({ startAt: event.startAt, endAt: event.endAt ?? event.startAt });
  }

  if (ranges.length === 0) {
    return [];
  }

  return findConflictsForRanges(db, telegramId, ranges, {
    excludeTaskIds: bundle.tasks.map((task) => task.id),
    excludeEventIds: bundle.events.map((event) => event.id),
  });
};

export const processCapture = async (
  ctx: Context,
  input: CaptureProcessInput,
  deps: CaptureProcessDependencies,
  transcribe?: CaptureTranscriber,
): Promise<void> => {
  const telegramId = ctx.from?.id;
  const chatId = ctx.chat?.id;

  if (telegramId === undefined || chatId === undefined) {
    return;
  }

  const capture = reserveTelegramCapture(deps.db, {
    ...input, telegramId, chatId, messageId: input.telegramMessageId,
    createdAt: deps.now(), timezone: deps.timeZone,
  });
  if (capture) await processStoredCapture(ctx, telegramId, capture, deps, transcribe);
};

export const processStoredCapture = async (
  ctx: Context,
  telegramId: number,
  capture: Capture,
  deps: CaptureProcessDependencies,
  transcribe?: CaptureTranscriber,
): Promise<void> => {
  const now = deps.now();
  let rawText = capture.rawText;
  let bundle: CaptureBundle | null;
  const needsTranscript = !rawText && capture.telegramFileId !== null;

  try {
    if (needsTranscript && transcribe && capture.telegramFileId) {
      rawText = await transcribe(ctx, capture.telegramFileId, capture.audioMimeType ?? undefined);
      if (!rawText.trim()) throw new Error('Empty transcript');
      if (!saveCaptureTranscript(deps.db, capture.id, rawText)) return;
    }
    const activeRules = getActiveRules(deps.db, telegramId);
    const result = await deps.extract({ rawText, activeRules }, { now: capture.createdAt, timeZone: deps.timeZone });
    bundle = completeTelegramCapture(deps.db, capture.id, toBundleInput(result, rawText, telegramId, deps.timeZone));
  } catch {
    console.error(`Capture ${capture.id} processing failed`);
    if (!failCapture(deps.db, capture.id)) return;

    await ctx.reply(formatCaptureFailure(!rawText && needsTranscript), {
      parse_mode: 'HTML',
      reply_markup: buildCaptureKeyboard(capture.id, { canComplete: false }),
    });
    return;
  }

  if (!bundle) return;
  const conflicts = collectCaptureConflicts(deps.db, telegramId, bundle);
  const confirmation = formatCaptureConfirmation(bundle, { now, timeZone: deps.timeZone });
  const text =
    conflicts.length > 0
      ? `${confirmation}\n\n${formatConflictWarning(conflicts, deps.timeZone)}`
      : confirmation;

  await ctx.reply(text, {
    parse_mode: 'HTML',
    reply_markup: buildCaptureKeyboard(bundle.capture.id, {
      canComplete: bundle.tasks.length > 0,
    }),
  });
};

export const registerCaptureHandlers = (
  bot: Bot,
  dependencies: CaptureHandlerDependencies,
): void => {
  const deps = resolveCaptureDependencies(dependencies);

  bot.on('message:text', async (ctx, next) => {
    const text = ctx.message.text;

    if (text.trim() === '' || text.trimStart().startsWith('/')) {
      await next();
      return;
    }

    await processCapture(
      ctx,
      {
        rawText: text,
        sourceType: 'text',
        telegramMessageId: ctx.message.message_id,
      },
      deps,
    );
  });
};
