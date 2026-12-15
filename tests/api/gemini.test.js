// Unit + security tests for the server-side Gemini proxy (api/gemini.js).
// Run: node --test tests/api/        (Node 20+, no dependencies; Gemini is mocked)
const test = require('node:test');
const assert = require('node:assert/strict');
const gemini = require('../../api/gemini.js');

const KEY = 'TEST_KEY_do_not_leak_123';
const ORIGIN = 'https://healthband.test';
const png = Buffer.from('iVBORw0KGgo=', 'base64').toString('base64');

function call({ method = 'POST', origin = ORIGIN, ct = 'application/json', body } = {}) {
  const res = { headers: {}, code: 200, payload: null,
    setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; },
    json(p) { this.payload = p; return this; } };
  const req = { method, headers: { ...(origin === null ? {} : { origin }), host: 'healthband.test', 'content-type': ct, 'x-forwarded-proto': 'https' }, body };
  return gemini(req, res).then(() => res);
}
const ok = (feature = 'chat', extra = {}) => ({ feature, contents: [{ parts: [{ text: 'What is a normal heart rate?' }] }], ...extra });

test.beforeEach(() => { process.env.GEMINI_API_KEY = KEY; process.env.GEMINI_MODEL = 'gemini-test-model'; delete process.env.HEALTHBAND_ORIGIN; });

function mockFetch(impl) { const calls = []; global.fetch = async (url, opts) => { calls.push({ url, opts }); return impl(url, opts); }; return calls; }
const upstreamOk = (parts) => ({ ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts } }] }) });

