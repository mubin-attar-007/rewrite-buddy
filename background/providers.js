// Provider adapters. Each exposes:
//   async *stream({ system, user, settings, signal }) -> yields text chunks
// Adding a provider means adding one entry here and one <option> in options.html.

function readSSE(decoderState, chunk) {
  decoderState.buf += chunk;
  const events = [];
  let idx;
  while ((idx = decoderState.buf.indexOf('\n')) !== -1) {
    const line = decoderState.buf.slice(0, idx).trim();
    decoderState.buf = decoderState.buf.slice(idx + 1);
    if (!line || line.startsWith(':')) continue;
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      events.push({ done: true });
      continue;
    }
    try {
      events.push({ json: JSON.parse(data) });
    } catch {
      /* partial JSON across chunks is rare with SSE line framing; skip */
    }
  }
  return events;
}

async function failFromResponse(res, label) {
  let detail = '';
  try {
    const body = await res.text();
    try {
      const j = JSON.parse(body);
      detail = j?.error?.message || j?.error || j?.message || body;
    } catch {
      detail = body;
    }
  } catch {
    /* ignore */
  }
  detail = String(detail || '').slice(0, 300).trim();

  if (res.status === 401 || res.status === 403) {
    throw new Error(`${label} rejected the API key (${res.status}). Check it in settings. ${detail}`);
  }
  if (res.status === 402) {
    throw new Error(`${label} says the account is out of credit (402). ${detail}`);
  }
  if (res.status === 429) {
    throw new Error(`${label} rate-limited the request (429). Wait a moment or pick another model. ${detail}`);
  }
  throw new Error(`${label} returned ${res.status}. ${detail}`);
}

/* ------------------------------- OpenRouter ------------------------------- */

const openrouter = {
  id: 'openrouter',
  label: 'OpenRouter',
  needsKey: true,

  validate(settings) {
    if (!settings.openrouter?.apiKey) {
      return 'No OpenRouter API key set. Open the extension settings and paste one in.';
    }
    if (!settings.openrouter?.model) return 'No OpenRouter model set.';
    return null;
  },

  async *stream({ system, user, settings, signal }) {
    const { apiKey, model } = settings.openrouter;

    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'X-Title': 'Rewrite Buddy'
      },
      body: JSON.stringify({
        model,
        stream: true,
        temperature: 0.2,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ]
      })
    });

    if (!res.ok) await failFromResponse(res, 'OpenRouter');
    if (!res.body) throw new Error('OpenRouter sent no response body.');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const state = { buf: '' };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const ev of readSSE(state, decoder.decode(value, { stream: true }))) {
        if (ev.done) return;
        const delta = ev.json?.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta) yield delta;
        const err = ev.json?.error;
        if (err) throw new Error(err.message || String(err));
      }
    }
  }
};

/* --------------------------------- Ollama --------------------------------- */

const ollama = {
  id: 'ollama',
  label: 'Ollama',
  needsKey: false,

  validate(settings) {
    if (!settings.ollama?.endpoint) return 'No Ollama endpoint set.';
    if (!settings.ollama?.model) return 'No Ollama model set.';
    return null;
  },

  async *stream({ system, user, settings, signal }) {
    const base = settings.ollama.endpoint.replace(/\/+$/, '');
    let res;
    try {
      res = await fetch(`${base}/api/chat`, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: settings.ollama.model,
          stream: true,
          options: { temperature: 0.2 },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user }
          ]
        })
      });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new Error(
        `Could not reach Ollama at ${base}. Is it running? ` +
          'If the browser blocks it, start Ollama with OLLAMA_ORIGINS="*".'
      );
    }

    if (!res.ok) await failFromResponse(res, 'Ollama');
    if (!res.body) throw new Error('Ollama sent no response body.');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let j;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        if (j.error) throw new Error(String(j.error));
        const piece = j.message?.content;
        if (typeof piece === 'string' && piece) yield piece;
        if (j.done) return;
      }
    }
  }
};

/* ------------------------- Google Gemini (AI Studio) ----------------------- */

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const gemini = {
  id: 'gemini',
  label: 'Google Gemini',
  needsKey: true,

  validate(settings) {
    if (!settings.gemini?.apiKey) {
      return 'No Gemini API key set. Get a free one at aistudio.google.com/apikey and paste it into settings.';
    }
    if (!settings.gemini?.model) return 'No Gemini model set.';
    return null;
  },

  async *stream({ system, user, settings, signal }) {
    const { apiKey, model } = settings.gemini;
    const name = model.startsWith('models/') ? model.slice(7) : model;

    const res = await fetch(`${GEMINI_BASE}/models/${encodeURIComponent(name)}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: { temperature: 0.2 }
      })
    });

    if (!res.ok) await failFromResponse(res, 'Gemini');
    if (!res.body) throw new Error('Gemini sent no response body.');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const state = { buf: '' };
    let produced = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      for (const ev of readSSE(state, decoder.decode(value, { stream: true }))) {
        if (ev.done) return;
        const j = ev.json;
        if (!j) continue;

        if (j.error) throw new Error(j.error.message || String(j.error));

        const blocked = j.promptFeedback?.blockReason;
        if (blocked) {
          throw new Error(
            `Gemini refused the text (${blocked}). Its safety filters sometimes fire on ordinary writing — ` +
              'try a smaller selection, or switch provider.'
          );
        }

        const cand = j.candidates?.[0];
        const parts = cand?.content?.parts;
        if (Array.isArray(parts)) {
          for (const part of parts) {
            if (typeof part?.text === 'string' && part.text) {
              produced = true;
              yield part.text;
            }
          }
        }

        const finish = cand?.finishReason;
        if (finish && finish !== 'STOP' && finish !== 'MAX_TOKENS' && !produced) {
          throw new Error(`Gemini stopped early (${finish}). Try a different selection or model.`);
        }
      }
    }
  }
};

export const PROVIDERS = { gemini, openrouter, ollama };

// 'chrome-builtin' is deliberately absent: Chrome's built-in AI APIs are not
// available inside an extension service worker, so the content script runs
// that provider itself. See content/content.js -> runBuiltin().
export const CONTENT_SIDE_PROVIDERS = new Set(['chrome-builtin']);

export function getProvider(id) {
  return PROVIDERS[id] || null;
}
