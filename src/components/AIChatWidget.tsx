import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Bot,
  Briefcase,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  PhoneCall,
  PhoneOff,
  Radio,
  Send,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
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
  onNavigate,
  onToast,
}) => {
  const { token, aiConfigured: ctxAiConfigured, apiFetch } = useAuth();
  const [open, setOpen] = useState(false);
  const [aiConfigured, setAiConfigured] = useState(ctxAiConfigured);
  const [messages, setMessages] = useState<WidgetMessage[]>(() =>
    lsJSON<WidgetMessage[]>(STORAGE_KEY, [])
  );
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);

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
  const [liveInputDraft, setLiveInputDraft] = useState('');
  const [liveOutputDraft, setLiveOutputDraft] = useState('');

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
    if (!open || !token) return;
    fetch('/api/health')
      .then((r) => r.json())
      .then((d) => setAiConfigured(Boolean(d?.aiConfigured)))
      .catch(() => {});
    apiFetch<{ cases: CaseRecord[] }>('/api/cases')
      .then((d) => setAccessibleCases(d.cases || []))
      .catch(() => {});
  }, [open, token, apiFetch]);

  useEffect(() => {
    if (route.page === 'case' && route.id) {
      setSelectedCaseId(route.id);
    }
  }, [route.page, route.id]);

  useEffect(() => {
    return () => {
      stopAudioPlayback();
      stopDictationCleanup();
      stopLiveVoice();
    };
  }, []);

  useEffect(() => {
    if (open) {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [open, messages.length, sending]);

  const persistMessages = (next: WidgetMessage[]) => {
    const trimmed = next.slice(-40);
    setMessages(trimmed);
    messagesRef.current = trimmed;
    lsSetJSON(STORAGE_KEY, trimmed);
  };

  const appendMessage = (msg: WidgetMessage) => {
    persistMessages([...messagesRef.current, msg]);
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
      const res = await fetch('/api/ai/tts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ text, voiceName, lang }),
      });
      const data = await res.json();
      if (!res.ok) {
        onToast(data?.message || tr(lang, 'Nutq sintezi xatosi', 'Ошибка синтеза речи', 'TTS error'));
        return;
      }
      if (data.audioBase64) {
        audioCacheRef.current.set(cacheKey, data.audioBase64);
        const player = new Audio(`data:audio/wav;base64,${data.audioBase64}`);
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
        sr.onerror = () => {
          stopDictationCleanup();
        };
        sr.onend = () => {
          stopDictationCleanup();
        };
        speechRecRef.current = sr;
        sr.start();
        setIsRecording(true);
        setDictationSec(0);
        dictationTimerRef.current = window.setInterval(() => {
          setDictationSec((s) => s + 1);
        }, 1000);
        return;
      } catch {
        speechRecRef.current = null;
      }
    }
    // Fallback to MediaRecorder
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
          const res = await fetch('/api/ai/transcribe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify({ audioBase64: base64, mimeType: 'audio/webm', lang }),
          });
          const data = await res.json();
          if (data.text) {
            setInput((prev) => (prev.trim() ? `${prev.trim()} ${data.text}` : data.text));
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
    if (!aiConfigured) {
      onToast(tr(lang, 'AI xizmati hozircha sozlanmagan', 'ИИ-сервис не настроен', 'AI service not configured'));
      return;
    }
    setVoiceModeOpen(true);
    setLiveStatus('connecting');
    setLiveError('');
    setLiveInputDraft('');
    setLiveOutputDraft('');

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

      ws.onopen = () => {
        setLiveStatus('active');
      };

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
          } else if (msg.type === 'transcript') {
            if (msg.role === 'user') setLiveInputDraft(msg.text);
            if (msg.role === 'assistant') setLiveOutputDraft(msg.text);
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

  const getLocalAssistantFallback = (q: string): string => {
    const lower = q.toLowerCase();
    if (lower.includes('платформ') || lower.includes('platform') || lower.includes('platforma') || lower.includes('умеет') || lower.includes('nima')) {
      return tr(
        lang,
        'KIBERJINOYATLAR KATALOGI — bu kiberjinoyatlar bo‘yicha tergov, OSINT, raqamli kriminalistika va huquqiy malakalash o‘quv platformasi. Unda 25 ta JK moddasi, 41 ta sodir etish usuli, interaktiv tergov simulyatori, O‘zbekiston kiberxaritasi, AI bashorat va hisobot generatori mavjud. (AI API arxitekturasi tayyor — GEMINI_API_KEY kutilmoqda).',
        'KIBERJINOYATLAR KATALOGI — это платформа расследования киберпреступлений, OSINT, цифровой криминалистики и правовой квалификации. Включает 25 статей УК, 41 способ совершения, симулятор расследований, киберкарту Узбекистана, ИИ-прогноз и генератор отчетов. (Архитектура AI API готова к подключению GEMINI_API_KEY).',
        'KIBERJINOYATLAR KATALOGI is a cybercrime investigation, OSINT, digital forensics, and legal qualification platform. It features 25 Criminal Code articles, 41 methods, case simulator, Uzbekistan cyber threat map, AI forecasting, and report builder. (AI API architecture ready for GEMINI_API_KEY).'
      );
    }
    if (lower.includes('каталог') || lower.includes('catalog') || lower.includes('katalog') || lower.includes('модуль') || lower.includes('стать')) {
      return tr(
        lang,
        'Katalog bo‘limida 25 ta JK moddasi va 41 ta sodir etish usuli jamlangan. Har bir usul bo‘yicha to‘laqonli soatma-soat harakatlar algoritmi, fosh etish kalitlari va tipik xatolar keltirilgan.',
        'В каталоге собрано 25 статей УК и 41 способ совершения преступлений. Для каждого способа приведены пошаговые алгоритмы действий, ключи к раскрытию и типичные ошибки.',
        'The Catalog includes 25 Criminal Code articles and 41 methods. Each method provides step-by-step investigation algorithms, clearance keys, and typical investigator mistakes.'
      );
    }
    if (lower.includes('симулятор') || lower.includes('simulator') || lower.includes('simulyator') || lower.includes('кейс') || lower.includes('case')) {
      return tr(
        lang,
        'Tergov simulyatori real kiberjinoyat ishlari (masalan, APK troyanlar, SIM-box, fishing) bo‘yicha interaktiv qarorlar qabul qilish imkonini beradi. Har bir tanlov oqibati va tergov balli hisoblanadi.',
        'Симулятор расследований позволяет принимать следственные решения по реальным кибер-кейсам (APK-трояны, SIM-box, фишинг). Каждое решение оценивается по влиянию на раскрытие дела.',
        'The Case Simulator enables interactive decision-making on realistic cyber incidents (APK trojans, SIM-box, phishing). Each decision tracks operational progress and score.'
      );
    }
    return tr(
      lang,
      `Sizning "${q}" savolingiz bo‘yicha: platforma barcha kiber-tergov algoritmlarini, dalillarni SHA-256 muhrlash va ekspertiza savollari konstruktorini qo‘llab-quvvatlaydi. (AI API arxitekturasi tayyor — GEMINI_API_KEY kutilmoqda).`,
      `По вашему запросу "${q}": платформа поддерживает полные алгоритмы киберрасследований, фиксацию улик SHA-256 и конструктор экспертиз. (Архитектура AI API готова к подключению GEMINI_API_KEY).`,
      `Regarding your query "${q}": the platform supports complete cyber investigation workflows, SHA-256 evidence sealing, and forensic exam question builders. (AI API architecture ready for GEMINI_API_KEY).`
    );
  };

  const sendTextMessage = async (overridePrompt?: string) => {
    if (isRecording) stopDictationCleanup();
    const textToSend = (overridePrompt ?? input).trim();
    if (!textToSend || sending) return;

    const userMsg: WidgetMessage = {
      id: `wm_${Date.now()}_u`,
      role: 'user',
      text: textToSend,
      timestamp: new Date().toISOString(),
    };
    const nextHistory = [...messagesRef.current, userMsg];
    persistMessages(nextHistory);
    if (!overridePrompt) setInput('');
    setSending(true);

    if (!aiConfigured) {
      window.setTimeout(() => {
        const replyId = `wm_${Date.now()}_a`;
        const replyText = getLocalAssistantFallback(textToSend);
        appendMessage({
          id: replyId,
          role: 'assistant',
          text: replyText,
          timestamp: new Date().toISOString(),
        });
        setSending(false);
        if (autoSpeak && replyText) void speakMessage(replyId, replyText);
      }, 300);
      return;
    }

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          lang,
          mode: 'qa',
          caseId: selectedCaseId || undefined,
          message: textToSend,
          history: messagesRef.current.slice(-10).map((m) => ({ role: m.role, text: m.text })),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        const replyId = `wm_${Date.now()}_a`;
        const replyText = getLocalAssistantFallback(textToSend);
        appendMessage({ id: replyId, role: 'assistant', text: replyText, timestamp: new Date().toISOString() });
        setSending(false);
        return;
      }
      const replyId = `wm_${Date.now()}_a`;
      const replyText = String(data.reply || '');
      appendMessage({ id: replyId, role: 'assistant', text: replyText, timestamp: new Date().toISOString() });
      logActivity('ai', `AIChatWidget QA: ${textToSend.slice(0, 40)}`);
      if (autoSpeak && replyText) void speakMessage(replyId, replyText);
    } catch {
      const replyId = `wm_${Date.now()}_a`;
      const replyText = getLocalAssistantFallback(textToSend);
      appendMessage({ id: replyId, role: 'assistant', text: replyText, timestamp: new Date().toISOString() });
    } finally {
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
            aria-label={tr(lang, 'Tezkor AI yordamchi', 'Быстрый ИИ-ассистент', 'Quick AI Assistant')}
            style={{ zIndex: 2147483001 }}
            className="fixed right-6 bottom-28 flex w-[395px] max-w-[calc(100vw-2rem)] origin-bottom-right flex-col overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--panel-solid)] shadow-2xl backdrop-blur-xl"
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
                      className={`inline-block h-1.5 w-1.5 rounded-full ${
                        aiConfigured ? 'bg-[var(--ok)]' : 'bg-[var(--orange)]'
                      }`}
                    />
                  </div>
                  <div className="truncate text-[10px] text-[var(--muted)]">
                    {liveActive
                      ? tr(lang, 'Jonli ovozli rejim', 'Голосовой режим активен', 'Live voice active')
                      : tr(lang, 'Tezkor ishchi maslahatchi', 'Оперативный консультант', 'Operational advisor')}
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
                {messages.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      stopAudioPlayback();
                      persistMessages([]);
                    }}
                    title={tr(lang, 'Tarixni tozalash', 'Очистить диалог', 'Clear chat')}
                    className="rounded-lg border border-[var(--line)] bg-[var(--panel)] p-1.5 text-[var(--secondary-text)] hover:border-[var(--red)] hover:text-[var(--red)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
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
                              ? tr(lang, 'AI gapirmoqda', 'ИИ говорит', 'AI speaking')
                              : liveMuted
                                ? tr(lang, 'Mikrofon o‘chiq', 'Микрофон выкл.', 'Mic muted')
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
                        onClick={() => setLiveMuted((m) => !m)}
                        className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${
                          liveMuted
                            ? 'border-[var(--orange)] bg-[var(--orange)]/15 text-[var(--orange)]'
                            : 'border-[var(--line)] bg-[var(--panel)] text-[var(--text)]'
                        }`}
                      >
                        {liveMuted ? <MicOff className="h-3 w-3" /> : <Mic className="h-3 w-3" />}
                      </button>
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
            <div className="h-[290px] space-y-2.5 overflow-y-auto p-3">
              {messages.length === 0 ? (
                <div className="space-y-2.5 py-2">
                  <div className="rounded-xl border border-[var(--line)] bg-[var(--panel2)]/70 p-3 text-xs text-[var(--secondary-text)]">
                    <div className="mb-1 flex items-center gap-1.5 font-bold text-[var(--text)]">
                      <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>
                        {tr(
                          lang,
                          'Tezkor tergov maslahatchisi',
                          'Оперативный ИИ-помощник по расследованиям',
                          'Rapid Investigation Assistant'
                        )}
                      </span>
                    </div>
                    <p className="text-[11px] leading-relaxed">
                      {tr(
                        lang,
                        'JK moddalari, raqamli dalillar, OSINT yoki ekspertiza bo‘yicha yozing yoki tezkor savollarni tanlang.',
                        'Задайте вопрос по квалификации, цифровым уликам, OSINT или выберите быстрый вопрос ниже.',
                        'Ask about qualification, digital evidence, OSINT, or choose a quick prompt below.'
                      )}
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    {quickPrompts.map((q) => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => void sendTextMessage(q)}
                        className="block w-full rounded-lg border border-[var(--line)] bg-[var(--panel2)] px-2.5 py-2 text-left text-[11px] font-medium text-[var(--secondary-text)] transition-colors hover:border-[var(--accent)] hover:text-[var(--text)]"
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
                <div className="flex items-center gap-2 rounded-xl border border-[var(--line)] bg-[var(--panel2)] px-3 py-2 text-xs text-[var(--secondary-text)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                  <span>{tr(lang, 'Tahlil qilinmoqda...', 'Анализ запроса...', 'Analyzing...')}</span>
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>

            {/* Input Composer */}
            <div className="border-t border-[var(--line)] bg-[var(--panel2)] p-2.5">
              {!aiConfigured && (
                <div className="mb-2 rounded-md border border-[var(--orange)]/40 bg-[var(--orange)]/10 px-2 py-1 text-[10px] text-[var(--orange)]">
                  {tr(
                    lang,
                    'GEMINI_API_KEY sozlanmagan (arkitektura tayyor).',
                    'Ключ GEMINI_API_KEY не настроен (архитектура готова).',
                    'GEMINI_API_KEY not configured (architecture ready).'
                  )}
                </div>
              )}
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
                  placeholder={tr(lang, 'Savol yozing...', 'Задайте вопрос...', 'Ask a question...')}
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
        aria-label={tr(lang, 'AI yordamchini ochish', 'Открыть ИИ-ассистента', 'Open AI Assistant')}
        title={tr(lang, 'AI yordamchi', 'ИИ-ассистент', 'AI Assistant')}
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
