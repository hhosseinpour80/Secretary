import '../config/env.js';

export const OPENROUTER_CHAT_COMPLETIONS_URL =
  'https://openrouter.ai/api/v1/chat/completions';

const TEMPERATURE = 0.1;
const MAX_RATE_LIMIT_RETRIES = 3;
const RATE_LIMIT_BASE_DELAY_MS = 2_000;

export interface TextContentPart {
  type: 'text';
  text: string;
}

export interface InputAudioContentPart {
  type: 'input_audio';
  input_audio: {
    data: string;
    format: string;
  };
}

export type ChatContentPart = TextContentPart | InputAudioContentPart;
export type ChatMessageContent = string | ChatContentPart[];

export interface ChatMessage {
  role: 'system' | 'user';
  content: ChatMessageContent;
}

export type ContentGenerator = (
  prompt: string,
  systemInstruction?: string,
) => Promise<string>;

export type AudioContentGenerator = (
  prompt: string,
  audio: Buffer,
  mimeType: string,
  systemInstruction?: string,
) => Promise<string>;

export class OpenRouterError extends Error {
  readonly status: number | undefined;
  readonly model: string | undefined;

  constructor(
    message: string,
    options: { status?: number; model?: string; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'OpenRouterError';
    this.status = options.status;
    this.model = options.model;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const resolveApiKey = (): string => {
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();

  if (!apiKey) {
    throw new OpenRouterError(
      'OPENROUTER_API_KEY is not configured. Set it in .env before using the AI client.',
    );
  }

  return apiKey;
};

const resolveModelCandidates = (): [string, ...string[]] => {
  const primary = process.env.AI_MODEL?.trim() || process.env.GEMINI_MODEL?.trim();
  if (!primary) throw new OpenRouterError('Set AI_MODEL in .env to an OpenRouter model with a zero-data-retention endpoint.');
  const fallback = process.env.AI_FALLBACK_MODEL?.trim();

  return fallback && fallback !== primary ? [primary, fallback] : [primary];
};

const extractMessageText = (payload: unknown): string | null => {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) {
    return null;
  }

  const firstChoice = payload.choices[0];

  if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) {
    return null;
  }

  const content = firstChoice.message.content;

  if (typeof content === 'string') {
    const text = content.trim();
    return text.length > 0 ? text : null;
  }

  if (!Array.isArray(content)) {
    return null;
  }

  const text = content
    .map((part) => {
      if (typeof part === 'string') {
        return part;
      }

      if (isRecord(part) && typeof part.text === 'string') {
        return part.text;
      }

      return '';
    })
    .join('')
    .trim();

  return text.length > 0 ? text : null;
};

const AUDIO_FORMATS: Record<string, string> = {
  mpeg: 'mp3',
  mp4: 'm4a',
  'x-m4a': 'm4a',
  oga: 'ogg',
  wave: 'wav',
  'x-wav': 'wav',
};

const audioFormatFromMimeType = (mimeType: string): string => {
  const subtype = mimeType.split('/')[1]?.split(';')[0]?.trim().toLowerCase();

  if (!subtype) {
    return 'ogg';
  }

  return AUDIO_FORMATS[subtype] ?? subtype;
};

const performChatCompletion = async (
  apiKey: string,
  model: string,
  messages: readonly ChatMessage[],
): Promise<string> => {
  let response: Response;

  try {
    response = await fetch(OPENROUTER_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: TEMPERATURE,
        provider: { data_collection: 'deny', zdr: true },
      }),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new OpenRouterError(
      `OpenRouter request failed for model "${model}": ${detail}`,
      { model, cause: error },
    );
  }

  if (!response.ok) {
    let errorText = '';

    try {
      errorText = (await response.text()).trim();
    } catch {
      errorText = '';
    }

    throw new OpenRouterError(
      `OpenRouter request failed with status ${response.status} for model "${model}"${
        errorText.length > 0 ? `: ${errorText}` : ''
      }`,
      { status: response.status, model },
    );
  }

  let payload: unknown;

  try {
    payload = await response.json();
  } catch (error) {
    throw new OpenRouterError(
      `OpenRouter returned a non-JSON response with status ${response.status} for model "${model}".`,
      { status: response.status, model, cause: error },
    );
  }

  const text = extractMessageText(payload);

  if (text === null) {
    throw new OpenRouterError(
      `OpenRouter returned an empty response with status ${response.status} for model "${model}".`,
      { status: response.status, model },
    );
  }

