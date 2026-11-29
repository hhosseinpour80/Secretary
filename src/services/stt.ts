import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';

export const OPENAI_TRANSCRIPTIONS_URL = 'https://api.openai.com/v1/audio/transcriptions';
export const GROQ_TRANSCRIPTIONS_URL =
  'https://api.groq.com/openai/v1/audio/transcriptions';

export const OPENAI_TRANSCRIPTION_MODEL = 'whisper-1';
export const GROQ_TRANSCRIPTION_MODEL = 'whisper-large-v3-turbo';
export const DEFAULT_STT_LANGUAGE = 'fa';

export type SttProviderName = 'openai' | 'groq';

export interface SttProviderConfig {
  name: SttProviderName;
  apiKey: string;
  url: string;
  model: string;
}

export type SttErrorCode =
  | 'MISSING_API_KEY'
  | 'EMPTY_AUDIO'
  | 'READ_FAILED'
  | 'REQUEST_FAILED'
  | 'INVALID_RESPONSE'
  | 'EMPTY_TRANSCRIPT';

export class SttError extends Error {
  readonly code: SttErrorCode;
  readonly provider: SttProviderName | undefined;
  readonly status: number | undefined;

  constructor(
    code: SttErrorCode,
    message: string,
    options: {
      provider?: SttProviderName;
      status?: number;
      cause?: unknown;
    } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'SttError';
    this.code = code;
    this.provider = options.provider;
    this.status = options.status;
  }
}

export interface TranscribeOptions {
  language?: string;
  fileName?: string;
  mimeType?: string;
  signal?: AbortSignal;
}

export type TranscribeAudioFn = (
  audio: Buffer | string,
  options?: TranscribeOptions,
) => Promise<string>;

const AUDIO_MIME_TYPES: Record<string, string> = {
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm',
};

const OGG_MIME_TYPES = new Set([
  'application/ogg',
  'audio/ogg',
  'audio/opus',
  'audio/x-ogg',
]);

