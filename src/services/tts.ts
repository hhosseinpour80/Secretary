export const OPENAI_SPEECH_URL = 'https://api.openai.com/v1/audio/speech';
export const DEFAULT_TTS_MODEL = 'tts-1';
export const DEFAULT_TTS_VOICE = 'alloy';
export const DEFAULT_TTS_RESPONSE_FORMAT = 'opus';

export type TtsErrorCode =
  | 'MISSING_API_KEY'
  | 'EMPTY_TEXT'
  | 'REQUEST_FAILED'
  | 'INVALID_RESPONSE'
  | 'EMPTY_AUDIO';

export class TtsError extends Error {
  readonly code: TtsErrorCode;
  readonly status: number | undefined;

  constructor(code: TtsErrorCode, message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    this.name = 'TtsError';
    this.code = code;
    this.status = options.status;
  }
}

export interface TtsConfig {
  apiKey: string;
  url: string;
  model: string;
  voice: string;
  responseFormat: string;
}

export interface SpeechSynthesisOptions {
  apiKey?: string;
  url?: string;
  model?: string;
  voice?: string;
  responseFormat?: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export type SynthesizeSpeechFn = (
  text: string,
  options?: SpeechSynthesisOptions,
) => Promise<Buffer>;

const errorDetail = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const resolveTtsConfig = (
  source: NodeJS.ProcessEnv = process.env,
  overrides: SpeechSynthesisOptions = {},
): TtsConfig => {
  const apiKey = overrides.apiKey?.trim() || source.OPENAI_API_KEY?.trim();

  if (!apiKey) {
    throw new TtsError(
      'MISSING_API_KEY',
      'No text-to-speech provider is configured. Set OPENAI_API_KEY in .env to generate voice briefings.',
    );
  }

  return {
    apiKey,
    url: overrides.url?.trim() || source.OPENAI_TTS_URL?.trim() || OPENAI_SPEECH_URL,
    model: overrides.model?.trim() || source.TTS_MODEL?.trim() || DEFAULT_TTS_MODEL,
    voice: overrides.voice?.trim() || source.TTS_VOICE?.trim() || DEFAULT_TTS_VOICE,
    responseFormat:
      overrides.responseFormat?.trim() ||
      source.TTS_RESPONSE_FORMAT?.trim() ||
      DEFAULT_TTS_RESPONSE_FORMAT,
  };
};

export const synthesizeSpeech: SynthesizeSpeechFn = async (text, options = {}) => {
  const input = text.trim();

  if (input === '') {
    throw new TtsError('EMPTY_TEXT', 'Cannot synthesize an empty briefing.');
  }

  const config = resolveTtsConfig(process.env, options);
  const fetchImpl = options.fetch ?? fetch;

  let response: Response;

  try {
    response = await fetchImpl(config.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: config.model,
        input,
        voice: config.voice,
        response_format: config.responseFormat,
      }),
      signal: options.signal ?? AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new TtsError(
      'REQUEST_FAILED',
      `Speech synthesis request failed for model "${config.model}": ${errorDetail(error)}`,
      { cause: error },
    );
  }

  if (!response.ok) {
    let errorText = '';

    try {
      errorText = (await response.text()).trim();
    } catch {
      errorText = '';
    }

    throw new TtsError(
      'REQUEST_FAILED',
      `Speech synthesis failed with status ${response.status} for model "${config.model}"${
        errorText.length > 0 ? `: ${errorText}` : ''
      }`,
      { status: response.status },
    );
  }

  let audio: Buffer;

  try {
    audio = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    throw new TtsError(
      'INVALID_RESPONSE',
      `Speech synthesis returned an unreadable audio body: ${errorDetail(error)}`,
      { status: response.status, cause: error },
    );
  }

  if (audio.length === 0) {
    throw new TtsError('EMPTY_AUDIO', 'Speech synthesis returned an empty audio buffer.', {
      status: response.status,
    });
  }

  console.info(
    `[tts] Generated ${audio.length} bytes of ${config.responseFormat} audio with ${config.model} (voice=${config.voice}).`,
  );

  return audio;
};
