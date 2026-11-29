import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_STT_LANGUAGE,
  GROQ_TRANSCRIPTIONS_URL,
  GROQ_TRANSCRIPTION_MODEL,
  OPENAI_TRANSCRIPTIONS_URL,
  OPENAI_TRANSCRIPTION_MODEL,
  SttError,
  resolveSttProvider,
  transcribeAudio,
} from '../src/services/stt.js';

const mockFetchResponse = (response: Response) => {
  const fetchMock = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) => response,
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

const transcriptResponse = (text: string): Response =>
  new Response(JSON.stringify({ text }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const formOf = (init: RequestInit | undefined): FormData => {
  expect(init?.body).toBeInstanceOf(FormData);
  return init!.body as FormData;
};

beforeEach(() => {
  vi.stubEnv('OPENAI_API_KEY', '');
  vi.stubEnv('GROQ_API_KEY', '');
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('resolveSttProvider', () => {
  it('prefers OpenAI when both keys are configured', () => {
    expect(
      resolveSttProvider({ OPENAI_API_KEY: 'sk-openai', GROQ_API_KEY: 'gsk-groq' }),
    ).toEqual({
      name: 'openai',
      apiKey: 'sk-openai',
      url: OPENAI_TRANSCRIPTIONS_URL,
      model: OPENAI_TRANSCRIPTION_MODEL,
    });
  });

  it('uses Groq when only the Groq key is configured', () => {
    expect(resolveSttProvider({ GROQ_API_KEY: ' gsk-groq ' })).toEqual({
      name: 'groq',
      apiKey: 'gsk-groq',
      url: GROQ_TRANSCRIPTIONS_URL,
      model: GROQ_TRANSCRIPTION_MODEL,
    });
  });

  it('fails with a structured error when no provider key is configured', () => {
    expect(() => resolveSttProvider({})).toThrowError(
      expect.objectContaining({
        name: 'SttError',
        code: 'MISSING_API_KEY',
      }),
    );
  });
});

describe('transcribeAudio', () => {
  it('uploads a buffer to OpenAI Whisper with Persian language and bearer auth', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-test');
    vi.stubEnv('GROQ_API_KEY', 'gsk-groq-test');
    const fetchMock = mockFetchResponse(transcriptResponse('  سلام دنیا  '));

    await expect(transcribeAudio(Buffer.from('OggS-audio'), { fileName: 'voice.ogg' })).resolves.toBe(
      'سلام دنیا',
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;

    expect(url).toBe(OPENAI_TRANSCRIPTIONS_URL);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({ Authorization: 'Bearer sk-openai-test' });

    const form = formOf(init);
    expect(form.get('model')).toBe(OPENAI_TRANSCRIPTION_MODEL);
    expect(form.get('language')).toBe(DEFAULT_STT_LANGUAGE);
    expect(form.get('language')).toBe('fa');
    expect(form.get('response_format')).toBe('json');

    const uploaded = form.get('file') as File;
    expect(uploaded.name).toBe('audio.ogg');
    expect(uploaded.type).toBe('audio/ogg');
    await expect(uploaded.text()).resolves.toBe('OggS-audio');
  });

  it('normalizes OGG/Opus uploads to audio.ogg so Whisper accepts the format', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk-groq-test');
    const fetchMock = mockFetchResponse(transcriptResponse('پیام تلگرام'));

    await expect(
      transcribeAudio(Buffer.from('OggS-opus'), {
        fileName: 'voice.oga',
        mimeType: 'audio/ogg; codecs=opus',
      }),
    ).resolves.toBe('پیام تلگرام');

    const form = formOf(fetchMock.mock.calls[0]?.[1]);
    const uploaded = form.get('file') as File;

    expect(uploaded.name).toBe('audio.ogg');
    expect(uploaded.type).toBe('audio/ogg');
    await expect(uploaded.text()).resolves.toBe('OggS-opus');
  });

  it('falls back to Groq when only GROQ_API_KEY is configured', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk-groq-test');
    const fetchMock = mockFetchResponse(transcriptResponse('متن فارسی'));

    await expect(
      transcribeAudio(Buffer.from('ID3-audio'), { fileName: 'note.mp3', mimeType: 'audio/mpeg' }),
    ).resolves.toBe('متن فارسی');

    const [url, init] = fetchMock.mock.calls[0]!;

    expect(url).toBe(GROQ_TRANSCRIPTIONS_URL);
    expect(init?.headers).toEqual({ Authorization: 'Bearer gsk-groq-test' });
    expect(formOf(init).get('model')).toBe(GROQ_TRANSCRIPTION_MODEL);
    expect((formOf(init).get('file') as File).name).toBe('audio.mp3');
  });

  it('reads an audio file from disk and infers its MIME type', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-test');
    const directory = await mkdtemp(join(tmpdir(), 'secretary-stt-test-'));
    const path = join(directory, 'note.mp3');
    await writeFile(path, 'ID3-file-audio');
    const fetchMock = mockFetchResponse(transcriptResponse('از فایل'));

    try {
      await expect(transcribeAudio(path)).resolves.toBe('از فایل');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    const form = formOf(fetchMock.mock.calls[0]?.[1]);
    const file = form.get('file') as File;

    expect(file.name).toBe('audio.mp3');
    expect(file.type).toBe('audio/mpeg');
    await expect(file.text()).resolves.toBe('ID3-file-audio');
  });

  it('throws a descriptive error with the HTTP status and response body', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-test');
    mockFetchResponse(new Response('invalid api key', { status: 401 }));

    const error = await transcribeAudio(Buffer.from('audio')).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(SttError);
    expect(error).toMatchObject({
      code: 'REQUEST_FAILED',
      provider: 'openai',
      status: 401,
    });
    expect((error as Error).message).toContain('status 401');
    expect((error as Error).message).toContain(OPENAI_TRANSCRIPTION_MODEL);
    expect((error as Error).message).toContain('invalid api key');
  });

  it('rejects an empty transcript', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-test');
    mockFetchResponse(transcriptResponse('   '));

    await expect(transcribeAudio(Buffer.from('audio'))).rejects.toMatchObject({
      name: 'SttError',
      code: 'EMPTY_TRANSCRIPT',
    });
  });

  it('rejects unexpected response payloads', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-test');
    mockFetchResponse(
      new Response(JSON.stringify({ transcript: 'wrong field' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(transcribeAudio(Buffer.from('audio'))).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('rejects empty audio before calling the provider', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-test');
    const fetchMock = vi.fn();

    vi.stubGlobal('fetch', fetchMock);

    await expect(transcribeAudio(Buffer.alloc(0))).rejects.toMatchObject({
      code: 'EMPTY_AUDIO',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports unreadable file paths', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-test');
    const path = join(tmpdir(), `secretary-missing-${randomUUID()}.ogg`);

    await expect(transcribeAudio(path)).rejects.toMatchObject({
      code: 'READ_FAILED',
    });
  });

  it('fails before fetch when no API key is configured', async () => {
    const fetchMock = vi.fn();

    vi.stubGlobal('fetch', fetchMock);

    await expect(transcribeAudio(Buffer.from('audio'))).rejects.toMatchObject({
      name: 'SttError',
      code: 'MISSING_API_KEY',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
