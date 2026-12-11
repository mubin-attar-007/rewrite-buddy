/* Provider adapter tests: SSE parsing, error mapping, request shape.
 * Network is stubbed — no key and no calls leave the machine.
 *
 *   npm test
 */
import { PROVIDERS } from '../extension/background/providers.js';
import { cleanOutput } from '../extension/background/prompts.js';

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  <- ' + extra : '')); }
};

function sseBody(lines) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const l of lines) c.enqueue(enc.encode(l));
      c.close();
    }
  });
}

function stubFetch(impl) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return impl(String(url), init);
  };
  return calls;
}

async function collect(gen) {
  const out = [];
  for await (const c of gen) out.push(c);
  return out;
}

const settings = { gemini: { apiKey: 'AIza-test-key', model: 'gemini-2.5-flash' } };

console.log('\n1. Gemini: streams text out of real-shaped SSE');
{
  const calls = stubFetch(() => ({
    ok: true,
    body: sseBody([
      'data: {"candidates":[{"content":{"parts":[{"text":"The "}],"role":"model"}}],"modelVersion":"gemini-2.5-flash"}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"cat "}],"role":"model"}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":"sat."}],"role":"model"},"finishReason":"STOP"}]}\n\n'
    ])
  }));

  const chunks = await collect(PROVIDERS.gemini.stream({ system: 'S', user: 'U', settings }));
  check('streamed chunks in order', chunks.join('') === 'The cat sat.', JSON.stringify(chunks));

  const { url, init } = calls[0];
  check('hits streamGenerateContent with alt=sse',
    url === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse', url);
  check('key sent as header, not in the URL',
    init.headers['x-goog-api-key'] === 'AIza-test-key' && !url.includes('AIza'));

  const body = JSON.parse(init.body);
  check('system sent as systemInstruction', body.systemInstruction.parts[0].text === 'S');
  check('user sent as contents', body.contents[0].parts[0].text === 'U' && body.contents[0].role === 'user');
  check('low temperature for rewriting', body.generationConfig.temperature === 0.2);
}

console.log('\n2. Gemini: SSE split across network chunks still parses');
{
  stubFetch(() => ({
    ok: true,
    body: sseBody([
      'data: {"candidates":[{"content":{"par',
      'ts":[{"text":"split"}],"role":"model"}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"text":" ok"}]}}]}\n\n'
    ])
  }));
  const chunks = await collect(PROVIDERS.gemini.stream({ system: 'S', user: 'U', settings }));
  check('reassembles a JSON payload split mid-object', chunks.join('') === 'split ok', JSON.stringify(chunks));
}

console.log('\n3. Gemini: model name normalisation');
{
  const calls = stubFetch(() => ({ ok: true, body: sseBody(['data: [DONE]\n\n']) }));
  await collect(PROVIDERS.gemini.stream({
    system: 'S', user: 'U',
    settings: { gemini: { apiKey: 'k', model: 'models/gemini-2.0-flash' } }
  }));
  check('strips a leading "models/" prefix', calls[0].url.includes('/models/gemini-2.0-flash:'), calls[0].url);
}

console.log('\n4. Gemini: error mapping');
{
  stubFetch(() => ({
    ok: false, status: 400,
    text: async () => JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } })
  }));
  let msg = '';
  try { await collect(PROVIDERS.gemini.stream({ system: 'S', user: 'U', settings })); }
  catch (e) { msg = e.message; }
  check('surfaces Google\'s own message', /API key not valid/.test(msg), msg);

  stubFetch(() => ({ ok: false, status: 429, text: async () => '{"error":{"message":"Quota exceeded"}}' }));
  msg = '';
  try { await collect(PROVIDERS.gemini.stream({ system: 'S', user: 'U', settings })); }
  catch (e) { msg = e.message; }
  check('429 explained as rate limiting', /rate-limited/i.test(msg), msg);
}

console.log('\n5. Gemini: safety block is explained, not swallowed');
{
  stubFetch(() => ({
    ok: true,
    body: sseBody(['data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n'])
  }));
  let msg = '';
  try { await collect(PROVIDERS.gemini.stream({ system: 'S', user: 'U', settings })); }
  catch (e) { msg = e.message; }
  check('names the block reason and suggests a way out', /SAFETY/.test(msg) && /switch provider/.test(msg), msg);
}

console.log('\n6. Validation before any network call');
{
  let called = false;
  stubFetch(() => { called = true; return { ok: true, body: sseBody([]) }; });
  check('missing key is caught', /aistudio\.google\.com/.test(PROVIDERS.gemini.validate({ gemini: { model: 'x' } })));
  check('valid settings pass', PROVIDERS.gemini.validate(settings) === null);
  check('no request made during validation', called === false);
}

console.log('\n7. Output cleanup on a chatty model');
{
  check('strips preamble and fence',
    cleanOutput('Here is the rewritten text:\n```\nThe cat sat.\n```', 'teh cat sat.') === 'The cat sat.');
  check('keeps the original trailing space',
    cleanOutput('The cat sat.', 'teh cat sat. ') === 'The cat sat. ');
  check('does not strip quotes the author wrote',
    cleanOutput('"Hello," she said.', '"Helo," she said.') === '"Hello," she said.');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
