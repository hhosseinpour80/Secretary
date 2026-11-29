import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { Bot, Context } from 'grammy';
import { findRecoverableCapture } from '../../services/capture.js';
import {
  DEFAULT_STT_LANGUAGE,
  transcribeAudio,
  type TranscribeAudioFn,
} from '../../services/stt.js';
import {
  processCapture,
  processStoredCapture,
  resolveCaptureDependencies,
  type CaptureTranscriber,
  type CaptureHandlerDependencies,
} from './capture.js';

export interface TemporaryVoiceFile {
  path: string;
  cleanup: () => Promise<void>;
}

export type VoiceFileSaver = (ctx: Context, fileId: string) => Promise<TemporaryVoiceFile>;

export interface VoiceHandlerDependencies extends CaptureHandlerDependencies {
  transcribe?: TranscribeAudioFn;
  saveVoiceFile?: VoiceFileSaver;
}

interface TelegramMedia {
  file_id: string;
  mime_type?: string;
}

const SAFE_EXTENSION = /^\.[a-z0-9]{1,6}$/i;
const OGG_EXTENSIONS = new Set(['.oga', '.ogg', '.opus']);

export const downloadVoiceToTempFile: VoiceFileSaver = async (ctx, fileId) => {
  const file = await ctx.api.getFile(fileId);

  if (!file.file_path) {
    throw new Error('Telegram did not return a file path for the voice message');
  }

  const directory = await mkdtemp(join(tmpdir(), 'secretary-voice-'));
  const rawExtension = extname(file.file_path).toLowerCase();
  const extension =
    OGG_EXTENSIONS.has(rawExtension) || !SAFE_EXTENSION.test(rawExtension)
      ? '.ogg'
      : rawExtension;
  const path = join(directory, `voice${extension}`);

  try {
    const response = await fetch(
      `https://api.telegram.org/file/bot${ctx.api.token}/${file.file_path}`,
      { signal: AbortSignal.timeout(30_000) },
    );

    if (!response.ok) {
      throw new Error(`Telegram file download failed with status ${response.status}`);
    }

    await writeFile(path, Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }

  return {
    path,
    cleanup: async () => {
      await rm(directory, { recursive: true, force: true });
    },
  };
};

export const registerVoiceHandlers = (
  bot: Bot,
  dependencies: VoiceHandlerDependencies,
): void => {
  const captureDependencies = resolveCaptureDependencies(dependencies);
  const transcribe = dependencies.transcribe ?? transcribeAudio;
  const saveVoiceFile = dependencies.saveVoiceFile ?? downloadVoiceToTempFile;

  const transcribeTelegramFile: CaptureTranscriber = async (ctx, fileId, mimeType) => {
    const temporaryFile = await saveVoiceFile(ctx, fileId);
    try {
      return await transcribe(temporaryFile.path, {
        language: DEFAULT_STT_LANGUAGE,
        mimeType,
        ...(mimeType === 'audio/ogg' ? { fileName: 'audio.ogg' } : {}),
      });
    } finally {
      try {
        await temporaryFile.cleanup();
      } catch {
        console.error('Failed to delete a temporary Telegram audio file');
      }
    }
  };

  const handleMediaMessage = (ctx: Context, messageId: number, media: TelegramMedia, mimeType: string) =>
    processCapture(ctx, {
      rawText: '', sourceType: 'voice', telegramMessageId: messageId,
      telegramFileId: media.file_id, audioMimeType: mimeType,
    }, captureDependencies, transcribeTelegramFile);

  bot.on('message:voice', (ctx) =>
    handleMediaMessage(ctx, ctx.message.message_id, ctx.message.voice, 'audio/ogg'),
  );

  bot.on('message:audio', (ctx) =>
    handleMediaMessage(ctx, ctx.message.message_id, ctx.message.audio, ctx.message.audio.mime_type ?? 'audio/mpeg'),
  );

  bot.command('retry', async (ctx) => {
    const telegramId = ctx.from?.id;
    if (telegramId === undefined) return;
    const capture = findRecoverableCapture(captureDependencies.db, telegramId);
    if (!capture) {
      await ctx.reply('موردی برای تلاش دوباره پیدا نشد.');
      return;
    }
    await processStoredCapture(ctx, telegramId, capture, captureDependencies, transcribeTelegramFile);
  });
};
