import type { Bot } from 'grammy';
import type { Database } from '../../db/index.js';
import { completeCaptureTasks, undoCaptureBundle } from '../../services/capture.js';
import { toPersianDigits } from '../../services/time.js';
import { buildEmptyKeyboard, buildUndoOnlyKeyboard } from '../formatters.js';

export interface CallbackHandlerDependencies {
  db: Database;
}

const CAPTURE_CALLBACK_PATTERN = /^capture:(undo|done):(\d+)$/;

const NOT_FOUND_MESSAGE = 'این مورد پیدا نشد یا قبلاً حذف شده است.';

export const registerCallbackHandlers = (
  bot: Bot,
  dependencies: CallbackHandlerDependencies,
): void => {
  bot.on('callback_query:data', async (ctx) => {
    const match = CAPTURE_CALLBACK_PATTERN.exec(ctx.callbackQuery.data);

    if (!match) {
      await ctx.answerCallbackQuery();
      return;
    }

    const action = match[1];
    const rawCaptureId = match[2];
    const telegramId = ctx.from?.id;

    if (telegramId === undefined || rawCaptureId === undefined) {
      await ctx.answerCallbackQuery();
      return;
    }

    const captureId = Number(rawCaptureId);

    if (!Number.isSafeInteger(captureId) || captureId <= 0) {
      await ctx.answerCallbackQuery({ text: NOT_FOUND_MESSAGE });
      return;
    }

    if (action === 'undo') {
      const result = undoCaptureBundle(dependencies.db, { captureId, telegramId });

      if (!result) {
        await ctx.answerCallbackQuery({ text: NOT_FOUND_MESSAGE });
        return;
      }

      await ctx.answerCallbackQuery({ text: '🗑 حذف شد.' });
      await ctx.editMessageText('🗑 <b>این ثبت لغو شد.</b>', {
        parse_mode: 'HTML',
        reply_markup: buildEmptyKeyboard(),
      });
      return;
    }

    const result = completeCaptureTasks(dependencies.db, { captureId, telegramId });

    if (!result) {
      await ctx.answerCallbackQuery({ text: NOT_FOUND_MESSAGE });
      return;
    }

    const completed = result.completedTaskIds.length;

    await ctx.answerCallbackQuery({
      text:
        completed > 0
          ? `✅ ${toPersianDigits(String(completed))} تسک انجام شد.`
          : 'تسکی در انتظار انجام نبود.',
    });
    await ctx.editMessageReplyMarkup({ reply_markup: buildUndoOnlyKeyboard(captureId) });
  });
};
