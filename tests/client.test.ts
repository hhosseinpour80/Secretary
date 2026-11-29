import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OPENROUTER_CHAT_COMPLETIONS_URL,
  OpenRouterError,
  generateContent,
  generateContentWithAudio,
} from '../src/ai/client.js';

const CONFIGURED_FALLBACK = 'test/fallback-model';
const TEST_MODEL = 'test/primary-model';

const authHeaders = (apiKey: string): Record<string, string> => ({
  Authorization: `Bearer ${apiKey}`,
  'Content-Type': 'application/json',
});

const mockFetchResponse = (response: Response) => {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => response);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

const chatResponse = (content: unknown): Response =>
  new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });

const bodyOf = (init: RequestInit | undefined): Record<string, unknown> =>
  JSON.parse(String(init?.body)) as Record<string, unknown>;

const stubImmediateTimeouts = (): number[] => {
  const delays: number[] = [];

  vi.spyOn(globalThis, 'setTimeout').mockImplementation(
    ((callback: (...args: unknown[]) => void, delayMs?: number) => {
      delays.push(delayMs ?? 0);
      callback();
      return 0;
    }) as unknown as typeof setTimeout,
  );

  return delays;
};

beforeEach(() => {
  vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test-key');
  vi.stubEnv('AI_MODEL', TEST_MODEL);
  vi.stubEnv('GEMINI_MODEL', '');
  vi.stubEnv('AI_FALLBACK_MODEL', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('OpenRouter generateContent', () => {
  it('posts system and user messages with bearer auth and temperature 0.1', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test-key');
    vi.stubEnv('AI_MODEL', 'mistralai/mistral-7b-instruct:free');

    const fetchMock = mockFetchResponse(chatResponse('  پاسخ مدل  '));

    await expect(generateContent('سلام', 'دستور سیستم')).resolves.toBe('پاسخ مدل');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;

    expect(url).toBe(OPENROUTER_CHAT_COMPLETIONS_URL);
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual(authHeaders('sk-or-test-key'));
    expect(bodyOf(init)).toEqual({
      model: 'mistralai/mistral-7b-instruct:free',
      messages: [
        { role: 'system', content: 'دستور سیستم' },
        { role: 'user', content: 'سلام' },
      ],
      temperature: 0.1,
      provider: { data_collection: 'deny', zdr: true },
    });
  });

  it('omits the system message when no instruction is given', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test-key');

    const fetchMock = mockFetchResponse(chatResponse('ok'));

    await generateContent('hello');

    const body = bodyOf(fetchMock.mock.calls[0]?.[1]);

    expect(body.model).toBe(TEST_MODEL);
    expect(body.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(body.temperature).toBe(0.1);
  });

  it('does not send content when no model has been configured', async () => {
    vi.stubEnv('AI_MODEL', '');
    const fetchMock = mockFetchResponse(chatResponse('unused'));
    await expect(generateContent('x')).rejects.toThrow(/Set AI_MODEL/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('joins array content parts returned by OpenAI-compatible providers', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test-key');
    mockFetchResponse(
      chatResponse([
        { type: 'text', text: 'پاسخ' },
        { type: 'text', text: ' نهایی' },
      ]),
    );

    await expect(generateContent('x')).resolves.toBe('پاسخ نهایی');
  });

  it('throws a descriptive error containing the HTTP status and response text', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test-key');
    mockFetchResponse(new Response('invalid api key', { status: 401 }));

    const error = await generateContent('x').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OpenRouterError);
    expect((error as OpenRouterError).status).toBe(401);
    expect((error as Error).message).toContain('status 401');
    expect((error as Error).message).toContain('invalid api key');
  });

  it('wraps network failures with the underlying cause', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test-key');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('socket hang up');
      }),
    );

    const error = await generateContent('x').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OpenRouterError);
    expect((error as Error).message).toContain('socket hang up');
    expect((error as Error).cause).toBeInstanceOf(Error);
  });

  it('refuses to call OpenRouter without an API key', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', '');
    const fetchMock = mockFetchResponse(chatResponse('unused'));

    await expect(generateContent('x')).rejects.toThrow(/OPENROUTER_API_KEY is not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects empty assistant content', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test-key');
    mockFetchResponse(chatResponse('   '));

    await expect(generateContent('x')).rejects.toThrow(/empty response/);
  });

  it('rejects a successful response that is not JSON', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test-key');
    mockFetchResponse(new Response('not-json', { status: 200 }));

    await expect(generateContent('x')).rejects.toThrow(/non-JSON response with status 200/);
  });
});