test('rejects non-POST with 405 and Allow header', async () => {
  const r = await call({ method: 'GET' });
  assert.equal(r.code, 405); assert.equal(r.headers.Allow, 'POST');
});
test('rejects foreign Origin with 403 (CSRF / key-abuse protection)', async () => {
  const r = await call({ origin: 'https://evil.example', body: ok() });
  assert.equal(r.code, 403);
});
test('rejects missing Origin with 403', async () => {
  const r = await call({ origin: null, body: ok() });
  assert.equal(r.code, 403);
});
test('rejects non-JSON content type with 415', async () => {
  const r = await call({ ct: 'text/plain', body: ok() });
  assert.equal(r.code, 415);
});
test('rejects unknown feature, including prototype keys, with 400', async () => {
  for (const f of ['admin', '__proto__', 'constructor', 'toString', 7, null]) {
    const r = await call({ body: ok(f) });
    assert.equal(r.code, 400, `feature ${String(f)}`);
  }
});
test('rejects empty, oversize and non-string prompts with 400', async () => {
  for (const text of ['   ', 'x'.repeat(12001), 42]) {
    const r = await call({ body: { feature: 'chat', contents: [{ parts: [{ text }] }] } });
    assert.equal(r.code, 400);
  }
});
test('rejects image on a text-only feature and wrong part counts', async () => {
  const img = { inline_data: { mime_type: 'image/png', data: png } };
  assert.equal((await call({ body: { feature: 'chat', contents: [{ parts: [{ text: 'hi' }, img] }] } })).code, 400);
  assert.equal((await call({ body: { feature: 'skin', contents: [{ parts: [{ text: 'hi' }] }] } })).code, 400); // skin needs an image
  assert.equal((await call({ body: { feature: 'doctor', contents: [{ parts: [{ text: 'a' }, img, img] }] } })).code, 400);
});
test('rejects bad image MIME type and non-base64 data', async () => {
  const bad = (inline_data) => call({ body: { feature: 'skin', contents: [{ parts: [{ text: 'rash' }, { inline_data }] }] } });
  assert.equal((await bad({ mime_type: 'image/svg+xml', data: png })).code, 400);
  assert.equal((await bad({ mime_type: 'application/pdf', data: png })).code, 400);
  assert.equal((await bad({ mime_type: 'image/png', data: 'not base64 !!' })).code, 400);
  assert.equal((await bad({ mime_type: 'image/png', data: 'AAA' })).code, 400);
});
test('rejects images over the 2 MB limit', async () => {
  const big = 'A'.repeat(Math.ceil(2 * 1024 * 1024 / 3) * 4 + 4);
  const r = await call({ body: { feature: 'skin', contents: [{ parts: [{ text: 'rash' }, { inline_data: { mime_type: 'image/png', data: big } }] }] } });
  assert.equal(r.code, 400);
});
test('returns 503 when key or model is not configured, or model name is malformed', async () => {
  delete process.env.GEMINI_API_KEY; assert.equal((await call({ body: ok() })).code, 503);
  process.env.GEMINI_API_KEY = KEY; delete process.env.GEMINI_MODEL; assert.equal((await call({ body: ok() })).code, 503);
  process.env.GEMINI_MODEL = 'gemini-x/../../evil?alt=sse'; assert.equal((await call({ body: ok() })).code, 503);
});
test('happy path: forwards to Gemini with key in header only, strips thought parts, never leaks the key', async () => {
  const calls = mockFetch(() => upstreamOk([{ text: 'secret reasoning', thought: true }, { text: 'A resting heart rate is 60-100 bpm.' }]));
  const r = await call({ body: ok('chat') });
  assert.equal(r.code, 200);
  assert.equal(r.payload.candidates[0].content.parts[0].text, 'A resting heart rate is 60-100 bpm.');
  assert.ok(!JSON.stringify(r.payload).includes('secret reasoning'));
  assert.ok(!JSON.stringify(r.payload).includes(KEY));
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].url.includes(KEY), 'key must not be in the URL');
  assert.equal(calls[0].opts.headers['x-goog-api-key'], KEY);
  assert.match(calls[0].url, /gemini-test-model:generateContent$/);
  assert.equal(r.headers['Cache-Control'], 'no-store');
});
test('applies per-feature output token limits', async () => {
  const expected = { chat: 200, symptoms: 300, doctor: 400 };
  for (const [feature, max] of Object.entries(expected)) {
    const calls = mockFetch(() => upstreamOk([{ text: 'ok' }]));
    await call({ body: ok(feature) });
    assert.equal(JSON.parse(calls[0].opts.body).generationConfig.maxOutputTokens, max, feature);
  }
  const calls = mockFetch(() => upstreamOk([{ text: 'ok' }]));
  await call({ body: { feature: 'skin', contents: [{ parts: [{ text: 'rash' }, { inline_data: { mime_type: 'image/png', data: png } }] }] } });
  const sent = JSON.parse(calls[0].opts.body);
  assert.equal(sent.generationConfig.maxOutputTokens, 500);
  assert.equal(sent.contents[0].parts[1].inlineData.mimeType, 'image/png');
});
test('upstream errors are mapped without leaking details: 429 stays 429, others become 502', async () => {
  mockFetch(() => ({ ok: false, status: 429, json: async () => ({}) }));
  assert.equal((await call({ body: ok() })).code, 429);
  mockFetch(() => ({ ok: false, status: 500, json: async () => ({ error: { message: `internal ${KEY}` } }) }));
  const r = await call({ body: ok() });
  assert.equal(r.code, 502); assert.ok(!JSON.stringify(r.payload).includes(KEY));
});
test('network failure and empty model output return 502', async () => {
  mockFetch(() => { throw new Error('network down'); });
  assert.equal((await call({ body: ok() })).code, 502);
  mockFetch(() => upstreamOk([{ text: 'only thoughts', thought: true }]));
  assert.equal((await call({ body: ok() })).code, 502);
});
test('HEALTHBAND_ORIGIN overrides the allowed origin', async () => {
  process.env.HEALTHBAND_ORIGIN = 'https://custom.example';
  mockFetch(() => upstreamOk([{ text: 'ok' }]));
  assert.equal((await call({ origin: 'https://custom.example', body: ok() })).code, 200);
  assert.equal((await call({ origin: ORIGIN, body: ok() })).code, 403);
});
