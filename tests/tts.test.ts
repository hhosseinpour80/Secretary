import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_RESPONSE_FORMAT,
  DEFAULT_TTS_VOICE,
  OPENAI_SPEECH_URL,
  TtsError,
  resolveTtsConfig,
  synthesizeSpeech,
} from '../src/services/tts.js';

const fetchMockOf = (response: Response): typeof fetch =>
  vi.fn(async () => response) as unknown as typeof fetch;

const emptyEnv = {} as NodeJS.ProcessEnv;

describe('resolveTtsConfig', () => {
  it('uses OpenAI speech defaults and the configured API key', () => {
    expect(resolveTtsConfig({ OPENAI_API_KEY: 'test-key' } as NodeJS.ProcessEnv)).toEqual({
      apiKey: 'test-key',
      url: OPENAI_SPEECH_URL,
      model: DEFAULT_TTS_MODEL,
      voice: DEFAULT_TTS_VOICE,
      responseFormat: DEFAULT_TTS_RESPONSE_FORMAT,
    });
  });

  it('honors environment and option overrides', () => {
    expect(
      resolveTtsConfig(
        {
          OPENAI_API_KEY: 'env-key',
          OPENAI_TTS_URL: 'https://example.com/speech',
          TTS_MODEL: 'env-model',
          TTS_VOICE: 'env-voice',
          TTS_RESPONSE_FORMAT: 'mp3',
        } as NodeJS.ProcessEnv,
        { apiKey: 'option-key', voice: 'option-voice' },
      ),
    ).toEqual({
      apiKey: 'option-key',
      url: 'https://example.com/speech',
      model: 'env-model',
      voice: 'option-voice',
      responseFormat: 'mp3',
    });
  });

  it('throws a typed error when no API key is available', () => {
    expect(() => resolveTtsConfig(emptyEnv)).toThrowError(TtsError);
    expect(() => resolveTtsConfig(emptyEnv)).toThrowError(/OPENAI_API_KEY/);
  });
});

describe('synthesizeSpeech', () => {
  it('posts the speech request and returns the Opus audio buffer', async () => {
    const audio = Buffer.from('OggS fake opus briefing');
    const fetchImpl = fetchMockOf(new Response(audio, { status: 200 }));
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

    await expect(
      synthesizeSpeech('  صبح بخیر! برنامهٔ امروز  ', {
        apiKey: 'test-key',
        model: 'custom-tts',
        voice: 'nova',
        fetch: fetchImpl,
      }),
    ).resolves.toEqual(audio);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    expect(url).toBe(OPENAI_SPEECH_URL);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      Authorization: 'Bearer test-key',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'custom-tts',
      input: 'صبح بخیر! برنامهٔ امروز',
      voice: 'nova',
      response_format: 'opus',
    });
    expect(infoSpy).toHaveBeenCalled();
    infoSpy.mockRestore();
  });

  it('rejects empty briefing text before calling the API', async () => {
    const fetchImpl = fetchMockOf(new Response(Buffer.from('audio')));

    await expect(
      synthesizeSpeech('   ', { apiKey: 'test-key', fetch: fetchImpl }),
    ).rejects.toMatchObject({ code: 'EMPTY_TEXT' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('surfaces provider failures with status details', async () => {
    const fetchImpl = fetchMockOf(new Response('rate limited', { status: 429 }));

    await expect(
      synthesizeSpeech('برنامهٔ امروز', { apiKey: 'test-key', fetch: fetchImpl }),
    ).rejects.toMatchObject({
      code: 'REQUEST_FAILED',
      status: 429,
      message: expect.stringContaining('rate limited'),
    });
  });

  it('rejects an empty audio response', async () => {
    const fetchImpl = fetchMockOf(new Response(new Uint8Array(), { status: 200 }));

    await expect(
      synthesizeSpeech('برنامهٔ امروز', { apiKey: 'test-key', fetch: fetchImpl }),
    ).rejects.toMatchObject({ code: 'EMPTY_AUDIO' });
  });
});