describe('OpenRouter model fallback', () => {
  it('uses GEMINI_MODEL when AI_MODEL is empty', async () => {
    vi.stubEnv('AI_MODEL', '');
    vi.stubEnv('GEMINI_MODEL', 'nvidia/nemotron-3.5-lightning:free');

    const fetchMock = mockFetchResponse(chatResponse('ok'));

    await generateContent('x');

    expect(bodyOf(fetchMock.mock.calls[0]?.[1]).model).toBe(
      'nvidia/nemotron-3.5-lightning:free',
    );
  });

  it('tries the explicitly configured fallback after a model 404', async () => {
    vi.stubEnv('AI_MODEL', 'retired/model:free');
    vi.stubEnv('AI_FALLBACK_MODEL', CONFIGURED_FALLBACK);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('No endpoints found', { status: 404 }))
      .mockResolvedValueOnce(chatResponse('fallback answer'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateContent('x')).resolves.toBe('fallback answer');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodyOf(fetchMock.mock.calls[0]?.[1]).model).toBe('retired/model:free');
    expect(bodyOf(fetchMock.mock.calls[1]?.[1]).model).toBe(CONFIGURED_FALLBACK);
    expect(bodyOf(fetchMock.mock.calls[1]?.[1]).provider).toEqual({ data_collection: 'deny', zdr: true });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain('retired/model:free');
    expect(warnSpy.mock.calls[0]?.[0]).toContain(CONFIGURED_FALLBACK);
  });

  it('does not send data to another model unless a fallback is configured', async () => {
    vi.stubEnv('AI_MODEL', 'retired/first:free');
    vi.stubEnv('GEMINI_MODEL', 'nvidia/nemotron-3.5-lightning:free');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchMock = mockFetchResponse(new Response('No endpoints found', { status: 404 }));
    await expect(generateContent('x')).rejects.toMatchObject({ status: 404 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(bodyOf(fetchMock.mock.calls[0]?.[1]).model).toBe('retired/first:free');
  });

  it('reports every model tried when all candidates return 404', async () => {
    vi.stubEnv('AI_MODEL', 'retired/first:free');
    vi.stubEnv('AI_FALLBACK_MODEL', 'retired/second:free');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const fetchMock = vi.fn(
      async (_url: string, init?: RequestInit): Promise<Response> =>
        new Response(`No endpoints found for ${String(bodyOf(init).model)}`, { status: 404 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const error = await generateContent('x').catch((caught: unknown) => caught);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(error).toBeInstanceOf(OpenRouterError);
    expect((error as OpenRouterError).status).toBe(404);
    expect((error as OpenRouterError).model).toBe('retired/first:free');
    expect((error as Error).message).toContain('retired/first:free');
    expect((error as Error).message).toContain('retired/second:free');
    expect((error as Error).message).toContain('status 404');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('does not retry failures other than 404 and 429', async () => {
    vi.stubEnv('AI_MODEL', 'busy/model:free');

    const fetchMock = mockFetchResponse(new Response('provider exploded', { status: 500 }));

    await expect(generateContent('x')).rejects.toThrow(/status 500/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('OpenRouter rate limit handling', () => {
  it('retries 429 responses with exponential backoff and then succeeds', async () => {
    vi.stubEnv('AI_MODEL', 'busy/model:free');
    const delays = stubImmediateTimeouts();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(chatResponse('ok after retries'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateContent('x')).resolves.toBe('ok after retries');

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([2_000, 4_000]);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[0]?.[0]).toContain('busy/model:free');
    expect(warnSpy.mock.calls[0]?.[0]).toContain('2s');
    expect(warnSpy.mock.calls[1]?.[0]).toContain('4s');
  });

  it('uses the configured fallback after the retry budget is spent', async () => {
    vi.stubEnv('AI_MODEL', 'busy/model:free');
    vi.stubEnv('AI_FALLBACK_MODEL', CONFIGURED_FALLBACK);
    const delays = stubImmediateTimeouts();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(chatResponse('fallback answer'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateContent('x')).resolves.toBe('fallback answer');

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(delays).toEqual([2_000, 4_000, 8_000]);
    expect(fetchMock.mock.calls.map((call) => bodyOf(call[1]).model)).toEqual([
      'busy/model:free',
      'busy/model:free',
      'busy/model:free',
      'busy/model:free',
      CONFIGURED_FALLBACK,
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(4);
    expect(warnSpy.mock.calls[3]?.[0]).toContain(CONFIGURED_FALLBACK);
  });

  it('throws a structured error when the fallback is also rate limited', async () => {
    vi.stubEnv('AI_MODEL', 'busy/model:free');
    vi.stubEnv('AI_FALLBACK_MODEL', CONFIGURED_FALLBACK);
    const delays = stubImmediateTimeouts();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const fetchMock = vi.fn(async () => new Response('rate limited', { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);

    const error = await generateContent('x').catch((caught: unknown) => caught);

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(delays).toEqual([2_000, 4_000, 8_000]);
    expect(error).toBeInstanceOf(OpenRouterError);
    expect((error as OpenRouterError).status).toBe(429);
    expect((error as OpenRouterError).model).toBe('busy/model:free');
    expect((error as Error).message).toContain('busy/model:free');
    expect((error as Error).message).toContain(CONFIGURED_FALLBACK);
    expect((error as Error).message).toContain('4 attempts');
    expect((error as Error).message).toContain('rate limited');
    expect((error as Error).message).toMatch(/set AI_MODEL in \.env/);
    expect(warnSpy).toHaveBeenCalledTimes(4);
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('applies the same retry policy to audio requests', async () => {
    vi.stubEnv('AI_MODEL', 'google/gemini-2.5-flash');
    const delays = stubImmediateTimeouts();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(chatResponse('متن پیاده‌شده'));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      generateContentWithAudio('پیاده‌سازی کن', Buffer.from('audio'), 'audio/ogg'),
    ).resolves.toBe('متن پیاده‌شده');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([2_000]);
  });
});

describe('OpenRouter generateContentWithAudio', () => {
  it('sends base64 input_audio alongside the text prompt', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-test-key');
    vi.stubEnv('AI_MODEL', 'google/gemini-2.5-flash');

    const fetchMock = mockFetchResponse(chatResponse('متن پیاده‌شده'));
    const audio = Buffer.from('OggS fake telegram voice payload');

    await expect(
      generateContentWithAudio('پیاده‌سازی کن', audio, 'audio/ogg; codecs=opus', 'سیستم'),
    ).resolves.toBe('متن پیاده‌شده');

    const body = bodyOf(fetchMock.mock.calls[0]?.[1]);

    expect(body.model).toBe('google/gemini-2.5-flash');
    expect(body.temperature).toBe(0.1);
    expect(body.messages).toEqual([
      { role: 'system', content: 'سیستم' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'پیاده‌سازی کن' },
          {
            type: 'input_audio',
            input_audio: {
              data: audio.toString('base64'),
              format: 'ogg',
            },
          },
        ],
      },
    ]);
  });
});
