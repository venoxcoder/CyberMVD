import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  Bot,
  Briefcase,
  Loader2,
  Mic,
  MicOff,
  Minus,
  PhoneCall,
  PhoneOff,
  Radio,
  RotateCcw,
  Send,
  Server,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  AIChatApiError,
  checkAiBackendHealth,
  getConfiguredAiBackendUrl,
  sendAIChatMessage,
  setConfiguredAiBackendUrl,
  synthesizeTTS,
  transcribeAudio,
} from '../services/aiChatService';
import type { CaseRecord, Lang, PageId, RouteState } from '../types';
import { base64Pcm16ToFloat32, computeRms, float32ToPcm16Base64 } from '../utils/audioUtils';
import { localizeRecordText, tr } from '../utils/i18n';
import { logActivity, lsJSON, lsSetJSON } from '../utils/storage';

type VoicePersona = 'Zephyr' | 'Kore' | 'Puck' | 'Charon' | 'Fenrir';

interface WidgetMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  viaVoice?: boolean;
}

interface AIChatWidgetProps {
  lang: Lang;
  route: RouteState;
  onNavigate: (
    page: PageId,
    opts?: { a?: string; m?: string; view?: string; id?: string; tab?: string }
  ) => void;
  onToast: (msg: string) => void;
}

const VOICE_OPTIONS: VoicePersona[] = ['Zephyr', 'Kore', 'Puck', 'Charon', 'Fenrir'];
const STORAGE_KEY = 'kj_ai_chat_widget_msgs';
const MAX_STORED_MESSAGES = 30;
const MAX_HISTORY_TO_SEND = 10;

interface WidgetChatError {
  code: string;
  status: number;
  message: string;
  retryPrompt?: string;
}

interface SpeechRecognitionResultAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionResultAlternativeLike;
}

interface SpeechRecognitionEventLike extends Event {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike extends Event {
  error?: string;
}

interface BrowserSpeechRecognition extends EventTarget {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

function getSpeechRecognitionCtor(): (new () => BrowserSpeechRecognition) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => BrowserSpeechRecognition;
    webkitSpeechRecognition?: new () => BrowserSpeechRecognition;
  };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

export const AIChatWidget: React.FC<AIChatWidgetProps> = ({
  lang,
  route,
  onToast,
}) => {
  const { user, token, aiConfigured: ctxAiConfigured, backendAvailable, apiFetch } = useAuth();
  const isStaticHost = !backendAvailable || !token || token === 'static-demo-token';
  const [open, setOpen] = useState(false);
  const [aiConfigured, setAiConfigured] = useState(ctxAiConfigured);
  const [showServerConfig, setShowServerConfig] = useState(false);
  const [serverUrlInput, setServerUrlInput] = useState(() => getConfiguredAiBackendUrl());
  const [checkingServer, setCheckingServer] = useState(false);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine
  );
  const [messages, setMessages] = useState<WidgetMessage[]>(() =>
    lsJSON<WidgetMessage[]>(STORAGE_KEY, []).slice(-MAX_STORED_MESSAGES)
  );
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<WidgetChatError | null>(null);

  // Authorized case context
  const [accessibleCases, setAccessibleCases] = useState<CaseRecord[]>([]);
  const [selectedCaseId, setSelectedCaseId] = useState<string>('');

