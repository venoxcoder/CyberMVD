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
  model?: string;
  tokensUsed?: number;
}

/**
 * API service layer for AIChatWidget interacting with Gemini API backend routes (/api/ai/*).
 */
export async function sendAIChatMessage(
  payload: AIChatMessagePayload,
  token?: string | null
): Promise<AIChatResponse> {
  const res = await fetch('/api/ai/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { message?: string }).message || `AI chat request failed (${res.status})`);
  }
  return data as AIChatResponse;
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
