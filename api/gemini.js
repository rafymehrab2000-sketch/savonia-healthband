const FEATURES = {
  skin: { maxTokens: 500, image: true },
  symptoms: { maxTokens: 300, image: false },
  chat: { maxTokens: 200, image: false },
  doctor: { maxTokens: 400, image: true },
};

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_IMAGE_BASE64 = Math.ceil(2 * 1024 * 1024 / 3) * 4;

module.exports = async function gemini(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: { message: 'Method not allowed.' } });
  }

  const origin = req.headers.origin;
  const protocol = req.socket?.encrypted || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  const allowedOrigin = process.env.HEALTHBAND_ORIGIN || `${protocol}://${req.headers.host}`;
  if (origin !== allowedOrigin) {
    return res.status(403).json({ error: { message: 'Request origin is not allowed.' } });
  }
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    return res.status(415).json({ error: { message: 'Expected JSON.' } });
  }

  const body = req.body;
  const limits = typeof body?.feature === 'string' && Object.hasOwn(FEATURES, body.feature)
    ? FEATURES[body.feature]
    : null;
  const parts = body?.contents?.[0]?.parts;
  if (!limits || !Array.isArray(body.contents) || body.contents.length !== 1 ||
      !Array.isArray(parts) || parts.length < 1 || parts.length > (limits.image ? 2 : 1) ||
      typeof parts[0]?.text !== 'string' || !parts[0].text.trim() || parts[0].text.length > 12000 ||
      (body.feature === 'skin' && parts.length !== 2)) {
    return res.status(400).json({ error: { message: 'Invalid analysis request.' } });
  }

  const providerParts = [{ text: parts[0].text }];
  if (parts.length === 2) {
    const image = parts[1]?.inline_data;
    if (!IMAGE_TYPES.has(image?.mime_type) || typeof image?.data !== 'string' ||
        !image.data.length || image.data.length > MAX_IMAGE_BASE64 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data) || image.data.length % 4) {
      return res.status(400).json({ error: { message: 'Invalid image.' } });
    }
    providerParts.push({ inlineData: { mimeType: image.mime_type, data: image.data } });
  }

  const key = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL;
  if (!key || !model || !/^gemini-[a-zA-Z0-9.-]+$/.test(model)) {
    return res.status(503).json({ error: { message: 'Gemini is not configured.' } });
  }

  try {
    const upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      signal: AbortSignal.timeout(20000),
      redirect: 'error',
      body: JSON.stringify({
        contents: [{ role: 'user', parts: providerParts }],
        generationConfig: { maxOutputTokens: limits.maxTokens, temperature: 0.3 },
      }),
    });
    if (!upstream.ok) {
      return res.status(upstream.status === 429 ? 429 : 502)
        .json({ error: { message: 'Gemini is temporarily unavailable.' } });
    }
    const data = await upstream.json();
    const text = data.candidates?.[0]?.content?.parts
      ?.filter(part => !part.thought && typeof part.text === 'string')
      .map(part => part.text).join('\n');
    if (!text) {
      return res.status(502).json({ error: { message: 'Gemini returned no response.' } });
    }
    return res.status(200).json({ candidates: [{ content: { parts: [{ text }] } }] });
  } catch {
    return res.status(502).json({ error: { message: 'Gemini is temporarily unavailable.' } });
  }
};
