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

const BACKEND_URL_STORAGE_KEY = 'kj_ai_backend_url';

export function normalizeAiBackendUrl(raw: string): string {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return '';
  return trimmed
    .replace(/\/api\/ai\/public-chat$/i, '')
    .replace(/\/api\/ai\/chat$/i, '')
    .replace(/\/api\/health$/i, '')
    .replace(/\/+$/, '');
}

export function getConfiguredAiBackendUrl(): string {
  if (typeof window !== 'undefined') {
    try {
      const saved = window.localStorage.getItem(BACKEND_URL_STORAGE_KEY) || '';
      const normSaved = normalizeAiBackendUrl(saved);
      if (normSaved) return normSaved;
    } catch {
      // Ignore storage access failures
    }
  }
  const envUrl =
    typeof import.meta !== 'undefined' && import.meta.env
      ? String((import.meta.env as Record<string, string | undefined>).VITE_AI_API_URL || '')
      : '';
  return normalizeAiBackendUrl(envUrl);
}

export function setConfiguredAiBackendUrl(raw: string): string {
  const normalized = normalizeAiBackendUrl(raw);
  if (typeof window !== 'undefined') {
    try {
      if (normalized) {
        window.localStorage.setItem(BACKEND_URL_STORAGE_KEY, normalized);
      } else {
        window.localStorage.removeItem(BACKEND_URL_STORAGE_KEY);
      }
    } catch {
      // Ignore storage failures
    }
  }
  return normalized;
}

export async function checkAiBackendHealth(token?: string | null): Promise<{
  reachable: boolean;
  aiConfigured: boolean;
  model?: string;
}> {
  const isStaticMode = !token || token === 'static-demo-token';
  const baseUrl = getConfiguredAiBackendUrl();
  const healthUrl = isStaticMode ? (baseUrl ? `${baseUrl}/api/health` : '') : '/api/health';

  if (!healthUrl) {
    return { reachable: false, aiConfigured: false };
  }

  try {
    const res = await fetch(healthUrl, { method: 'GET' });
    const ct = res.headers.get('content-type') || '';
    if (!res.ok || !ct.includes('application/json')) {
      return { reachable: false, aiConfigured: false };
    }
    const data = (await res.json()) as { aiConfigured?: boolean; model?: string };
    return {
      reachable: true,
      aiConfigured: Boolean(data.aiConfigured),
      model: data.model,
    };
  } catch {
    return { reachable: false, aiConfigured: false };
  }
}

/**
 * API service layer for AIChatWidget & AiAssistantPage.
 * Routes through our Express backend (/api/ai/chat) when authenticated,
 * or through the configured remote backend / serverless endpoint (/api/ai/public-chat)
 * when running on static hosting such as GitHub Pages.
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

  const hasLiveSession = Boolean(token && token !== 'static-demo-token');
  const remoteBase = getConfiguredAiBackendUrl();

  let endpoint = '/api/ai/chat';
  let bodyToSend: AIChatMessagePayload = payload;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (hasLiveSession) {
    endpoint = '/api/ai/chat';
    headers.Authorization = `Bearer ${token}`;
  } else if (remoteBase) {
    endpoint = `${remoteBase}/api/ai/public-chat`;
    bodyToSend = {
      message: payload.message,
      mode: payload.mode,
      lang: payload.lang,
      history: payload.history,
    };
  } else {
    throw new AIChatApiError(
      'Сайт запущен в статическом режиме (GitHub Pages). Укажите URL backend-сервера или serverless-прокси с OPENROUTER_API_KEY.',
      503,
      'AI_BACKEND_URL_REQUIRED'
    );
  }

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      signal,
      headers,
      body: JSON.stringify(bodyToSend),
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
      'Серверный endpoint /api/ai/chat недоступен. Проверьте адрес backend или serverless-функции с OPENROUTER_API_KEY.',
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