  // TTS playback
  const [voiceName, setVoiceName] = useState<VoicePersona>('Zephyr');
  const [autoSpeak, setAutoSpeak] = useState(false);
  const [playingMsgId, setPlayingMsgId] = useState<string | null>(null);
  const [ttsLoadingId, setTtsLoadingId] = useState<string | null>(null);
  const audioCacheRef = useRef<Map<string, string>>(new Map());
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);

  // Dictation
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [dictationSec, setDictationSec] = useState(0);
  const [interimTranscript, setInterimTranscript] = useState('');
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const dictationStreamRef = useRef<MediaStream | null>(null);
  const dictationChunksRef = useRef<Blob[]>([]);
  const dictationTimerRef = useRef<number | null>(null);
  const speechRecRef = useRef<BrowserSpeechRecognition | null>(null);

  // Real-time Live Voice Mode
  const [voiceModeOpen, setVoiceModeOpen] = useState(false);
  const [liveStatus, setLiveStatus] = useState<'idle' | 'connecting' | 'active' | 'error'>('idle');
  const [liveMuted, setLiveMuted] = useState(false);
  const [liveError, setLiveError] = useState('');
  const [liveLevel, setLiveLevel] = useState(0);
  const [liveAiSpeaking, setLiveAiSpeaking] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const liveStatusRef = useRef<'idle' | 'connecting' | 'active' | 'error'>('idle');
  const liveMutedRef = useRef(false);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const liveMicStreamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const messagesRef = useRef<WidgetMessage[]>(messages);
  const sendingRef = useRef(false);
  const lastSubmitRef = useRef<{ text: string; ts: number }>({ text: '', ts: 0 });
  const abortControllerRef = useRef<AbortController | null>(null);
  const prevUserIdRef = useRef<string | undefined>(user?.id);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    liveMutedRef.current = liveMuted;
  }, [liveMuted]);

  useEffect(() => {
    liveStatusRef.current = liveStatus;
  }, [liveStatus]);

  useEffect(() => {
    setAiConfigured(ctxAiConfigured);
  }, [ctxAiConfigured]);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (prevUserIdRef.current !== user?.id) {
      prevUserIdRef.current = user?.id;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      sendingRef.current = false;
      setSending(false);
      setChatError(null);
      setMessages([]);
      messagesRef.current = [];
    }
  }, [user?.id]);

  useEffect(() => {
    if (!open) return;
    void checkAiBackendHealth(token).then((h) => {
      if (h.reachable) {
        setAiConfigured(h.aiConfigured);
      }
    });
    if (token) {
      apiFetch<{ cases: CaseRecord[] }>('/api/cases')
        .then((d) => setAccessibleCases(d.cases || []))
        .catch(() => {});
    }
  }, [open, token, apiFetch]);

  useEffect(() => {
    if (route.page === 'case' && route.id) {
      setSelectedCaseId(route.id);
    }
  }, [route.page, route.id]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      stopAudioPlayback();
      stopDictationCleanup();
      stopLiveVoice();
    };
  }, []);

  useEffect(() => {
    if (open) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [open, messages.length, sending, chatError]);

  const persistMessages = (next: WidgetMessage[]) => {
    const trimmed = next.slice(-MAX_STORED_MESSAGES);
    setMessages(trimmed);
    messagesRef.current = trimmed;
    lsSetJSON(STORAGE_KEY, trimmed);
  };

  const appendMessage = (msg: WidgetMessage) => {
    persistMessages([...messagesRef.current, msg]);
  };

  const startNewDialogue = () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    sendingRef.current = false;
    setSending(false);
    setChatError(null);
    stopAudioPlayback();
    persistMessages([]);
  };

  const stopAudioPlayback = () => {
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      audioPlayerRef.current.currentTime = 0;
      audioPlayerRef.current = null;
    }
    setPlayingMsgId(null);
  };

  const speakMessage = async (msgId: string, text: string) => {
    if (playingMsgId === msgId) {
      stopAudioPlayback();
      return;
    }
    stopAudioPlayback();
    const cacheKey = `${msgId}:${voiceName}`;
    const cached = audioCacheRef.current.get(cacheKey);
    if (cached) {
      const player = new Audio(`data:audio/wav;base64,${cached}`);
      audioPlayerRef.current = player;
      setPlayingMsgId(msgId);
      player.onended = () => setPlayingMsgId(null);
      player.onerror = () => setPlayingMsgId(null);
      await player.play().catch(() => setPlayingMsgId(null));
      return;
    }

    setTtsLoadingId(msgId);
    try {
      const audioBase64 = await synthesizeTTS(text, voiceName, lang, token);
      if (audioBase64) {
        audioCacheRef.current.set(cacheKey, audioBase64);
        const player = new Audio(`data:audio/wav;base64,${audioBase64}`);
        audioPlayerRef.current = player;
        setPlayingMsgId(msgId);
        player.onended = () => setPlayingMsgId(null);
        player.onerror = () => setPlayingMsgId(null);
        await player.play().catch(() => setPlayingMsgId(null));
      }
    } catch {
      onToast(tr(lang, 'Javobni ovozda o‘qib bo‘lmadi', 'Не удалось озвучить ответ', 'Failed to synthesize voice'));
    } finally {
      setTtsLoadingId(null);
    }
  };

  const stopDictationCleanup = () => {
    if (speechRecRef.current) {
      try {
        speechRecRef.current.stop();
      } catch {}
      speechRecRef.current = null;
    }
    if (dictationTimerRef.current) {
      window.clearInterval(dictationTimerRef.current);
      dictationTimerRef.current = null;
    }
    if (dictationStreamRef.current) {
      dictationStreamRef.current.getTracks().forEach((t) => t.stop());
      dictationStreamRef.current = null;
    }
    mediaRecorderRef.current = null;
    setInterimTranscript('');
    setIsRecording(false);
    setDictationSec(0);
  };

  const toggleDictation = async () => {
    if (isRecording) {
      stopDictationCleanup();
      return;
    }
    const SpeechCtor = getSpeechRecognitionCtor();
    if (SpeechCtor) {
      try {
        const sr = new SpeechCtor();
        sr.lang = lang === 'uz' ? 'uz-UZ' : lang === 'en' ? 'en-US' : 'ru-RU';
        sr.continuous = true;
        sr.interimResults = true;
        let baseText = input;
        sr.onresult = (ev) => {
          let interim = '';
          let final = '';
          for (let i = ev.resultIndex; i < ev.results.length; ++i) {
            const res = ev.results[i];
            if (res.isFinal) {
              final += res[0].transcript;
            } else {
              interim += res[0].transcript;
            }
          }
          if (final) {
            baseText = baseText.trim() ? `${baseText.trim()} ${final}` : final;
            setInput(baseText);
          }
          setInterimTranscript(interim);
        };
        sr.onerror = () => stopDictationCleanup();
        sr.onend = () => stopDictationCleanup();
        speechRecRef.current = sr;
        sr.start();
        setIsRecording(true);
        setDictationSec(0);
        dictationTimerRef.current = window.setInterval(() => setDictationSec((s) => s + 1), 1000);
        return;
      } catch {
        speechRecRef.current = null;
      }
    }
    // Fallback via MediaRecorder + transcribe service API layer
    if (!navigator.mediaDevices?.getUserMedia) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      dictationStreamRef.current = stream;
      dictationChunksRef.current = [];
      const recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) dictationChunksRef.current.push(ev.data);
      };
      recorder.onstop = async () => {
        const blob = new Blob(dictationChunksRef.current, { type: 'audio/webm' });
        stopDictationCleanup();
        if (blob.size < 400) return;
        setIsTranscribing(true);
        try {
          const reader = new FileReader();
          const base64 = await new Promise<string>((resolve, reject) => {
            reader.onload = () => {
              const res = String(reader.result || '');
              resolve(res.includes(',') ? res.split(',')[1] : res);
            };
            reader.onerror = reject;
            reader.readAsDataURL(blob);
          });
          const text = await transcribeAudio(base64, 'audio/webm', lang, token);
          if (text) {
            setInput((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
          }
        } catch {
        } finally {
          setIsTranscribing(false);
        }
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
      setDictationSec(0);
      dictationTimerRef.current = window.setInterval(() => setDictationSec((s) => s + 1), 1000);
    } catch {
      stopDictationCleanup();
    }
  };

  const stopLiveVoice = () => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (sourceNodeRef.current) {
      sourceNodeRef.current.disconnect();
      sourceNodeRef.current = null;
    }
    if (liveMicStreamRef.current) {
      liveMicStreamRef.current.getTracks().forEach((t) => t.stop());
      liveMicStreamRef.current = null;
    }
    if (inputAudioCtxRef.current) {
      inputAudioCtxRef.current.close().catch(() => {});
      inputAudioCtxRef.current = null;
    }
    if (outputAudioCtxRef.current) {
      outputAudioCtxRef.current.close().catch(() => {});
      outputAudioCtxRef.current = null;
    }
    setLiveStatus('idle');
    setLiveLevel(0);
    setLiveAiSpeaking(false);
  };

  const startLiveVoice = async () => {
    setVoiceModeOpen(true);
    setLiveStatus('connecting');
    setLiveError('');

    try {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}/ws/ai-live?lang=${lang}&voice=${voiceName}`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      const inputCtx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)({ sampleRate: 16000 });
      const outputCtx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)({ sampleRate: 24000 });
      inputAudioCtxRef.current = inputCtx;
      outputAudioCtxRef.current = outputCtx;
      nextPlayTimeRef = { current: 0 };

      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, sampleRate: 16000 } });
      liveMicStreamRef.current = stream;

      ws.onopen = () => setLiveStatus('active');

      ws.onmessage = async (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'audio' && msg.data) {
            setLiveAiSpeaking(true);
            const float32 = base64Pcm16ToFloat32(msg.data);
            const outCtx = outputAudioCtxRef.current;
            if (outCtx) {
              const buf = outCtx.createBuffer(1, float32.length, 24000);
              buf.copyToChannel(float32 as unknown as Float32Array<ArrayBuffer>, 0);
              const src = outCtx.createBufferSource();
              src.buffer = buf;
              src.connect(outCtx.destination);
              const now = outCtx.currentTime;
              const startTime = Math.max(now, nextPlayTimeRef.current);
              src.start(startTime);
              nextPlayTimeRef.current = startTime + buf.duration;
              src.onended = () => {
                if (outCtx.currentTime >= nextPlayTimeRef.current - 0.05) {
                  setLiveAiSpeaking(false);
                }
              };
            }
          } else if (msg.type === 'error') {
            setLiveError(msg.message || 'Live AI error');
            setLiveStatus('error');
          }
        } catch {}
      };

      ws.onerror = () => {
        setLiveStatus('error');
        setLiveError('WebSocket connection error');
      };

      ws.onclose = () => {
        if (liveStatusRef.current !== 'error') stopLiveVoice();
      };

      const source = inputCtx.createMediaStreamSource(stream);
      const processor = inputCtx.createScriptProcessor(4096, 1, 1);
      sourceNodeRef.current = source;
      processorRef.current = processor;
      source.connect(processor);
      processor.connect(inputCtx.destination);

      processor.onaudioprocess = (ev) => {
        const socket = wsRef.current;
        if (!socket || socket.readyState !== WebSocket.OPEN) return;
        const channel = ev.inputBuffer.getChannelData(0);
        const rms = computeRms(channel);
        if (!liveMutedRef.current) {
          setLiveLevel((prev) => Math.max(rms, prev * 0.65));
          const b64 = float32ToPcm16Base64(channel);
          socket.send(JSON.stringify({ type: 'audio', data: b64 }));
        } else {
          setLiveLevel(0);
        }
      };
    } catch {
      stopLiveVoice();
      setLiveError(tr(lang, 'Mikrofonga ulanib bo‘lmadi', 'Не удалось подключить микрофон', 'Microphone error'));
      setLiveStatus('error');
    }
  };

  let nextPlayTimeRef = { current: 0 };

  const formatChatError = (err: unknown, retryPrompt: string): WidgetChatError => {
    if (err instanceof AIChatApiError) {
      if (err.code === 'NETWORK_OFFLINE' || err.code === 'NETWORK_ERROR') {
        return {
          code: err.code,
          status: err.status,
          retryPrompt,
          message: tr(
            lang,
            'Internetga ulanish yo‘q yoki tarmoq xatosi yuz berdi. Ulanishni tekshirib qayta urining.',
            'Нет подключения к интернету или возникла сетевая ошибка. Проверьте соединение и повторите попытку.',
            'No internet connection or network error. Check your connection and try again.'
          ),
        };
      }
      if (err.code === 'AI_UNCONFIGURED') {
        return {
          code: err.code,
          status: 503,
          retryPrompt,
          message: tr(
            lang,
            'Serverda OPENROUTER_API_KEY sozlanmagan (503). Backend muhitiga kalitni qo‘shing.',
            'На сервере не настроен секрет OPENROUTER_API_KEY (503). Добавьте ключ в переменные окружения сервера.',
            'OPENROUTER_API_KEY is not configured on the server (503). Set it in the backend environment.'
          ),
        };
      }
      if (err.code === 'AI_BACKEND_URL_REQUIRED') {
        return {
          code: err.code,
          status: 503,
          retryPrompt,
          message: tr(
            lang,
            'GitHub Pages statik rejimda ishlayapti. Haqiqiy AI uchun server/serverless endpoint manzilini ulang (API kalit serverda saqlanadi).',
            'Сайт открыт на статическом хостинге (GitHub Pages). Укажите URL backend-сервера или serverless-прокси с OPENROUTER_API_KEY.',
            'Static hosting detected (GitHub Pages). Connect your backend or serverless proxy URL with OPENROUTER_API_KEY.'
          ),
        };
      }
      if (err.code === 'BACKEND_UNAVAILABLE') {
        return {
          code: err.code,
          status: 503,
          retryPrompt,
          message: tr(
            lang,
            'Server endpointi (/api/ai/chat) mavjud emas. Backend server yoki serverless URL manzilini tekshiring.',
            'Серверный endpoint AI недоступен. Проверьте URL backend-сервера или serverless-прокси.',
            'AI server endpoint is unavailable. Verify your backend or serverless proxy URL.'
          ),
        };
      }
      if (err.code === 'OPENROUTER_401') {
        return {
          code: err.code,
          status: 401,
          retryPrompt,
          message: tr(
            lang,
            'OpenRouter API kaliti rad etildi (401). Serverdagi OPENROUTER_API_KEY qiymatini tekshiring.',
            'Ошибка авторизации OpenRouter API (401). Проверьте корректность OPENROUTER_API_KEY на сервере.',
            'OpenRouter API authorization failed (401). Verify OPENROUTER_API_KEY on the server.'
          ),
        };
      }
      if (err.code === 'OPENROUTER_402') {
        return {
          code: err.code,
          status: 402,
          retryPrompt,
          message: tr(
            lang,
            'OpenRouter hisobida limit yoki mablag‘ yetarli emas (402).',
            'Недостаточно средств или исчерпан лимит OpenRouter (402 Payment Required).',
            'Insufficient credits or OpenRouter billing limit reached (402).'
          ),
        };
      }
      if (err.code === 'OPENROUTER_429') {
        return {
          code: err.code,
          status: 429,
          retryPrompt,
          message: tr(
            lang,
            'OpenRouter so‘rovlar limiti oshib ketdi (429). Bir necha soniyadan so‘ng qayta urinib ko‘ring.',
            'Превышен лимит запросов к OpenRouter (429 Too Many Requests). Подождите несколько секунд и повторите.',
            'OpenRouter rate limit exceeded (429). Please wait a few seconds and retry.'
          ),
        };
      }
      if (err.status >= 500 || err.code === 'OPENROUTER_500' || err.code === 'OPENROUTER_TIMEOUT' || err.code === 'OPENROUTER_NETWORK') {
        return {
          code: err.code,
          status: err.status || 500,
          retryPrompt,
          message: tr(
            lang,
            `AI xizmati vaqtincha javob bermayapti (${err.status || 500}). Keyinroq qayta urining.`,
            `Временная ошибка сервера OpenRouter (${err.status || 500}). Попробуйте повторить запрос.`,
            `Upstream OpenRouter server error (${err.status || 500}). Please try again shortly.`
          ),
        };
      }
      if (err.code === 'AUTH_REQUIRED' || err.code === 'INVALID_SESSION') {
        return {
          code: err.code,
          status: 401,
          retryPrompt,
          message: tr(
            lang,
            'AI so‘rovi uchun tizimga qayta kirishingiz kerak (401).',
            'Сессия недействительна или истекла (401). Войдите в систему заново.',
            'Session expired or invalid (401). Please sign in again.'
          ),
        };
      }
      return {
        code: err.code,
        status: err.status,
        retryPrompt,
        message: err.message,
      };
    }

    return {
      code: 'UNKNOWN_ERROR',
      status: 500,
      retryPrompt,
      message: err instanceof Error ? err.message : tr(lang, 'AI so‘rovida xatolik.', 'Ошибка запроса к ИИ.', 'AI request failed.'),
    };
  };

  const sendTextMessage = async (overridePrompt?: string, options?: { isRetry?: boolean }) => {
    if (isRecording) stopDictationCleanup();
    const textToSend = (overridePrompt ?? input).trim();
    if (!textToSend || sendingRef.current) return;

    const now = Date.now();
    if (
      !options?.isRetry &&
      lastSubmitRef.current.text === textToSend &&
      now - lastSubmitRef.current.ts < 1500
    ) {
      return;
    }
    lastSubmitRef.current = { text: textToSend, ts: now };

    if (!isOnline) {
      setChatError({
        code: 'NETWORK_OFFLINE',
        status: 0,
        retryPrompt: textToSend,
        message: tr(
          lang,
          'Internetga ulanish yo‘q. Tarmoq tiklangach qayta urinib ko‘ring.',
          'Нет подключения к интернету. Проверьте соединение и повторите попытку.',
          'You appear to be offline. Reconnect and try again.'
        ),
      });
      return;
    }

    setChatError(null);

    const priorHistory = messagesRef.current
      .slice(-MAX_HISTORY_TO_SEND)
      .map((m) => ({ role: m.role, text: m.text }));

    if (!options?.isRetry) {
      const userMsg: WidgetMessage = {
        id: `wm_${Date.now()}_u`,
        role: 'user',
        text: textToSend,
        timestamp: new Date().toISOString(),
      };
      persistMessages([...messagesRef.current, userMsg]);
      if (!overridePrompt) setInput('');
    }

    sendingRef.current = true;
    setSending(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const resp = await sendAIChatMessage(
        {
          message: textToSend,
          mode: 'general',
          lang,
          caseId: selectedCaseId || undefined,
          history: priorHistory,
        },
        token,
        controller.signal
      );

      if (controller.signal.aborted) return;

      const replyId = `wm_${Date.now()}_a`;
      const replyText = String(resp.reply || '').trim();
      appendMessage({
        id: replyId,
        role: 'assistant',
        text: replyText,
        timestamp: new Date().toISOString(),
      });
      setAiConfigured(true);
      logActivity('ai', `AIChatWidget OpenRouter QA: ${textToSend.slice(0, 40)}`);

      if (autoSpeak && replyText) {
        void speakMessage(replyId, replyText);
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') {
        return;
      }
      setChatError(formatChatError(err, textToSend));
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      sendingRef.current = false;
      setSending(false);
    }
  };

  const quickPrompts = [
    tr(lang, 'Что умеет эта платформа?', 'Что умеет эта платформа?', 'What does this platform do?'),
    tr(lang, 'Помоги разобраться в каталоге', 'Помоги разобраться в каталоге', 'Help me navigate the catalog'),
    tr(lang, 'Как работает симулятор расследования?', 'Как работает симулятор расследования?', 'How does the case simulator work?'),
    tr(lang, 'Помоги разобрать учебный кейс', 'Помоги разобрать учебный кейс', 'Help me analyze a training case'),
  ];

  const liveActive = liveStatus === 'active' || liveStatus === 'connecting';

  return (
    <div className="noprint">
      {/* Expanded Floating AI Drawer */}
      <AnimatePresence>
        {open && (
          <motion.section
            initial={{ opacity: 0, y: 18, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 14, scale: 0.95 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            aria-label={tr(lang, 'Kiber-tergov тьютори', 'Тьютор киберрасследований', 'Cyber Investigation Tutor')}
            style={{ zIndex: 2147483001 }}
            className="fixed right-6 bottom-28 flex max-h-[calc(100dvh-8rem)] w-[385px] max-w-[calc(100vw-2rem)] origin-bottom-right flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--panel-solid)] shadow-2xl backdrop-blur-xl"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2 border-b border-[var(--line)] bg-[var(--panel2)] px-3.5 py-2.5">
              <div className="flex min-w-0 items-center gap-2">
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] text-[var(--accent)]">
                  <Bot className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-extrabold tracking-wide text-[var(--text)]">
                    <span>KIBER AI</span>
                    <span
                      title={
                        !isOnline
                          ? tr(lang, 'Oflayn', 'Нет сети', 'Offline')
                          : aiConfigured
                            ? tr(lang, 'Tayyor', 'Подключен', 'Ready')
                            : tr(lang, 'Sozlanmagan', 'Не настроен', 'Unconfigured')
                      }
                      className={`inline-block h-1.5 w-1.5 rounded-full ${
                        !isOnline
                          ? 'bg-[var(--red)]'
                          : aiConfigured
                            ? 'bg-[var(--ok)]'
                            : 'bg-[var(--orange)]'
                      }`}
                    />
                  </div>
                  <div className="truncate text-[10px] text-[var(--muted)]">
                    {tr(lang, 'O‘quv AI yordamchisi', 'Учебный AI-ассистент', 'Educational AI Assistant')}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    if (liveActive) {
                      stopLiveVoice();
                      setVoiceModeOpen(false);
                    } else {
                      void startLiveVoice();
                    }
                  }}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-bold transition-colors ${
                    liveActive
                      ? 'border-[var(--red)] bg-[var(--red)]/15 text-[var(--red)]'
                      : 'border-[var(--accent)]/50 bg-[var(--accent-soft)] text-[var(--accent)] hover:border-[var(--accent)]'
                  }`}
                >
                  {liveActive ? <PhoneOff className="h-3.5 w-3.5" /> : <PhoneCall className="h-3.5 w-3.5" />}
                  <span>{tr(lang, 'Ovoz', 'Голос', 'Voice')}</span>
                </button>
                {isStaticHost && (
                  <button
                    type="button"
                    onClick={() => setShowServerConfig((v) => !v)}
                    title={tr(lang, 'AI server manzili', 'Настройка URL AI-сервера', 'AI Server URL')}
                    className={`rounded-lg border p-1.5 transition-colors ${
                      showServerConfig
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                        : 'border-[var(--line)] bg-[var(--panel)] text-[var(--secondary-text)] hover:border-[var(--accent)] hover:text-[var(--text)]'
                    }`}
                  >
                    <Server className="h-3.5 w-3.5" />
                  </button>
                )}
                {(messages.length > 0 || chatError) && (
                  <button
                    type="button"
                    onClick={startNewDialogue}
                    title={tr(lang, 'Yangi suhbat', 'Новый диалог', 'New dialogue')}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--panel)] px-2 py-1 text-[11px] font-semibold text-[var(--secondary-text)] hover:border-[var(--accent)] hover:text-[var(--text)]"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span className="hidden sm:inline">{tr(lang, 'Yangi', 'Новый', 'New')}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  title={tr(lang, 'Yig‘ish', 'Свернуть', 'Minimize')}
                  aria-label={tr(lang, 'Yig‘ish', 'Свернуть', 'Minimize')}
                  className="rounded-lg border border-[var(--line)] bg-[var(--panel)] p-1.5 text-[var(--secondary-text)] hover:border-[var(--accent)] hover:text-[var(--text)]"
                >
                  <Minus className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    stopLiveVoice();
                    setVoiceModeOpen(false);
                    setOpen(false);
                  }}
                  aria-label={tr(lang, 'Yopish', 'Закрыть', 'Close')}
                  className="rounded-lg border border-[var(--line)] bg-[var(--panel)] p-1.5 text-[var(--secondary-text)] hover:border-[var(--accent)] hover:text-[var(--text)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>

            {/* Case Context Selector */}
            <div className="flex items-center gap-2 border-b border-[var(--line)] bg-[var(--panel)] px-3 py-1.5 text-[11px]">
              <Briefcase className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              <select
                value={selectedCaseId}
                onChange={(e) => setSelectedCaseId(e.target.value)}
                aria-label={tr(lang, 'Ish konteksti', 'Контекст дела', 'Case context')}
                className="min-w-0 flex-1 truncate rounded border border-[var(--line)] bg-[var(--input-bg)] px-2 py-1 text-[11px] font-semibold text-[var(--text)]"
              >
                <option value="">
                  {tr(lang, 'Umumiy ishchi kontekst', 'Общий рабочий контекст', 'General operational context')}
                </option>
                {accessibleCases.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.caseNumber} — {localizeRecordText(c.title, lang)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => setAutoSpeak((v) => !v)}
                title={tr(lang, 'Avtomatik ovozda o‘qish', 'Авто-озвучивание', 'Auto-speak')}
                className={`rounded border p-1 transition-colors ${
                  autoSpeak
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                    : 'border-[var(--line)] text-[var(--muted)] hover:text-[var(--text)]'
                }`}
              >
                {autoSpeak ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
              </button>
            </div>

            {/* Live Voice Mode Strip */}
            <AnimatePresence initial={false}>
              {voiceModeOpen && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                  className="overflow-hidden border-b border-[var(--accent)]/30 bg-[var(--accent-soft)]/40 px-3.5 py-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Radio
                        className={`h-4 w-4 ${
                          liveStatus === 'active'
                            ? 'animate-pulse text-[var(--ok)]'
                            : liveStatus === 'connecting'
                              ? 'animate-spin text-[var(--accent)]'
                              : 'text-[var(--red)]'
                        }`}
                      />
                      <span className="font-bold text-[var(--text)]">
                        {liveStatus === 'connecting'
                          ? tr(lang, 'Ulanmoqda...', 'Подключение...', 'Connecting...')
                          : liveStatus === 'active'
                            ? liveAiSpeaking
                              ? tr(lang, 'Tutor gapirmoqda', 'Тьютор говорит', 'Tutor speaking')
                              : tr(lang, 'Tinglamoqda...', 'Слушаю...', 'Listening...')
                            : tr(lang, 'Ovozli kanal xatosi', 'Ошибка канала', 'Channel error')}
                      </span>
                    </div>

                    <div className="flex items-center gap-1">
                      <select
                        value={voiceName}
                        onChange={(e) => setVoiceName(e.target.value as VoicePersona)}
                        disabled={liveActive}
                        className="rounded border border-[var(--line)] bg-[var(--panel)] px-1.5 py-0.5 text-[10px] font-semibold"
                      >
                        {VOICE_OPTIONS.map((v) => (
                          <option key={v} value={v}>
                            {v}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => {
                          stopLiveVoice();
                          setVoiceModeOpen(false);
                        }}
                        className="rounded border border-[var(--red)]/60 bg-[var(--red)]/15 px-2 py-0.5 text-[10px] font-bold text-[var(--red)]"
                      >
                        {tr(lang, 'Tugatish', 'Стоп', 'End')}
                      </button>
                    </div>
                  </div>

                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[var(--panel)]">
                    <div
                      className="h-full rounded-full bg-[var(--accent)] transition-all duration-75"
                      style={{ width: `${Math.round(Math.max(6, liveLevel * 100))}%` }}
                    />
                  </div>
                  {liveError && <p className="mt-1.5 text-[11px] text-[var(--red)]">{liveError}</p>}
                </motion.div>
              )}
            </AnimatePresence>

            {/* Messages Viewport */}
            <div className="h-[310px] space-y-2.5 overflow-y-auto p-3">
              {!isOnline && (
                <div className="flex items-center gap-2 rounded-xl border border-[var(--orange)]/40 bg-[var(--orange)]/10 px-3 py-2 text-[11px] text-[var(--text)]">
                  <WifiOff className="h-3.5 w-3.5 shrink-0 text-[var(--orange)]" />
                  <span>
                    {tr(
                      lang,
                      'Tarmoq ulanishi yo‘q. AI javoblari uchun internet kerak.',
                      'Нет подключения к сети. Для работы AI требуется интернет.',
                      'No network connection. Internet access is required for AI replies.'
                    )}
                  </span>
                </div>
              )}

              {messages.length === 0 ? (
                <div className="space-y-2.5 py-2">
                  <div className="rounded-xl border border-[var(--line)] bg-[var(--panel2)]/70 p-3 text-xs text-[var(--secondary-text)]">
                    <div className="mb-1 flex items-center gap-1.5 font-bold text-[var(--text)]">
                      <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>
                        {tr(
                          lang,
                          'KIBERJINOYATLAR AI yordamchisi',
                          'Интеллектуальный ассистент KIBERJINOYATLAR',
                          'KIBERJINOYATLAR AI Assistant'
                        )}
                      </span>
                    </div>
                    <p className="text-[11px] leading-relaxed">
                      {tr(
                        lang,
                        'Men KIBERJINOYATLAR KATALOGI platformasining o‘quv AI-yordamchisiman. Bo‘limlar, JK moddalari, o‘quv keyslar va tergov algoritmlari bo‘yicha savol bering.',
                        'Я интеллектуальный учебный ассистент платформы KIBERJINOYATLAR KATALOGI. Помогу с навигацией по разделам, каталогом статей УК, разбором кейсов и алгоритмами расследования.',
                        'I am the educational AI assistant of KIBERJINOYATLAR KATALOGI. Ask me about platform sections, Criminal Code articles, training cases, and investigation workflows.'
                      )}
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    {quickPrompts.map((q) => (
                      <button
                        key={q}
                        type="button"
                        disabled={sending}
                        onClick={() => void sendTextMessage(q)}
                        className="block w-full rounded-lg border border-[var(--line)] bg-[var(--panel2)] px-2.5 py-2 text-left text-[11px] font-medium text-[var(--secondary-text)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text)] disabled:opacity-50"
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                messages.map((m) => (
                  <div
                    key={m.id}
                    className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
                  >
                    <div
                      className={`max-w-[88%] rounded-xl border px-3 py-2 text-xs leading-relaxed ${
                        m.role === 'user'
                          ? 'border-[var(--accent)]/40 bg-[var(--accent-soft)] text-[var(--text)]'
                          : 'border-[var(--line)] bg-[var(--panel2)] text-[var(--text)]'
                      }`}
                    >
                      <div className="whitespace-pre-wrap">{m.text}</div>
                      <div className="mt-1.5 flex items-center justify-between gap-2 text-[10px] text-[var(--muted)]">
                        <span>
                          {m.viaVoice && '🎙 '}
                          {new Date(m.timestamp).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                        {m.role === 'assistant' && (
                          <button
                            type="button"
                            onClick={() => void speakMessage(m.id, m.text)}
                            disabled={ttsLoadingId === m.id}
                            className="inline-flex items-center gap-1 font-semibold text-[var(--accent)] hover:underline"
                          >
                            {ttsLoadingId === m.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : playingMsgId === m.id ? (
                              <Square className="h-2.5 w-2.5" />
                            ) : (
                              <Volume2 className="h-3 w-3" />
                            )}
                            <span>
                              {playingMsgId === m.id
                                ? tr(lang, 'To‘xtatish', 'Стоп', 'Stop')
                                : tr(lang, 'Tinglash', 'Озвучить', 'Listen')}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                ))
              )}

              {sending && (
                <div className="flex items-center gap-2 rounded-xl border border-[var(--accent)]/30 bg-[var(--panel2)] px-3 py-2 text-xs text-[var(--secondary-text)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                  <span>{tr(lang, 'Javob generatsiya qilinmoqda...', 'Генерация ответа...', 'Generating response...')}</span>
                </div>
              )}

              {(showServerConfig || chatError?.code === 'AI_BACKEND_URL_REQUIRED') && isStaticHost && (
                <div className="rounded-xl border border-[var(--accent)]/40 bg-[var(--panel2)] p-3 text-[11px] text-[var(--text)]">
                  <div className="flex items-center gap-1.5 font-bold text-[var(--accent)]">
                    <Server className="h-3.5 w-3.5" />
                    <span>
                      {tr(
                        lang,
                        'AI-server manzili (GitHub Pages)',
                        'Подключение AI-сервера (GitHub Pages)',
                        'Connect AI Server (GitHub Pages)'
                      )}
                    </span>
                  </div>
                  <p className="mt-1 leading-relaxed text-[var(--secondary-text)]">
                    {tr(
                      lang,
                      'OPENROUTER_API_KEY faqat serverda saqlanadi. Vercel, Cloudflare Worker yoki backend URL manzilini kiriting:',
                      'Ключ OPENROUTER_API_KEY хранится только на сервере. Укажите URL вашего Vercel, Cloudflare Worker или Node-сервера:',
                      'OPENROUTER_API_KEY stays strictly on your server. Enter your Vercel, Cloudflare Worker, or backend URL:'
                    )}
                  </p>
                  <div className="mt-2 flex items-center gap-1.5">
                    <input
                      type="url"
                      value={serverUrlInput}
                      onChange={(e) => setServerUrlInput(e.target.value)}
                      placeholder="https://your-proxy.vercel.app"
                      className="min-w-0 flex-1 rounded-lg border border-[var(--line)] bg-[var(--input-bg)] px-2 py-1.5 text-[11px] text-[var(--text)] placeholder:text-[var(--muted)] focus:border-[var(--accent)] focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={checkingServer}
                      onClick={async () => {
                        const saved = setConfiguredAiBackendUrl(serverUrlInput);
                        setServerUrlInput(saved);
                        if (!saved) {
                          setAiConfigured(false);
                          setShowServerConfig(false);
                          return;
                        }
                        setCheckingServer(true);
                        const health = await checkAiBackendHealth(token);
                        setCheckingServer(false);
                        if (health.reachable && health.aiConfigured) {
                          setAiConfigured(true);
                          setShowServerConfig(false);
                          const pending = chatError?.retryPrompt;
                          setChatError(null);
                          onToast(tr(lang, 'AI server ulandi', 'AI-сервер подключен', 'AI server connected'));
                          if (pending) {
                            void sendTextMessage(pending, { isRetry: true });
                          }
                        } else if (health.reachable && !health.aiConfigured) {
                          setAiConfigured(false);
                          onToast(
                            tr(
                              lang,
                              'Server topildi, lekin OPENROUTER_API_KEY sozlanmagan',
                              'Сервер найден, но не настроен OPENROUTER_API_KEY',
                              'Server reached, but OPENROUTER_API_KEY is not configured'
                            )
                          );
                        } else {
                          setAiConfigured(false);
                          onToast(
                            tr(
                              lang,
                              'Server manziliga ulanib bo‘lmadi',
                              'Не удалось подключиться к серверу',
                              'Could not reach server URL'
                            )
                          );
                        }
                      }}
                      className="shrink-0 rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-[11px] font-bold text-[var(--accent-ink)] disabled:opacity-50"
                    >
                      {checkingServer
                        ? '...'
                        : tr(lang, 'Ulash', 'Подключить', 'Connect')}
                    </button>
                  </div>
                </div>
              )}

              {chatError && (
                <div
                  role="alert"
                  className="rounded-xl border border-[var(--red)]/45 bg-[var(--red)]/10 p-3 text-xs text-[var(--text)]"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--red)]" />
                    <div className="min-w-0 flex-1">
                      <div className="font-bold text-[var(--red)]">
                        {tr(lang, 'AI so‘rov xatosi', 'Ошибка AI-запроса', 'AI Request Error')}
                        {chatError.status > 0 ? ` (${chatError.status})` : ''}
                      </div>
                      <p className="mt-1 text-[11px] leading-relaxed text-[var(--secondary-text)]">
                        {chatError.message}
                      </p>
                      <div className="mt-2 flex items-center gap-2">
                        {chatError.retryPrompt && (
                          <button
                            type="button"
                            disabled={sending}
                            onClick={() => void sendTextMessage(chatError.retryPrompt, { isRetry: true })}
                            className="rounded-md border border-[var(--accent)]/50 bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent)] hover:border-[var(--accent)] disabled:opacity-50"
                          >
                            {tr(lang, 'Qayta urinish', 'Повторить', 'Retry')}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setChatError(null)}
                          className="rounded-md border border-[var(--line)] bg-[var(--panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--secondary-text)] hover:text-[var(--text)]"
                        >
                          {tr(lang, 'Yopish', 'Скрыть', 'Dismiss')}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>

            {/* Input Composer */}
            <div className="border-t border-[var(--line)] bg-[var(--panel2)] p-2.5">
              <div className="flex items-end gap-1.5">
                <button
                  type="button"
                  onClick={() => void toggleDictation()}
                  disabled={isTranscribing}
                  title={tr(lang, 'Mikrofon', 'Микрофон', 'Microphone')}
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                    isRecording
                      ? 'animate-pulse border-[var(--red)] bg-[var(--red)]/15 text-[var(--red)]'
                      : 'border-[var(--line)] bg-[var(--panel)] text-[var(--secondary-text)] hover:border-[var(--accent)] hover:text-[var(--accent)]'
                  }`}
                >
                  {isTranscribing ? (
                    <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                  ) : isRecording ? (
                    <MicOff className="h-4 w-4" />
                  ) : (
                    <Mic className="h-4 w-4" />
                  )}
                </button>

                <textarea
                  rows={1}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void sendTextMessage();
                    }
                  }}
                  placeholder={tr(lang, 'Тьютордан сўранг...', 'Задайте вопрос тьютору...', 'Ask the investigation tutor...')}
                  className="max-h-24 min-h-[36px] flex-1 resize-none rounded-lg border border-[var(--line)] bg-[var(--input-bg)] px-2.5 py-2 text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:border-[var(--accent)] focus:outline-none"
                />

                <button
                  type="button"
                  onClick={() => void sendTextMessage()}
                  disabled={!input.trim() || sending}
                  aria-label={tr(lang, 'Yuborish', 'Отправить', 'Send')}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--accent)] text-[var(--accent-ink)] transition-opacity disabled:opacity-40"
                >
                  <Send className="h-4 w-4" />
                </button>
              </div>
            </div>
          </motion.section>
        )}
      </AnimatePresence>

      {/* FIXED AI CHAT BUTTON AT ABSOLUTE TOP LEVEL */}
      <motion.button
        type="button"
        whileHover={{ scale: 1.08, y: -2 }}
        whileTap={{ scale: 0.92 }}
        onClick={() => setOpen((o) => !o)}
        aria-label={tr(lang, 'AI тьюторни очish', 'Открыть ИИ-тьютора', 'Open AI Tutor')}
        title={tr(lang, 'Kiber-tergov тьютори', 'Тьютор киберрасследований', 'Cyber Investigation Tutor')}
        style={{
          position: 'fixed',
          right: '24px',
          bottom: '24px',
          width: '64px',
          height: '64px',
          zIndex: 2147483000,
          borderRadius: '50%',
          background: 'linear-gradient(135deg, #2563eb 0%, #06b6d4 100%)',
          boxShadow: '0 10px 25px -5px rgba(37, 99, 235, 0.5)',
          cursor: 'pointer',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          border: '2px solid rgba(255, 255, 255, 0.25)',
        }}
        className="text-white transition-transform hover:shadow-blue-500/50"
      >
        <Bot className="h-7 w-7 text-white" />
        <span
          style={{
            position: 'absolute',
            top: '4px',
            right: '4px',
            width: '14px',
            height: '14px',
            borderRadius: '50%',
            backgroundColor: aiConfigured ? '#22c55e' : '#f59e0b',
            border: '2px solid #060d18',
          }}
        />
      </motion.button>
    </div>
  );
};
