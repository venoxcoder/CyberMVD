import type { Lang } from '../types';

export interface AIChatMessagePayload {
  message: string;
  mode?: 'general' | 'explain' | 'forensics' | 'scenario' | 'quiz';
  lang: Lang;
  caseId?: string;
  history?: Array<{ role: 'user' | 'assistant'; text: string }>;
  attachments?: Array<{ name: string; mimeType: string; base64Data?: string; extractedText?: string }>;
}

export interface AIChatResponse {
  reply: string;
  text?: string;
  model?: string;
  provider?: string;
  tokensUsed?: number;
}

export class AIChatApiError extends Error {
  status: number;
  code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = 'AIChatApiError';
    this.status = status;
    this.code = code;
  }
}

/**
 * API service layer for AIChatWidget interacting exclusively with our backend (/api/ai/chat).
 * Secrets such as OPENROUTER_API_KEY remain strictly on the server.
 */
export async function sendAIChatMessage(
  payload: AIChatMessagePayload,
  token?: string | null,
  signal?: AbortSignal
): Promise<AIChatResponse> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new AIChatApiError(
      'Нет подключения к интернету. Проверьте сеть и повторите попытку.',
      0,
      'NETWORK_OFFLINE'
    );
  }

  let res: Response;
  try {
    res = await fetch('/api/ai/chat', {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw err;
    }
    throw new AIChatApiError(
      'Не удалось связаться с сервером ИИ-ассистента.',
      0,
      'NETWORK_ERROR'
    );
  }

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    throw new AIChatApiError(
      'Серверный endpoint /api/ai/chat недоступен. Запустите backend-сервер с OPENROUTER_API_KEY.',
      503,
      'BACKEND_UNAVAILABLE'
    );
  }

  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
    reply?: string;
    text?: string;
    model?: string;
    provider?: string;
    tokensUsed?: number;
  };

  if (!res.ok) {
    const code = data.error || `HTTP_${res.status}`;
    const msg = data.message || `AI chat request failed (${res.status})`;
    throw new AIChatApiError(msg, res.status, code);
  }

  const reply = String(data.reply ?? data.text ?? '').trim();
  if (!reply) {
    throw new AIChatApiError(
      'Сервер вернул пустой ответ от модели.',
      500,
      'EMPTY_RESPONSE'
    );
  }

  return {
    reply,
    text: data.text ?? reply,
    model: data.model,
    provider: data.provider,
    tokensUsed: data.tokensUsed,
  };
}

export async function synthesizeTTS(
  text: string,
  voiceName: string,
  lang: Lang,
  token?: string | null
): Promise<string> {
  const res = await fetch('/api/ai/tts', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ text, voiceName, lang }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { message?: string }).message || 'TTS request failed');
  }
  return String((data as { audioBase64?: string }).audioBase64 || '');
}

export async function transcribeAudio(
  audioBase64: string,
  mimeType: string,
  lang: Lang,
  token?: string | null
): Promise<string> {
  const res = await fetch('/api/ai/transcribe', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ audioBase64, mimeType, lang }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { message?: string }).message || 'Transcription failed');
  }
  return String((data as { text?: string }).text || '');
}
