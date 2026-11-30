// Cloudflare Worker serverless OpenRouter proxy for GitHub Pages.
// Store OPENROUTER_API_KEY exclusively as a Worker secret:
//   npx wrangler secret put OPENROUTER_API_KEY

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'X-Content-Type-Options': 'nosniff',
  };
}

function buildSystemInstruction(lang, mode) {
  const langNames = {
    uz: 'Uzbek (Latin script)',
    ru: 'Russian',
    en: 'English',
  };
  const targetLang = langNames[lang] || 'Russian';
  const modeHints = {
    general: 'Помогай с навигацией по платформе, каталогом преступлений (УК РУз), OSINT и учебными алгоритмами расследования.',
    explain: 'Объясняй термины кибербезопасности, криминалистики и права простым, структурированным языком.',
    forensics: 'Поясняй методику цифровой криминалистики, SHA-256 хеширование и Chain of Custody.',
    scenario: 'Разбирай учебные кейсы киберпреступлений, цифровые следы и план расследования.',
    quiz: 'Создавай учебные тесты с разбором правильного ответа.',
  };

  return [
    'Ты — интеллектуальный учебный ассистент платформы KIBERJINOYATLAR KATALOGI.',
    'Твои задачи:',
    '- Помогать пользователям пользоваться платформой и объяснять разделы каталога.',
    '- Помогать изучать киберпреступления и разбирать учебные кейсы.',
    '- Объяснять учебные алгоритмы расследования и фиксации цифровых следов.',
    `- Отвечать на русском, узбекском и английском языках (язык интерфейса: ${targetLang}).`,
    '- Давать понятные и структурированные ответы, включая простые приветствия.',
    'Ограничения:',
    '- Не выдавай предположения за факты.',
    '- Не представляй ответы как окончательное юридическое заключение.',
    `Режим: ${modeHints[mode] || modeHints.general}`,
  ].join('\n');
}

export default {
  async fetch(request, env) {
    const headers = corsHeaders(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    const url = new URL(request.url);
    const apiKey = typeof env.OPENROUTER_API_KEY === 'string' ? env.OPENROUTER_API_KEY.trim() : '';

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/api/health' || url.pathname === '/api/auth/status')) {
      return new Response(
        JSON.stringify({
          ok: true,
          aiConfigured: Boolean(apiKey),
          openrouterConfigured: Boolean(apiKey),
          model: 'openrouter/free',
          provider: 'openrouter',
        }),
        { status: 200, headers: { ...headers, 'Content-Type': 'application/json' } }
      );
    }

    if (request.method !== 'POST') {
      return new Response(
        JSON.stringify({ error: 'METHOD_NOT_ALLOWED', message: 'Use POST.' }),
        { status: 405, headers: { ...headers, 'Content-Type': 'application/json' } }
      );
    }

    if (!apiKey) {
      return new Response(
        JSON.stringify({
          error: 'AI_UNCONFIGURED',
          message: 'OPENROUTER_API_KEY secret is not configured in Cloudflare Worker.',
        }),
        { status: 503, headers: { ...headers, 'Content-Type': 'application/json' } }
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return new Response(
        JSON.stringify({ error: 'INVALID_JSON', message: 'Invalid JSON payload.' }),
        { status: 400, headers: { ...headers, 'Content-Type': 'application/json' } }
      );
    }

    const message = typeof body?.message === 'string' ? body.message.trim() : '';
    if (!message) {
      return new Response(
        JSON.stringify({ error: 'INVALID_INPUT', message: 'Message is required.' }),
        { status: 400, headers: { ...headers, 'Content-Type': 'application/json' } }
      );
    }

    const lang = typeof body?.lang === 'string' ? body.lang : 'ru';
    const mode = typeof body?.mode === 'string' ? body.mode : 'general';
    const history = Array.isArray(body?.history) ? body.history : [];

    const messages = [{ role: 'system', content: buildSystemInstruction(lang, mode) }];
    for (const item of history.slice(-10)) {
      if (!item || typeof item.text !== 'string' || !item.text.trim()) continue;
      messages.push({
        role: item.role === 'assistant' ? 'assistant' : 'user',
        content: item.text.trim().slice(0, 4000),
      });
    }
    messages.push({ role: 'user', content: message.slice(0, 12000) });

    try {
      const upstream = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': request.headers.get('Origin') || 'https://venoxcoder.github.io',
          'X-Title': 'KIBERJINOYATLAR KATALOGI',
        },
        body: JSON.stringify({
          model: 'openrouter/free',
          messages,
          temperature: 0.5,
          max_tokens: 1400,
        }),
      });

      const data = await upstream.json().catch(() => ({}));
      if (!upstream.ok) {
        const apiMsg = data?.error?.message;
        const code =
          upstream.status === 401
            ? 'OPENROUTER_401'
            : upstream.status === 402
              ? 'OPENROUTER_402'
              : upstream.status === 429
                ? 'OPENROUTER_429'
                : upstream.status >= 500
                  ? 'OPENROUTER_500'
                  : 'OPENROUTER_ERROR';
        return new Response(
          JSON.stringify({
            error: code,
            message: apiMsg || `OpenRouter API error (${upstream.status}).`,
          }),
          { status: upstream.status >= 500 ? 500 : upstream.status, headers: { ...headers, 'Content-Type': 'application/json' } }
        );
      }

      const content = data?.choices?.[0]?.message?.content;
      const reply =
        typeof content === 'string'
          ? content.trim()
          : Array.isArray(content)
            ? content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('').trim()
            : '';

      if (!reply) {
        return new Response(
          JSON.stringify({ error: 'OPENROUTER_EMPTY', message: 'Empty response from OpenRouter.' }),
          { status: 500, headers: { ...headers, 'Content-Type': 'application/json' } }
        );
      }

      return new Response(
        JSON.stringify({
          reply,
          text: reply,
          model: data.model || 'openrouter/free',
          provider: 'openrouter',
          tokensUsed: data?.usage?.total_tokens,
        }),
        { status: 200, headers: { ...headers, 'Content-Type': 'application/json' } }
      );
    } catch {
      return new Response(
        JSON.stringify({ error: 'OPENROUTER_NETWORK', message: 'Failed to reach OpenRouter API.' }),
        { status: 502, headers: { ...headers, 'Content-Type': 'application/json' } }
      );
    }
  },
};