const CANONICAL_AUDIO_FILES: Record<string, { fileName: string; mimeType: string }> = {
  'audio/flac': { fileName: 'audio.flac', mimeType: 'audio/flac' },
  'audio/mp4': { fileName: 'audio.m4a', mimeType: 'audio/mp4' },
  'audio/mpeg': { fileName: 'audio.mp3', mimeType: 'audio/mpeg' },
  'audio/wav': { fileName: 'audio.wav', mimeType: 'audio/wav' },
  'audio/webm': { fileName: 'audio.webm', mimeType: 'audio/webm' },
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const mimeTypeForFile = (fileName: string): string =>
  AUDIO_MIME_TYPES[extname(fileName).toLowerCase()] ?? 'audio/ogg';

const normalizeMimeType = (mimeType: string): string =>
  mimeType.split(';')[0]?.trim().toLowerCase() ?? '';

const resolveUploadMetadata = (
  requestedFileName: string,
  requestedMimeType?: string,
): { fileName: string; mimeType: string } => {
  const mimeType =
    normalizeMimeType(requestedMimeType ?? '') || mimeTypeForFile(requestedFileName);

  if (OGG_MIME_TYPES.has(mimeType)) {
    return { fileName: 'audio.ogg', mimeType: 'audio/ogg' };
  }

  return CANONICAL_AUDIO_FILES[mimeType] ?? { fileName: requestedFileName, mimeType };
};

const errorDetail = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const resolveSttProvider = (
  source: NodeJS.ProcessEnv = process.env,
): SttProviderConfig => {
  const openaiKey = source.OPENAI_API_KEY?.trim();

  if (openaiKey) {
    return {
      name: 'openai',
      apiKey: openaiKey,
      url: OPENAI_TRANSCRIPTIONS_URL,
      model: OPENAI_TRANSCRIPTION_MODEL,
    };
  }

  const groqKey = source.GROQ_API_KEY?.trim();

  if (groqKey) {
    return {
      name: 'groq',
      apiKey: groqKey,
      url: GROQ_TRANSCRIPTIONS_URL,
      model: GROQ_TRANSCRIPTION_MODEL,
    };
  }

  throw new SttError(
    'MISSING_API_KEY',
    'No speech-to-text provider is configured. Set OPENAI_API_KEY or GROQ_API_KEY in .env to transcribe voice notes.',
  );
};

interface AudioUpload {
  data: Buffer;
  fileName: string;
  mimeType: string;
}

const loadAudio = async (
  audio: Buffer | string,
  options: TranscribeOptions,
): Promise<AudioUpload> => {
  if (Buffer.isBuffer(audio)) {
    if (audio.length === 0) {
      throw new SttError('EMPTY_AUDIO', 'Cannot transcribe an empty audio buffer.');
    }

    const requestedFileName = options.fileName?.trim() || 'voice.ogg';
    const { fileName, mimeType } = resolveUploadMetadata(
      requestedFileName,
      options.mimeType,
    );

    return { data: audio, fileName, mimeType };
  }

  if (audio.length === 0) {
    throw new SttError('EMPTY_AUDIO', 'Cannot transcribe an empty audio path.');
  }

  let data: Buffer;

  try {
    data = await readFile(audio);
  } catch (error) {
    throw new SttError(
      'READ_FAILED',
      `Failed to read the audio file "${audio}": ${errorDetail(error)}`,
      { cause: error },
    );
  }

  if (data.length === 0) {
    throw new SttError('EMPTY_AUDIO', `The audio file "${audio}" is empty.`);
  }

  const requestedFileName = options.fileName?.trim() || basename(audio);
  const { fileName, mimeType } = resolveUploadMetadata(
    requestedFileName,
    options.mimeType,
  );

  return { data, fileName, mimeType };
};

const parseTranscript = (payload: unknown, provider: SttProviderConfig): string => {
  if (!isRecord(payload) || typeof payload.text !== 'string') {
    throw new SttError(
      'INVALID_RESPONSE',
      `${provider.name} returned an unexpected transcription payload for model "${provider.model}".`,
      { provider: provider.name },
    );
  }

  const transcript = payload.text.trim();

  if (transcript.length === 0) {
    throw new SttError(
      'EMPTY_TRANSCRIPT',
      `${provider.name} returned an empty transcript for model "${provider.model}".`,
      { provider: provider.name },
    );
  }

  return transcript;
};

export const transcribeAudio: TranscribeAudioFn = async (audio, options = {}) => {
  const provider = resolveSttProvider();
  const upload = await loadAudio(audio, options);
  const language = options.language?.trim() || DEFAULT_STT_LANGUAGE;
  const form = new FormData();

  form.append('file', new Blob([upload.data], { type: upload.mimeType }), upload.fileName);
  form.append('model', provider.model);
  form.append('language', language);
  form.append('response_format', 'json');

  let response: Response;

  try {
    response = await fetch(provider.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${provider.apiKey}` },
      body: form,
      signal: options.signal ?? AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new SttError(
      'REQUEST_FAILED',
      `${provider.name} transcription request failed for model "${provider.model}": ${errorDetail(error)}`,
      { provider: provider.name, cause: error },
    );
  }

  if (!response.ok) {
    let errorText = '';

    try {
      errorText = (await response.text()).trim();
    } catch {
      errorText = '';
    }

    throw new SttError(
      'REQUEST_FAILED',
      `${provider.name} transcription failed with status ${response.status} for model "${provider.model}"${
        errorText.length > 0 ? `: ${errorText}` : ''
      }`,
      { provider: provider.name, status: response.status },
    );
  }

  let payload: unknown;

  try {
    payload = await response.json();
  } catch (error) {
    throw new SttError(
      'INVALID_RESPONSE',
      `${provider.name} returned a non-JSON transcription response with status ${response.status} for model "${provider.model}".`,
      { provider: provider.name, status: response.status, cause: error },
    );
  }

  const transcript = parseTranscript(payload, provider);

  console.info(
    `[stt] Transcribed ${upload.data.length} bytes (${upload.fileName}, ${upload.mimeType}) with ${provider.name} (${provider.model}, language=${language}): ${transcript.length} characters.`,
  );

  return transcript;
};
