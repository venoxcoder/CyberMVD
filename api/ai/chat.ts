interface VercelReq {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
  socket?: { remoteAddress?: string };
}

interface VercelRes {
  status: (code: number) => VercelRes;
  json: (body: unknown) => void;
  end: (body?: string) => void;
  setHeader: (name: string, value: string) => void;
}

interface HistoryItem {
  role?: string;
  text?: string;
}

const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 25;
const ipHits = new Map<string, { count: number; resetAt: number }>();

function getHeader(req: VercelReq, name: string): string {
  const val = req.headers[name.toLowerCase()] ?? req.headers[name];
  return Array.isArray(val) ? val[0] || '' : val || '';
}

function setCorsHeaders(req: VercelReq, res: VercelRes): void {
  const origin = getHeader(req, 'origin');
  const allowedEnv = process.env.ALLOWED_ORIGIN?.trim();
  const isTrustedOrigin =
    !origin ||
    origin.endsWith('.github.io') ||
    origin.startsWith('http://localhost:') ||
    origin.startsWith('http://127.0.0.1:') ||
    (allowedEnv ? origin === allowedEnv : false);

  res.setHeader('Access-Control-Allow-Origin', isTrustedOrigin && origin ? origin : '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = ipHits.get(ip);
  if (!entry || now > entry.resetAt) {
    ipHits.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT_MAX;
}

function buildSystemInstruction(lang: string, mode: string): string {
  const langNames: Record<string, string> = {
    uz: 'Uzbek (Latin script)',
    ru: 'Russian',
    en: 'English',
  };
  const targetLang = langNames[lang] || 'Russian';

  const modeInstructions: Record<string, string> = {
    general: 'Помогай с навигацией по платформе, каталогом преступлений (УК РУз), OSINT и учебными алгоритмами расследования.',
    explain: 'Объясняй сложные термины кибербезопасности, цифровой криминалистики и права простым и структурированным языком.',
    forensics: 'Поясняй методику цифровой криминалистики, фиксацию следов, SHA-256 хеширование и Chain of Custody.',
    scenario: 'Разбирай учебные сценарии киберпреступлений, цифровые следы и последовательность следственных действий.',
    quiz: 'Формируй учебные тестовые вопросы с вариантами ответа, правильным решением и кратким разбором.',
  };

  return [
    'Ты — интеллектуальный учебный ассистент платформы KIBERJINOYATLAR KATALOGI.',
    'Твои задачи:',
    '- Помогать пользователям пользоваться платформой (Аналитический центр, Дела и досье, Центр доказательств, Граф связей, Каталог преступлений — 25 статей УК и 41 способ совершения, Помощник квалификации, OSINT Лаборатория, Цифровая криминалистика, Симулятор расследований, Киберкарта Узбекистана, ИИ-прогноз угроз, Универсальный алгоритм, Чек-лист доказательств, Экспертиза, Центр тестирования, Генератор отчётов, База знаний 2.0).',
    '- Объяснять разделы каталога.',
    '- Помогать изучать киберпреступления.',
    '- Разбирать учебные кейсы.',
    '- Объяснять учебные алгоритмы расследования и фиксации цифровых доказательств.',
    `- Отвечать на русском, узбекском и английском языках. Язык интерфейса: ${targetLang}.`,
    '- Давать понятные и структурированные ответы, включая простые приветствия и базовые вопросы.',
    'Ограничения:',
    '- Не выдавай предположения за факты.',
    '- Не представляй ответы как окончательное юридическое заключение.',
    `Режим: ${modeInstructions[mode] || modeInstructions.general}`,
  ].join('\n');
}

export default async function handler(req: VercelReq, res: VercelRes): Promise<void> {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();

  if (req.method === 'GET') {
    res.status(200).json({
      ok: true,
      aiConfigured: Boolean(openRouterKey),
      openrouterConfigured: Boolean(openRouterKey),
      model: 'openrouter/free',
      provider: 'openrouter',
    });
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'METHOD_NOT_ALLOWED', message: 'Use POST.' });
    return;
  }

  if (!openRouterKey) {
    res.status(503).json({
      error: 'AI_UNCONFIGURED',
      message: 'OPENROUTER_API_KEY is not configured on the serverless backend.',
    });
    return;
  }

  const clientIp =
    getHeader(req, 'x-forwarded-for').split(',')[0].trim() ||
    req.socket?.remoteAddress ||
    'unknown';
  if (isRateLimited(clientIp)) {
    res.status(429).json({
      error: 'OPENROUTER_429',
      message: 'Слишком много запросов. Подождите минуту и повторите попытку.',
    });
    return;
  }

  let body: Record<string, unknown> = {};
  if (typeof req.body === 'string') {
    try {
      body = JSON.parse(req.body) as Record<string, unknown>;
    } catch {
      res.status(400).json({ error: 'INVALID_JSON', message: 'Invalid JSON request body.' });
      return;
    }
  } else if (req.body && typeof req.body === 'object') {
    body = req.body as Record<string, unknown>;
  }

  const rawMessage = typeof body.message === 'string' ? body.message.trim() : '';
  if (!rawMessage) {
    res.status(400).json({ error: 'INVALID_INPUT', message: 'Message is required.' });
    return;
  }

  const lang = typeof body.lang === 'string' ? body.lang : 'ru';
  const mode = typeof body.mode === 'string' ? body.mode : 'general';
  const historyRaw = Array.isArray(body.history) ? (body.history as HistoryItem[]) : [];

  const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
    { role: 'system', content: buildSystemInstruction(lang, mode) },
  ];

  for (const item of historyRaw.slice(-10)) {
    if (!item || typeof item.text !== 'string' || !item.text.trim()) continue;
    messages.push({
      role: item.role === 'assistant' ? 'assistant' : 'user',
      content: item.text.trim().slice(0, 4000),
    });
  }
  messages.push({ role: 'user', content: rawMessage.slice(0, 12000) });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);

  try {
    const upstream = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${openRouterKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': getHeader(req, 'origin') || 'https://venoxcoder.github.io',
        'X-Title': 'KIBERJINOYATLAR KATALOGI',
      },
      body: JSON.stringify({
        model: 'openrouter/free',
        messages,
        temperature: 0.5,
        max_tokens: 1400,
      }),
    });

    const data = (await upstream.json().catch(() => ({}))) as {
      error?: { message?: string };
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
      model?: string;
      usage?: { total_tokens?: number };
    };

    if (!upstream.ok) {
      const apiMsg = data.error?.message;
      if (upstream.status === 401) {
        res.status(401).json({
          error: 'OPENROUTER_401',
          message: apiMsg || 'OpenRouter API отклонил ключ (401 Unauthorized).',
        });
        return;
      }
      if (upstream.status === 402) {
        res.status(402).json({
          error: 'OPENROUTER_402',
          message: apiMsg || 'Недостаточно средств или лимит OpenRouter (402 Payment Required).',
        });
        return;
      }
      if (upstream.status === 429) {
        res.status(429).json({
          error: 'OPENROUTER_429',
          message: apiMsg || 'Превышен лимит запросов к OpenRouter (429 Too Many Requests).',
        });
        return;
      }
      if (upstream.status >= 500) {
        res.status(500).json({
          error: 'OPENROUTER_500',
          message: apiMsg || `Ошибка сервера OpenRouter (${upstream.status}).`,
        });
        return;
      }
      res.status(upstream.status).json({
        error: 'OPENROUTER_ERROR',
        message: apiMsg || `Ошибка OpenRouter API (${upstream.status}).`,
      });
      return;
    }

    const content = data.choices?.[0]?.message?.content;
    const reply =
      typeof content === 'string'
        ? content.trim()
        : Array.isArray(content)
          ? content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('').trim()
          : '';

    if (!reply) {
      res.status(500).json({
        error: 'OPENROUTER_EMPTY',
        message: 'OpenRouter вернул пустой ответ.',
      });
      return;
    }

    res.status(200).json({
      reply,
      text: reply,
      model: data.model || 'openrouter/free',
      provider: 'openrouter',
      tokensUsed: data.usage?.total_tokens,
    });
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      res.status(504).json({
        error: 'OPENROUTER_TIMEOUT',
        message: 'Превышено время ожидания ответа от OpenRouter API.',
      });
      return;
    }
    res.status(502).json({
      error: 'OPENROUTER_NETWORK',
      message: 'Не удалось подключиться к OpenRouter API.',
    });
  } finally {
    clearTimeout(timer);
  }
}
