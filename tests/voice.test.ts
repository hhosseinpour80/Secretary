import { readFile } from 'node:fs/promises';
import type { Context } from 'grammy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadVoiceToTempFile } from '../src/bot/handlers/voice.js';

const fakeContext = (token = 'test-token'): Context =>
  ({
    api: {
      token,
      getFile: vi.fn(async () => ({
        file_id: 'voice-file-id',
        file_unique_id: 'voice-unique-id',
        file_path: 'voice/file_1.oga',
      })),
    },
  }) as unknown as Context;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('downloadVoiceToTempFile', () => {
  it('writes the Telegram file into a temporary path, then removes it on cleanup', async () => {
    const fetchMock = vi.fn(async () => new Response('OggS-download', { status: 200 }));

    vi.stubGlobal('fetch', fetchMock);

    const ctx = fakeContext();
    const file = await downloadVoiceToTempFile(ctx, 'voice-file-id');

    expect(ctx.api.getFile).toHaveBeenCalledWith('voice-file-id');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.telegram.org/file/bottest-token/voice/file_1.oga',
      { signal: expect.any(AbortSignal) },
    );
    expect(file.path).toMatch(/secretary-voice-.*\/voice\.ogg$/);
    await expect(readFile(file.path)).resolves.toEqual(Buffer.from('OggS-download'));

    await file.cleanup();

    await expect(readFile(file.path)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects when the Telegram file download fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not found', { status: 404 })),
    );

    await expect(downloadVoiceToTempFile(fakeContext(), 'voice-file-id')).rejects.toThrow(
      /status 404/,
    );
  });
});