  return text;
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const performChatCompletionWithRetry = async (
  apiKey: string,
  model: string,
  messages: readonly ChatMessage[],
): Promise<string> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await performChatCompletion(apiKey, model, messages);
    } catch (error) {
      if (!(error instanceof OpenRouterError) || error.status !== 429) {
        throw error;
      }

      if (attempt >= MAX_RATE_LIMIT_RETRIES) {
        throw error;
      }

      const delayMs = RATE_LIMIT_BASE_DELAY_MS * 2 ** attempt;

      console.warn(
        `[openrouter] Model "${model}" was rate limited (status 429) on attempt ${
          attempt + 1
        } of ${MAX_RATE_LIMIT_RETRIES + 1} (retry ${attempt + 1}/${
          MAX_RATE_LIMIT_RETRIES
        }). Retrying in ${delayMs / 1_000}s.`,
      );

      await sleep(delayMs);
    }
  }
};

const requestRateLimitFallback = async (
  apiKey: string,
  rateLimitedModel: string,
  messages: readonly ChatMessage[],
  rateLimitError: OpenRouterError,
  fallbackModel?: string,
): Promise<string> => {
  const attempts = MAX_RATE_LIMIT_RETRIES + 1;

  if (fallbackModel === undefined) {
    const message = `OpenRouter rate limit (status 429) persisted for model "${rateLimitedModel}" after ${attempts} attempts. Wait and retry, or configure AI_FALLBACK_MODEL explicitly.`;

    console.error(`[openrouter] ${message}`);

    throw new OpenRouterError(message, {
      status: 429,
      model: rateLimitedModel,
      cause: rateLimitError,
    });
  }

  console.warn(
    `[openrouter] Rate-limit retries exhausted for model "${rateLimitedModel}" after ${attempts} attempts. Falling back to the configured model "${fallbackModel}".`,
  );

  try {
    return await performChatCompletion(apiKey, fallbackModel, messages);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const message = `OpenRouter rate limit (status 429) persisted for model "${rateLimitedModel}" after ${attempts} attempts, and the fallback model "${fallbackModel}" also failed: ${detail}. Wait and retry, or set AI_MODEL in .env to another eligible model.`;

    console.error(`[openrouter] Rate limit persisted and the fallback model failed.`);

    throw new OpenRouterError(message, { status: 429, model: rateLimitedModel, cause: error });
  }
};

const requestChatCompletion = async (messages: readonly ChatMessage[]): Promise<string> => {
  const apiKey = resolveApiKey();
  const models = resolveModelCandidates();
  const [primaryModel] = models;
  let lastNotFoundError: OpenRouterError | null = null;

  for (const [index, model] of models.entries()) {
    try {
      return await performChatCompletionWithRetry(apiKey, model, messages);
    } catch (error) {
      if (!(error instanceof OpenRouterError)) {
        throw error;
      }

      if (error.status === 429) {
        return requestRateLimitFallback(apiKey, model, messages, error, models[index + 1]);
      }

      if (error.status !== 404) {
        throw error;
      }

      lastNotFoundError = error;
      const nextModel = models[index + 1];

      if (nextModel === undefined) {
        break;
      }

      console.warn(
        `[openrouter] Model "${model}" was not found (status 404). Falling back to "${nextModel}".`,
      );
    }
  }

  const message = `OpenRouter model "${primaryModel}" was not found (status 404). Tried models: ${models.join(
    ', ',
  )}. Last error: ${lastNotFoundError?.message ?? 'no response received'}`;

  console.error(`[openrouter] No configured model was available.`);

  throw new OpenRouterError(message, {
    status: 404,
    model: primaryModel,
    cause: lastNotFoundError,
  });
};

export async function generateContent(
  prompt: string,
  systemInstruction?: string,
): Promise<string> {
  const messages: ChatMessage[] = [];
  const instruction = systemInstruction?.trim();

  if (instruction) {
    messages.push({ role: 'system', content: instruction });
  }

  messages.push({ role: 'user', content: prompt });

  return requestChatCompletion(messages);
}

export async function generateContentWithAudio(
  prompt: string,
  audio: Buffer,
  mimeType: string,
  systemInstruction?: string,
): Promise<string> {
  const messages: ChatMessage[] = [];
  const instruction = systemInstruction?.trim();

  if (instruction) {
    messages.push({ role: 'system', content: instruction });
  }

  messages.push({
    role: 'user',
    content: [
      { type: 'text', text: prompt },
      {
        type: 'input_audio',
        input_audio: {
          data: audio.toString('base64'),
          format: audioFormatFromMimeType(mimeType),
        },
      },
    ],
  });

  return requestChatCompletion(messages);
}
